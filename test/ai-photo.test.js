// Vragen maken van een foto: de foto gaat mee naar de AI maar wordt nergens
// bewaard (ai/jobImages.js). Draait op de nep-driver (AI_PROVIDER=fake).
import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import app from "../src/app.js";
import { pool } from "../src/db.js";
import { waitForJob } from "../src/ai/jobs.js";
import { jobImageCount } from "../src/ai/jobImages.js";
import { resetFake, setFakeHandler, fakeCalls } from "../src/ai/drivers/fake.js";
import { tokenFor, createUser, createDeck, grantProduct, cleanupUser, closePool } from "./helpers.js";

let owner, token, deck;
const auth = () => ({ Authorization: `Bearer ${token}` });

// Een echte (piepkleine) PNG: de server kijkt naar de bytes, niet naar het
// opgegeven type.
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
).toString("base64");

const post = (body) => request(app).post("/v2/ai/jobs").set(auth()).send(body);

before(async () => {
  owner = await createUser();
  token = tokenFor(owner.id);
  await grantProduct(owner.id);
  deck = await createDeck(owner.id, "Biologie");
});

beforeEach(() => resetFake());

after(async () => {
  await cleanupUser(owner.id);
  await closePool();
});

describe("generate met een foto", () => {
  test("foto gaat naar de AI, tekst mag leeg, en daarna is de foto weg", async () => {
    setFakeHandler(({ task, data }) => {
      if (task !== "generate") return undefined;
      assert.equal(data.photo_attached, true);
      return { cards: [{ question: "Wat doet een mitochondrium?", answer: "Energie maken" }] };
    });
    const start = await post({
      deck_id: deck.id,
      kind: "generate",
      prompt: "",
      image: { media_type: "image/png", data: PNG },
    });
    assert.equal(start.status, 202, JSON.stringify(start.body));
    await waitForJob(start.body.job.id);

    assert.equal(fakeCalls.length, 1);
    assert.deepEqual(fakeCalls[0].images, [{ mediaType: "image/png", base64Length: PNG.length }]);
    // De foto zit niet in de tekst van de vraag.
    assert.ok(!fakeCalls[0].input.includes(PNG));

    const props = await request(app).get(`/v2/ai/jobs/${start.body.job.id}/proposals`).set(auth());
    assert.equal(props.body.proposals?.length ?? props.body.length, 1);

    // Niet meer in het geheugen, en nergens in de database.
    assert.equal(jobImageCount(), 0);
    const job = await pool.query(`SELECT row_to_json(j)::text AS row FROM ai_jobs j WHERE id = $1`, [start.body.job.id]);
    assert.ok(!job.rows[0].row.includes(PNG.slice(0, 40)));
    const pr = await pool.query(`SELECT payload::text AS p FROM ai_proposals WHERE job_id = $1`, [start.body.job.id]);
    for (const r of pr.rows) assert.ok(!r.p.includes(PNG.slice(0, 40)));
  });

  test("ook bij een mislukte job is de foto weg", async () => {
    setFakeHandler(() => {
      throw new Error("kapot");
    });
    const start = await post({
      deck_id: deck.id,
      kind: "generate",
      image: { media_type: "image/png", data: PNG },
    });
    assert.equal(start.status, 202);
    await waitForJob(start.body.job.id);
    const job = await request(app).get(`/v2/ai/jobs/${start.body.job.id}`).set(auth());
    assert.equal(job.body.job?.status ?? job.body.status, "failed");
    assert.equal(jobImageCount(), 0);
  });

  test("validatie: zonder foto én zonder tekst, verkeerde soort, geen plaatje", async () => {
    assert.equal((await post({ deck_id: deck.id, kind: "generate", prompt: "" })).status, 400);
    const wrongKind = await post({
      deck_id: deck.id, kind: "knowledge", image: { media_type: "image/png", data: PNG },
    });
    assert.equal(wrongKind.status, 400);
    const notImage = await post({
      deck_id: deck.id, kind: "generate",
      image: { media_type: "image/png", data: Buffer.from("geen foto hoor").toString("base64") },
    });
    assert.equal(notImage.status, 400);
    assert.equal(notImage.body.code, "image_invalid");
    const badType = await post({
      deck_id: deck.id, kind: "generate", image: { media_type: "image/tiff", data: PNG },
    });
    assert.equal(badType.status, 400);
    assert.equal(jobImageCount(), 0);
  });

  test("een grote foto past (boven de gewone grens van 1 MB), te groot niet", async () => {
    // Geldige JPEG-kop, verder opvulling: de server kijkt alleen naar de kop.
    const big = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(2 * 1024 * 1024, 1)]);
    const ok = await post({
      deck_id: deck.id, kind: "generate", image: { media_type: "image/jpeg", data: big.toString("base64") },
    });
    assert.equal(ok.status, 202, JSON.stringify(ok.body));
    await waitForJob(ok.body.job.id);

    const huge = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(6 * 1024 * 1024, 1)]);
    const tooBig = await post({
      deck_id: deck.id, kind: "generate", image: { media_type: "image/jpeg", data: huge.toString("base64") },
    });
    assert.equal(tooBig.status, 413);
  });

  test("zonder token wordt een grote body niet eens gelezen", async () => {
    const big = Buffer.alloc(3 * 1024 * 1024, 1).toString("base64");
    const res = await request(app).post("/v2/ai/jobs").send({ image: { data: big } });
    assert.equal(res.status, 401);
  });

  test("andere routes houden hun grens van 1 MB", async () => {
    const res = await request(app).post(`/v2/decks/${deck.id}/cards`).set(auth())
      .send({ question: "x".repeat(2 * 1024 * 1024), answer: "y" });
    assert.equal(res.status, 413);
  });
});
