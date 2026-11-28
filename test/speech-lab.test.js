// Spraak-testlab (/speech-lab/*): alleen het developer-account, talen alleen
// uit wat de client meestuurt. Draait met AI_PROVIDER=fake.
import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import app from "../src/app.js";
import { pool } from "../src/db.js";
import { resetFake, setFakeHandler, fakeCalls } from "../src/ai/drivers/fake.js";
import { tokenFor, createUser, cleanupUser, closePool } from "./helpers.js";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { speechLabLogFile } from "../src/routes/speechLab.js";

// De logmap wijst in de tests naar een tijdelijke map.
const logDir = await mkdtemp(path.join(os.tmpdir(), "speech-lab-"));
process.env.SPEECH_LAB_LOG_DIR = logDir;

let dev, devToken, other, otherToken, prevEnv;
const auth = (t) => ({ Authorization: `Bearer ${t}` });
const post = (t, path, body) => request(app).post(`/v2/speech-lab${path}`).set(auth(t)).send(body);

before(async () => {
  dev = await createUser();
  devToken = tokenFor(dev.id);
  other = await createUser();
  otherToken = tokenFor(other.id);
  prevEnv = process.env.SPEECH_LAB_USERS;
  process.env.SPEECH_LAB_USERS = dev.username;
});

beforeEach(() => resetFake());

after(async () => {
  if (prevEnv === undefined) delete process.env.SPEECH_LAB_USERS;
  else process.env.SPEECH_LAB_USERS = prevEnv;
  for (const u of [dev, other]) await cleanupUser(u.id);
  await rm(logDir, { recursive: true, force: true });
  await closePool();
});

describe("toegang", () => {
  test("andere gebruiker krijgt 404 en geen AI-call", async () => {
    const res = await post(otherToken, "/mark-languages", { text: "hoi", languages: ["nl", "sr"] });
    assert.equal(res.status, 404);
    assert.equal(fakeCalls.length, 0);
  });

  test("zonder token 401", async () => {
    const res = await request(app).post("/v2/speech-lab/complete-check").send({ transcript: "x" });
    assert.equal(res.status, 401);
  });
});

describe("POST /speech-lab/mark-languages", () => {
  test("segmenten alleen in de meegegeven talen", async () => {
    setFakeHandler(() => ({ segments: [
      { text: "je gebruikt ", lang: "nl" },
      { text: "bile", lang: "sr" },
      { text: " (stiekem)", lang: "de" },
    ] }));
    const res = await post(devToken, "/mark-languages", { text: "je gebruikt bile", languages: ["nl", "sr"] });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.segments, [{ text: "je gebruikt ", lang: "nl" }, { text: "bile", lang: "sr" }]);
    assert.equal(fakeCalls.at(-1).purpose, "speech_lab");
    const { rows } = await pool.query(`SELECT purpose FROM ai_usage WHERE user_id = $1`, [dev.id]);
    assert.ok(rows.some((r) => r.purpose === "speech_lab"));
  });

  test("één taal: geen AI-call", async () => {
    const res = await post(devToken, "/mark-languages", { text: "hallo", languages: ["nl"] });
    assert.deepEqual(res.body.segments, [{ text: "hallo", lang: "nl" }]);
    assert.equal(fakeCalls.length, 0);
  });

  test("ongeldige taalcode 400", async () => {
    const res = await post(devToken, "/mark-languages", { text: "x", languages: ["nl", "<script>"] });
    assert.equal(res.status, 400);
  });
});

describe("POST /speech-lab/interpret", () => {
  test("geeft tekst, segmenten en notitie terug", async () => {
    setFakeHandler(({ data }) => {
      assert.equal(data.recognizer_lang, "nl-NL");
      assert.equal(data.context, "wanneer bile?");
      return {
        unknown_words: [
          { heard: "bille", candidate: "bile", lang: "sr", why: "geen Nederlands woord" },
          { heard: "x", candidate: "", lang: "de", why: "taal niet gevraagd" },
        ],
        text: "bile", segments: [{ text: "bile", lang: "sr" }],
        logical: false, meant: "bile bij vrouwelijk meervoud", note: "bille → bile",
      };
    });
    const res = await post(devToken, "/interpret", {
      alternatives: [{ transcript: "bille", confidence: 0.6 }],
      recognizer_lang: "nl-NL", languages: ["nl", "sr"], context: "wanneer bile?",
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.text, "bile");
    assert.deepEqual(res.body.segments, [{ text: "bile", lang: "sr" }]);
    assert.deepEqual(res.body.unknown_words,
      [{ heard: "bille", candidate: "bile", lang: "sr", why: "geen Nederlands woord" }]);
    assert.equal(res.body.logical, false);
    assert.equal(res.body.meant, "bile bij vrouwelijk meervoud");
  });

  test("logisch: geen 'bedoeld'", async () => {
    setFakeHandler(() => ({
      unknown_words: [], text: "bili", segments: [], logical: true, meant: "iets", note: "",
    }));
    const res = await post(devToken, "/interpret", {
      alternatives: [{ transcript: "bili" }], recognizer_lang: "nl", languages: ["nl", "sr"],
    });
    assert.equal(res.body.logical, true);
    assert.equal(res.body.meant, "");
  });

  test("zonder alternatieven 400", async () => {
    const res = await post(devToken, "/interpret", { alternatives: [], recognizer_lang: "nl", languages: ["nl"] });
    assert.equal(res.status, 400);
  });
});

describe("POST /speech-lab/complete-check", () => {
  test("oordeel van de AI", async () => {
    setFakeHandler(() => ({ complete: false, reason: "eindigt op 'en'" }));
    const res = await post(devToken, "/complete-check", { transcript: "bile bij mannelijk en" });
    assert.equal(res.status, 200);
    assert.equal(res.body.complete, false);
  });
});

describe("POST /speech-lab/log", () => {
  test("schrijft een JSON-regel naar het dagbestand", async () => {
    const res = await post(devToken, "/log", {
      section: "3c", run: "r1", lines: ["0.00 s  start", "1.20 s  herkenner: speechstart"],
      meta: { ua: "Android Chrome" },
    });
    assert.equal(res.status, 204);
    const file = speechLabLogFile();
    assert.ok(file.startsWith(logDir));
    const last = JSON.parse((await readFile(file, "utf8")).trim().split("\n").at(-1));
    assert.equal(last.section, "3c");
    assert.deepEqual(last.lines, ["0.00 s  start", "1.20 s  herkenner: speechstart"]);
    assert.equal(last.meta.ua, "Android Chrome");
  });

  test("andere gebruiker 404, lege regels 400", async () => {
    assert.equal((await post(otherToken, "/log", { section: "x", run: "r", lines: ["a"] })).status, 404);
    assert.equal((await post(devToken, "/log", { section: "x", run: "r", lines: [] })).status, 400);
  });
});
