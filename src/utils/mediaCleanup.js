// Eigen foto's en geluid horen bij hun kaart (besluit Niels 2026-12-11): gaat
// de kaart weg (of het deck, of haal je de foto van de kaart), dan gaat het
// bestand meteen weg — van deze schijf en, lokaal op de productie-DB
// (dev.sh), ook van de server.
//
// Alleen bestanden die een gebruiker geüpload heeft (een rij in
// media_uploads); de vogelbestanden blijven dus altijd staan. En alleen als
// geen enkele levende kaart het bestand nog gebruikt: dezelfde foto kan op
// meer kaarten staan, en een vrijgegeven gedeeld deck (de eigenaar is weg,
// de volgers houden het) houdt zijn kaarten en dus zijn foto's.
//
// Wat langs een andere weg verdwijnt (AI splitst/voegt samen, topo, een
// verwijderd account, een upload die nooit op een kaart kwam) ruimt
// sweepUnusedMedia op, dagelijks vanuit purgeTombstones.
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { pool } from "../db.js";
import { MEDIA_DIR } from "../config/media.js";
import { mediaPushEnabled } from "./mediaPush.js";
import { mediaUsesSql } from "./cardMedia.js";

const ID_RE = /^[0-9a-f]{64}$/;
const NAME_RE = /^[0-9a-f]{64}\.(webp|jpg|m4a)$/;

/** De bestand-ids in een cards.media-object (ook de voorvertoningen). */
export function mediaIds(media) {
  if (!media || typeof media !== "object") return [];
  const ids = [];
  for (const side of ["question", "answer"]) {
    for (const item of Array.isArray(media[side]) ? media[side] : []) {
      if (typeof item?.id === "string" && ID_RE.test(item.id)) ids.push(item.id);
      const p = item?.preview?.id;
      if (typeof p === "string" && ID_RE.test(p)) ids.push(p);
    }
  }
  return ids;
}

// Een levende kaart (niet verwijderd, in een niet-verwijderd deck) die het
// bestand nog gebruikt.
const IN_USE_SQL = `EXISTS (
  SELECT 1 FROM cards c
  JOIN decks d ON d.id = c.deck_id AND d.deleted_at IS NULL
  WHERE c.deleted_at IS NULL AND c.media IS NOT NULL
    AND ${mediaUsesSql("c", "u.media_id")})`;

function removeRemote(names) {
  if (!mediaPushEnabled() || names.length === 0) return Promise.resolve();
  const target = process.env.MEDIA_PUSH_TARGET;
  const colon = target.indexOf(":");
  if (colon < 0) return Promise.resolve();
  const host = target.slice(0, colon);
  const dir = target.slice(colon + 1).replace(/\/+$/, "");
  const files = names.filter((n) => NAME_RE.test(n)).map((n) => `'${dir}/${n}'`);
  if (files.length === 0) return Promise.resolve();
  return new Promise((resolve) => {
    execFile("ssh", ["-i", process.env.MEDIA_PUSH_KEY, "-o", "BatchMode=yes",
      "-o", "ConnectTimeout=10", host, `rm -f -- ${files.join(" ")}`],
    { timeout: 30_000 }, (err, _o, stderr) => {
      if (err) console.error("[media] van de server halen mislukt:", stderr?.trim() || err.message);
      resolve();
    });
  });
}

async function removeFiles(rows) {
  const names = rows.map((r) => `${r.media_id}.${r.ext}`);
  for (const name of names) {
    if (!NAME_RE.test(name)) continue;
    await fs.unlink(path.join(MEDIA_DIR, name)).catch(() => {});
  }
  await removeRemote(names);
  return names.length;
}

/**
 * Na een verwijdering (ná COMMIT): ruimt de bestanden van [ids] op die geen
 * levende kaart meer gebruikt. Een upload van iemand anders van het laatste
 * etmaal (die hem misschien net op een kaart wil zetten) blijft staan.
 * Fouten worden gelogd, nooit gegooid: de verwijdering zelf is al gelukt.
 */
export async function releaseMedia(ids, actorId) {
  const unique = [...new Set(ids.filter((id) => ID_RE.test(id)))];
  if (unique.length === 0) return 0;
  try {
    const { rows } = await pool.query(
      `DELETE FROM media_uploads u2
       WHERE u2.media_id IN (
         SELECT u.media_id FROM media_uploads u
         WHERE u.media_id = ANY($1::text[])
         GROUP BY u.media_id
         HAVING NOT bool_or(u.created_at > NOW() - INTERVAL '1 day'
                            AND u.user_id IS DISTINCT FROM $2::uuid)
       )
       AND NOT EXISTS (SELECT 1 FROM (SELECT u2.media_id) AS u WHERE ${IN_USE_SQL})
       RETURNING u2.media_id, u2.ext`,
      [unique, actorId ?? null]
    );
    const files = [...new Map(rows.map((r) => [r.media_id, r])).values()];
    return await removeFiles(files);
  } catch (err) {
    console.error("[media] opruimen mislukt:", err);
    return 0;
  }
}

/**
 * Dagelijks (purgeTombstones): elke upload die geen levende kaart meer
 * gebruikt en waarvan de laatste upload ouder is dan een etmaal.
 */
export async function sweepUnusedMedia(client = pool) {
  const { rows } = await client.query(
    `DELETE FROM media_uploads u2
     WHERE u2.media_id IN (
       SELECT u.media_id FROM media_uploads u
       GROUP BY u.media_id
       HAVING max(u.created_at) < NOW() - INTERVAL '1 day'
     )
     AND NOT EXISTS (SELECT 1 FROM (SELECT u2.media_id) AS u WHERE ${IN_USE_SQL})
     RETURNING u2.media_id, u2.ext`
  );
  const files = [...new Map(rows.map((r) => [r.media_id, r])).values()];
  return removeFiles(files);
}
