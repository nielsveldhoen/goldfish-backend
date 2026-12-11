// cards.media (migratie 053) vanuit de app zetten: PUT /cards/:id { media }.
//
//   { "question": [ <item>, … ], "answer": [ <item>, … ] }
//
// De client noemt per item alleen het bestand ({ id, ext }), voor geluid
// eventueel autoplay en voor een foto eventueel zijn voorvertoning
// (preview: { id, ext }, een eigen upload van hooguit PREVIEW_MAX_BYTES). Al de rest (soort, afmetingen, naamsvermelding) komt
// van de server: van het item dat al op de kaart stond, of van de eigen
// upload van de schrijver (media_uploads). Een bestand dat geen van beide is,
// wordt geweigerd — zo hangt niemand andermans hash aan zijn kaart.
import { MEDIA_LIMITS, MAX_MEDIA_PER_SIDE, PREVIEW_MAX_BYTES } from "../config/media.js";
import { ENTITLEMENTS } from "../config/products.js";
import { canEditDeckSql } from "./deckAccess.js";

const ID_RE = /^[0-9a-f]{64}$/;
const EXTS = new Set(["jpg", "webp", "m4a"]);
const SIDES = ["question", "answer"];

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** Foutmelding of null. undefined = niet meegestuurd; null = media weg. */
export function invalidMediaInput(media) {
  if (media === undefined || media === null) return null;
  if (!isPlainObject(media)) return "media must be an object";
  for (const key of Object.keys(media)) {
    if (!SIDES.includes(key)) return `media.${key} is not allowed`;
  }
  for (const side of SIDES) {
    const items = media[side];
    if (items === undefined) continue;
    if (!Array.isArray(items)) return `media.${side} must be an array`;
    if (items.length > MAX_MEDIA_PER_SIDE) return `media.${side} has too many items`;
    for (const item of items) {
      if (!isPlainObject(item)) return `media.${side} items must be objects`;
      if (typeof item.id !== "string" || !ID_RE.test(item.id)) return `media.${side} item id is invalid`;
      if (!EXTS.has(item.ext)) return `media.${side} item ext is invalid`;
      if (item.autoplay !== undefined && typeof item.autoplay !== "boolean") {
        return `media.${side} item autoplay must be a boolean`;
      }
      if (item.preview !== undefined && item.preview !== null) {
        const p = item.preview;
        if (!isPlainObject(p) || typeof p.id !== "string" || !ID_RE.test(p.id)
            || (p.ext !== "webp" && p.ext !== "jpg")) {
          return `media.${side} item preview is invalid`;
        }
      }
    }
  }
  return null;
}

/**
 * De op te slaan media (of null), opgebouwd uit wat er al op de kaart stond en
 * de uploads van [userId]. { media } of { error }.
 */
export async function resolveMedia(client, userId, current, input) {
  if (input === null) return { media: null };
  const known = new Map();
  const knownPreviews = new Map();
  for (const side of SIDES) {
    for (const item of current?.[side] ?? []) {
      known.set(`${item.id}.${item.ext}`, item);
      if (item.preview) knownPreviews.set(`${item.preview.id}.${item.preview.ext}`, item.preview);
    }
  }
  const wanted = SIDES.flatMap((s) => input[s] ?? []);
  const newIds = [...new Set([
    ...wanted.filter((i) => !known.has(`${i.id}.${i.ext}`)).map((i) => i.id),
    ...wanted.map((i) => i.preview).filter((p) => p && !knownPreviews.has(`${p.id}.${p.ext}`))
      .map((p) => p.id),
  ])];
  const uploads = new Map();
  if (newIds.length) {
    const { rows } = await client.query(
      `SELECT media_id, ext, kind, bytes, w, h FROM media_uploads
       WHERE user_id = $1 AND media_id = ANY($2::text[])`,
      [userId, newIds]
    );
    for (const r of rows) uploads.set(`${r.media_id}.${r.ext}`, r);
  }

  const out = {};
  for (const side of SIDES) {
    out[side] = [];
    for (const item of input[side] ?? []) {
      const key = `${item.id}.${item.ext}`;
      let base = known.get(key);
      if (!base) {
        const up = uploads.get(key);
        if (!up) return { error: "unknown_media" };
        base = { id: up.media_id, ext: up.ext, kind: up.kind };
        if (up.kind === "image" && up.w && up.h) Object.assign(base, { w: up.w, h: up.h });
      }
      const next = { ...base };
      // Voorvertoning: niet meegestuurd = houden wat er stond (oudere app);
      // null = weg; anders die van de kaart of een eigen kleine upload.
      if (next.kind === "image" && item.preview !== undefined) {
        delete next.preview;
        if (item.preview) {
          const pkey = `${item.preview.id}.${item.preview.ext}`;
          let p = knownPreviews.get(pkey);
          if (!p) {
            const up = uploads.get(pkey);
            if (!up || up.kind !== "image") return { error: "unknown_media" };
            if (up.bytes > PREVIEW_MAX_BYTES) return { error: "preview_too_large" };
            p = { id: up.media_id, ext: up.ext };
            if (up.w && up.h) Object.assign(p, { w: up.w, h: up.h });
          }
          next.preview = p;
        }
      } else if (next.kind !== "image") {
        delete next.preview;
      }
      if (next.kind === "audio") {
        if (item.autoplay === true) next.autoplay = true;
        else delete next.autoplay;
      }
      out[side].push(next);
    }
  }
  if (!out.question.length && !out.answer.length) return { media: null };
  return { media: out };
}

/** De limieten die voor deze gebruiker gelden. */
export function mediaLimitsFor(entitlements) {
  return entitlements.has(ENTITLEMENTS.MEDIA_LARGE) ? MEDIA_LIMITS.large : MEDIA_LIMITS.free;
}

/**
 * SQL: kaart [c] gebruikt bestand [idExpr], als foto/geluid of als
 * voorvertoning van een foto.
 */
export function mediaUsesSql(c, idExpr) {
  const item = `jsonb_build_array(jsonb_build_object('id', ${idExpr}))`;
  const prev = `jsonb_build_array(jsonb_build_object('preview', jsonb_build_object('id', ${idExpr})))`;
  return `(${c}.media->'question' @> ${item} OR ${c}.media->'answer' @> ${item}
    OR ${c}.media->'question' @> ${prev} OR ${c}.media->'answer' @> ${prev})`;
}

// Wat telt voor de opslaglimiet: eigen uploads die nog op een kaart staan in
// een deck dat niet verwijderd is en waar de uploader (nog) bij kan schrijven
// — zijn eigen deck, of een gedeeld deck met schrijfrecht — plus uploads van
// het laatste etmaal (net geüpload, nog niet bewaard op een kaart). Een
// verwijderd deck telt dus meteen niet meer mee, ook niet als het voor de
// volgers blijft bestaan (vrijgegeven, eigenaarloos).
export async function mediaUsage(client, userId) {
  const { rows } = await client.query(
    `SELECT COALESCE(SUM(u.bytes), 0)::bigint AS used
     FROM media_uploads u
     WHERE u.user_id = $1
       AND (u.created_at > NOW() - INTERVAL '1 day'
            OR EXISTS (
              SELECT 1 FROM cards c
              JOIN decks d ON d.id = c.deck_id AND d.deleted_at IS NULL
              WHERE c.deleted_at IS NULL AND c.media IS NOT NULL
                AND ${canEditDeckSql("d", "$1")}
                AND ${mediaUsesSql("c", "u.media_id")}))`,
    [userId]
  );
  return Number(rows[0].used);
}
