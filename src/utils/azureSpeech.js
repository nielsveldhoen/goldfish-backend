// Azure AI Speech: stemmenlijst en voorlezen (TTS) met taalwissels in één
// zin (PRO_FEATURES_PLAN.md, Feature 1b). Voor nu alleen gebruikt door het
// spraak-testlab; de echte routes met budget komen later.
//
// Env: AZURE_SPEECH_KEY, AZURE_SPEECH_REGION (bijv. swedencentral).
// De sleutel komt nooit in een response, log of foutmelding.
import { parseCardText } from "./cardText.js";

const OUTPUT_FORMAT = "audio-24khz-48kbitrate-mono-mp3";
const TIMEOUT_MS = 30_000;
const VOICES_TTL_MS = 24 * 60 * 60 * 1000;

export class SpeechError extends Error {
  constructor(code, message, status = 502) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export function azureConfigured() {
  return Boolean(process.env.AZURE_SPEECH_KEY && process.env.AZURE_SPEECH_REGION);
}

function config() {
  const key = process.env.AZURE_SPEECH_KEY;
  const region = process.env.AZURE_SPEECH_REGION;
  if (!key || !region) throw new SpeechError("speech_not_configured", "Azure Speech is not configured", 503);
  if (!/^[a-z0-9]+$/.test(region)) throw new SpeechError("speech_not_configured", "Invalid AZURE_SPEECH_REGION", 503);
  return {
    key,
    tts: `https://${region}.tts.speech.microsoft.com/cognitiveservices`,
    stt: `https://${region}.stt.speech.microsoft.com/speech/recognition/conversation/cognitiveservices`,
  };
}

// Eén verzoek aan Azure, inclusief het lezen van het antwoord (`read`:
// "json" | "buffer"). Elke fout wordt een SpeechError (ook een time-out
// tijdens het binnenhalen van de audio: die kwam eerst als "Server error"
// door, 2026-12-07). Duur en grootte gaan naar het log.
async function azureFetch(path, init = {}, service = "tts", read = "json") {
  const cfg = config();
  const started = Date.now();
  const label = `${service} ${path.replace(/\?.*/, "")}`;
  let res;
  try {
    res = await fetch(`${cfg[service]}${path}`, {
      ...init,
      headers: { "Ocp-Apim-Subscription-Key": cfg.key, "User-Agent": "goldfish", ...(init.headers || {}) },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    console.warn(`azure ${label}: geen antwoord na ${Date.now() - started} ms (${err.name})`);
    throw err.name === "TimeoutError"
      ? new SpeechError("speech_timeout", `Azure Speech timed out after ${TIMEOUT_MS} ms`, 504)
      : new SpeechError("speech_unreachable", `Azure Speech unreachable (${err.name})`);
  }
  if (!res.ok) {
    console.warn(`azure ${label}: HTTP ${res.status} na ${Date.now() - started} ms`);
    // 429 = F0-maandgrens of te veel verzoeken per minuut; 400 bij herkennen
    // = meestal een taal die de herkenner niet kent.
    const code = res.status === 429 ? "speech_quota"
      : res.status === 401 || res.status === 403 ? "speech_auth"
      : res.status === 400 ? "speech_bad_request" : "speech_failed";
    throw new SpeechError(code, `Azure Speech HTTP ${res.status}`, res.status === 429 ? 429 : 502);
  }
  const headersAt = Date.now() - started;
  try {
    const body = read === "buffer" ? Buffer.from(await res.arrayBuffer()) : await res.json();
    const size = read === "buffer" ? ` ${body.length} B` : "";
    console.log(`azure ${label}: ${headersAt} ms tot antwoord, ${Date.now() - started} ms totaal${size}`);
    return body;
  } catch (err) {
    console.warn(`azure ${label}: antwoord binnenhalen mislukt na ${Date.now() - started} ms (${err.name})`);
    throw err.name === "TimeoutError"
      ? new SpeechError("speech_timeout", "Azure Speech response timed out", 504)
      : new SpeechError("speech_failed", `Azure Speech response unreadable (${err.name})`);
  }
}

// ── Stemmen ────────────────────────────────────────────────────────────────

let voiceCache = null; // { at, voices }

export async function listVoices() {
  if (voiceCache && Date.now() - voiceCache.at < VOICES_TTL_MS) return voiceCache.voices;
  const raw = await azureFetch("/voices/list");
  const voices = raw.map((v) => ({
    name: v.ShortName,
    locale: v.Locale,
    gender: v.Gender,
    // Dragon- en MAI-stemmen (niet Flash) zijn HD, ook als de lijst
    // "Neural" zegt: voor de zekerheid het HD-tarief rekenen.
    type: /:Dragon|:MAI-Voice(?!.*Flash)/.test(v.ShortName) ? "NeuralHD" : v.VoiceType,
    // Talen die een Multilingual-stem ook spreekt (leeg bij gewone stemmen).
    locales: [v.Locale, ...(v.SecondaryLocaleList || [])],
    multilingual: (v.SecondaryLocaleList || []).length > 0,
  }));
  voiceCache = { at: Date.now(), voices };
  return voices;
}

// ── Taalcodes ──────────────────────────────────────────────────────────────

// Standaardregio per taal als de kaart alleen "sr" zegt.
const DEFAULT_REGION = {
  nl: "nl-NL", en: "en-US", de: "de-DE", fr: "fr-FR", es: "es-ES", it: "it-IT",
  pt: "pt-PT", hr: "hr-HR", bs: "bs-BA", sr: "sr-RS", sl: "sl-SI", pl: "pl-PL",
  cs: "cs-CZ", ru: "ru-RU", uk: "uk-UA", sv: "sv-SE", da: "da-DK", nb: "nb-NO",
  fi: "fi-FI", tr: "tr-TR", el: "el-GR", ja: "ja-JP", zh: "zh-CN", ko: "ko-KR",
};

export const CYRILLIC = /[\u0400-\u04FF]/;

// Servisch in Latijns schrift: eigen locale (sr-Latn-RS), maar de
// Multilingual-stemmen kennen alleen sr-RS (en hr-HR/bs-BA, die Latijns
// schrift lezen met bijna dezelfde uitspraak). Een locale die de stem niet
// kent, negeert Azure stil: dan leest de stem het in zijn eigen taal
// (gezien 2026-12-07: Ava las "bile" Engels bij sr-Latn-RS).
const SERBIAN_LATIN_ORDER = ["sr-Latn-RS", "sr-RS", "hr-HR", "bs-BA"];

export const primaryOf = (l) => l.split("-")[0].toLowerCase();

// Talen waar het schrift bepaalt hoe de stem moet lezen.
const SCRIPT_MATTERS = new Set(["sr"]);

/** 'cyrl'/'latn' voor talen waar het schrift ertoe doet, anders ''. */
export function scriptOf(lang, text) {
  if (!SCRIPT_MATTERS.has(primaryOf(lang))) return "";
  return CYRILLIC.test(text) ? "cyrl" : "latn";
}

/** Sleutel voor de uitkomst van een taalcheck: "sr|latn", "nl|". */
export const checkKey = (lang, text) => `${primaryOf(lang)}|${scriptOf(lang, text)}`;

/** Tekst bewerken voor de stem ('' = niets, 'sr_cyrillic' = naar Cyrillisch). */
export function applyTransform(text, transform) {
  return transform === "sr_cyrillic" ? serbianLatinToCyrillic(text) : text;
}

// Servisch Latijns → Cyrillisch (1-op-1, met de digrafen lj/nj/dž). De
// stemmen op sr-RS lezen alleen Cyrillisch: Latijnse tekst werd onzin
// (getest 2026-12-07: "Mogu li da dobijem tri piva" → herkend als
// "Рашфорд из дечје бухен чека"; in Cyrillisch foutloos).
const SR_DIGRAPHS = { lj: "љ", nj: "њ", "dž": "џ" };
const SR_LETTERS = {
  a: "а", b: "б", c: "ц", "č": "ч", "ć": "ћ", d: "д", "đ": "ђ", e: "е", f: "ф",
  g: "г", h: "х", i: "и", j: "ј", k: "к", l: "л", m: "м", n: "н", o: "о", p: "п",
  r: "р", s: "с", "š": "ш", t: "т", u: "у", v: "в", z: "з", "ž": "ж",
};
const upperFirst = (c) => c.toUpperCase();

export function serbianLatinToCyrillic(text) {
  return text.normalize("NFC").replace(/(d[žŽ]|D[žŽ]|[lnLN][jJ]|.)/gu, (m) => {
    const lower = m.toLowerCase();
    const cyr = SR_DIGRAPHS[lower] ?? SR_LETTERS[lower];
    if (!cyr) return m;
    return m[0] === m[0].toUpperCase() && m[0] !== m[0].toLowerCase() ? upperFirst(cyr) : cyr;
  });
}

/**
 * Azure-locale voor een taalcode ("sr", "sr-RS", "nl-NL"), passend bij wat
 * de stem spreekt (`voiceLocales`; leeg = onbekend, dan de standaard).
 * `prefer` (optioneel) gaat voor als de stem hem kent, bijv. "hr-HR" voor
 * Latijns Servisch. Geeft { locale, supported }.
 */
export function localeFor(lang, text = "", { voiceLocales = [], prefer = null } = {}) {
  const primary = primaryOf(lang);
  const known = (l) => voiceLocales.length === 0 || voiceLocales.includes(l);
  let order;
  if (primary === "sr" && !CYRILLIC.test(text)) {
    order = [...(prefer ? [prefer] : []), ...SERBIAN_LATIN_ORDER];
  } else {
    const exact = lang.includes("-") ? [lang] : [];
    order = [...exact, DEFAULT_REGION[primary] || lang,
      ...voiceLocales.filter((l) => primaryOf(l) === primary)];
  }
  const hit = order.find(known);
  return hit ? { locale: hit, supported: true } : { locale: order[0], supported: false };
}

// ── SSML ───────────────────────────────────────────────────────────────────

/**
 * Tekst zonder tag staat in baseLang. Spreekt de stem zelf een andere taal
 * (live mode: een Servische vraag met een Nederlandse stem), dan krijgen
 * die stukken een tag in baseLang en wordt de taal van de stem de basis.
 * Zo gelden voor de hele zin dezelfde regels als voor een tag: taalcheck,
 * Cyrillisch voor sr-RS, native stem. Alleen nodig als het schrift ertoe
 * doet (Servisch) of de stem die taal niet kent; anders blijft het één
 * <lang> om de hele zin (korter, Azure rekent <lang>-tags mee).
 * Geeft { segments, baseLang }.
 */
export function foreignBase(segments, baseLang, voiceLocale, voiceLocales = []) {
  const p = primaryOf(baseLang);
  const knows = voiceLocales.some((l) => primaryOf(l) === p);
  if (!voiceLocale || primaryOf(voiceLocale) === p || (knows && !SCRIPT_MATTERS.has(p))) return { segments, baseLang };
  return {
    segments: segments.map((s) => (s.lang || !s.text.trim() ? s : { ...s, lang: primaryOf(baseLang) })),
    baseLang: voiceLocale,
  };
}

const xmlEscape = (s) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");

// Tekst met taaltags ({sr:bile}) → SSML. Tekst zonder tag staat in baseLang.
// rate: 0.5–1.5 (1 = normaal). sentencePauseMs: pauze tussen zinnen (null =
// standaard van Azure). voiceLocales: talen van de hoofdstem (uit
// listVoices), zodat elke tag een locale krijgt die de stem kent.
// checked: Map checkKey → { locale, transform } uit de taalcheck
// (speechCheck.js); die gaat voor de vuistregels, behalve als de tester in
// het lab zelf een locale voor Latijns Servisch kiest (serbianLatinAs).
// voiceLocale: de eigen taal van de stem (zie foreignBase).
// langVoices: { sr: { name, locale } } — een eigen (native) stem per taal:
// die stukken spreekt die stem, in één verzoek (Azure zet de stemmen
// naadloos achter elkaar; <voice>-tags rekent Azure niet).
// Geeft { ssml, langs: [{ lang, text, locale, supported, checked, voice? }] }.
export function buildSsml(text, {
  voice, baseLang, rate = 1, sentencePauseMs = null, voiceLocales = [], serbianLatinAs = null,
  checked = new Map(), langVoices = {}, voiceLocale = null,
}) {
  const parsed = parseCardText(text);
  if (parsed.error) throw new SpeechError("invalid_text", `Invalid language tags (${parsed.error.kind})`, 400);
  let segments;
  ({ segments, baseLang } = foreignBase(parsed.segments, baseLang, voiceLocale, voiceLocales));
  const baseChecked = checked.get(checkKey(baseLang, ""));
  const base = baseChecked?.locale ?? localeFor(baseLang, "", { voiceLocales }).locale;

  const resolve = (lang, segText) => {
    const c = checked.get(checkKey(lang, segText));
    const manual = serbianLatinAs && scriptOf(lang, segText) === "latn";
    if (c && !manual) return { locale: c.locale, transform: c.transform, supported: true, checked: true };
    const r = localeFor(lang, segText, { voiceLocales, prefer: serbianLatinAs });
    // sr-RS leest alleen Cyrillisch: Latijns Servisch eerst omzetten.
    const transform = r.locale === "sr-RS" && scriptOf(lang, segText) === "latn" ? "sr_cyrillic" : "";
    return { ...r, transform, checked: false };
  };

  const pct = Math.round((rate - 1) * 100);
  const wrapRate = (body) => (pct === 0 ? body : `<prosody rate="${pct > 0 ? "+" : ""}${pct}%">${body}</prosody>`);
  const pause =
    sentencePauseMs == null ? "" : `<mstts:silence type="Sentenceboundary" value="${Math.round(sentencePauseMs)}ms"/>`;

  // Blokken per stem: opeenvolgende stukken met dezelfde stem samen.
  const blocks = []; // { voice, locale, parts: [] }
  const push = (v, locale, part) => {
    const last = blocks[blocks.length - 1];
    if (last && last.voice === v && last.locale === locale) last.parts.push(part);
    else blocks.push({ voice: v, locale, parts: [part] });
  };
  const langs = [];
  for (const s of segments) {
    if (!s.lang) {
      push(voice, base, xmlEscape(s.text));
      continue;
    }
    const own = langVoices[primaryOf(s.lang)];
    if (own) {
      // Native stem: zijn eigen locale; sr-RS leest alleen Cyrillisch.
      const transform = own.locale === "sr-RS" && scriptOf(s.lang, s.text) === "latn" ? "sr_cyrillic" : "";
      langs.push({ lang: s.lang, text: s.text, locale: own.locale, supported: true, checked: false, voice: own.name });
      push(own.name, own.locale, xmlEscape(applyTransform(s.text, transform)));
      continue;
    }
    const r = resolve(s.lang, s.text);
    langs.push({ lang: s.lang, text: s.text, locale: r.locale, supported: r.supported, checked: r.checked });
    const spoken = xmlEscape(applyTransform(s.text, r.transform));
    push(voice, base, r.locale === base ? spoken : `<lang xml:lang="${r.locale}">${spoken}</lang>`);
  }
  if (blocks.length === 0) push(voice, base, "");

  const body = blocks
    .map((b) => {
      const inner = b.parts.join("");
      // Alleen de hoofdstem (Multilingual) krijgt een <lang> om de basistaal;
      // een native stem spreekt vanzelf zijn eigen taal.
      const content = b.voice === voice ? `<lang xml:lang="${b.locale}">${wrapRate(inner)}</lang>` : wrapRate(inner);
      return `<voice name="${xmlEscape(b.voice)}">${pause}${content}</voice>`;
    })
    .join("");
  const ssml =
    `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xmlns:mstts="https://www.w3.org/2001/mstts" xml:lang="${base}">` +
    `${body}</speak>`;
  return { ssml, langs };
}

/**
 * Een eigen (native) stem voor een taal die de hoofdstem niet spreekt
 * (live mode: "twee verzoeken" in plaats van één taalwissel). Servisch:
 * Latijns schrift liefst sr-Latn-RS, Cyrillisch sr-RS. Gewone Neural-stemmen
 * gaan voor HD (goedkoper). Geeft { name, locale } of null.
 */
export function nativeVoiceFor(allVoices, lang, script = "") {
  const p = primaryOf(lang);
  const own = allVoices.filter((v) => primaryOf(v.locale) === p && !v.multilingual);
  if (own.length === 0) return null;
  const wantLocale = p === "sr" ? (script === "latn" ? "sr-Latn-RS" : "sr-RS") : DEFAULT_REGION[p];
  const score = (v) => (v.locale === wantLocale ? 0 : 2) + (v.type === "Neural" ? 0 : 1);
  const best = [...own].sort((a, b) => score(a) - score(b) || a.name.localeCompare(b.name))[0];
  return { name: best.name, locale: best.locale };
}

/** SSML voor één stuk tekst in één locale (voor de taalcheck). */
export function singleSsml(voice, locale, text) {
  return `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="${locale}">` +
    `<voice name="${xmlEscape(voice)}"><lang xml:lang="${locale}">${xmlEscape(text)}</lang></voice></speak>`;
}

// Tekens die Azure rekent: alles behalve de <speak>- en <voice>-tags
// (learn.microsoft.com, text-to-speech overview). <lang>, <prosody> enz.
// tellen wel mee.
export function billableChars(ssml) {
  return ssml.replace(/<\/?speak\b[^>]*>/g, "").replace(/<\/?voice\b[^>]*>/g, "").length;
}

// SSML → audio (standaard mp3; "wav" = 16 kHz mono PCM, voor de herkenner).
// chars = wat Azure ervoor rekent.
export async function synthesize(ssml, { format = "mp3" } = {}) {
  const wav = format === "wav";
  const audio = await azureFetch("/v1", {
    method: "POST",
    headers: {
      "Content-Type": "application/ssml+xml",
      "X-Microsoft-OutputFormat": wav ? "riff-16khz-16bit-mono-pcm" : OUTPUT_FORMAT,
    },
    body: ssml,
  }, "tts", "buffer");
  return { audio, contentType: wav ? "audio/wav" : "audio/mpeg", chars: billableChars(ssml) };
}

// Seconden die Azure rekent voor een 16 kHz/16-bit/mono WAV: naar boven
// afgerond op hele seconden (44 bytes header).
export function wavBilledSeconds(wav) {
  return Math.max(1, Math.ceil(Math.max(0, wav.length - 44) / 32_000));
}

// Herkennen (korte audio, max. 60 s): WAV 16 kHz mono → tekst. lexical =
// woorden zoals gesproken ("tri" i.p.v. "3"), het beste om te vergelijken.
export async function recognize(wav, locale) {
  if (!/^[a-z]{2,3}(-[A-Za-z0-9]{2,8}){1,2}$/.test(locale)) {
    throw new SpeechError("invalid_locale", "Invalid recognizer locale", 400);
  }
  const body = await azureFetch(
    `/v1?language=${encodeURIComponent(locale)}&format=detailed`,
    {
      method: "POST",
      headers: { "Content-Type": "audio/wav; codecs=audio/pcm; samplerate=16000", Accept: "application/json" },
      body: wav,
    },
    "stt",
  );
  const best = body.NBest?.[0];
  return {
    status: body.RecognitionStatus,
    lexical: best?.Lexical ?? "",
    display: best?.Display ?? body.DisplayText ?? "",
    confidence: best?.Confidence ?? null,
    alternatives: (body.NBest ?? []).map((n) => ({ transcript: n.Display ?? n.Lexical ?? "", confidence: n.Confidence ?? null })),
    seconds: wavBilledSeconds(wav),
  };
}
