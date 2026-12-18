// Gedeeld gereedschap voor de deckgenerators (WIKIDATA_DECKS_PLAN.md, Deel B):
// HTTP met cache, Wikidata/Commons/iNaturalist, mediabestanden maken en
// stabiele ids.
//
// Netiquette: eigen User-Agent (verplicht volgens het Wikimedia-beleid),
// alles na elkaar, antwoorden gecachet in .cache/ zodat een tweede run
// (bijna) niets opnieuw ophaalt.
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const run = promisify(execFile);
export const HERE = path.dirname(fileURLToPath(import.meta.url));
export const CACHE_DIR = path.join(HERE, ".cache");
export const OUT_DIR = path.join(HERE, "out");
export const MEDIA_DIR = process.env.MEDIA_DIR || path.join(HERE, "../../media");
const UA = "GoldfishDeckGenerator/0.1 (https://goldfishstudy.app; deck generator)";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha = (s) => createHash("sha256").update(s).digest("hex");

// ── HTTP met cache ───────────────────────────────────────────────────────────

let lastHost = {};
async function politeFetch(url, opts = {}, minGapMs = 1000) {
  const host = new URL(url).host;
  const wait = (lastHost[host] ?? 0) + minGapMs - Date.now();
  if (wait > 0) await sleep(wait);
  for (let attempt = 0; ; attempt++) {
    lastHost[host] = Date.now();
    let res;
    try {
      res = await fetch(url, { ...opts, headers: { "User-Agent": UA, ...(opts.headers ?? {}) } });
    } catch (e) {
      // Netwerkstoring (time-out, geen route): even wachten en opnieuw.
      if (attempt >= 4) throw e;
      console.warn(`  netwerkfout op ${host} (${e.cause?.code ?? e.message}), opnieuw over ${10 * 2 ** attempt}s`);
      await sleep(10_000 * 2 ** attempt);
      continue;
    }
    if (res.ok) return res;
    if ((res.status === 429 || res.status >= 500) && attempt < 4) {
      const ra = Number(res.headers.get("retry-after")) || 5 * 2 ** attempt;
      console.warn(`  ${res.status} op ${host}, opnieuw over ${ra}s`);
      await sleep(ra * 1000);
      continue;
    }
    throw new Error(`${res.status} ${res.statusText} — ${url.slice(0, 200)}`);
  }
}

/** JSON ophalen; het antwoord blijft in .cache/ (sleutel = url + body). */
export async function getJson(url, { body, gap = 1000 } = {}) {
  const file = path.join(CACHE_DIR, "json", sha(url + (body ?? "")) + ".json");
  try { return JSON.parse(await fs.readFile(file, "utf8")); } catch {}
  const res = await politeFetch(url, body
    ? { method: "POST", body, headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/sparql-results+json" } }
    : { headers: { Accept: "application/json" } }, gap);
  const json = await res.json();
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(json));
  return json;
}

/** Een bestand downloaden naar .cache/files/; geeft het pad. */
export async function getFile(url) {
  const ext = path.extname(new URL(url).pathname).toLowerCase() || ".bin";
  const file = path.join(CACHE_DIR, "files", sha(url) + ext);
  try { await fs.access(file); return file; } catch {}
  const res = await politeFetch(url, {}, 1000);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file + ".part", Buffer.from(await res.arrayBuffer()));
  await fs.rename(file + ".part", file);
  return file;
}

// ── Bronnen ──────────────────────────────────────────────────────────────────

export async function sparql(query) {
  const json = await getJson("https://query.wikidata.org/sparql",
    { body: new URLSearchParams({ query, format: "json" }).toString(), gap: 2000 });
  return json.results.bindings.map((b) =>
    Object.fromEntries(Object.entries(b).map(([k, v]) => [k, v.value])));
}

/** Commons-bestandsnaam ("Foo bar.jpg") uit een Special:FilePath-URL van Wikidata. */
export const commonsName = (url) =>
  decodeURIComponent(url.split("/Special:FilePath/")[1] ?? url.split("/").pop()).replace(/_/g, " ");

const stripHtml = (s) => (s ?? "").replace(/<[^>]*>/g, "").replace(/&amp;/g, "&").replace(/&quot;/g, '"')
  .replace(/&#0?39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, " ")
  .replace(/\s+/g, " ").trim();

function shortCredit(html) {
  let s = stripHtml(html);
  if (/british library/i.test(s)) return "British Library";
  if (s.length > 160) s = s.slice(0, 157).replace(/\s+\S*$/, "") + "…";
  return s;
}

/** Licenties die we toelaten: publiek domein, CC0, CC BY, CC BY-SA (geen NC/ND, geen GFDL-only). */
export function licenseOk(short) {
  const s = (short ?? "").trim();
  return /^(public domain|pd\b|cc0|cc[ -]by(-sa)?[ -][0-9.]+( [a-z-]+)?$|cc[ -]by(-sa)?$|attribution$)/i.test(s);
}

/**
 * Metadata van Commons-bestanden, in groepjes van 50: licentie, auteur, URL's.
 * `width` vraagt meteen een verkleinde versie (thumburl) van afbeeldingen.
 */
export async function commonsInfo(names, { width } = {}) {
  const out = new Map();
  for (let i = 0; i < names.length; i += 50) {
    const batch = names.slice(i, i + 50);
    const params = new URLSearchParams({
      action: "query", format: "json", formatversion: "2", maxlag: "5",
      prop: "imageinfo", iiprop: "url|size|mime|extmetadata",
      iiextmetadatafilter: "LicenseShortName|Artist|Credit|Attribution|AttributionRequired|UsageTerms",
      titles: batch.map((n) => "File:" + n).join("|"),
    });
    if (width) params.set("iiurlwidth", String(width));
    const json = await getJson("https://commons.wikimedia.org/w/api.php?" + params);
    const norm = new Map((json.query?.normalized ?? []).map((x) => [x.to, x.from]));
    for (const p of json.query?.pages ?? []) {
      const ii = p.imageinfo?.[0];
      if (!ii) continue;
      const md = ii.extmetadata ?? {};
      const name = (norm.get(p.title) ?? p.title).replace(/^File:/, "");
      out.set(name, {
        name,
        url: ii.url,
        thumb: ii.thumburl ?? ii.url,
        mime: ii.mime,
        duration: ii.duration,
        license: stripHtml(md.LicenseShortName?.value),
        // Zonder machineleesbare maker (bijv. de British Library-opnamen)
        // staat de vermelding in Attribution of Credit.
        author: shortCredit(md.Artist?.value) || shortCredit(md.Attribution?.value)
          || shortCredit(md.Credit?.value) || null,
        source: ii.descriptionurl ?? `https://commons.wikimedia.org/wiki/File:${encodeURIComponent(name.replace(/ /g, "_"))}`,
      });
    }
  }
  return out;
}

// ── Media maken ──────────────────────────────────────────────────────────────

async function store(tmp, ext) {
  const buf = await fs.readFile(tmp);
  const id = sha(buf);
  const dir = path.join(MEDIA_DIR);
  await fs.mkdir(dir, { recursive: true });
  const dest = path.join(dir, `${id}.${ext}`);
  await fs.rename(tmp, dest).catch(async () => { await fs.copyFile(tmp, dest); await fs.unlink(tmp); });
  await fs.chmod(dest, 0o644);
  return { id, bytes: buf.length };
}

async function probe(file) {
  const { stdout } = await run("ffprobe", ["-v", "error", "-print_format", "json", "-show_streams", "-show_format", file]);
  return JSON.parse(stdout);
}

// Per bronbestand onthouden wat er al gemaakt is (anders telkens opnieuw ffmpeg).
const madeFile = () => path.join(CACHE_DIR, "made.json");
let made;
async function madeCache() {
  if (!made) { try { made = JSON.parse(await fs.readFile(madeFile(), "utf8")); } catch { made = {}; } }
  return made;
}
async function remember(key, val) {
  (await madeCache())[key] = val;
  await fs.writeFile(madeFile(), JSON.stringify(made));
  return val;
}
async function stillThere(m) {
  try { await fs.access(path.join(MEDIA_DIR, `${m.id}.${m.ext}`)); return true; } catch { return false; }
}

/** Afbeelding → WebP, max. 800 px breed. */
export async function makeImage(info) {
  const key = "img:v1:" + info.thumb;
  const c = (await madeCache())[key];
  if (c && await stillThere(c)) return c;
  const src = await getFile(info.thumb);
  const tmp = path.join(CACHE_DIR, `tmp-${process.pid}.webp`);
  await run("ffmpeg", ["-y", "-v", "error", "-i", src, "-frames:v", "1",
    "-vf", "scale='min(800,iw)':-2", "-c:v", "libwebp", "-quality", "80", tmp]);
  const p = await probe(tmp);
  const v = p.streams.find((s) => s.codec_type === "video");
  const { id, bytes } = await store(tmp, "webp");
  return remember(key, { id, ext: "webp", kind: "image", w: v.width, h: v.height, bytes });
}

/**
 * Piepkleine voorvertoning (1–3 KB WebP) van een gemaakte foto: de grootste
 * langste zijde (200 → 64 px) die onder PREVIEW_MAX bytes blijft. Om iets te
 * tonen terwijl de echte foto nog laadt, of in lijsten.
 */
export const PREVIEW_MAX = 3000;
export async function makePreview(img) {
  const key = `prev:v1:${PREVIEW_MAX}:` + img.id;
  const c = (await madeCache())[key];
  if (c && await stillThere(c)) return c;
  const src = path.join(MEDIA_DIR, `${img.id}.${img.ext}`);
  const tmp = path.join(CACHE_DIR, `tmp-${process.pid}-prev.webp`);
  let size = 0;
  for (size of [200, 176, 160, 144, 128, 112, 96, 80, 64]) {
    await run("ffmpeg", ["-y", "-v", "error", "-i", src, "-frames:v", "1",
      "-vf", `scale=${size}:${size}:force_original_aspect_ratio=decrease`,
      "-c:v", "libwebp", "-quality", "50", "-compression_level", "6", tmp]);
    if ((await fs.stat(tmp)).size <= PREVIEW_MAX) break;
  }
  const v = (await probe(tmp)).streams.find((s) => s.codec_type === "video");
  const { id, bytes } = await store(tmp, "webp");
  return remember(key, { id, ext: "webp", w: v.width, h: v.height, bytes });
}

/**
 * Geluid → AAC in .m4a (speelt overal, ook op iOS): mono, 64 kbps, stilte aan
 * het begin eraf, hooguit 20 s met fade-out, luidheid gelijkgetrokken.
 */
export async function makeAudio(info, maxSec = 20) {
  const key = `snd:v1:${maxSec}:` + info.url;
  const c = (await madeCache())[key];
  if (c && await stillThere(c)) return c;
  const src = await getFile(info.url);
  const tmp = path.join(CACHE_DIR, `tmp-${process.pid}.m4a`);
  const fade = Math.max(0, maxSec - 1.5);
  await run("ffmpeg", ["-y", "-v", "error", "-i", src, "-vn",
    "-af", `silenceremove=start_periods=1:start_threshold=-45dB,atrim=0:${maxSec},afade=t=out:st=${fade}:d=1.5,loudnorm=I=-18:TP=-1.5,aresample=44100`,
    "-ac", "1", "-c:a", "aac", "-b:a", "64k", "-movflags", "+faststart", tmp]);
  const p = await probe(tmp);
  const dur = Math.round(Number(p.format.duration) * 1000);
  if (!(dur > 500)) { await fs.unlink(tmp); throw new Error("geluid te kort na bewerking"); }
  const { id, bytes } = await store(tmp, "m4a");
  return remember(key, { id, ext: "m4a", kind: "audio", ms: dur, bytes });
}

// ── Ids en sleutels ──────────────────────────────────────────────────────────

/** UUID v5 (sha1) in een vaste namespace: dezelfde sleutel geeft altijd hetzelfde id. */
const NS = "6f1c3a52-9d0e-4c8b-a7f4-2e5b8d9c1a07";
export function stableId(key) {
  const ns = Buffer.from(NS.replace(/-/g, ""), "hex");
  const h = createHash("sha1").update(ns).update(key).digest();
  h[6] = (h[6] & 0x0f) | 0x50;
  h[8] = (h[8] & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString("hex");
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

/** Fractionele sorteersleutel voor positie i (cards.sort_key, migratie 045). */
export const sortKey = (i) => String(i + 1).padStart(5, "0") + "V";

export const capFirst = (s) => s ? s[0].toLocaleUpperCase() + s.slice(1) : s;
