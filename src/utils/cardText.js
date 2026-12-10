// Kaarttekst met taaltags (besluit niels 2026-12-07).
//
//   {sr:bile}      taaltag: "bile" in het Servisch. Code uit DECK_LANGUAGES,
//                  eventueel met regio ({sr-RS:…}). De tekst wordt in die taal
//                  voorgelezen; de leerling ziet alleen "bile".
//   \{  \}         een gewone accolade.
//
// Elke andere accolade is fout: een losse "{" of "}", een tag zonder code,
// een onbekende taal, een lege tag of een tag in een tag. De server weigert
// zulke tekst (400); de app laat de fout in de editor zien. Wat van buiten
// komt (AI, import) wordt eerst gerepareerd: geldige tags blijven, de rest
// wordt ge-escaped.
//
// Dezelfde regels staan in de app (models/card_text.dart); houd ze gelijk.
import { isDeckLanguage } from "../ai/language.js";

const TAG_HEAD = /^\{([A-Za-z]{2,3})((?:-[A-Za-z0-9]{2,8})*):/;

// Leest één taaltag vanaf `i` (op een "{"). Geeft { end, lang, text } of
// { error } (met de soort fout).
function readTag(text, i) {
  const head = TAG_HEAD.exec(text.slice(i, i + 40));
  if (!head) return { error: "bad_tag" };
  const code = head[1].toLowerCase();
  if (!isDeckLanguage(code)) return { error: "unknown_language", code: head[1] };
  let j = i + head[0].length;
  let inner = "";
  while (j < text.length) {
    const ch = text[j];
    if (ch === "\\" && (text[j + 1] === "{" || text[j + 1] === "}")) {
      inner += text[j + 1];
      j += 2;
      continue;
    }
    if (ch === "{") return { error: "nested" };
    if (ch === "}") {
      if (inner.trim() === "") return { error: "empty_tag" };
      return { end: j + 1, lang: code + head[2], text: inner };
    }
    inner += ch;
    j++;
  }
  return { error: "unclosed" };
}

// { segments: [{ text, lang|null }], error: null } of
// { segments: null, error: { kind, at, code? } }.
export function parseCardText(text) {
  const segments = [];
  let plain = "";
  const flush = () => {
    if (plain) segments.push({ text: plain, lang: null });
    plain = "";
  };
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\\" && (text[i + 1] === "{" || text[i + 1] === "}")) {
      plain += text[i + 1];
      i += 2;
      continue;
    }
    if (ch === "}") return { segments: null, error: { kind: "stray_close", at: i } };
    if (ch === "{") {
      const tag = readTag(text, i);
      if (tag.error) return { segments: null, error: { kind: tag.error, at: i, code: tag.code } };
      flush();
      segments.push({ text: tag.text, lang: tag.lang });
      i = tag.end;
      continue;
    }
    plain += ch;
    i++;
  }
  flush();
  return { segments, error: null };
}

const MESSAGES = {
  stray_close: "a \"}\" without \"{\"",
  bad_tag: "a \"{\" that is not a language tag like {sr:text}",
  unknown_language: "an unknown language code",
  nested: "a language tag inside a language tag",
  empty_tag: "an empty language tag",
  unclosed: "a language tag without \"}\"",
};

// 400-melding of null. Gewone accolades schrijf je als \{ en \}.
export function invalidCardText(value, field) {
  if (typeof value !== "string") return null;
  const { error } = parseCardText(value);
  if (!error) return null;
  const what = MESSAGES[error.kind] + (error.code ? ` (${error.code})` : "");
  return `${field} has ${what} at position ${error.at}; write plain braces as \\{ and \\}`;
}

// Wat de leerling ziet: tags weg, escapes opgelost. Ongeldige tekst (van
// vóór de regel) blijft zoals hij is.
export function plainCardText(text) {
  if (typeof text !== "string") return text;
  const { segments } = parseCardText(text);
  return segments ? segments.map((s) => s.text).join("") : text;
}

const escapeBraces = (s) => s.replace(/[{}]/g, (b) => `\\${b}`);

// Tekst van buiten (AI, import, oude kaarten) geldig maken: geldige tags en
// escapes blijven, elke andere accolade wordt ge-escaped. Geldige tekst
// blijft precies gelijk.
export function repairCardText(text) {
  if (typeof text !== "string" || parseCardText(text).error === null) return text;
  let out = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\\" && (text[i + 1] === "{" || text[i + 1] === "}")) {
      out += text.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (ch === "{") {
      const tag = readTag(text, i);
      if (!tag.error) {
        out += `{${tag.lang}:${escapeBraces(tag.text)}}`;
        i = tag.end;
        continue;
      }
      out += "\\{";
      i++;
      continue;
    }
    out += ch === "}" ? "\\}" : ch;
    i++;
  }
  return out;
}

// Schriften die aan de tekens te herkennen zijn, met de talen die ze
// gebruiken (deckcodes). Latijns schrift is niet te herkennen: dat moet de AI
// zelf taggen.
const SCRIPTS = [
  { re: "\\u0400-\\u04FF", langs: ["sr", "ru", "uk", "bg", "mk", "be", "kk", "ky", "mn", "tg", "bs"] },
  { re: "\\u0370-\\u03FF", langs: ["el"] },
  { re: "\\u0600-\\u06FF", langs: ["ar", "fa", "ur"] },
  { re: "\\u0590-\\u05FF", langs: ["he", "yi"] },
  { re: "\\uAC00-\\uD7AF\\u1100-\\u11FF", langs: ["ko"] },
  { re: "\\u3040-\\u30FF", langs: ["ja"] },
  { re: "\\u4E00-\\u9FFF", langs: ["zh", "ja"] },
  { re: "\\u0E00-\\u0E7F", langs: ["th"] },
  { re: "\\u0900-\\u097F", langs: ["hi", "mr", "ne"] },
  { re: "\\u10A0-\\u10FF", langs: ["ka"] },
  { re: "\\u0530-\\u058F", langs: ["hy"] },
];

// Tekst in een ander schrift die de AI vergat te taggen ("(Нисмо тамо)")
// alsnog taggen, met de eerste taal uit `langs` (de talen van deze sessie,
// belangrijkste eerst) die dat schrift gebruikt. Zonder zo'n taal blijft het
// staan. Bestaande tags blijven zoals ze zijn; ongeldige tekst eerst
// gerepareerd.
export function tagUntaggedScripts(text, langs) {
  if (typeof text !== "string" || text === "") return text;
  const codes = (langs ?? []).map((l) => String(l ?? "").toLowerCase().split(/[-_]/)[0]).filter(Boolean);
  const { segments } = parseCardText(repairCardText(text));
  if (!segments) return text;
  let out = "";
  let changed = false;
  for (const seg of segments) {
    if (seg.lang) {
      out += `{${seg.lang}:${escapeBraces(seg.text)}}`;
      continue;
    }
    let plain = seg.text;
    let piece = "";
    // Een stuk in één schrift: tekens van dat schrift, met spaties en
    // leestekens ertussen, eindigend op een teken van dat schrift (of . ! ?).
    const runs = [];
    for (const sc of SCRIPTS) {
      const lang = codes.find((c) => sc.langs.includes(c));
      if (!lang) continue;
      const re = new RegExp(`[${sc.re}](?:[${sc.re}\\s,'’\\-]*[${sc.re}])?[.!?]?`, "gu");
      for (const m of plain.matchAll(re)) runs.push({ at: m.index, end: m.index + m[0].length, lang });
    }
    runs.sort((a, b) => a.at - b.at);
    let i = 0;
    for (const r of runs) {
      if (r.at < i) continue;
      piece += escapeBraces(plain.slice(i, r.at)) + `{${r.lang}:${escapeBraces(plain.slice(r.at, r.end))}}`;
      i = r.end;
      changed = true;
    }
    piece += escapeBraces(plain.slice(i));
    out += piece;
  }
  return changed ? out : repairCardText(text);
}

// ── Bekende woorden in Latijns schrift ──────────────────────────────────────
//
// Latijns Servisch is aan het schrift niet van Nederlands te onderscheiden,
// en de AI vergeet de tag soms ("moram" voor "moet", 2026-12-10). Wat wel
// vaststaat: de woorden van deze vraag in de vreemde taal (modelantwoord,
// getagde stukken, het antwoord van de leerling). Die woorden in de
// feedback krijgen alsnog hun tag.

// Servisch Cyrillisch → Latijns, zodat "Сутра" in het antwoord ook "sutra"
// in de feedback herkent.
const SR_CYR = {
  а: "a", б: "b", в: "v", г: "g", д: "d", ђ: "đ", е: "e", ж: "ž", з: "z", и: "i", ј: "j",
  к: "k", л: "l", љ: "lj", м: "m", н: "n", њ: "nj", о: "o", п: "p", р: "r", с: "s", т: "t",
  ћ: "ć", у: "u", ф: "f", х: "h", ц: "c", ч: "č", џ: "dž", ш: "š",
};

const WORD = /[\p{L}\p{M}]+(?:['’-][\p{L}\p{M}]+)*-?/gu;

// Vergelijken zonder hoofdletters en accenten ("zelim" = "želim").
const wordKey = (w) => w.toLowerCase().normalize("NFKD").replace(/\p{M}/gu, "").replace(/đ/g, "dj").replace(/-$/, "");

/**
 * Woordenlijst per taal: { sr: Set } uit [{ lang, text }]. Tekst met tags
 * telt alleen de getagde stukken (in hun eigen taal); `lang` is dan de taal
 * van de rest (overgeslagen als die gelijk is aan `skipLang`).
 */
export function knownWords(sources, skipLang) {
  const skip = String(skipLang ?? "").toLowerCase().split(/[-_]/)[0];
  const out = new Map();
  const add = (lang, text) => {
    const code = String(lang ?? "").toLowerCase().split(/[-_]/)[0];
    if (!code || code === skip || typeof text !== "string") return;
    const set = out.get(code) ?? new Set();
    const variants = [text];
    if (code === "sr") variants.push([...text].map((c) => {
      const l = SR_CYR[c.toLowerCase()];
      return l == null ? c : c === c.toLowerCase() ? l : l[0].toUpperCase() + l.slice(1);
    }).join(""));
    for (const v of variants) for (const m of v.matchAll(WORD)) set.add(wordKey(m[0]));
    out.set(code, set);
  };
  for (const { lang, text } of sources ?? []) {
    if (typeof text !== "string" || text === "") continue;
    const { segments } = parseCardText(repairCardText(text));
    for (const s of segments ?? []) add(s.lang ?? lang, s.text);
  }
  return out;
}

/** Woorden (vergelijkingssleutels) van de stukken zonder tag. */
export function untaggedWords(text) {
  const out = new Set();
  if (typeof text !== "string") return out;
  const { segments } = parseCardText(repairCardText(text));
  for (const s of segments ?? []) if (!s.lang) for (const m of s.text.matchAll(WORD)) out.add(wordKey(m[0]));
  return out;
}

/**
 * Woorden uit `vocab` ({ sr: Set }) die zonder tag in `text` staan, alsnog
 * taggen. Een stuk tussen aanhalingstekens waarvan elk woord bekend is,
 * wordt in zijn geheel getagd; losse woorden alleen vanaf 3 letters (of met
 * een accent) en niet als ze ook in `exclude` staan (woorden van de eigen
 * taal, bijv. uit de vraag: "dan" is ook Servisch).
 */
export function tagKnownWords(text, vocab, exclude = new Set()) {
  if (typeof text !== "string" || text === "" || !vocab || vocab.size === 0) return text;
  const { segments } = parseCardText(repairCardText(text));
  if (!segments) return text;
  const langOf = (words) => {
    for (const [lang, set] of vocab) if (words.every((w) => set.has(wordKey(w)))) return lang;
    return null;
  };
  const accented = (w) => /[^\x00-\x7F]/.test(w);
  // Tussen aanhalingstekens is één woord van 2 letters genoeg ("ste" voor
  // "u"); los alleen wat zeker geen woord van de eigen taal is.
  const quotedOk = (w) => wordKey(w).length >= 2 || accented(w);
  const strong = (w) => !exclude.has(wordKey(w)) && (wordKey(w).length >= 3 || accented(w));
  let changed = false;
  let out = "";
  for (const seg of segments) {
    if (seg.lang) {
      out += `{${seg.lang}:${escapeBraces(seg.text)}}`;
      continue;
    }
    const plain = seg.text;
    const spans = [];
    // Tussen aanhalingstekens: het hele stuk.
    for (const m of plain.matchAll(/(["“„”«»‘‚'])([^"“„”«»‘’'\n]{1,80})(["”“»«’'])/gu)) {
      const inner = m[2];
      const words = [...inner.matchAll(WORD)].map((w) => w[0]);
      if (words.length === 0 || !/[\p{L}]/u.test(inner)) continue;
      const lang = langOf(words);
      if (!lang || (words.length === 1 && !quotedOk(words[0]))) continue;
      const at = m.index + m[1].length;
      spans.push({ at, end: at + inner.length, lang });
    }
    // Losse woorden buiten die stukken.
    for (const m of plain.matchAll(WORD)) {
      const at = m.index;
      if (spans.some((s) => at < s.end && at + m[0].length > s.at)) continue;
      if (exclude.has(wordKey(m[0]))) continue;
      const lang = langOf([m[0]]);
      // Korte woorden ("vi", "da") alleen naast een zeker woord.
      if (lang) spans.push({ at, end: at + m[0].length, lang, weak: !strong(m[0]) });
    }
    spans.sort((a, b) => a.at - b.at);
    // Buren in dezelfde taal met alleen spaties ertussen: één tag.
    const merged = [];
    for (const s of spans) {
      const last = merged[merged.length - 1];
      if (last && last.lang === s.lang && /^\s+$/.test(plain.slice(last.end, s.at))) {
        last.end = s.end;
        last.weak = last.weak && s.weak;
      } else merged.push({ ...s });
    }
    let i = 0;
    for (const s of merged.filter((x) => !x.weak)) {
      out += escapeBraces(plain.slice(i, s.at)) + `{${s.lang}:${escapeBraces(plain.slice(s.at, s.end))}}`;
      i = s.end;
      changed = true;
    }
    out += escapeBraces(plain.slice(i));
  }
  return changed ? out : text;
}
