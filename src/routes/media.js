// Eigen foto's en geluid uploaden (migratie 054, config/media.js).
//
//   POST /v2/media?kind=image|audio   body: het bestand (ruwe bytes)
//     → 201 { id, ext, kind, w?, h?, bytes }
//     → 413 { code: "too_large", max }        bestand groter dan de limiet
//     → 413 { code: "quota", used, total }    opslag vol
//     → 400 { code: "invalid_image" | "invalid_audio" | "too_long" }
//   GET  /v2/media/usage → { used, total, file_max, large }
//
// Het bestand komt daarna op een kaart via PUT /cards/:id { media }.
import express from "express";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { pool } from "../db.js";
import { authMiddleware } from "../middleware/auth.js";
import { getEntitlements } from "../utils/entitlements.js";
import { MEDIA_DIR } from "../config/media.js";
import { mediaLimitsFor, mediaUsage } from "../utils/cardMedia.js";
import { sniffImage, convertAudio } from "../utils/mediaFiles.js";
import { pushMediaFile } from "../utils/mediaPush.js";

const router = express.Router();

async function limitsFor(req, res, next) {
  try {
    const entitlements = await getEntitlements(req.user.id);
    req.mediaLimits = mediaLimitsFor(entitlements);
    req.mediaLarge = req.mediaLimits.file > mediaLimitsFor(new Set()).file;
    next();
  } catch (err) {
    console.error("[media] entitlements failed:", err);
    res.status(500).json({ error: "Server error" });
  }
}

router.get("/usage", authMiddleware, limitsFor, async (req, res) => {
  try {
    const used = await mediaUsage(pool, req.user.id);
    res.json({
      used,
      total: req.mediaLimits.total,
      file_max: req.mediaLimits.file,
      large: req.mediaLarge,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Server error" });
  }
});

// De body pas lezen na het token en de limiet: zonder account (of met een te
// groot bestand) wordt er niets ingelezen.
function readBody(req, res, next) {
  const max = req.mediaLimits.file;
  const tooLarge = () => res.status(413).json({ error: "File too large", code: "too_large", max });
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > max) return tooLarge();
  express.raw({ type: () => true, limit: max })(req, res, (err) => {
    if (err?.type === "entity.too.large") return tooLarge();
    if (err) return next(err);
    next();
  });
}

router.post("/", authMiddleware, limitsFor, readBody, async (req, res) => {
  const kind = req.query.kind;
  if (kind !== "image" && kind !== "audio") {
    return res.status(400).json({ error: "kind must be image or audio" });
  }
  const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  if (body.length === 0) return res.status(400).json({ error: "Empty file", code: `invalid_${kind}` });

  let data;
  let meta;
  if (kind === "image") {
    meta = sniffImage(body);
    if (!meta) return res.status(400).json({ error: "Not a JPEG or WebP", code: "invalid_image" });
    data = body;
  } else {
    let result;
    try {
      result = await convertAudio(body, req.mediaLimits.file);
    } catch (err) {
      console.error("[media] audio conversion failed:", err);
      return res.status(500).json({ error: "Server error" });
    }
    if (result.error) return res.status(400).json({ error: "Audio rejected", code: result.error });
    data = result.data;
    meta = { ext: "m4a" };
  }

  const id = crypto.createHash("sha256").update(data).digest("hex");
  try {
    const existing = await pool.query(
      `SELECT 1 FROM media_uploads WHERE user_id = $1 AND media_id = $2`,
      [req.user.id, id]
    );
    if (existing.rowCount === 0) {
      const used = await mediaUsage(pool, req.user.id);
      if (used + data.length > req.mediaLimits.total) {
        return res.status(413).json({
          error: "Storage full", code: "quota", used, total: req.mediaLimits.total,
        });
      }
    }

    const file = path.join(MEDIA_DIR, `${id}.${meta.ext}`);
    try {
      await fs.access(file);
    } catch {
      await fs.mkdir(MEDIA_DIR, { recursive: true });
      const tmp = `${file}.${crypto.randomBytes(6).toString("hex")}.tmp`;
      await fs.writeFile(tmp, data);
      await fs.rename(tmp, file);
    }

    // Lokaal op de productie-DB (dev.sh): meteen ook naar de server. Lukt
    // dat niet, dan geen upload — anders staat er straks een kaart in de
    // echte database met een foto die de server niet heeft.
    try {
      await pushMediaFile(file);
    } catch (err) {
      console.error("[media] naar de server zetten mislukt:", err.message);
      return res.status(502).json({ error: "Could not store file", code: "push_failed" });
    }

    await pool.query(
      `INSERT INTO media_uploads (user_id, media_id, ext, kind, bytes, w, h)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (user_id, media_id) DO UPDATE SET created_at = NOW()`,
      [req.user.id, id, meta.ext, kind, data.length, meta.w ?? null, meta.h ?? null]
    );

    const out = { id, ext: meta.ext, kind, bytes: data.length };
    if (kind === "image") Object.assign(out, { w: meta.w, h: meta.h });
    res.status(201).json(out);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Server error" });
  }
});

export default router;
