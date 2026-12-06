// Topo-editor: POST/PUT /topo/decks (routes/topo.js, utils/geo.js, migratie 046).
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import app from "../src/app.js";
import { pool } from "../src/db.js";
import { invalidGeometry, invalidItems, invalidMap } from "../src/utils/geo.js";
import {
  tokenFor, createUser, createDeck, createCardWith, createContact,
  createAcceptedShare, createProgress, cleanupUser, closePool,
} from "./helpers.js";

let owner, reader, ownerToken, readerToken, plainDeck;

before(async () => {
  owner = await createUser();
  reader = await createUser();
  ownerToken = tokenFor(owner.id);
  readerToken = tokenFor(reader.id);
  plainDeck = await createDeck(owner.id);
  await createContact(owner.id, reader.id);
  // Topografie is voorlopig alleen voor beheerders (routes/topo.js).
  process.env.ADMIN_USERS = `${owner.username},${reader.username}`;
});

after(async () => {
  delete process.env.ADMIN_USERS;
  await cleanupUser(reader.id);
  await cleanupUser(owner.id);
  await closePool();
});

const send = (method, path, token, body) =>
  request(app)[method](`/v2${path}`).set("Authorization", `Bearer ${token}`).send(body);

const MAP = { bbox: [3.3, 50.7, 7.3, 53.6], base: { admin4: true }, area: { name: "Nederland", key: "osm:r47796" } };
const square = (x, y) => ({ type: "Polygon", coordinates: [[[x, y], [x + 1, y], [x + 1, y + 1], [x, y + 1], [x, y]]] });
const prov = (id, name, modes = ["name", "locate"], extra = {}) => ({
  key: `osm:r${id}`, kind: "province", name, geometry: square(5, 52), modes,
  q_name: "Welke provincie?", q_locate: `Tik aan waar ${name} ligt`, ...extra,
});
const city = (id, name, modes = ["locate"]) => ({
  key: `osm:n${id}`, kind: "city", name, geometry: { type: "Point", coordinates: [5.12, 52.09] },
  hit_km: 4, modes, q_name: "Welke stad?", q_locate: `Tik aan waar ${name} ligt`,
});

describe("alleen beheerders", () => {
  test("andere gebruikers krijgen 404", async () => {
    const other = await createUser();
    try {
      const token = tokenFor(other.id);
      assert.equal((await send("get", "/topo/collection", token)).status, 404);
      assert.equal((await send("post", "/topo/decks", token, { title: "X", map: MAP, items: [] })).status, 404);
    } finally {
      await cleanupUser(other.id);
    }
  });
});

describe("validatie", () => {
  test("vormen", () => {
    assert.equal(invalidGeometry({ type: "Point", coordinates: [5, 52] }), null);
    assert.equal(invalidGeometry(square(5, 52)), null);
    assert.ok(invalidGeometry({ type: "Point", coordinates: [500, 52] }));
    assert.ok(invalidGeometry({ type: "Circle", coordinates: [5, 52] }));
    assert.ok(invalidGeometry({ type: "Polygon", coordinates: [5, 52] }));
    const big = { type: "LineString", coordinates: Array.from({ length: 2000 }, (_, i) => [5 + i / 1e4, 52.123456]) };
    assert.match(invalidGeometry(big), /larger/);
  });

  test("objecten en kaartbeeld", () => {
    assert.equal(invalidItems([prov(1, "Gelderland"), city(2, "Utrecht")]), null);
    assert.ok(invalidItems([prov(1, "A"), prov(1, "B")]), "dubbele sleutel");
    assert.ok(invalidItems([{ ...prov(1, "A"), modes: [] }]));
    assert.ok(invalidItems([{ ...prov(1, "A"), modes: ["name", "spreken"] }]));
    assert.ok(invalidItems([{ ...prov(1, "A"), key: "http://x" }]));
    assert.equal(invalidItems([{ ...prov(1, "A"), key: "osm:road.A_2" }]), null);
    assert.ok(invalidItems([{ ...prov(1, "A"), key: "osm:road.A 2" }]));
    assert.ok(invalidItems([{ ...prov(1, "A"), q_locate: "" }]));
    assert.ok(invalidItems([{ ...city(1, "A"), hit_km: 0 }]));
    assert.equal(invalidMap(MAP), null);
    assert.ok(invalidMap({ bbox: [7, 50, 3, 53] }));
    assert.ok(invalidMap({ bbox: [3, 50, 7, 53], extra: 1 }));
  });
});

describe("aanmaken en bijwerken", () => {
  let deckId;

  test("POST maakt deck + een kaart per object per vraagvorm", async () => {
    const res = await send("post", "/topo/decks", ownerToken, {
      title: "Topo NL", language: "nl", map: MAP,
      items: [prov(1, "Gelderland", ["name", "locate"], { accepted: ["Gelre"] }), city(2, "Utrecht")],
    });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    deckId = res.body.deck.id;
    assert.deepEqual(res.body.deck.map, MAP);
    assert.equal(res.body.cards.length, 3);
    const locate = res.body.cards.find((c) => c.geo.key === "osm:r1" && c.geo.mode === "locate");
    assert.equal(locate.question, "Tik aan waar Gelderland ligt");
    assert.equal(locate.answer, "Gelderland");
    assert.deepEqual(locate.speech, { unsuitable: true });
    const name = res.body.cards.find((c) => c.geo.key === "osm:r1" && c.geo.mode === "name");
    assert.deepEqual(name.answer_check, { accepted: ["Gelre"] });
    assert.equal(name.speech, null);
    const utrecht = res.body.cards.find((c) => c.geo.key === "osm:n2");
    assert.equal(utrecht.geo.hit_km, 4);
    assert.equal(utrecht.geo.kind, "city");
  });

  test("PUT: bestaande kaart blijft (zelfde id, voortgang), nieuw erbij, weg verdwijnt", async () => {
    const before = (await pool.query(
      `SELECT id, geo->>'key' AS key, geo->>'mode' AS mode FROM cards WHERE deck_id = $1 AND deleted_at IS NULL`,
      [deckId])).rows;
    const keepId = before.find((c) => c.key === "osm:r1" && c.mode === "name").id;
    const dropId = before.find((c) => c.key === "osm:r1" && c.mode === "locate").id;
    await createProgress(owner.id, dropId);
    // Een gewone kaart in hetzelfde deck: de editor laat hem staan.
    await createCardWith(deckId, "Eigen vraag", "Eigen antwoord");

    const res = await send("put", `/topo/decks/${deckId}`, ownerToken, {
      map: { ...MAP, base: { admin4: false } },
      items: [prov(1, "Gelderland", ["name"]), city(2, "Utrecht"), city(3, "Zwolle", ["name", "locate"])],
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body.deleted, [dropId]);
    assert.equal(res.body.deck.map.base.admin4, false);
    const ids = res.body.cards.map((c) => c.id);
    assert.ok(ids.includes(keepId), "bestaande kaart houdt zijn id");
    assert.ok(!ids.includes(dropId));
    assert.equal(res.body.cards.length, 5, "1 + 1 + 2 topo + 1 gewone");
    // accepted weg uit de bron → ook uit de kaart.
    assert.equal(res.body.cards.find((c) => c.id === keepId).answer_check, null);
    const prog = await pool.query(`SELECT deleted_at FROM user_card_progress WHERE card_id = $1`, [dropId]);
    assert.ok(prog.rows.every((r) => r.deleted_at !== null), "voortgang mee verwijderd");
  });

  test("PUT zonder wijzigingen raakt geen kaart", async () => {
    const body = {
      items: [prov(1, "Gelderland", ["name"]), city(2, "Utrecht"), city(3, "Zwolle", ["name", "locate"])],
    };
    const t0 = (await pool.query(`SELECT max(updated_at) AS t FROM cards WHERE deck_id = $1`, [deckId])).rows[0].t;
    const res = await send("put", `/topo/decks/${deckId}`, ownerToken, body);
    assert.equal(res.status, 200);
    const t1 = (await pool.query(`SELECT max(updated_at) AS t FROM cards WHERE deck_id = $1`, [deckId])).rows[0].t;
    assert.equal(t1.getTime(), t0.getTime());
  });

  test("ontvanger zonder bewerkrecht krijgt 404; ongeldige body 400", async () => {
    await createAcceptedShare(deckId, owner.id, reader.id, { canEdit: false });
    const r1 = await send("put", `/topo/decks/${deckId}`, readerToken, { items: [] });
    assert.equal(r1.status, 404);
    const r2 = await send("put", `/topo/decks/${deckId}`, ownerToken, { items: [{ key: "x" }] });
    assert.equal(r2.status, 400);
    const r3 = await send("post", "/topo/decks", ownerToken, { title: "x", items: [] });
    assert.equal(r3.status, 400, "map verplicht bij aanmaken");
    const r4 = await send("put", `/topo/decks/${plainDeck.id}`, readerToken, { items: [] });
    assert.equal(r4.status, 404);
  });

  test("kaarten van vóór de editor (geo.osm zonder key) blijven behouden", async () => {
    const { rows: [old] } = await pool.query(
      `INSERT INTO cards (deck_id, question, answer, geo) VALUES ($1, 'Welke provincie?', 'Drenthe', $2::jsonb) RETURNING id`,
      [deckId, JSON.stringify({ ...square(6, 52), mode: "name", osm: "r47540" })]);
    const res = await send("put", `/topo/decks/${deckId}`, ownerToken, {
      items: [prov(1, "Gelderland", ["name"]), city(2, "Utrecht"), city(3, "Zwolle", ["name", "locate"]),
        prov(47540, "Drenthe", ["name"])],
    });
    assert.equal(res.status, 200);
    const card = res.body.cards.find((c) => c.id === old.id);
    assert.ok(card, "zelfde kaart");
    assert.equal(card.geo.key, "osm:r47540");
  });

  test("grote body (> 1 MB) wordt geaccepteerd", async () => {
    const items = Array.from({ length: 300 }, (_, i) => ({
      ...prov(1000 + i, `P${i}`, ["name"]),
      geometry: { type: "LineString", coordinates: Array.from({ length: 300 }, (_, j) => [5 + j / 1e4, 52 + i / 1e3]) },
    }));
    assert.ok(JSON.stringify(items).length > 1_000_000);
    const res = await send("put", `/topo/decks/${deckId}`, ownerToken, { items });
    assert.equal(res.status, 200, JSON.stringify(res.body).slice(0, 200));
    assert.equal(res.body.cards.filter((c) => c.geo).length, 300);
  });
});

describe("POST/GET /topo/collection", () => {
  const where = [{ continent: "Europe", country: "NLD", country_rel: 47796,
    province: "r47554", province_name: "Gelderland", city: "r1", city_name: "Arnhem" }];
  let collectionId;

  test("GET maakt de verzameling één keer aan", async () => {
    const [a, b] = await Promise.all([
      send("get", "/topo/collection", ownerToken), send("get", "/topo/collection", ownerToken)]);
    assert.equal(a.status, 200);
    assert.equal(a.body.deck.id, b.body.deck.id);
    assert.equal(a.body.deck.map.collection, true);
    collectionId = a.body.deck.id;
  });

  test("toevoegen met plek; alleen de genoemde kaarten terug", async () => {
    const res = await send("post", "/topo/collection", ownerToken, {
      upsert: [{ ...city(10, "Arnhem", ["name", "locate"]), where, frame: [3.3, 50.7, 7.3, 53.6] },
        { ...prov(11, "Gelderland", ["name"]), where }],
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.deck.id, collectionId);
    assert.equal(res.body.cards.length, 3);
    assert.deepEqual(res.body.cards[0].geo.where, where);
    assert.deepEqual(res.body.cards[0].geo.frame, [3.3, 50.7, 7.3, 53.6]);
    const bad = await send("post", "/topo/collection", ownerToken, {
      upsert: [{ ...city(10, "Arnhem", ["name"]), where, frame: [7, 50, 3, 53] }] });
    assert.equal(bad.status, 400);
  });

  test("bijwerken raakt de rest niet; een vorm uitvinken haalt alleen die kaart weg", async () => {
    const before = await pool.query(`SELECT id FROM cards WHERE deck_id = $1 AND deleted_at IS NULL`, [collectionId]);
    const res = await send("post", "/topo/collection", ownerToken, {
      upsert: [{ ...city(10, "Arnhem", ["locate"]), where }],
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.deleted.length, 1);
    assert.equal(res.body.cards.length, 1);
    const after = await pool.query(`SELECT id FROM cards WHERE deck_id = $1 AND deleted_at IS NULL`, [collectionId]);
    assert.equal(after.rows.length, before.rows.length - 1, "Gelderland blijft staan");
  });

  test("weghalen per sleutel", async () => {
    const res = await send("post", "/topo/collection", ownerToken, { remove: ["osm:r11"] });
    assert.equal(res.status, 200);
    assert.equal(res.body.deleted.length, 1);
    assert.equal(res.body.cards.length, 0);
  });

  test("ongeldige plek of sleutel → 400", async () => {
    let res = await send("post", "/topo/collection", ownerToken, {
      upsert: [{ ...city(12, "X"), where: [{ planet: "Mars" }] }] });
    assert.equal(res.status, 400);
    res = await send("post", "/topo/collection", ownerToken, { remove: ["evil"] });
    assert.equal(res.status, 400);
    res = await send("post", "/topo/collection", ownerToken, {});
    assert.equal(res.status, 400);
  });

  test("de verzameling kan niet gedeeld worden", async () => {
    const res = await send("post", `/decks/${collectionId}/share`, ownerToken, { recipient_id: reader.id });
    assert.equal(res.status, 404);
  });
});
