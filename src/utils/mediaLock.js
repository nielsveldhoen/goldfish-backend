// Foto's en geluid van geblokkeerde decks ook via de directe link dicht
// (moderatieplan deel 1). /media is openbaar, want <img> kan geen
// Authorization-header meesturen; daarom krijgt wie het wel mag zien (de
// eigenaar, een moderator) een tijdelijke sleutel in de link: ?k=….
//
// Een bestand is dicht als het op een kaart in een geblokkeerd deck staat en
// in geen enkel ander levend deck. Van een verzegeld deck is het altijd dicht,
// voor iedereen. De lijst wordt kort bewaard, zodat een gewone foto geen
// query kost; blokkeren en vrijgeven in dit proces werken meteen.
import crypto from "node:crypto";
import { pool } from "../db.js";
import { mediaIds } from "./mediaIds.js";
import { mediaUsesSql } from "./cardMedia.js";

const TTL_MS = 30_000;
const KEY_HOURS = 12;

let locked = new Map(); // media-id → { sealed, owners: Set }
let loadedAt = 0;
let loading = null;
let generation = 0;

export function invalidateMediaLock() {
  loadedAt = 0;
  generation++;
}

async function load() {
  const started = generation;
  const { rows } = await pool.query(
    `SELECT c.media, d.user_id, d.sealed_at IS NOT NULL AS sealed
       FROM decks d JOIN cards c ON c.deck_id = d.id
      WHERE (d.blocked_at IS NOT NULL OR d.sealed_at IS NOT NULL)
        AND c.media IS NOT NULL`);
  const next = new Map();
  for (const r of rows) {
    for (const id of mediaIds(r.media)) {
      const entry = next.get(id) ?? { sealed: false, owners: new Set() };
      entry.sealed ||= r.sealed;
      if (r.user_id) entry.owners.add(r.user_id);
      next.set(id, entry);
    }
  }
  const open = [...next].filter(([, e]) => !e.sealed).map(([id]) => id);
  if (open.length) {
    const { rows: elsewhere } = await pool.query(
      `SELECT m.id FROM unnest($1::text[]) AS m(id)
        WHERE EXISTS (SELECT 1 FROM cards c
                        JOIN decks d ON d.id = c.deck_id AND d.deleted_at IS NULL
                         AND d.blocked_at IS NULL AND d.sealed_at IS NULL
                       WHERE c.deleted_at IS NULL AND c.media IS NOT NULL
                         AND ${mediaUsesSql("c", "m.id")})`, [open]);
    for (const r of elsewhere) next.delete(r.id);
  }
  locked = next;
  // Is er tijdens het laden iets geblokkeerd, dan klopt deze lijst al niet meer.
  loadedAt = started === generation ? Date.now() : 0;
}

async function lockFor(id) {
  for (let i = 0; i < 2 && Date.now() - loadedAt > TTL_MS; i++) {
    loading ??= load().finally(() => { loading = null; });
    await loading;
  }
  return locked.get(id);
}

const sign = (payload) =>
  crypto.createHmac("sha256", process.env.JWT_SECRET).update(`media:${payload}`).digest("base64url");

export function mediaKeyFor(userId, now = Date.now()) {
  const expires = now + KEY_HOURS * 3_600_000;
  const payload = `${userId}.${expires}`;
  return { key: `${payload}.${sign(payload)}`, expires_at: new Date(expires).toISOString() };
}

export function userOfMediaKey(key, now = Date.now()) {
  if (typeof key !== "string" || key.length > 200) return null;
  const [userId, expires, mac] = key.split(".");
  if (!mac) return null;
  const want = Buffer.from(sign(`${userId}.${expires}`));
  const got = Buffer.from(mac);
  if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) return null;
  return Number(expires) > now ? userId : null;
}

/** 'open', 'private' (met geldige sleutel: niet bewaren) of 'denied'. */
export async function mediaAccess(id, key, isModerator) {
  const entry = await lockFor(id);
  if (!entry) return "open";
  if (entry.sealed) return "denied";
  const userId = userOfMediaKey(key);
  if (!userId) return "denied";
  return entry.owners.has(userId) || (await isModerator(userId)) ? "private" : "denied";
}
