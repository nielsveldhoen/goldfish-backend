// Uitnodigingslinks (migratie 063): aanmaken, bekijken, gebruiken met een
// nieuw en een bestaand account, en alles wat onderweg kan verdwijnen.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "crypto";
import request from "supertest";
import app from "../src/app.js";
import { pool } from "../src/db.js";
import { mailer } from "../src/utils/sendVerificationEmail.js";
import {
  tokenFor, createUser, createDeck, createCard, createAcceptedShare, cleanupUser, closePool,
} from "./helpers.js";

const PASSWORD = "correct-paard-accu-42";
const users = [];
const newUser = async () => { const u = await createUser(); users.push(u.id); return u; };
const as = (user, method, path) =>
  request(app)[method](`/v2${path}`).set("Authorization", `Bearer ${tokenFor(user.id)}`);

async function newInvite(user, deckIds) {
  const res = await as(user, "post", "/invites").send({ deck_ids: deckIds });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body;
}
const claim = (user, code) => as(user, "post", `/invites/${code}/claim`);
async function deckIdsOf(user) {
  const res = await as(user, "get", "/decks");
  assert.equal(res.status, 200);
  return (Array.isArray(res.body) ? res.body : res.body.decks).map((d) => d.id);
}

let A, B;
before(async () => { A = await newUser(); B = await newUser(); });
after(async () => {
  for (const id of users) {
    await pool.query(`DELETE FROM invites WHERE inviter_id = $1`, [id]);
  }
  for (const id of users.reverse()) await cleanupUser(id);
  await closePool();
});

describe("link maken en bekijken", () => {
  test("de code staat niet leesbaar in de database; bekijken kan zonder login", async () => {
    const deck = await createDeck(A.id, "Frans");
    await createCard(deck.id);
    const inv = await newInvite(A, [deck.id]);
    const { rows } = await pool.query(`SELECT code_hash FROM invites WHERE id = $1`, [inv.id]);
    assert.notEqual(rows[0].code_hash, inv.code);

    const res = await request(app).get(`/v2/invites/${inv.code}`);
    assert.equal(res.status, 200);
    assert.equal(res.body.inviter_username, A.username);
    assert.deepEqual(res.body.decks, [{ title: "Frans", card_count: 1 }]);
    assert.equal(JSON.stringify(res.body).includes(A.email), false);
  });

  test("onzin, onbekend, verlopen en ingetrokken geven 404", async () => {
    const inv = await newInvite(A, []);
    const other = await newInvite(A, []);
    assert.equal((await as(B, "delete", `/invites/${other.id}`)).status, 404);
    assert.equal((await as(A, "delete", `/invites/${other.id}`)).status, 204);
    await pool.query(`UPDATE invites SET expires_at = NOW() WHERE id = $1`, [inv.id]);
    for (const code of ["x", "A".repeat(22), inv.code, other.code]) {
      assert.equal((await request(app).get(`/v2/invites/${code}`)).status, 404, code);
      assert.equal((await claim(B, code)).status, 404, code);
    }
    const mine = await as(A, "get", "/invites");
    assert.equal(mine.body.some((i) => i.id === inv.id || i.id === other.id), false);
  });

  test("een deck waar je niet bij kunt: 404; verkeerde invoer: 400", async () => {
    const secret = await createDeck(B.id, "Geheim");
    assert.equal((await as(A, "post", "/invites").send({ deck_ids: [secret.id] })).status, 404);
    assert.equal((await as(A, "post", "/invites").send({ deck_ids: ["tmp_1"] })).status, 400);
    assert.equal((await as(A, "post", "/invites").send({ deck_ids: "x" })).status, 400);
  });
});

describe("bestaand account", () => {
  test("decks staan er meteen, alleen lezen; tweede keer verandert niets", async () => {
    const u = await newUser();
    const d1 = await createDeck(A.id, "Een");
    const d2 = await createDeck(A.id, "Twee");
    const inv = await newInvite(A, [d2.id, d1.id]);
    const res = await claim(u, inv.code);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.added.map((d) => d.title), ["Twee", "Een"]);
    assert.deepEqual(res.body.missing, []);
    assert.deepEqual((await deckIdsOf(u)).sort(), [d1.id, d2.id].sort());
    const { rows } = await pool.query(
      `SELECT can_edit, accepted_at FROM deck_shares WHERE recipient_id = $1`, [u.id]);
    assert.ok(rows.every((r) => r.can_edit === false && r.accepted_at !== null));

    // Eruit gezet (van vóór 2026-12-17; sindsdien kan dat niet meer): de
    // link nog eens openen helpt niet.
    await kickedEarlier(d1.id, u.id);
    const again = await claim(u, inv.code);
    assert.equal(again.body.already, true);
    assert.deepEqual(await deckIdsOf(u), [d2.id]);
    const mine = (await as(A, "get", "/invites")).body.find((i) => i.id === inv.id);
    assert.equal(mine.uses, 1);
    assert.deepEqual(mine.deck_titles, ["Twee", "Een"]);
  });

  test("eigen link: 400", async () => {
    const inv = await newInvite(A, []);
    assert.equal((await claim(A, inv.code)).body.code, "own_invite");
  });

  test("maximum aantal gebruikers", async () => {
    const u = await newUser();
    const inv = await newInvite(A, []);
    await pool.query(`UPDATE invites SET max_uses = 1 WHERE id = $1`, [inv.id]);
    assert.equal((await claim(B, inv.code)).status, 200);
    assert.equal((await claim(u, inv.code)).status, 404);
  });

  test("contactverzoek aan de uitnodiger, alleen na gebruik van de link", async () => {
    const u = await newUser();
    const inv = await newInvite(A, []);
    assert.equal((await as(u, "post", `/invites/${inv.id}/contact`)).status, 404);
    await claim(u, inv.code);
    const res = await as(u, "post", `/invites/${inv.id}/contact`);
    assert.equal(res.status, 201);
    assert.equal(res.body.status, "pending_outgoing");
    assert.equal(res.body.username, A.username);
    assert.equal((await as(u, "post", `/invites/${inv.id}/contact`)).status, 409);
  });
});

describe("deck van een ander", () => {
  test("besloten deck dat met mij gedeeld is: mag niet mee, ook niet met edit-recht", async () => {
    const deck = await createDeck(B.id, "Van B");
    await createAcceptedShare(deck.id, B.id, A.id);
    await pool.query(`UPDATE deck_shares SET can_edit = true WHERE deck_id = $1`, [deck.id]);
    const own = await createDeck(A.id, "Van A");
    const res = await as(A, "post", "/invites").send({ deck_ids: [own.id, deck.id] });
    assert.equal(res.status, 404);
    assert.equal(res.body.code, "deck_not_found");
  });

  test("publiek deck: de ontvanger volgt het", async () => {
    const u = await newUser();
    const deck = await createDeck(B.id, "Publiek");
    await pool.query(`UPDATE decks SET is_public = true WHERE id = $1`, [deck.id]);
    const inv = await newInvite(A, [deck.id]);
    await claim(u, inv.code);
    const { rows: [s] } = await pool.query(
      `SELECT kind FROM deck_shares WHERE recipient_id = $1`, [u.id]);
    assert.equal(s.kind, "subscribed");
  });

  test("stond er toch een besloten deck van een ander in: niet tonen, niet uitdelen", async () => {
    const u = await newUser();
    const deck = await createDeck(B.id, "Besloten");
    await createAcceptedShare(deck.id, B.id, A.id);
    const inv = await newInvite(A, []);
    await pool.query(
      `INSERT INTO invite_decks (invite_id, position, deck_id, title) VALUES ($1, 1, $2, 'Besloten')`,
      [inv.id, deck.id]);
    assert.deepEqual((await request(app).get(`/v2/invites/${inv.code}`)).body.decks, []);
    assert.deepEqual((await claim(u, inv.code)).body.missing, ["Besloten"]);
    assert.deepEqual(await deckIdsOf(u), []);
  });
});

// Een eigenaar kan iemand niet meer uit een deck zetten (besluit 2026-12-17),
// maar zulke rijen bestaan nog van daarvoor.
async function kickedEarlier(deckId, userId) {
  await pool.query(
    `UPDATE deck_shares SET revoked_at = now() WHERE deck_id = $1 AND recipient_id = $2`,
    [deckId, userId]);
}

describe("eerder uit het deck gezet", () => {
  test("een link van daarvoor zet je niet terug, een nieuwe van de eigenaar wel", async () => {
    const u = await newUser();
    const deck = await createDeck(A.id, "Eigen");
    const old = await newInvite(A, [deck.id]);
    await createAcceptedShare(deck.id, A.id, u.id);
    await kickedEarlier(deck.id, u.id);
    const fresh = await newInvite(A, [deck.id]);
    assert.deepEqual((await claim(u, old.code)).body.missing, ["Eigen"]);
    assert.equal((await claim(u, fresh.code)).body.added.length, 1);
  });
});

describe("nieuw account", () => {
  async function register(t, invite) {
    t.mock.method(mailer, "sendVerificationEmail", async () => {});
    const email = `inv-${crypto.randomBytes(6).toString("hex")}@goldfish.test`;
    const res = await request(app).post("/v2/auth/register").send({ email, password: PASSWORD, invite });
    assert.equal(res.status, 200);
    const { rows: [u] } = await pool.query(`SELECT * FROM users WHERE email = $1`, [email]);
    users.push(u.id);
    return u;
  }
  const verify = (u) => pool.query(`UPDATE users SET email_verified = true WHERE id = $1`, [u.id]);
  const login = (u) => request(app).post("/v2/auth/login").send({ email: u.email, password: PASSWORD });

  test("decks bij de eerste login, met melding over wat er weg is", async (t) => {
    const keep = await createDeck(A.id, "Blijft");
    const gone = await createDeck(A.id, "Weg");
    const purged = await createDeck(A.id, "Helemaal weg");
    const inv = await newInvite(A, [keep.id, gone.id, purged.id]);
    const u = await register(t, inv.code);

    assert.equal((await login(u)).status, 403);
    const { rowCount } = await pool.query(`SELECT 1 FROM deck_shares WHERE recipient_id = $1`, [u.id]);
    assert.equal(rowCount, 0, "niets uitgedeeld vóór de bevestiging");

    await pool.query(`UPDATE decks SET deleted_at = NOW() WHERE id = $1`, [gone.id]);
    await pool.query(`DELETE FROM decks WHERE id = $1`, [purged.id]);
    // Verlopen ná het registreren is geen probleem.
    await pool.query(`UPDATE invites SET expires_at = NOW() WHERE id = $1`, [inv.id]);
    await verify(u);

    const res = await login(u);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.invite_result, {
      already: false, invite_id: inv.id, inviter_username: A.username, valid: true,
      added: [{ id: keep.id, title: "Blijft" }], missing: ["Weg", "Helemaal weg"],
    });
    assert.deepEqual(await deckIdsOf(u), [keep.id]);
    assert.equal((await login(u)).body.invite_result, undefined, "maar één keer");
  });

  test("ingetrokken vóór de eerste login: één melding, geen decks", async (t) => {
    const deck = await createDeck(A.id);
    const inv = await newInvite(A, [deck.id]);
    const u = await register(t, inv.code);
    await verify(u);
    await as(A, "delete", `/invites/${inv.id}`);
    assert.equal((await login(u)).body.invite_result.valid, false);
    assert.equal((await login(u)).body.invite_result, undefined);
    assert.deepEqual(await deckIdsOf(u), []);
  });

  test("een onbruikbare code houdt registreren niet tegen", async (t) => {
    for (const code of ["onzin", { a: 1 }, "A".repeat(22)]) {
      const u = await register(t, code);
      await verify(u);
      assert.equal((await login(u)).body.invite_result, undefined);
    }
  });
});
