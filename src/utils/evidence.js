// Bewijs van illegale inhoud vastleggen en weer wissen (moderatieplan deel 3).
//
// Een pakket is een momentopname van het hele deck op het moment van de
// melding, dus vóór de eigenaar iets kan wijzigen. Het bestand staat in
// EVIDENCE_DIR en is alleen te openen met de privésleutel van de beheerder
// (scripts/evidence-open.mjs). De database bevat alleen gegevens erover.
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pool } from "../db.js";
import { MEDIA_DIR } from "../config/media.js";
import {
  evidenceConfig, EVIDENCE_RETENTION_MONTHS, EVIDENCE_UNDECIDED_DAYS,
} from "../config/evidence.js";
import { keyIdOf, sealPackage, sha256 } from "./evidenceCrypto.js";
import { mediaIds } from "./mediaIds.js";

const HOST = os.hostname();
let warned = false;

async function publicKey(file) {
  return crypto.createPublicKey(await fs.readFile(file, "utf8"));
}

export const logEvidence = (db, { caseId = null, deckId = null, actorId = null, event, note = null }) =>
  db.query(
    `INSERT INTO evidence_log (case_id, deck_id, actor_id, event, note) VALUES ($1, $2, $3, $4, $5)`,
    [caseId, deckId, actorId, event, note]);

const mediaNames = (cards) => {
  const names = new Set();
  for (const c of cards) {
    const ids = new Set(mediaIds(c.media));
    for (const side of ["question", "answer"]) {
      for (const item of c.media?.[side] ?? []) {
        if (ids.has(item.id)) names.add(`${item.id}.${item.ext}`);
        if (item.preview && ids.has(item.preview.id)) names.add(`${item.preview.id}.${item.preview.ext}`);
      }
    }
  }
  return [...names].filter((n) => /^[0-9a-f]{64}\.(webp|jpg|m4a)$/.test(n)).sort();
};

/**
 * Leg deck [deckId] vast. Geeft het zaak-id, of null als dat niet kon (geen
 * sleutel ingesteld, deck weg). Een fout houdt een melding of besluit nooit
 * tegen: hij komt in het foutlogboek.
 */
export async function captureEvidence(deckId, { kind = "illegal", actorId = null } = {}) {
  const config = evidenceConfig();
  if (!config.publicKeyFile) {
    if (!warned) console.log("[evidence] EVIDENCE_PUBLIC_KEY niet ingesteld: geen bewijspakketten");
    warned = true;
    return null;
  }
  try {
    const key = await publicKey(config.publicKeyFile);
    const { rows: [deck] } = await pool.query(
      `SELECT d.id, d.title, d.description, d.tags, d.blocks, d.is_public, d.created_at, d.updated_at,
              d.user_id AS owner_id, u.username AS owner_username, u.email AS owner_email,
              u.created_at AS owner_created_at
         FROM decks d LEFT JOIN users u ON u.id = d.user_id WHERE d.id = $1`, [deckId]);
    if (!deck) return null;
    // Ook kaarten die net verwijderd zijn: die horen bij wat er gemeld is.
    const { rows: cards } = await pool.query(
      `SELECT id, question, answer, media, created_at, updated_at, deleted_at
         FROM cards WHERE deck_id = $1 ORDER BY created_at, id`, [deckId]);
    const contentHash = sha256(JSON.stringify({ kind, deck, cards }));
    const { rowCount: same } = await pool.query(
      `SELECT 1 FROM evidence_cases
        WHERE deck_id = $1 AND kind = $2 AND content_hash = $3 AND with_media = $4
          AND erased_at IS NULL AND decided_at IS NULL`,
      [deckId, kind, contentHash, config.withMedia]);
    if (same) return null;

    const { rows: flags } = await pool.query(
      `SELECT id, card_id, reporter_id, reason, note, status, created_at
         FROM content_flags WHERE deck_id = $1 AND reason IN ('illegal', 'inappropriate')
        ORDER BY created_at`, [deckId]);
    const names = mediaNames(cards);
    const { rows: uploads } = await pool.query(
      `SELECT media_id, ext, user_id, bytes, created_at FROM media_uploads
        WHERE media_id = ANY($1::text[])`, [names.map((n) => n.split(".")[0])]);

    const files = { "deck.json": Buffer.from(JSON.stringify({ deck, cards, flags, uploads }, null, 2)) };
    const missing = [];
    if (config.withMedia) {
      for (const name of names) {
        try {
          files[name] = await fs.readFile(path.join(MEDIA_DIR, name));
        } catch {
          missing.push(name);
        }
      }
    }
    const caseId = crypto.randomUUID();
    const manifest = {
      case: caseId, kind, deck_id: deckId, captured_at: new Date().toISOString(),
      with_media: config.withMedia,
      // De naam van een bestand is de sha256 van zijn inhoud.
      media: names, missing_media: missing,
      files: Object.entries(files).map(([name, b]) => ({ name, bytes: b.length, sha256: sha256(b) })),
    };
    const sealed = sealPackage(key, caseId, manifest, files);
    const fileName = `${caseId}.gfevidence`;
    await fs.mkdir(config.dir, { recursive: true, mode: 0o700 });
    const full = path.join(config.dir, fileName);
    await fs.writeFile(full, sealed, { mode: 0o600, flag: "wx" });
    try {
      await pool.query(
        `INSERT INTO evidence_cases (id, kind, deck_id, owner_id, deck_title, content_hash, with_media,
                                     file_name, file_sha256, file_bytes, key_id, host)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [caseId, kind, deckId, deck.owner_id, deck.title, contentHash, config.withMedia,
         fileName, sha256(sealed), sealed.length, keyIdOf(key), HOST]);
    } catch (err) {
      await fs.unlink(full).catch(() => {});
      throw err;
    }
    await logEvidence(pool, { caseId, deckId, actorId, event: "captured" });
    return caseId;
  } catch (err) {
    console.error("[evidence] vastleggen mislukt:", err);
    return null;
  }
}

/** Er is een oordeel: de bewaartermijn gaat lopen (csam: nooit vanzelf). */
export async function decideEvidence(db, deckId, { decision, actorId }) {
  const { rows } = await db.query(
    `UPDATE evidence_cases
        SET decision = $2, decided_at = now(),
            expires_at = CASE WHEN kind = 'csam' THEN NULL
                              ELSE now() + ($3 || ' months')::interval END
      WHERE deck_id = $1 AND decided_at IS NULL AND erased_at IS NULL
      RETURNING id`,
    [deckId, decision, String(EVIDENCE_RETENTION_MONTHS)]);
  for (const r of rows) await logEvidence(db, { caseId: r.id, deckId, actorId, event: "decided", note: decision });
}

/** Het pakket staat op een andere machine: die moet het wissen. */
export class EvidenceElsewhere extends Error {
  constructor(host) {
    super(`evidence is stored on ${host}`);
    this.host = host;
  }
}

/**
 * Wis één pakket. Eerst het bestand, dan pas de administratie: mislukt het
 * wissen, dan staat de zaak er nog en probeert de volgende ronde het opnieuw.
 */
export async function eraseEvidence(caseId, { actorId = null, note = null } = {}) {
  const { rows: [c] } = await pool.query(
    `SELECT id, deck_id, file_name, host FROM evidence_cases WHERE id = $1 AND erased_at IS NULL`, [caseId]);
  if (!c) return false;
  if (c.host !== HOST) throw new EvidenceElsewhere(c.host);
  await fs.unlink(path.join(evidenceConfig().dir, path.basename(c.file_name))).catch((err) => {
    if (err.code !== "ENOENT") throw err;
    note = [note, "bestand was al weg"].filter(Boolean).join("; ");
  });
  await pool.query(`UPDATE evidence_cases SET erased_at = now(), deck_title = NULL WHERE id = $1`, [caseId]);
  await logEvidence(pool, { caseId, deckId: c.deck_id, actorId, event: "erased", note });
  return true;
}

/** Geen overtreding: wis wat er nog geen ander besluit heeft. */
export async function dropUndecidedEvidence(deckId, { actorId = null, kind = null } = {}) {
  const { rows } = await pool.query(
    `SELECT id FROM evidence_cases e
      WHERE deck_id = $1 AND erased_at IS NULL AND NOT hold
        AND ($2::text IS NULL AND decided_at IS NULL OR kind = $2)
        AND NOT EXISTS (SELECT 1 FROM content_flags f
                         WHERE f.deck_id = e.deck_id AND f.status = 'open' AND f.reason = 'illegal')`,
    [deckId, kind]);
  for (const r of rows) {
    try {
      await eraseEvidence(r.id, { actorId, note: "geen overtreding" });
    } catch (err) {
      // Op een andere machine: die ruimt het zelf op (purgeEvidence).
      if (!(err instanceof EvidenceElsewhere)) throw err;
      await pool.query(`UPDATE evidence_cases SET expires_at = now() WHERE id = $1`, [r.id]);
    }
  }
}

/** Dagelijks: verlopen pakketten, en meldingen die zonder oordeel verdwenen. */
export async function purgeEvidence() {
  const { rows } = await pool.query(
    `SELECT id, decided_at FROM evidence_cases e
      WHERE erased_at IS NULL AND NOT hold AND host = $2
        AND (expires_at < now()
             OR (kind = 'illegal' AND decided_at IS NULL
                 AND created_at < now() - ($1 || ' days')::interval
                 AND NOT EXISTS (SELECT 1 FROM content_flags f
                                  WHERE f.deck_id = e.deck_id AND f.status = 'open' AND f.reason = 'illegal')))`,
    [String(EVIDENCE_UNDECIDED_DAYS), HOST]);
  let erased = 0;
  for (const r of rows) {
    try {
      if (await eraseEvidence(r.id, { note: r.decided_at ? "bewaartermijn voorbij" : "geen open melding meer" })) erased++;
    } catch (err) {
      console.error(`[evidence] wissen van ${r.id} mislukt:`, err);
    }
  }
  return { erased };
}
