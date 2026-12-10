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

describe("POST /speech-lab/clip", () => {
  // 0,1 s stilte, 16 kHz mono 16-bit.
  const wav = () => {
    const pcm = 3200;
    const b = Buffer.alloc(44 + pcm);
    b.write("RIFF", 0); b.writeUInt32LE(36 + pcm, 4); b.write("WAVE", 8);
    b.write("fmt ", 12); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
    b.writeUInt32LE(16000, 24); b.writeUInt32LE(32000, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
    b.write("data", 36); b.writeUInt32LE(pcm, 40);
    return b;
  };
  const clip = (t, body, meta) => request(app)
    .post(`/v2/speech-lab/clip?meta=${encodeURIComponent(JSON.stringify(meta))}`)
    .set("Authorization", `Bearer ${t}`).set("Content-Type", "audio/wav").send(body);

  test("bewaart de opname en een regel met wat er herkend is", async () => {
    const meta = { lang: "sr-RS", when: "einde", google: { status: "NoMatch" }, used: "Azure" };
    const res = await clip(devToken, wav(), meta);
    assert.equal(res.status, 200);
    const dir = path.join(logDir, "clips", new Date().toISOString().slice(0, 10));
    const [day, id] = res.body.id.split("/");
    assert.equal(day, new Date().toISOString().slice(0, 10));
    const saved = await readFile(path.join(dir, `${id}.wav`));
    assert.equal(saved.length, 44 + 3200);
    const last = JSON.parse((await readFile(path.join(dir, "clips.jsonl"), "utf8")).trim().split("\n").at(-1));
    assert.equal(last.id, id);
    assert.equal(last.ms, 100);
    assert.equal(last.used, "Azure");
    assert.equal(last.google.status, "NoMatch");
  });

  test("de app kiest de naam; terughalen geeft dezelfde WAV", async () => {
    const res = await request(app)
      .post(`/v2/speech-lab/clip?meta=%7B%7D&id=${encodeURIComponent("2026-12-09/134527985-fe9a88")}`)
      .set("Authorization", `Bearer ${devToken}`).set("Content-Type", "audio/wav").send(wav());
    assert.equal(res.status, 200);
    assert.equal(res.body.id, "2026-12-09/134527985-fe9a88");
    const back = await request(app).get("/v2/speech-lab/clip/2026-12-09/134527985-fe9a88")
      .set("Authorization", `Bearer ${devToken}`).buffer(true).parse((r, cb) => {
        const chunks = []; r.on("data", (c) => chunks.push(c)); r.on("end", () => cb(null, Buffer.concat(chunks)));
      });
    assert.equal(back.status, 200);
    assert.equal(back.body.length, 44 + 3200);
    const other = await request(app).get("/v2/speech-lab/clip/2026-12-09/134527985-fe9a88")
      .set("Authorization", `Bearer ${otherToken}`);
    assert.equal(other.status, 404);
    const missing = await request(app).get("/v2/speech-lab/clip/2026-12-09/000000000-000000")
      .set("Authorization", `Bearer ${devToken}`);
    assert.equal(missing.status, 404);
    const bad = await request(app).post("/v2/speech-lab/clip?meta=%7B%7D&id=..%2F..%2Fx")
      .set("Authorization", `Bearer ${devToken}`).set("Content-Type", "audio/wav").send(wav());
    assert.equal(bad.status, 400);
  });

  test("andere gebruiker 404, geen WAV 415, kapotte meta 400", async () => {
    assert.equal((await clip(otherToken, wav(), {})).status, 404);
    assert.equal((await clip(devToken, Buffer.from("geen wav hoor"), {})).status, 415);
    const bad = await request(app).post("/v2/speech-lab/clip?meta=%7Bkapot")
      .set("Authorization", `Bearer ${devToken}`).set("Content-Type", "audio/wav").send(wav());
    assert.equal(bad.status, 400);
  });
});
