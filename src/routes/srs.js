// SRS v5 (HOURLY_SRS_V5_PLAN.md, B6): de app fit de parameters per gebruiker
// zelf; de server bewaart alleen het parameterblok en levert de logs.
//
//   GET /srs/params          → { block, updated_at }   (block null = nog geen)
//   PUT /srs/params { block } → 200 { block, updated_at } of 409 met het
//                                blok van de server
//   GET /srs/logs            → { logs: [{ card_id, repetitions }] }
//
// Eén waarheid over apparaten heen: een nieuw blok wordt alleen aangenomen
// met een hogere `version` (een aangenomen fit), of bij dezelfde versie met
// een recentere `checkedAt` (een controle zonder nieuwe parameters, of de
// overstapdatum). Anders 409: de app neemt dan het blok van de server over.
// De server kijkt verder niet in de parameters; hij controleert alleen de vorm.
import express from "express";
import { pool } from "../db.js";
import { authMiddleware } from "../middleware/auth.js";

const router = express.Router();

export const SRS_LIMITS = {
  BLOCK_BYTES_MAX: 16_384,
  PARAMS_MAX: 64,
  VERSION_MAX: 1_000_000,
  COMMON_MAX: 100,
};
const PARAM_NAME_RE = /^[A-Za-z][A-Za-z0-9]{0,15}$/;
const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isTime = (v) => typeof v === "string" && v.length <= 40 && !Number.isNaN(Date.parse(v));

/** Foutmelding bij een ongeldig blok, anders null. */
export function invalidSrsBlock(block) {
  if (!isPlainObject(block)) return "block must be an object";
  if (JSON.stringify(block).length > SRS_LIMITS.BLOCK_BYTES_MAX) return "block too large";
  if (block.format !== 1) return "block.format must be 1";
  if (!Number.isInteger(block.version) || block.version < 0 || block.version > SRS_LIMITS.VERSION_MAX) {
    return "block.version must be a non-negative integer";
  }
  if (typeof block.common !== "string" || !block.common || block.common.length > SRS_LIMITS.COMMON_MAX) {
    return "block.common must be a non-empty string";
  }
  if (!isPlainObject(block.params)) return "block.params must be an object";
  const entries = Object.entries(block.params);
  if (entries.length === 0 || entries.length > SRS_LIMITS.PARAMS_MAX) return "block.params has a wrong size";
  for (const [k, v] of entries) {
    if (!PARAM_NAME_RE.test(k) || typeof v !== "number" || !Number.isFinite(v)) {
      return "block.params must map names to finite numbers";
    }
  }
  for (const f of ["checkedAt", "switchedAt"]) {
    if (block[f] !== undefined && block[f] !== null && !isTime(block[f])) return `block.${f} must be a time`;
  }
  return null;
}

router.get("/params", authMiddleware, async (req, res) => {
  const { rows } = await pool.query(
    "SELECT block, updated_at FROM user_srs_params WHERE user_id = $1", [req.user.id]);
  res.json(rows[0] ?? { block: null, updated_at: null });
});

router.put("/params", authMiddleware, async (req, res) => {
  const block = req.body?.block;
  const bad = invalidSrsBlock(block);
  if (bad) return res.status(400).json({ error: bad });
  const checkedAt = block.checkedAt ? new Date(block.checkedAt).toISOString() : null;

  const { rows } = await pool.query(
    `INSERT INTO user_srs_params AS p (user_id, version, checked_at, block, updated_at)
     VALUES ($1, $2, $3, $4, now())
     ON CONFLICT (user_id) DO UPDATE
       SET version = EXCLUDED.version, checked_at = EXCLUDED.checked_at,
           block = EXCLUDED.block, updated_at = now()
       WHERE EXCLUDED.version > p.version
          OR (EXCLUDED.version = p.version AND EXCLUDED.checked_at IS NOT NULL
              AND (p.checked_at IS NULL OR EXCLUDED.checked_at > p.checked_at))
     RETURNING block, updated_at`,
    [req.user.id, block.version, checkedAt, block]
  );
  if (rows.length) return res.json(rows[0]);

  const current = await pool.query(
    "SELECT block, updated_at FROM user_srs_params WHERE user_id = $1", [req.user.id]);
  res.status(409).json({ error: "a newer parameter block exists", ...current.rows[0] });
});

router.get("/logs", authMiddleware, async (req, res) => {
  const { rows } = await pool.query(
    `SELECT card_id, repetitions FROM user_card_progress
     WHERE user_id = $1 AND deleted_at IS NULL AND repetitions <> ''
     ORDER BY card_id`,
    [req.user.id]
  );
  res.json({ logs: rows });
});

export default router;
