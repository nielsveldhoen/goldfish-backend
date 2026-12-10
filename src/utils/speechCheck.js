// Taalcheck van de docentstem (PRO_FEATURES_PLAN.md Feature 1b, migratie 050).
//
// Of een stem een taal verstaanbaar uitspreekt, zie je niet aan de
// stemmenlijst: Ava "kent" sr-RS, maar las Latijns Servisch als onzin
// (2026-12-07). Daarom meten we het: de stem spreekt een testzin uit
// (config/speechSamples.js), de herkenner van die taal schrijft hem terug,
// en we vergelijken. Per stem × taal × schrift proberen we de mogelijke
// manieren (locale + eventuele omzetting) en bewaren we elke uitslag; de
// beste geslaagde is wat de server voortaan gebruikt, voor iedereen.
//
// Kosten: per poging één korte zin voorlezen en ±3 s herkennen. Geboekt in
// speech_usage als systeemverbruik (user_id leeg, source 'probe').
import { pool } from "../db.js";
import {
  CYRILLIC, applyTransform, billableChars, checkKey, primaryOf, recognize, singleSsml, synthesize, SpeechError,
} from "./azureSpeech.js";
import { sampleFor } from "../config/speechSamples.js";
import { reserveSpeech, settleSpeech, failSpeech } from "./speechUsage.js";
import { ttsCostUsd, sttCostUsd } from "../config/speechPricing.js";

export const PASS_SCORE = 0.8;
export const CHECK_MAX_AGE_DAYS = 90;

// ── Vergelijken ────────────────────────────────────────────────────────────

// Cyrillisch → Latijns, alleen om te vergelijken (Servisch/Russisch e.a.).
const CYR_TO_LAT = {
  а: "a", б: "b", в: "v", г: "g", д: "d", ђ: "dj", е: "e", ё: "e", ж: "z", з: "z", и: "i", й: "j",
  ј: "j", к: "k", л: "l", љ: "lj", м: "m", н: "n", њ: "nj", о: "o", п: "p", р: "r", с: "s", т: "t",
  ћ: "c", у: "u", ф: "f", х: "h", ц: "c", ч: "c", џ: "dz", ш: "s", щ: "sc", ъ: "", ы: "y", ь: "",
  э: "e", ю: "ju", я: "ja", і: "i", ї: "ji", є: "je", ґ: "g", ў: "u", ќ: "k", ѓ: "g", ѕ: "dz",
  ә: "a", ғ: "g", қ: "k", ң: "n", ө: "o", ұ: "u", ү: "u", һ: "h",
};

const NO_SPACES = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Khmer}\p{Script=Lao}\p{Script=Myanmar}]/u;

/** Tekst → vergelijkbare stukjes: kleine letters, zonder accenten,
 * leestekens en schriftverschil. Talen zonder spaties (Japans, Chinees,
 * Thai, Khmer): per teken. */
export function compareUnits(text) {
  let t = text.toLowerCase();
  if (CYRILLIC.test(t)) t = [...t].map((c) => CYR_TO_LAT[c] ?? c).join("");
  t = t.normalize("NFKD").replace(/\p{M}/gu, "").replace(/đ/g, "dj");
  t = t.replace(/[\p{P}\p{S}]/gu, " ").replace(/\s+/g, " ").trim();
  if (NO_SPACES.test(t)) return [...t.replace(/ /g, "")];
  return t.split(" ").filter(Boolean);
}

function levenshtein(a, b) {
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j];
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = tmp;
    }
  }
  return prev[b.length];
}

/** 0..1: hoe goed `heard` overeenkomt met `expected`. */
export function similarity(expected, heard) {
  const a = compareUnits(expected);
  const b = compareUnits(heard || "");
  if (a.length === 0) return 0;
  return Math.max(0, Math.min(1, 1 - levenshtein(a, b) / a.length));
}

// ── Welke manieren proberen ────────────────────────────────────────────────

// Taalcode voor de herkenner: Servisch altijd sr-RS (die bestaat, en hij
// schrijft Cyrillisch terug; vergelijken is schriftloos).
const STT_OVERRIDE = { sr: "sr-RS" };
const PREFERRED_REGION = {
  nl: "nl-NL", en: "en-US", de: "de-DE", fr: "fr-FR", es: "es-ES", it: "it-IT", pt: "pt-PT",
  hr: "hr-HR", bs: "bs-BA", zh: "zh-CN", ar: "ar-SA", sw: "sw-KE", ms: "ms-MY", bn: "bn-IN",
};

/** Locale voor de herkenner van een taal, of null als niemand hem kent. */
export function sttLocaleFor(lang, allVoices) {
  const p = primaryOf(lang);
  if (STT_OVERRIDE[p]) return STT_OVERRIDE[p];
  if (PREFERRED_REGION[p]) return PREFERRED_REGION[p];
  return allVoices.map((v) => v.locale).find((l) => primaryOf(l) === p) ?? null;
}

/** De manieren om `lang` (in `script`) met deze stem te laten spreken, in
 * volgorde van voorkeur: [{ locale, transform }]. */
export function candidatesFor(voiceLocales, lang, script) {
  const p = primaryOf(lang);
  const knows = (l) => voiceLocales.includes(l);
  if (p === "sr" && script === "latn") {
    return [
      { locale: "sr-Latn-RS", transform: "" },
      { locale: "sr-RS", transform: "sr_cyrillic" },
      { locale: "hr-HR", transform: "" },
      { locale: "bs-BA", transform: "" },
    ].filter((c) => knows(c.locale));
  }
  const own = voiceLocales.filter((l) => primaryOf(l) === p);
  own.sort((a, b) => (b === PREFERRED_REGION[p]) - (a === PREFERRED_REGION[p]));
  return own.slice(0, 3).map((locale) => ({ locale, transform: "" }));
}

// ── Opslag ─────────────────────────────────────────────────────────────────

/** Map checkKey → { locale, transform, score } van geslaagde, verse checks. */
export async function checkedFor(voice) {
  const { rows } = await pool.query(
    `SELECT DISTINCT ON (lang, script) lang, script, locale, transform, score
     FROM speech_voice_checks
     WHERE voice = $1 AND ok AND checked_at > now() - make_interval(days => $2)
     -- Bij gelijke score: de eigen taal (sr-RS voor Servisch) vóór een
     -- buurtaal (bs-BA, hr-HR); die kozen we eerst per ongeluk (2026-12-07).
     ORDER BY lang, script, score DESC, (split_part(locale, '-', 1) = lang) DESC, checked_at DESC`,
    [voice, CHECK_MAX_AGE_DAYS]
  );
  return new Map(rows.map((r) => [`${r.lang}|${r.script}`, { locale: r.locale, transform: r.transform, score: r.score }]));
}

/** Of er voor deze sleutel al (vers) gecontroleerd is, geslaagd of niet. */
export async function checkedRecently(voice, lang, script) {
  const { rows } = await pool.query(
    `SELECT 1 FROM speech_voice_checks
     WHERE voice = $1 AND lang = $2 AND script = $3 AND checked_at > now() - make_interval(days => $4)
     LIMIT 1`,
    [voice, lang, script, CHECK_MAX_AGE_DAYS]
  );
  return rows.length > 0;
}

export async function listChecks(voice) {
  const { rows } = await pool.query(
    `SELECT lang, script, locale, transform, stt_locale, sample, heard, score, ok, error, checked_at
     FROM speech_voice_checks WHERE voice = $1 ORDER BY lang, script, score DESC`,
    [voice]
  );
  return rows;
}

async function store(voice, lang, script, cand, r) {
  await pool.query(
    `INSERT INTO speech_voice_checks (voice, lang, script, locale, transform, stt_locale, sample, heard, score, ok, error, checked_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, now())
     ON CONFLICT (voice, lang, script, locale, transform) DO UPDATE SET
       stt_locale = EXCLUDED.stt_locale, sample = EXCLUDED.sample, heard = EXCLUDED.heard,
       score = EXCLUDED.score, ok = EXCLUDED.ok, error = EXCLUDED.error, checked_at = now()`,
    [voice, lang, script, cand.locale, cand.transform, r.sttLocale, r.sample, r.heard, r.score, r.ok, r.error]
  );
}

// ── Eén poging ─────────────────────────────────────────────────────────────

async function tryOne(voiceInfo, cand, sample, sttLocale) {
  const ssml = singleSsml(voiceInfo.name, cand.locale, applyTransform(sample, cand.transform));
  const chars = billableChars(ssml);
  const tts = await reserveSpeech(null, {
    kind: "tts", source: "probe", voice: voiceInfo.name, chars, costUsd: ttsCostUsd(chars, voiceInfo.type),
  });
  let wav;
  try {
    wav = (await synthesize(ssml, { format: "wav" })).audio;
    await settleSpeech(tts, { chars, costUsd: ttsCostUsd(chars, voiceInfo.type) });
  } catch (err) {
    await failSpeech(tts, err.code ?? "error");
    throw err;
  }
  const stt = await reserveSpeech(null, { kind: "stt", source: "probe", voice: voiceInfo.name, audioSeconds: 0 });
  try {
    const heard = await recognize(wav, sttLocale);
    await settleSpeech(stt, { audioSeconds: heard.seconds, costUsd: sttCostUsd(heard.seconds) });
    return heard.lexical || heard.display;
  } catch (err) {
    await failSpeech(stt, err.code ?? "error");
    throw err;
  }
}

// ── Een taal controleren ───────────────────────────────────────────────────

const running = new Map(); // dezelfde check niet twee keer tegelijk

/** Wacht tot alle lopende checks klaar zijn (tests, netjes afsluiten). */
export async function checksIdle() {
  while (running.size > 0) await Promise.allSettled([...running.values()]);
}

/**
 * Controleert `lang` (+ schrift) voor een stem. all = alle manieren proberen
 * (lab); anders stoppen bij de eerste die slaagt. Geeft
 * { lang, script, status, results: [{ locale, transform, heard, score, ok, error }], best }.
 * status: 'ok' | 'failed' | 'no_sample' | 'no_recognizer' | 'unsupported'.
 */
export function checkLanguage(voiceInfo, allVoices, lang, script, { all = false } = {}) {
  const key = `${voiceInfo.name}|${lang}|${script}|${all}`;
  if (running.has(key)) return running.get(key);
  const p = runCheck(voiceInfo, allVoices, lang, script, all).finally(() => running.delete(key));
  running.set(key, p);
  return p;
}

async function runCheck(voiceInfo, allVoices, lang, script, all) {
  const out = { lang, script, status: "failed", results: [], best: null };
  const sample = sampleFor(lang, script);
  if (!sample) return { ...out, status: "no_sample" };
  const sttLocale = sttLocaleFor(lang, allVoices);
  if (!sttLocale) return { ...out, status: "no_recognizer" };
  const cands = candidatesFor(voiceInfo.locales, lang, script);
  if (cands.length === 0) return { ...out, status: "unsupported" };

  for (const cand of cands) {
    const r = { sample, sttLocale, heard: null, score: 0, ok: false, error: null };
    try {
      r.heard = await tryOne(voiceInfo, cand, sample, sttLocale);
      r.score = Math.round(similarity(sample, r.heard) * 1000) / 1000;
      r.ok = r.score >= PASS_SCORE;
    } catch (err) {
      // Quotum of storing bij Azure: niet opslaan (dat zegt niets over de
      // stem) en stoppen; een herkenner die de taal weigert wel.
      if (err instanceof SpeechError && err.code !== "speech_bad_request") throw err;
      r.error = err.code ?? "error";
      if (err.code === "speech_bad_request") {
        await store(voiceInfo.name, lang, script, cand, r);
        return { ...out, status: "no_recognizer", results: [{ ...cand, ...r }] };
      }
    }
    await store(voiceInfo.name, lang, script, cand, r);
    out.results.push({ ...cand, heard: r.heard, score: r.score, ok: r.ok, error: r.error });
    if (r.ok && (!out.best || r.score > out.best.score)) out.best = { ...cand, score: r.score };
    if (r.ok && !all) break;
  }
  out.status = out.best ? "ok" : "failed";
  return out;
}

/**
 * Voor het voorlezen: zorgt dat elke taal in `keys` ([{ lang, script }]) voor
 * deze stem gecontroleerd is (één keer; ook een mislukte check wordt niet
 * elke keer herhaald) en geeft de uitkomsten als Map checkKey → keuze.
 * `ran` krijgt de checks die nu gedraaid zijn.
 */
export async function ensureChecked(voiceInfo, allVoices, keys, ran = []) {
  let checked = await checkedFor(voiceInfo.name);
  let changed = false;
  for (const { lang, script } of keys) {
    const p = primaryOf(lang);
    if (checked.has(`${p}|${script}`)) continue;
    if (await checkedRecently(voiceInfo.name, p, script)) continue;
    const r = await checkLanguage(voiceInfo, allVoices, p, script);
    ran.push(r);
    changed = true;
  }
  if (changed) checked = await checkedFor(voiceInfo.name);
  return checked;
}

/**
 * Zoals ensureChecked, maar op de achtergrond: geeft meteen de bekende
 * uitkomsten plus de sleutels waarvoor nu een check gestart is. Zo wacht
 * het voorlezen nooit op een check (die kan bij Azure traag zijn).
 */
export async function checkedNow(voiceInfo, allVoices, keys) {
  const checked = await checkedFor(voiceInfo.name);
  const started = [];
  for (const { lang, script } of keys) {
    const p = primaryOf(lang);
    if (checked.has(`${p}|${script}`)) continue;
    if (running.has(`${voiceInfo.name}|${p}|${script}|false`)) continue;
    if (await checkedRecently(voiceInfo.name, p, script)) continue;
    started.push(`${p}|${script}`);
    checkLanguage(voiceInfo, allVoices, p, script)
      .then((r) => console.log(`taalcheck ${voiceInfo.name} ${p}|${script}: ${r.status}${r.best ? ` ${r.best.locale} ${r.best.score}` : ""}`))
      .catch((err) => console.warn(`taalcheck ${voiceInfo.name} ${p}|${script} mislukt: ${err.code ?? err.message}`));
  }
  return { checked, started };
}

/** De talen (+ schrift) in een tekst met taaltags plus de basistaal. */
export function keysOf(segments, baseLang) {
  const seen = new Map();
  const add = (lang, text) => {
    const k = checkKey(lang, text);
    if (!seen.has(k)) seen.set(k, { lang: primaryOf(lang), script: k.split("|")[1] });
  };
  add(baseLang, "");
  for (const s of segments) if (s.lang) add(s.lang, s.text);
  return [...seen.values()];
}
