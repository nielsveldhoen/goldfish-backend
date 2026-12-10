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
