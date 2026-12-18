// Eigen foto's en geluid (migratie 054): uploaden met limieten per account,
// geluid omzetten naar m4a, en media op een kaart zetten via PUT /cards/:id.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import request from "supertest";

// Eigen MEDIA_DIR: testbestanden horen niet in backend/media (dat gaat naar
// de server). Vóór het importeren van de app zetten.
const DIR = await fs.mkdtemp(path.join(os.tmpdir(), "gf-media-test-"));
process.env.MEDIA_DIR = DIR;
const { default: app } = await import("../src/app.js");
const { pool } = await import("../src/db.js");
const {
  tokenFor, createUser, createDeck, createCardWith, createAcceptedShare,
  cleanupUser, closePool, grantProduct,
} = await import("./helpers.js");

const ffmpeg = (args) => execFileSync("ffmpeg", ["-v", "error", "-y", ...args]);
const fixture = async (name, args) => {
  const file = path.join(DIR, name);
  ffmpeg([...args, file]);
  return fs.readFile(file);
};

let free, pro, reader, deck, card, jpeg, tinyJpeg, png, shortMp3, longWav, webm;

before(async () => {
  free = await createUser();
  pro = await createUser();
  reader = await createUser();
  await grantProduct(pro.id, "pro");
  deck = await createDeck(free.id);
  card = await createCardWith(deck.id, "Welke vogel?", "Merel");
  await createAcceptedShare(deck.id, free.id, reader.id, { kind: "subscribed" });

  jpeg = await fixture("a.jpg", ["-f", "lavfi", "-i", "testsrc=size=320x240", "-frames:v", "1"]);
  tinyJpeg = await fixture("tiny.jpg", ["-f", "lavfi", "-i", "color=c=green:size=64x48", "-frames:v", "1"]);
  png = await fixture("a.png", ["-f", "lavfi", "-i", "testsrc=size=32x24", "-frames:v", "1"]);
  shortMp3 = await fixture("a.mp3", ["-f", "lavfi", "-i", "sine=f=440:d=3", "-b:a", "128k"]);
  webm = await fixture("a.webm", ["-f", "lavfi", "-i", "sine=f=660:d=2", "-c:a", "libopus"]);
  longWav = await fixture("a.wav", ["-f", "lavfi", "-i", "sine=f=440:d=10"]); // ~880 KB
});

after(async () => {
  for (const u of [free, pro, reader]) await cleanupUser(u.id);
  await closePool();
  await fs.rm(DIR, { recursive: true, force: true });
});

const upload = (user, kind, body) => request(app)
  .post(`/v2/media?kind=${kind}`)
  .set("Authorization", `Bearer ${tokenFor(user.id)}`)
  .set("X-Client-Build", "999999")
  .set("Content-Type", "application/octet-stream")
  .send(body);

const putMedia = (user, media) => request(app)
  .put(`/v2/cards/${card.id}`)
  .set("Authorization", `Bearer ${tokenFor(user.id)}`)
  .set("X-Client-Build", "999999")
  .send({ media });

describe("POST /media", () => {
  test("zonder token: 401, en de body wordt niet gelezen", async () => {
    const res = await request(app).post("/v2/media?kind=image")
      .set("X-Client-Build", "999999").send(jpeg);
    assert.equal(res.status, 401);
  });

  test("een JPEG komt erin met afmetingen en hash", async () => {
    const res = await upload(free, "image", jpeg);
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(res.body.ext, "jpg");
    assert.equal(res.body.w, 320);
    assert.equal(res.body.h, 240);
    assert.match(res.body.id, /^[0-9a-f]{64}$/);
    const served = await request(app).get(`/media/${res.body.id}.jpg`);
    assert.equal(served.status, 200);
    assert.equal(served.headers["content-type"], "image/jpeg");
  });

  test("geen JPEG/WebP (png) → invalid_image", async () => {
    const res = await upload(free, "image", png);
    assert.equal(res.status, 400);
    assert.equal(res.body.code, "invalid_image");
  });

  test("te groot voor gratis (200 KB) → too_large, Pro mag 500 KB", async () => {
    const big = Buffer.concat([jpeg, Buffer.alloc(250 * 1024)]);
    const res = await upload(free, "image", big);
    assert.equal(res.status, 413);
    assert.equal(res.body.code, "too_large");
    assert.equal(res.body.max, 200 * 1024);
    const ok = await upload(pro, "image", big);
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
  });

  test("mp3 en webm worden m4a", async () => {
    for (const body of [shortMp3, webm]) {
      const res = await upload(free, "audio", body);
      assert.equal(res.status, 201, JSON.stringify(res.body));
      assert.equal(res.body.ext, "m4a");
      const file = await fs.readFile(path.join(DIR, `${res.body.id}.m4a`));
      assert.equal(file.toString("latin1", 4, 8), "ftyp");
    }
  });

  test("geluid groter dan de limiet → too_large (niet stilletjes ingekort)", async () => {
    const res = await upload(free, "audio", longWav);
    assert.equal(res.status, 413);
    assert.equal(res.body.code, "too_large");
  });

  test("een afspeellijst (HLS) is geen geluid", async () => {
    const m3u8 = Buffer.from("#EXTM3U\n#EXTINF:1,\nfile:///etc/passwd\n");
    const res = await upload(free, "audio", m3u8);
    assert.equal(res.status, 400);
    assert.equal(res.body.code, "invalid_audio");
  });

  test("opslag vol → quota", async () => {
    const user = await createUser();
    try {
      await pool.query(
        `INSERT INTO media_uploads (user_id, media_id, ext, kind, bytes)
         VALUES ($1, $2, 'jpg', 'image', $3)`,
        [user.id, "ef".repeat(32), 10 * 1024 * 1024 - 100]
      );
      const res = await upload(user, "image", jpeg);
      assert.equal(res.status, 413);
      assert.equal(res.body.code, "quota");
      const usage = await request(app).get("/v2/media/usage")
        .set("Authorization", `Bearer ${tokenFor(user.id)}`)
        .set("X-Client-Build", "999999");
      assert.equal(usage.status, 200);
      assert.equal(usage.body.total, 10 * 1024 * 1024);
      assert.equal(usage.body.file_max, 200 * 1024);
      assert.equal(usage.body.large, false);
    } finally {
      await cleanupUser(user.id);
    }
  });
});

describe("PUT /cards/:id { media }", () => {
  test("eigen upload op de kaart; soort en afmetingen komen van de server", async () => {
    const up = (await upload(free, "image", jpeg)).body;
    const res = await putMedia(free, {
      question: [{ id: up.id, ext: "jpg", kind: "audio", w: 9999 }],
      answer: [],
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body.media, {
      question: [{ id: up.id, ext: "jpg", kind: "image", w: 320, h: 240 }],
      answer: [],
    });
  });

  test("andermans of onbekende hash → unknown_media", async () => {
    const res = await putMedia(free, { question: [{ id: "12".repeat(32), ext: "jpg" }] });
    assert.equal(res.status, 400);
    assert.equal(res.body.code, "unknown_media");
  });

  test("wat al op de kaart stond blijft staan, met naamsvermelding", async () => {
    const credit = { author: "Iemand", license: "CC BY 4.0", source: "https://commons.wikimedia.org/wiki/File:X.jpg" };
    const item = { id: "34".repeat(32), ext: "m4a", kind: "audio", credit };
    await pool.query(`UPDATE cards SET media = $2::jsonb WHERE id = $1`,
      [card.id, JSON.stringify({ question: [], answer: [item] })]);
    const res = await putMedia(free, { question: [], answer: [{ id: item.id, ext: "m4a", autoplay: true }] });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body.media.answer, [{ ...item, autoplay: true }]);
  });

  test("voorvertoning: eigen kleine upload, afmetingen van de server", async () => {
    const up = (await upload(free, "image", jpeg)).body;
    const pv = (await upload(free, "image", tinyJpeg)).body;
    assert.ok(pv.bytes <= 4096, `testvoorvertoning is ${pv.bytes} bytes`);
    const res = await putMedia(free, {
      question: [{ id: up.id, ext: "jpg", preview: { id: pv.id, ext: "jpg", w: 1 } }],
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body.media.question[0].preview, { id: pv.id, ext: "jpg", w: 64, h: 48 });

    // Oudere app stuurt geen preview mee: blijft staan. null: weg.
    const kept = await putMedia(free, { question: [{ id: up.id, ext: "jpg" }] });
    assert.equal(kept.body.media.question[0].preview.id, pv.id);
    const gone = await putMedia(free, { question: [{ id: up.id, ext: "jpg", preview: null }] });
    assert.equal(gone.body.media.question[0].preview, undefined);
  });

  test("voorvertoning te groot, van een ander of kapot → 400", async () => {
    const up = (await upload(free, "image", jpeg)).body;
    assert.ok(up.bytes > 4096, `testfoto is ${up.bytes} bytes`);
    const big = await putMedia(free, { question: [{ id: up.id, ext: "jpg", preview: { id: up.id, ext: "jpg" } }] });
    assert.equal(big.status, 400);
    assert.equal(big.body.code, "preview_too_large");
    const other = await putMedia(free, { question: [{ id: up.id, ext: "jpg", preview: { id: "56".repeat(32), ext: "jpg" } }] });
    assert.equal(other.body.code, "unknown_media");
    assert.equal((await putMedia(free, { question: [{ id: up.id, ext: "jpg", preview: { id: "x" } }] })).status, 400);
  });

  test("null of alles leeg → geen media", async () => {
    assert.equal((await putMedia(free, { question: [], answer: [] })).body.media, null);
    assert.equal((await putMedia(free, null)).body.media, null);
  });

  test("een lezer zonder schrijfrecht kan niets zetten", async () => {
    const up = (await upload(reader, "image", jpeg)).body;
    const res = await putMedia(reader, { question: [{ id: up.id, ext: "jpg" }] });
    assert.equal(res.status, 404);
  });

  test("ongeldige vorm → 400", async () => {
    assert.equal((await putMedia(free, { question: "x" })).status, 400);
    assert.equal((await putMedia(free, { other: [] })).status, 400);
    assert.equal((await putMedia(free, { question: [{ id: "x", ext: "jpg" }] })).status, 400);
  });

  test("telt mee voor de opslag zolang het op een kaart staat", async () => {
    const user = await createUser();
    try {
      const d = await createDeck(user.id);
      const c = await createCardWith(d.id, "v", "a");
      const up = (await upload(user, "image", jpeg)).body;
      // Ouder dan een etmaal en nergens gebruikt: telt niet.
      await pool.query(`UPDATE media_uploads SET created_at = NOW() - INTERVAL '2 days' WHERE user_id = $1`, [user.id]);
      const usage = () => request(app).get("/v2/media/usage")
        .set("Authorization", `Bearer ${tokenFor(user.id)}`).set("X-Client-Build", "999999");
      assert.equal((await usage()).body.used, 0);
      await request(app).put(`/v2/cards/${c.id}`)
        .set("Authorization", `Bearer ${tokenFor(user.id)}`).set("X-Client-Build", "999999")
        .send({ media: { question: [{ id: up.id, ext: "jpg" }] } });
      assert.equal((await usage()).body.used, up.bytes);
    } finally {
      await cleanupUser(user.id);
    }
  });
});

describe("lokaal op productie (dev.sh): meteen naar de server", () => {
  test("het bestand komt ook in de doelmap", async () => {
    const target = await fs.mkdtemp(path.join(os.tmpdir(), "gf-media-push-"));
    Object.assign(process.env, {
      MEDIA_PUSH_TARGET: `${target}/`, MEDIA_PUSH_KEY: "/dev/null",
      MEDIA_PUSH_OWNER: os.userInfo().username,
    });
    try {
      const res = await upload(free, "audio", shortMp3);
      assert.equal(res.status, 201, JSON.stringify(res.body));
      await fs.access(path.join(target, `${res.body.id}.m4a`));
    } finally {
      delete process.env.MEDIA_PUSH_TARGET;
      delete process.env.MEDIA_PUSH_KEY;
      delete process.env.MEDIA_PUSH_OWNER;
      await fs.rm(target, { recursive: true, force: true });
    }
  });

  test("lukt dat niet, dan geen upload (502 push_failed)", async () => {
    Object.assign(process.env, {
      MEDIA_PUSH_TARGET: "/bestaat/niet/", MEDIA_PUSH_KEY: "/dev/null",
      MEDIA_PUSH_OWNER: os.userInfo().username,
    });
    try {
      const other = Buffer.concat([jpeg, Buffer.from("x")]); // andere hash
      const res = await upload(free, "image", other);
      assert.equal(res.status, 502);
      assert.equal(res.body.code, "push_failed");
    } finally {
      delete process.env.MEDIA_PUSH_TARGET;
      delete process.env.MEDIA_PUSH_KEY;
      delete process.env.MEDIA_PUSH_OWNER;
    }
  });
});

describe("opslag na deck verwijderen", () => {
  test("een verwijderd deck telt meteen niet meer mee, ook niet als het voor volgers blijft", async () => {
    const user = await createUser();
    const follower = await createUser();
    try {
      const usage = async () => (await request(app).get("/v2/media/usage")
        .set("Authorization", `Bearer ${tokenFor(user.id)}`).set("X-Client-Build", "999999")).body.used;
      const del = (deckId) => request(app).delete(`/v2/decks/${deckId}`)
        .set("Authorization", `Bearer ${tokenFor(user.id)}`).set("X-Client-Build", "999999");
      const put = (cardId, id) => request(app).put(`/v2/cards/${cardId}`)
        .set("Authorization", `Bearer ${tokenFor(user.id)}`).set("X-Client-Build", "999999")
        .send({ media: { question: [{ id, ext: "jpg" }] } });

      const up = (await upload(user, "image", jpeg)).body;
      await pool.query(`UPDATE media_uploads SET created_at = NOW() - INTERVAL '2 days' WHERE user_id = $1`, [user.id]);
      const own = await createDeck(user.id);
      const shared = await createDeck(user.id);
      const c1 = await createCardWith(own.id, "v", "a");
      const c2 = await createCardWith(shared.id, "v", "a");
      await createAcceptedShare(shared.id, user.id, follower.id, { kind: "subscribed" });
      assert.equal((await put(c1.id, up.id)).status, 200);
      assert.equal((await put(c2.id, up.id)).status, 200);
      assert.equal(await usage(), up.bytes);

      assert.equal((await del(own.id)).status, 200);
      assert.equal(await usage(), up.bytes, "staat nog in het gedeelde deck");
      const res = await del(shared.id);
      // Gevolgd: het deck gaat over naar de volger (besluit 2026-12-17).
      assert.equal(res.body.orphaned, false);
      assert.equal(res.body.transferred_to, follower.username);
      assert.equal(await usage(), 0);
    } finally {
      await cleanupUser(follower.id);
      await cleanupUser(user.id);
    }
  });
});

describe("een foto hoort bij zijn kaart: weg met de kaart", () => {
  const H = { "X-Client-Build": "999999" };
  const auth = (u) => ({ ...H, Authorization: `Bearer ${tokenFor(u.id)}` });
  const fileOf = (up) => path.join(DIR, `${up.id}.${up.ext}`);
  const exists = (f) => fs.access(f).then(() => true, () => false);
  // releaseMedia loopt na het antwoord; even wachten.
  async function settled(f, want) {
    for (let i = 0; i < 50; i++) {
      if ((await exists(f)) === want) return true;
      await new Promise((r) => setTimeout(r, 20));
    }
    return (await exists(f)) === want;
  }
  // Elke test een eigen foto (andere hash), zodat ze elkaar niet raken.
  let n = 0;
  const freshJpeg = () => Buffer.concat([jpeg, Buffer.from(`uniek-${Date.now()}-${n++}`)]);
  const attach = (u, cardId, up) => request(app).put(`/v2/cards/${cardId}`).set(auth(u))
    .send({ media: { question: [{ id: up.id, ext: up.ext }] } });

  let user, follower;
  before(async () => { user = await createUser(); follower = await createUser(); });
  after(async () => { await cleanupUser(follower.id); await cleanupUser(user.id); });

  test("kaart verwijderen → bestand en uploadrij weg", async () => {
    const d = await createDeck(user.id);
    const c = await createCardWith(d.id, "v", "a");
    const up = (await upload(user, "image", freshJpeg())).body;
    assert.equal((await attach(user, c.id, up)).status, 200);
    assert.equal((await request(app).delete(`/v2/cards/${c.id}`).set(auth(user))).status, 200);
    assert.ok(await settled(fileOf(up), false), "bestand weg");
    const { rowCount } = await pool.query(`SELECT 1 FROM media_uploads WHERE media_id = $1`, [up.id]);
    assert.equal(rowCount, 0);
  });

  test("dezelfde foto op twee kaarten: pas weg als de laatste weg is", async () => {
    const d = await createDeck(user.id);
    const c1 = await createCardWith(d.id, "v1", "a");
    const c2 = await createCardWith(d.id, "v2", "a");
    const up = (await upload(user, "image", freshJpeg())).body;
    await attach(user, c1.id, up);
    await attach(user, c2.id, up);
    await request(app).delete(`/v2/cards/${c1.id}`).set(auth(user));
    assert.ok(await settled(fileOf(up), true), "nog op c2");
    await request(app).post(`/v2/cards/bulk-delete`).set(auth(user)).send({ card_ids: [c2.id] });
    assert.ok(await settled(fileOf(up), false), "nu weg");
  });

  test("de voorvertoning gaat mee weg, en de veegronde laat hem staan zolang de kaart er is", async () => {
    const d = await createDeck(user.id);
    const c = await createCardWith(d.id, "v", "a");
    const up = (await upload(user, "image", freshJpeg())).body;
    const pv = (await upload(user, "image", Buffer.concat([tinyJpeg, Buffer.from(`pv-${n++}`)]))).body;
    const res = await request(app).put(`/v2/cards/${c.id}`).set(auth(user))
      .send({ media: { question: [{ id: up.id, ext: up.ext, preview: { id: pv.id, ext: pv.ext } }] } });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    await pool.query(`UPDATE media_uploads SET created_at = NOW() - INTERVAL '2 days' WHERE media_id = ANY($1)`,
      [[up.id, pv.id]]);
    const { sweepUnusedMedia } = await import("../src/utils/mediaCleanup.js");
    await sweepUnusedMedia();
    assert.ok(await exists(fileOf(pv)), "voorvertoning in gebruik: blijft");
    await request(app).delete(`/v2/cards/${c.id}`).set(auth(user));
    assert.ok(await settled(fileOf(pv), false), "voorvertoning weg met de kaart");
    assert.ok(await settled(fileOf(up), false));
  });

  test("foto van de kaart halen → weg", async () => {
    const d = await createDeck(user.id);
    const c = await createCardWith(d.id, "v", "a");
    const up = (await upload(user, "image", freshJpeg())).body;
    await attach(user, c.id, up);
    const res = await request(app).put(`/v2/cards/${c.id}`).set(auth(user)).send({ media: null });
    assert.equal(res.status, 200);
    assert.ok(await settled(fileOf(up), false));
  });

  test("deck verwijderen: weg; gedeeld deck (over naar de volger): blijft", async () => {
    const own = await createDeck(user.id);
    const shared = await createDeck(user.id);
    const c1 = await createCardWith(own.id, "v", "a");
    const c2 = await createCardWith(shared.id, "v", "a");
    await createAcceptedShare(shared.id, user.id, follower.id, { kind: "subscribed" });
    const up1 = (await upload(user, "image", freshJpeg())).body;
    const up2 = (await upload(user, "image", freshJpeg())).body;
    await attach(user, c1.id, up1);
    await attach(user, c2.id, up2);
    await request(app).delete(`/v2/decks/${own.id}`).set(auth(user));
    assert.ok(await settled(fileOf(up1), false), "eigen deck: weg");
    const res = await request(app).delete(`/v2/decks/${shared.id}`).set(auth(user));
    assert.equal(res.body.orphaned, false, "over naar de volger");
    assert.ok(await settled(fileOf(up2), true), "volger houdt de foto");
  });

  test("een bestand zonder uploadrij (vogeldeck) blijft altijd staan", async () => {
    const id = "9e".repeat(32);
    const file = path.join(DIR, `${id}.webp`);
    await fs.writeFile(file, "RIFF-vogel");
    const d = await createDeck(user.id);
    const c = await createCardWith(d.id, "v", "a");
    await pool.query(`UPDATE cards SET media = $2::jsonb WHERE id = $1`,
      [c.id, JSON.stringify({ question: [{ id, ext: "webp", kind: "image" }], answer: [] })]);
    await request(app).delete(`/v2/cards/${c.id}`).set(auth(user));
    await new Promise((r) => setTimeout(r, 200));
    assert.ok(await exists(file));
  });

  test("dagelijkse veegronde: oude losse upload weg, verse blijft", async () => {
    const { sweepUnusedMedia } = await import("../src/utils/mediaCleanup.js");
    const old = (await upload(user, "image", freshJpeg())).body;
    const fresh = (await upload(user, "image", freshJpeg())).body;
    await pool.query(`UPDATE media_uploads SET created_at = NOW() - INTERVAL '2 days' WHERE media_id = $1`, [old.id]);
    await sweepUnusedMedia();
    assert.equal(await exists(fileOf(old)), false);
    assert.equal(await exists(fileOf(fresh)), true);
  });
});
