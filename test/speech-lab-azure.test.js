// Spraak-testlab stap 4: docentstem via Azure. Azure zelf is hier nagebootst
// (globalThis.fetch); er gaat niets naar buiten.
import { test, describe, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import app from "../src/app.js";
import { tokenFor, createUser, cleanupUser, closePool } from "./helpers.js";
import { pool } from "../src/db.js";
import { buildSsml, localeFor, serbianLatinToCyrillic } from "../src/utils/azureSpeech.js";
import { candidatesFor, checkedNow, checksIdle, compareUnits, similarity } from "../src/utils/speechCheck.js";
import { encodeWav, parseWav, trimSilence } from "../src/utils/wav.js";

// Testopname: stilte (met wat ruis) en toonstoten, 16 kHz.
function makeWav(parts) {
  const out = [];
  let seed = 1;
  const noise = () => ((seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5) * 60;
  for (const [kind, ms] of parts) {
    const n = (ms / 1000) * 16000;
    for (let i = 0; i < n; i++) {
      out.push(Math.round(kind === "tone" ? Math.sin(i / 5) * 8000 + noise() : noise()));
    }
  }
  return encodeWav(Int16Array.from(out));
}
import { reserveSpeech, speechUsageSummary } from "../src/utils/speechUsage.js";

const rowsFor = async (userId) =>
  (await pool.query(`SELECT * FROM speech_usage WHERE user_id = $1 ORDER BY created_at, id`, [userId])).rows;

const KEY = "testsleutel0123456789abcdef";
let dev, devToken, other, otherToken, prevUsers, prevKey, prevRegion;
const realFetch = globalThis.fetch;
const FAKE_VOICES = ["en-US-AvaMultilingualNeural", "nl-NL-FennaNeural"];
let azureCalls = [];
// Synthese-aanroepen voor het echte voorlezen (mp3), niet de taalchecks (wav).
const mp3Calls = () => azureCalls.filter((c) => c.url.endsWith("/v1") && !String(c.init.headers["X-Microsoft-OutputFormat"]).startsWith("riff"));
const anySynthOrStt = () => azureCalls.filter((c) => c.url.includes("/v1"));

// Nagebootste herkenner: leest de "wav" (= de SSML, zie hieronder) terug.
// Net als het echte Azure: Latijnse tekst op sr-RS wordt onzin.
function fakeRecognize(init, url) {
  const ssml = Buffer.from(init.body).toString("utf8").replace(/^WAV:/, "");
  const m = /<lang xml:lang="([^"]+)">([^<]*)<\/lang>/.exec(ssml);
  const [, locale, text] = m ?? [null, "", ""];
  const lang = new URL(url).searchParams.get("language");
  if (!["sr-RS", "nl-NL", "en-US"].includes(lang)) return new Response("bad locale", { status: 400 });
  if (Buffer.from(init.body).subarray(0, 4).toString("ascii") === "RIFF") {
    return Response.json({ RecognitionStatus: "Success", NBest: [
      { Lexical: "hallo wereld", Display: "Hallo wereld.", Confidence: 0.9 },
      { Lexical: "hallo werelt", Display: "Hallo werelt.", Confidence: 0.4 },
    ] });
  }
  const cyr = /[\u0400-\u04FF]/.test(text);
  const heard = locale === "sr-RS" && !cyr ? "рашфорд из дечје бухен чека" : text;
  return Response.json({ RecognitionStatus: "Success", NBest: [{ Lexical: heard, Display: heard }] });
}
let azureReply = () => new Response(Buffer.from("ID3fake-mp3"), { status: 200 });

const auth = (t) => ({ Authorization: `Bearer ${t}` });
const tts = (t, body) => request(app).post("/v2/speech-lab/azure/tts").set(auth(t)).send(body);

before(async () => {
  dev = await createUser();
  devToken = tokenFor(dev.id);
  other = await createUser();
  otherToken = tokenFor(other.id);
  prevUsers = process.env.SPEECH_LAB_USERS;
  prevKey = process.env.AZURE_SPEECH_KEY;
  prevRegion = process.env.AZURE_SPEECH_REGION;
  process.env.SPEECH_LAB_USERS = dev.username;
  process.env.AZURE_SPEECH_KEY = KEY;
  process.env.AZURE_SPEECH_REGION = "swedencentral";
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.includes(".stt.speech.microsoft.com")) {
      azureCalls.push({ url: u, init });
      return fakeRecognize(init, u);
    }
    if (!u.includes(".tts.speech.microsoft.com")) return realFetch(url, init);
    azureCalls.push({ url: u, init });
    if (String(init?.headers?.["X-Microsoft-OutputFormat"]).startsWith("riff")) {
      return new Response(Buffer.concat([Buffer.from("WAV:"), Buffer.from(init.body)]), { status: 200 });
    }
    if (u.endsWith("/voices/list")) {
      return Response.json([
        { ShortName: "en-US-AvaMultilingualNeural", Locale: "en-US", Gender: "Female", VoiceType: "Neural",
          SecondaryLocaleList: ["nl-NL", "sr-RS", "hr-HR"] },
        { ShortName: "sr-RS-SophieNeural", Locale: "sr-RS", Gender: "Female", VoiceType: "Neural" },
        { ShortName: "nl-NL-FennaNeural", Locale: "nl-NL", Gender: "Female", VoiceType: "Neural" },
      ]);
    }
    return azureReply();
  };
});

beforeEach(async () => {
  await pool.query(`DELETE FROM speech_usage WHERE user_id = ANY($1) OR (user_id IS NULL AND source = 'probe')`, [[dev.id, other.id]]);
  await pool.query(`DELETE FROM speech_voice_checks WHERE voice = ANY($1)`, [FAKE_VOICES]);
  azureCalls = [];
  azureReply = () => new Response(Buffer.from("ID3fake-mp3"), { status: 200 });
});

afterEach(() => checksIdle());

after(async () => {
  await checksIdle();
  globalThis.fetch = realFetch;
  for (const [k, v] of [["SPEECH_LAB_USERS", prevUsers], ["AZURE_SPEECH_KEY", prevKey], ["AZURE_SPEECH_REGION", prevRegion]]) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  for (const u of [dev, other]) await cleanupUser(u.id);
  await closePool();
});

describe("SSML", () => {
  const AVA = ["en-US", "nl-NL", "sr-RS", "hr-HR", "bs-BA"];

  test("taaltag wordt <lang> binnen één stem", () => {
    const { ssml } = buildSsml("Wit is {sr:bile}.", { voice: "en-US-AvaMultilingualNeural", baseLang: "nl-NL" });
    assert.match(ssml, /<voice name="en-US-AvaMultilingualNeural">/);
    assert.match(ssml, /<lang xml:lang="nl-NL">Wit is <lang xml:lang="sr-Latn-RS">bile<\/lang>\.<\/lang>/);
  });

  test("Latijns Servisch: sr-RS als de stem geen sr-Latn-RS kent (Ava las het anders Engels)", () => {
    const { ssml, langs } = buildSsml("Wit is {sr:bile}.", {
      voice: "en-US-AvaMultilingualNeural", baseLang: "nl-NL", voiceLocales: AVA,
    });
    // sr-RS leest alleen Cyrillisch: Latijnse tekst wordt omgezet.
    assert.match(ssml, /<lang xml:lang="sr-RS">биле<\/lang>/);
    assert.deepEqual(langs, [{ lang: "sr", text: "bile", locale: "sr-RS", supported: true, checked: false }]);
  });

  test("hele vraag in het Servisch zonder tag (live mode): Latijns wordt Cyrillisch op sr-RS", () => {
    const FENNA = ["nl-NL", "en-US", "sr-RS", "hr-HR"];
    const { ssml, langs } = buildSsml("Ovo su knjige.", {
      voice: "nl-NL-Fenna:DragonLatestNeural", baseLang: "sr-RS", voiceLocales: FENNA, voiceLocale: "nl-NL",
    });
    assert.match(ssml, /<lang xml:lang="nl-NL"><lang xml:lang="sr-RS">Ово су књиге\.<\/lang><\/lang>/);
    assert.equal(langs[0].locale, "sr-RS");
    // Cyrillische tekst blijft gewoon staan.
    const cyr = buildSsml("Ово су књиге.", { voice: "x", baseLang: "sr", voiceLocales: FENNA, voiceLocale: "nl-NL" });
    assert.match(cyr.ssml, /<lang xml:lang="sr-RS">Ово су књиге\.<\/lang>/);
    // Stem van dezelfde taal: niets verandert.
    const nl = buildSsml("Dit zijn boeken.", { voice: "x", baseLang: "nl-NL", voiceLocales: FENNA, voiceLocale: "nl-NL" });
    assert.match(nl.ssml, /<lang xml:lang="nl-NL">Dit zijn boeken\.<\/lang>/);
    assert.deepEqual(nl.langs, []);
  });

  test("hele vraag in een vreemde taal met native stem", () => {
    const { ssml } = buildSsml("Ovo su knjige.", {
      voice: "nl-NL-Fenna:DragonLatestNeural", baseLang: "sr", voiceLocale: "nl-NL",
      langVoices: { sr: { name: "sr-RS-SophieNeural", locale: "sr-RS" } },
    });
    assert.match(ssml, /<voice name="sr-RS-SophieNeural">Ово су књиге\.<\/voice>/);
  });

  test("Latijns → Cyrillisch, met digrafen en hoofdletters", () => {
    assert.equal(serbianLatinToCyrillic("Mogu li da dobijem tri piva, molim?"), "Могу ли да добијем три пива, молим?");
    assert.equal(serbianLatinToCyrillic("Ljubav, Njegoš, džem, DŽEM, Đorđe, šećer"), "Љубав, Његош, џем, ЏЕМ, Ђорђе, шећер");
    // Letters die het Servisch niet kent (x, q, w, y) blijven staan.
    assert.equal(serbianLatinToCyrillic("LJUBAV 3x!"), "ЉУБАВ 3x!");
  });

  test("Kroatisch of Cyrillisch blijft zoals het is", () => {
    const hr = buildSsml("{sr:bile}", { voice: "x", baseLang: "nl-NL", voiceLocales: AVA, serbianLatinAs: "hr-HR" });
    assert.match(hr.ssml, /<lang xml:lang="hr-HR">bile<\/lang>/);
    const cyr = buildSsml("{sr:беле}", { voice: "x", baseLang: "nl-NL", voiceLocales: AVA });
    assert.match(cyr.ssml, /<lang xml:lang="sr-RS">беле<\/lang>/);
  });

  test("Latijns Servisch: gekozen buurtaal gaat voor", () => {
    const { ssml } = buildSsml("{sr:bile}", {
      voice: "x", baseLang: "nl-NL", voiceLocales: AVA, serbianLatinAs: "hr-HR",
    });
    assert.match(ssml, /<lang xml:lang="hr-HR">bile<\/lang>/);
  });

  test("taal die de stem niet kent: gemarkeerd als niet ondersteund", () => {
    const { langs } = buildSsml("{sr:bile}", { voice: "nl-NL-FennaNeural", baseLang: "nl-NL", voiceLocales: ["nl-NL"] });
    assert.equal(langs[0].supported, false);
  });

  test("Servisch volgt het schrift; andere talen hun standaardregio", () => {
    assert.equal(localeFor("sr", "bile").locale, "sr-Latn-RS");
    assert.equal(localeFor("sr", "беле").locale, "sr-RS");
    assert.equal(localeFor("sr", "bile", { voiceLocales: AVA }).locale, "sr-RS");
    assert.equal(localeFor("hr").locale, "hr-HR");
    assert.equal(localeFor("nl-BE").locale, "nl-BE");
    assert.equal(localeFor("nl", "", { voiceLocales: ["en-US", "nl-BE"] }).locale, "nl-BE");
  });

  test("tekst wordt ge-escaped, tempo en pauze", () => {
    const { ssml } = buildSsml("a < b & \\{c\\}", { voice: "nl-NL-FennaNeural", baseLang: "nl", rate: 0.8, sentencePauseMs: 100 });
    assert.match(ssml, /a &lt; b &amp; \{c\}/);
    assert.match(ssml, /<prosody rate="-20%">/);
    assert.match(ssml, /<mstts:silence type="Sentenceboundary" value="100ms"\/>/);
  });

  test("eigen stem per taal: aparte <voice>, Latijns naar Cyrillisch voor sr-RS", () => {
    const { ssml, langs } = buildSsml("Zeg: {sr:Dobro jutro}. Goed!", {
      voice: "en-US-AvaMultilingualNeural", baseLang: "nl-NL", voiceLocales: AVA,
      langVoices: { sr: { name: "sr-RS-SophieNeural", locale: "sr-RS" } },
    });
    assert.match(ssml,
      /<voice name="en-US-AvaMultilingualNeural"><lang xml:lang="nl-NL">Zeg: <\/lang><\/voice><voice name="sr-RS-SophieNeural">Добро јутро<\/voice><voice name="en-US-AvaMultilingualNeural"><lang xml:lang="nl-NL">\. Goed!<\/lang><\/voice>/);
    assert.equal(langs[0].voice, "sr-RS-SophieNeural");
  });

  test("ongeldige taaltag gooit een fout", () => {
    assert.throws(() => buildSsml("los }", { voice: "nl-NL-FennaNeural", baseLang: "nl-NL" }), /Invalid language tags/);
  });
});

describe("POST /speech-lab/azure/tts", () => {
  test("geeft mp3 terug, sleutel alleen in de header naar Azure", async () => {
    const res = await tts(devToken, { text: "Wit is {sr:bile}.", base_lang: "nl-NL", voice: "en-US-AvaMultilingualNeural" });
    assert.equal(res.status, 200);
    assert.equal(res.headers["content-type"], "audio/mpeg");
    assert.ok(Number(res.headers["x-tts-chars"]) > 0);
    const ttsCalls = mp3Calls();
    assert.equal(ttsCalls.length, 1);
    assert.equal(ttsCalls[0].init.headers["Ocp-Apim-Subscription-Key"], KEY);
    // Servisch altijd met een native stem, ook al kent Ava sr-RS
    // (niels 2026-12-15: via de hoofdstem klonk het met accent);
    // sr-RS leest alleen Cyrillisch. De taalcheck loopt op de achtergrond.
    assert.match(ttsCalls[0].init.body, /<voice name="sr-RS-SophieNeural">биле<\/voice>/);
    assert.equal(decodeURIComponent(res.headers["x-tts-langs"]), "sr:bile=sr-RS@sr-RS-SophieNeural");
    assert.equal(decodeURIComponent(res.headers["x-tts-checks"]), "nl|;sr|latn");
    assert.ok(!JSON.stringify(res.headers).includes(KEY));

    const rows = await rowsFor(dev.id);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, "settled");
    assert.equal(rows[0].kind, "tts");
    assert.equal(rows[0].source, "lab");
    assert.equal(rows[0].voice, "en-US-AvaMultilingualNeural");
    assert.equal(rows[0].chars, Number(res.headers["x-tts-chars"]));
    assert.ok(Number(rows[0].cost_usd) > 0);
  });

  test("onbekende stem rekent het duurste tarief", async () => {
    await tts(devToken, { text: "hoi", base_lang: "nl-NL", voice: "en-US-AvaMultilingualNeural" });
    await tts(devToken, { text: "hoi", base_lang: "nl-NL", voice: "nl-NL-OnbekendNeural" });
    const [known, unknown] = await rowsFor(dev.id);
    assert.ok(Number(unknown.cost_usd) / unknown.chars > Number(known.cost_usd) / known.chars);
  });

  test("andere gebruiker 404, geen Azure-call", async () => {
    const res = await tts(otherToken, { text: "hoi", base_lang: "nl-NL", voice: "nl-NL-FennaNeural" });
    assert.equal(res.status, 404);
    assert.equal(azureCalls.length, 0);
    assert.equal((await rowsFor(other.id)).length, 0);
  });

  test("ongeldige invoer 400, geen Azure-call", async () => {
    for (const body of [
      { text: "", base_lang: "nl-NL", voice: "nl-NL-FennaNeural" },
      { text: "x".repeat(1001), base_lang: "nl-NL", voice: "nl-NL-FennaNeural" },
      { text: "hoi", base_lang: "nl-NL", voice: "<evil>" },
      { text: "hoi", base_lang: "nl-NL", voice: "nl-NL-FennaNeural", rate: 3 },
      { text: "los }", base_lang: "nl-NL", voice: "nl-NL-FennaNeural" },
      { text: "hoi", base_lang: "nl-NL", voice: "nl-NL-FennaNeural", serbian_latin_as: "en-US" },
    ]) {
      const res = await tts(devToken, body);
      assert.equal(res.status, 400, JSON.stringify(body));
    }
    assert.equal(anySynthOrStt().length, 0);
    assert.equal((await rowsFor(dev.id)).length, 0);
  });

  test("Azure-quotum op → 429 met code, zonder sleutel in de fout", async () => {
    azureReply = () => new Response("quota", { status: 429 });
    const res = await tts(devToken, { text: "hoi", base_lang: "nl-NL", voice: "nl-NL-FennaNeural" });
    assert.equal(res.status, 429);
    assert.equal(res.body.code, "speech_quota");
    assert.ok(!JSON.stringify(res.body).includes(KEY));
    const [row] = await rowsFor(dev.id);
    assert.equal(row.status, "failed");
    assert.equal(row.error_code, "speech_quota");
    assert.equal(row.chars, 0);
    assert.equal(Number(row.cost_usd), 0);
  });
});

describe("GET /speech-lab/azure/voices", () => {
  test("lijst met Multilingual-markering", async () => {
    const res = await request(app).get("/v2/speech-lab/azure/voices").set(auth(devToken));
    assert.equal(res.status, 200);
    assert.equal(res.body.configured, true);
    const ava = res.body.voices.find((v) => v.name === "en-US-AvaMultilingualNeural");
    assert.equal(ava.multilingual, true);
    assert.deepEqual(ava.locales, ["en-US", "nl-NL", "sr-RS", "hr-HR"]);
  });
});

describe("verbruik", () => {
  test("GET /azure/usage: eigen en totaal deze maand, mislukte tellen niet", async () => {
    await tts(devToken, { text: "Wit is {sr:bile}.", base_lang: "nl-NL", voice: "en-US-AvaMultilingualNeural" });
    azureReply = () => new Response("kapot", { status: 500 });
    await tts(devToken, { text: "hoi", base_lang: "nl-NL", voice: "nl-NL-FennaNeural" });
    const [ok] = await rowsFor(dev.id);

    const res = await request(app).get("/v2/speech-lab/azure/usage").set(auth(devToken));
    assert.equal(res.status, 200);
    assert.equal(res.body.mine.chars, ok.chars);
    assert.equal(res.body.mine.calls, 1);
    assert.equal(res.body.mine.failed, 1);
    assert.ok(res.body.all.chars >= ok.chars);
    assert.equal(res.body.free_tier.chars, 500000);
    // Vandaag: net gebeurd, dus gelijk aan de maand.
    assert.equal(res.body.today.chars, ok.chars);
    assert.equal(res.body.today.calls, 1);

    const denied = await request(app).get("/v2/speech-lab/azure/usage").set(auth(otherToken));
    assert.equal(denied.status, 404);
  });

  test("niet afgerekende reservering telt mee", async () => {
    await reserveSpeech(dev.id, { kind: "tts", source: "lab", chars: 1234, costUsd: 0.02 });
    const s = await speechUsageSummary(dev.id);
    assert.equal(s.mine.chars, 1234);
  });

  test("twintig gelijktijdige reserveringen: allemaal geboekt, niets dubbel", async () => {
    const ids = await Promise.all(
      Array.from({ length: 20 }, () => reserveSpeech(dev.id, { kind: "stt", source: "lab", audioSeconds: 3 })),
    );
    assert.equal(new Set(ids).size, 20);
    const s = await speechUsageSummary(dev.id);
    assert.equal(s.mine.audio_seconds, 60);
  });

  test("checkCap onder het slot kan weigeren; dan geen rij", async () => {
    await assert.rejects(
      reserveSpeech(dev.id, { kind: "tts", source: "lab", chars: 10 }, {
        checkCap: async () => { throw new Error("cap"); },
      }),
      /cap/,
    );
    assert.equal((await rowsFor(dev.id)).length, 0);
  });
});

describe("taalcheck", () => {
  test("vergelijken: schrift, hoofdletters en leestekens tellen niet", () => {
    assert.equal(similarity("Mogu li da dobijem tri piva, molim?", "могу ли да добијем три пива молим"), 1);
    assert.ok(similarity("Mogu li da dobijem tri piva, molim?", "рашфорд из дечје бухен чека") < 0.3);
    assert.equal(similarity("Goedemorgen, ik wil koffie.", "goedemorgen ik wil thee"), 0.75);
    // Japans: per teken.
    assert.ok(compareUnits("コーヒーを一杯ください。").length > 5);
  });

  test("manieren voor Latijns Servisch, alleen wat de stem kent", () => {
    assert.deepEqual(candidatesFor(["en-US", "sr-RS", "hr-HR"], "sr", "latn"), [
      { locale: "sr-RS", transform: "sr_cyrillic" },
      { locale: "hr-HR", transform: "" },
    ]);
    assert.deepEqual(candidatesFor(["sr-Latn-RS"], "sr", "latn"), [{ locale: "sr-Latn-RS", transform: "" }]);
    assert.deepEqual(candidatesFor(["en-US", "nl-BE", "nl-NL"], "nl", ""), [
      { locale: "nl-NL", transform: "" }, { locale: "nl-BE", transform: "" },
    ]);
  });

  test("voorlezen start een check op de achtergrond, één keer, als systeemverbruik", async () => {
    const body = { text: "Wit is {sr:bile}.", base_lang: "nl-NL", voice: "en-US-AvaMultilingualNeural" };
    const first = await tts(devToken, body);
    assert.equal(first.status, 200);
    assert.equal(decodeURIComponent(first.headers["x-tts-checks"]), "nl|;sr|latn");
    await checksIdle();

    const { rows: ok } = await pool.query(
      `SELECT lang, script, locale, transform FROM speech_voice_checks
       WHERE voice = 'en-US-AvaMultilingualNeural' AND ok ORDER BY lang`);
    assert.deepEqual(ok, [
      { lang: "nl", script: "", locale: "nl-NL", transform: "" },
      { lang: "sr", script: "latn", locale: "sr-RS", transform: "sr_cyrillic" },
    ]);
    const { rows: probes } = await pool.query(
      `SELECT kind, status FROM speech_usage WHERE user_id IS NULL AND source = 'probe'`);
    assert.ok(probes.length >= 4);
    assert.ok(probes.every((p) => p.status === "settled"));
    assert.equal((await rowsFor(dev.id)).length, 1); // alleen het voorlezen zelf

    azureCalls = [];
    const second = await tts(devToken, body);
    assert.equal(second.headers["x-tts-checks"], "");
    // Native stem gaat voor de (goedgekeurde) hoofdstem.
    assert.equal(decodeURIComponent(second.headers["x-tts-langs"]), "sr:bile=sr-RS@sr-RS-SophieNeural");
    assert.equal(azureCalls.filter((c) => c.url.includes("stt.speech")).length, 0);
  });

  test("mislukte check wordt niet bij elk verzoek herhaald", async () => {
    // Fenna kent geen Servisch: 'unsupported', geen opslag → wel elke keer
    // zonder Azure-kosten. Een taal die wél geprobeerd en afgekeurd is, blijft
    // afgekeurd tot de check verloopt.
    await pool.query(
      `INSERT INTO speech_voice_checks (voice, lang, script, locale, sample, score, ok)
       VALUES ('en-US-AvaMultilingualNeural', 'hr', '', 'hr-HR', 'x', 0.1, false)`);
    azureCalls = [];
    const res = await tts(devToken, { text: "{hr:kava}", base_lang: "en-US", voice: "en-US-AvaMultilingualNeural" });
    assert.equal(res.status, 200);
    assert.doesNotMatch(decodeURIComponent(res.headers["x-tts-checks"]), /hr\|/);
  });

  test("POST /azure/check: alle manieren, uitslag bewaard", async () => {
    const res = await request(app).post("/v2/speech-lab/azure/check").set(auth(devToken))
      .send({ voice: "en-US-AvaMultilingualNeural", lang: "sr", script: "latn" });
    assert.equal(res.status, 200);
    assert.equal(res.body.status, "ok");
    assert.deepEqual(res.body.best, { locale: "sr-RS", transform: "sr_cyrillic", score: 1 });
    // hr-HR is ook geprobeerd (all), herkenner sr-RS hoort het Latijns terug.
    assert.equal(res.body.results.length, 2);

    const list = await request(app).get("/v2/speech-lab/azure/checks")
      .query({ voice: "en-US-AvaMultilingualNeural" }).set(auth(devToken));
    assert.equal(list.status, 200);
    assert.equal(list.body.checks.filter((c) => c.lang === "sr").length, 2);

    const denied = await request(app).post("/v2/speech-lab/azure/check").set(auth(otherToken))
      .send({ voice: "en-US-AvaMultilingualNeural", lang: "sr" });
    assert.equal(denied.status, 404);
  });

  test("gelijke score: de eigen taal wint van een buurtaal", async () => {
    for (const [locale, transform] of [["sr-RS", "sr_cyrillic"], ["bs-BA", ""]]) {
      await pool.query(
        `INSERT INTO speech_voice_checks (voice, lang, script, locale, transform, sample, score, ok)
         VALUES ('en-US-AvaMultilingualNeural', 'sr', 'latn', $1, $2, 'x', 1, true)`, [locale, transform]);
    }
    // Servisch gaat nu naar een native stem; de uitslag telt nog voor
    // talen zonder eigen stem, dus hier rechtstreeks.
    const { checked } = await checkedNow({ name: "en-US-AvaMultilingualNeural" }, [], [{ lang: "sr", script: "latn" }]);
    assert.equal(checked.get("sr|latn").locale, "sr-RS");
  });

  test("lang_voices: native stem in hetzelfde verzoek, onjuiste stem 400", async () => {
    const ok = await tts(devToken, {
      text: "Wit is {sr:bile}.", base_lang: "nl-NL", voice: "en-US-AvaMultilingualNeural",
      lang_voices: { sr: "sr-RS-SophieNeural" },
    });
    assert.equal(ok.status, 200);
    assert.match(mp3Calls().at(-1).init.body, /<voice name="sr-RS-SophieNeural">биле<\/voice>/);
    assert.match(decodeURIComponent(ok.headers["x-tts-langs"]), /sr:bile=sr-RS@sr-RS-SophieNeural/);

    const wrong = await tts(devToken, {
      text: "{sr:bile}", base_lang: "nl-NL", voice: "en-US-AvaMultilingualNeural",
      lang_voices: { sr: "nl-NL-FennaNeural" },
    });
    assert.equal(wrong.status, 400);
  });

  test("taal zonder herkenner: no_recognizer", async () => {
    const res = await request(app).post("/v2/speech-lab/azure/check").set(auth(devToken))
      .send({ voice: "en-US-AvaMultilingualNeural", lang: "hr" });
    assert.equal(res.status, 200);
    assert.equal(res.body.status, "no_recognizer");
  });
});

describe("stiltes knippen", () => {
  test("begin en eind weg, lange pauze ingekort", () => {
    const wav = makeWav([["sil", 1000], ["tone", 500], ["sil", 1000], ["tone", 500], ["sil", 1000]]);
    const samples = parseWav(wav);
    const { samples: out, speech } = trimSilence(samples);
    assert.equal(speech, true);
    const ms = (out.length / 16000) * 1000;
    // Van 4 s naar: 2 × 500 ms toon + 4 × 150 ms marge + 200 ms pauze = 1,8 s.
    assert.ok(ms > 1700 && ms < 1950, `${ms} ms`);
  });

  test("alleen ruis = geen spraak", () => {
    const { speech } = trimSilence(parseWav(makeWav([["sil", 2000]])));
    assert.equal(speech, false);
  });

  test("constant hard geluid (auto) telt als stilte, spraak erboven niet", () => {
    // Ruisvloer hoog: de toon moet er duidelijk bovenuit komen.
    const samples = parseWav(makeWav([["sil", 1500], ["tone", 400], ["sil", 1500]]));
    const loud = samples.map((v) => v * 20); // "motorgeluid" ×20, toon clipt
    const { samples: out } = trimSilence(Int16Array.from(loud, (v) => Math.max(-32768, Math.min(32767, v))));
    const ms = (out.length / 16000) * 1000;
    assert.ok(ms < 1000, `${ms} ms`);
  });

  test("geen 16 kHz mono PCM: fout", () => {
    const wav = makeWav([["tone", 100]]);
    wav.writeUInt32LE(8000, 24);
    assert.throws(() => parseWav(wav), /16 kHz/);
  });
});

describe("POST /speech-lab/azure/stt", () => {
  const stt = (t, wav, lang = "nl-NL") => request(app).post(`/v2/speech-lab/azure/stt?lang=${lang}`)
    .set(auth(t)).set("Content-Type", "audio/wav").send(wav);

  test("herkent, rekent na het knippen", async () => {
    const res = await stt(devToken, makeWav([["sil", 2000], ["tone", 1200], ["sil", 3000]]));
    assert.equal(res.status, 200);
    assert.equal(res.body.alternatives[0].transcript, "Hallo wereld.");
    assert.equal(res.body.alternatives.length, 2);
    assert.ok(res.body.sent_ms < res.body.recorded_ms / 3);
    assert.equal(res.body.seconds, 2);
    const [row] = await rowsFor(dev.id);
    assert.equal(row.kind, "stt");
    assert.equal(row.status, "settled");
    assert.equal(row.audio_seconds, 2);
  });

  test("alleen stilte: niets naar Azure, niets geboekt", async () => {
    const res = await stt(devToken, makeWav([["sil", 3000]]));
    assert.equal(res.status, 200);
    assert.equal(res.body.status, "NoSpeech");
    assert.equal(azureCalls.filter((c) => c.url.includes("stt.speech")).length, 0);
    assert.equal((await rowsFor(dev.id)).length, 0);
  });

  test("verkeerd formaat 415, verkeerde taal 400, andere gebruiker 404", async () => {
    const bad = makeWav([["tone", 500]]);
    bad.writeUInt32LE(8000, 24);
    assert.equal((await stt(devToken, bad)).status, 415);
    assert.equal((await stt(devToken, makeWav([["tone", 500]]), "nl")).status, 400);
    assert.equal((await stt(otherToken, makeWav([["tone", 500]]))).status, 404);
    assert.equal(azureCalls.filter((c) => c.url.includes("stt.speech")).length, 0);
  });

  test("plafond per maand: daarboven 429 stt_cap, niets naar Azure", async () => {
    const prev = process.env.SPEECH_STT_MONTHLY_SECONDS;
    process.env.SPEECH_STT_MONTHLY_SECONDS = "3";
    try {
      const wav = makeWav([["sil", 500], ["tone", 1200], ["sil", 500]]);
      assert.equal((await stt(devToken, wav)).status, 200); // 2 s
      const before = azureCalls.length;
      const res = await stt(devToken, wav); // 2 + 2 > 3
      assert.equal(res.status, 429);
      assert.equal(res.body.code, "stt_cap");
      assert.equal(azureCalls.length, before);
      assert.equal((await rowsFor(dev.id)).length, 1);
    } finally {
      if (prev === undefined) delete process.env.SPEECH_STT_MONTHLY_SECONDS;
      else process.env.SPEECH_STT_MONTHLY_SECONDS = prev;
    }
  });
});
