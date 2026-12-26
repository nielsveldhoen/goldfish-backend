// Meldingen "moet bewerkt worden" (migratie 065, routes/flags.js): wie mag
// melden, wie het op zijn Te doen-lijst krijgt, opnieuw melden, afhandelen,
// intrekken en de WS-melding.
import { test, describe, before, after, mock } from "node:test";
import assert from "node:assert/strict";
import http from "http";
import WebSocket from "ws";
import { listableDeckSql } from "../src/utils/deckAccess.js";
import request from "supertest";
import "../src/config/env.js";
import app from "../src/app.js";
import { pool } from "../src/db.js";
import { createWsServer } from "../src/ws.js";
import { mailer } from "../src/utils/sendVerificationEmail.js";
import {
  tokenFor, createUser, createDeck, createCard, createAcceptedShare, createProgress,
  cleanupUser, closePool,
} from "./helpers.js";

mock.method(mailer, "sendAccountRemovedEmail", async () => {});

const createdUserIds = [];
async function freshUser() {
  const user = await createUser();
  createdUserIds.push(user.id);
  return { user, token: tokenFor(user.id) };
}

const flag = (token, body) =>
  request(app).post("/v2/flags").set("Authorization", `Bearer ${token}`).send(body);
const todo = (token) =>
  request(app).get("/v2/flags/todo").set("Authorization", `Bearer ${token}`);

let server, port, wss;
before(async () => {
  server = http.createServer();
  wss = createWsServer(server);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = server.address().port;
});

after(async () => {
  wss.close();
  await new Promise((resolve) => server.close(resolve));
  for (const id of createdUserIds) {
    await pool.query(`DELETE FROM content_flags WHERE reporter_id = $1 OR handled_by = $1`, [id]);
    await pool.query(
      `DELETE FROM content_flags WHERE deck_id IN (SELECT id FROM decks WHERE user_id = $1)`, [id]);
  }
  for (const id of createdUserIds) {
    await pool.query(`DELETE FROM deck_blocks WHERE owner_id = $1 OR moderator_id = $1`, [id]);
  }
  for (const id of createdUserIds) await cleanupUser(id);
  await closePool();
});

// Eigenaar, editor, lezer en een buitenstaander rond één deck met twee kaarten.
async function setup() {
  const owner = await freshUser();
  const editor = await freshUser();
  const reader = await freshUser();
  const stranger = await freshUser();
  const deck = await createDeck(owner.user.id, "Vogels");
  const card1 = await createCard(deck.id);
  const card2 = await createCard(deck.id);
  await createAcceptedShare(deck.id, owner.user.id, editor.user.id, { canEdit: true });
  await createAcceptedShare(deck.id, owner.user.id, reader.user.id);
  return { owner, editor, reader, stranger, deck, card1, card2 };
}

describe("content flags", () => {
  test("lezer meldt een kaart: eigenaar en editor krijgen hem, lezer niet", async () => {
    const { owner, editor, reader, deck, card1 } = await setup();
    const res = await flag(reader.token, {
      deck_id: deck.id, card_ids: [card1.id], reason: "incorrect", note: "Het is een merel",
    });
    assert.equal(res.status, 201);
    assert.equal(res.body.flags.length, 1);
    const f = res.body.flags[0];
    assert.equal(f.card_id, card1.id);
    assert.equal(f.deck_title, "Vogels");
    assert.equal(f.reason, "incorrect");
    assert.equal(f.mine, true);

    for (const u of [owner, editor]) {
      const list = await todo(u.token);
      assert.equal(list.status, 200);
      const mine = list.body.flags.filter((x) => x.deck_id === deck.id);
      assert.equal(mine.length, 1);
      assert.equal(mine[0].reporter_username, reader.user.username);
      assert.equal(mine[0].mine, false);
    }
    const readerList = await todo(reader.token);
    assert.equal(readerList.body.flags.filter((x) => x.deck_id === deck.id).length, 0);
  });

  test("buitenstaander mag niet melden; kaart moet bij het deck horen", async () => {
    const { owner, stranger, deck, card1 } = await setup();
    const res = await flag(stranger.token, { deck_id: deck.id, reason: "illegal" });
    assert.equal(res.status, 404);
    const other = await createDeck(owner.user.id, "Ander");
    const wrong = await flag(owner.token, { deck_id: other.id, card_ids: [card1.id], reason: "typo" });
    assert.equal(wrong.status, 404);
  });

  test("ongeldige reden en 'anders' zonder toelichting worden geweigerd", async () => {
    const { reader, deck } = await setup();
    assert.equal((await flag(reader.token, { deck_id: deck.id, reason: "boos" })).status, 400);
    const other = await flag(reader.token, { deck_id: deck.id, reason: "other" });
    assert.equal(other.status, 400);
    assert.equal(other.body.code, "note_required");
    assert.equal((await flag(reader.token, { deck_id: deck.id, reason: "other", note: "x" })).status, 201);
  });

  test("hele deck melden en opnieuw melden past de open melding aan", async () => {
    const { owner, reader, deck } = await setup();
    const a = await flag(reader.token, { deck_id: deck.id, reason: "no_attribution" });
    const b = await flag(reader.token, { deck_id: deck.id, reason: "wrong_media", note: "foto's" });
    assert.equal(a.status, 201);
    assert.equal(b.body.flags[0].id, a.body.flags[0].id);
    assert.equal(b.body.flags[0].card_id, null);
    const list = (await todo(owner.token)).body.flags.filter((x) => x.deck_id === deck.id);
    assert.equal(list.length, 1);
    assert.equal(list[0].reason, "wrong_media");
    assert.equal(list[0].note, "foto's");
  });

  test("meerdere kaarten tegelijk; deck-overzicht per rol", async () => {
    const { owner, editor, reader, deck, card1, card2 } = await setup();
    const r = await flag(reader.token, {
      deck_id: deck.id, card_ids: [card1.id, card2.id], reason: "duplicate",
    });
    assert.equal(r.body.flags.length, 2);
    await flag(editor.token, { deck_id: deck.id, card_ids: [card1.id], reason: "typo" });

    const asOwner = await request(app).get(`/v2/flags/deck/${deck.id}`)
      .set("Authorization", `Bearer ${owner.token}`);
    assert.equal(asOwner.body.can_edit, true);
    assert.equal(asOwner.body.flags.length, 3);
    const asReader = await request(app).get(`/v2/flags/deck/${deck.id}`)
      .set("Authorization", `Bearer ${reader.token}`);
    assert.equal(asReader.body.can_edit, false);
    assert.equal(asReader.body.flags.length, 2);
    assert.ok(asReader.body.flags.every((x) => x.mine));
  });

  test("editor handelt af: weg bij iedereen; lezer mag niet afhandelen", async () => {
    const { owner, editor, reader, deck, card1 } = await setup();
    const id = (await flag(reader.token, {
      deck_id: deck.id, card_ids: [card1.id], reason: "incomplete",
    })).body.flags[0].id;
    const denied = await request(app).post(`/v2/flags/${id}/handle`)
      .set("Authorization", `Bearer ${reader.token}`).send({ status: "resolved" });
    assert.equal(denied.status, 403);
    const ok = await request(app).post(`/v2/flags/${id}/handle`)
      .set("Authorization", `Bearer ${editor.token}`).send({ status: "resolved" });
    assert.equal(ok.status, 200);
    for (const u of [owner, editor]) {
      assert.equal((await todo(u.token)).body.flags.filter((x) => x.deck_id === deck.id).length, 0);
    }
    const row = (await pool.query(`SELECT status, handled_by FROM content_flags WHERE id = $1`, [id])).rows[0];
    assert.equal(row.status, "resolved");
    assert.equal(row.handled_by, editor.user.id);
    // Daarna opnieuw melden mag: een nieuwe open melding.
    const again = await flag(reader.token, { deck_id: deck.id, card_ids: [card1.id], reason: "incomplete" });
    assert.notEqual(again.body.flags[0].id, id);
  });

  test("melder trekt eigen melding in, een ander kan dat niet", async () => {
    const { owner, reader, deck } = await setup();
    const id = (await flag(reader.token, { deck_id: deck.id, reason: "unclear" })).body.flags[0].id;
    const other = await request(app).delete(`/v2/flags/${id}`).set("Authorization", `Bearer ${owner.token}`);
    assert.equal(other.status, 404);
    const own = await request(app).delete(`/v2/flags/${id}`).set("Authorization", `Bearer ${reader.token}`);
    assert.equal(own.status, 204);
    assert.equal((await todo(owner.token)).body.flags.filter((x) => x.deck_id === deck.id).length, 0);
  });

  test("verwijderde kaart en ingetrokken editrecht vallen van de lijst", async () => {
    const { owner, editor, reader, deck, card1 } = await setup();
    await flag(reader.token, { deck_id: deck.id, card_ids: [card1.id], reason: "typo" });
    await pool.query(
      `UPDATE deck_shares SET can_edit = false WHERE deck_id = $1 AND recipient_id = $2`,
      [deck.id, editor.user.id]
    );
    assert.equal((await todo(editor.token)).body.flags.filter((x) => x.deck_id === deck.id).length, 0);
    await pool.query(`UPDATE cards SET deleted_at = now() WHERE id = $1`, [card1.id]);
    assert.equal((await todo(owner.token)).body.flags.filter((x) => x.deck_id === deck.id).length, 0);
  });

  // Moderator + gewone helpers voor de moderatietests.
  async function moderatorUser() {
    const m = await freshUser();
    await pool.query(`UPDATE users SET is_moderator = true WHERE id = $1`, [m.user.id]);
    return m;
  }
  const moderation = (token) =>
    request(app).get("/v2/flags/moderation").set("Authorization", `Bearer ${token}`);
  const moderate = (token, id, body) =>
    request(app).post(`/v2/flags/${id}/moderate`).set("Authorization", `Bearer ${token}`).send(body);

  test("illegaal/ongepast: alleen bij moderators, niet bij eigenaar of editors", async () => {
    const { owner, editor, reader, stranger, deck, card1 } = await setup();
    const moderator = await moderatorUser();

    const typo = (await flag(reader.token, { deck_id: deck.id, card_ids: [card1.id], reason: "typo" })).body.flags[0];
    const bad = (await flag(reader.token, { deck_id: deck.id, card_ids: [card1.id], reason: "illegal", note: "auteursrecht" })).body.flags;
    // Opnieuw melden op dezelfde kaart past zijn eigen open melding aan.
    assert.equal(bad[0].id, typo.id);
    const ugly = (await flag(editor.token, { deck_id: deck.id, reason: "inappropriate", note: "scheldwoorden" })).body.flags[0];

    for (const u of [owner, editor]) {
      const t = (await todo(u.token)).body;
      assert.equal(t.flags.filter((x) => x.deck_id === deck.id).length, 0, "eigenaar/editor zien niets");
      assert.equal(t.is_moderator, false);
      const d = await request(app).get(`/v2/flags/deck/${deck.id}`).set("Authorization", `Bearer ${u.token}`);
      assert.ok(d.body.flags.every((x) => x.mine), "alleen de eigen melding");
    }
    assert.equal((await moderation(owner.token)).status, 404);

    const modTodo = (await todo(moderator.token)).body;
    assert.equal(modTodo.is_moderator, true);
    assert.ok(modTodo.moderation_count >= 2);
    assert.equal(modTodo.flags.filter((x) => x.deck_id === deck.id).length, 0, "niet op Te doen");
    const list = (await moderation(moderator.token)).body.flags.filter((x) => x.deck_id === deck.id);
    assert.deepEqual(list.map((x) => x.id).sort(), [typo.id, ugly.id].sort());
    const one = list.find((x) => x.id === typo.id);
    assert.equal(one.owner_username, owner.user.username);
    assert.equal(one.can_open, false);
    assert.ok(one.card_question);
    assert.equal((await moderation(stranger.token)).status, 404);

    // Een editor kan een moderatiemelding niet sluiten.
    const denied = await request(app).post(`/v2/flags/${ugly.id}/handle`)
      .set("Authorization", `Bearer ${owner.token}`).send({ status: "resolved" });
    assert.equal(denied.status, 404);
  });

  test("moderator: afwijzen en waarschuwen; de eigenaar ziet de waarschuwing", async () => {
    const { owner, reader, stranger, deck, card1 } = await setup();
    const moderator = await moderatorUser();
    const a = (await flag(reader.token, { deck_id: deck.id, card_ids: [card1.id], reason: "inappropriate" })).body.flags[0];
    const b = (await flag(reader.token, { deck_id: deck.id, reason: "illegal" })).body.flags[0];

    assert.equal((await moderate(stranger.token, a.id, { action: "dismiss" })).status, 404);
    assert.equal((await moderate(moderator.token, a.id, { action: "warn" })).status, 400, "warn zonder bericht");
    const dismissed = await moderate(moderator.token, a.id, { action: "dismiss" });
    assert.equal(dismissed.body.status, "rejected");
    const warned = await moderate(moderator.token, b.id, { action: "warn", message: "Haal dit deck offline." });
    assert.equal(warned.body.status, "resolved");

    const ownerTodo = (await todo(owner.token)).body;
    assert.equal(ownerTodo.warnings.length, 1);
    assert.equal(ownerTodo.warnings[0].message, "Haal dit deck offline.");
    assert.equal(ownerTodo.warnings[0].deck_title, "Vogels");
    assert.equal(ownerTodo.warnings[0].deck_id, deck.id);
    assert.equal(ownerTodo.warnings[0].card_id, null, "melding over het hele deck");

    // Vanuit de deckweergave met één gemelde kaart: de waarschuwing wijst die aan.
    await flag(reader.token, { deck_id: deck.id, card_ids: [card1.id], reason: "inappropriate" });
    const viaDeck = await request(app).post(`/v2/flags/moderation/decks/${deck.id}/moderate`)
      .set("Authorization", `Bearer ${moderator.token}`).send({ action: "warn", message: "Deze kaart." });
    assert.equal(viaDeck.status, 200);
    const second = (await todo(owner.token)).body.warnings.find((w) => w.message === "Deze kaart.");
    assert.equal(second.card_id, card1.id);
    assert.ok(second.card_question);
    await pool.query(`UPDATE cards SET deleted_at = now() WHERE id = $1`, [card1.id]);
    const left = (await todo(owner.token)).body.warnings;
    assert.ok(!left.some((w) => w.id === second.id), "kaart weg: niets meer te doen");
    assert.equal(left.length, 1, "die over het deck blijft");
    await pool.query(`UPDATE cards SET deleted_at = NULL WHERE id = $1`, [card1.id]);
    await request(app).post(`/v2/flags/warnings/${second.id}/seen`).set("Authorization", `Bearer ${owner.token}`);
    const seen = await request(app).post(`/v2/flags/warnings/${ownerTodo.warnings[0].id}/seen`)
      .set("Authorization", `Bearer ${owner.token}`);
    assert.equal(seen.status, 204);
    assert.equal((await todo(owner.token)).body.warnings.length, 0);

    // De melder hoort de uitkomst, maar niet wie de moderator was.
    const updates = (await todo(reader.token)).body.updates.filter((x) => x.deck_id === deck.id);
    assert.equal(updates.length, 3);
    assert.ok(updates.every((x) => x.handled_by_username === null));
    assert.deepEqual(updates.map((x) => x.moderation_action).sort(), ["dismiss", "warn", "warn"]);
    assert.equal((await moderation(moderator.token)).body.flags.filter((x) => x.deck_id === deck.id).length, 0);
  });

  test("moderator verwijdert account: geblokkeerd, uitgelogd, herstellen kan niet; beheerder is beschermd", async () => {
    const { owner, reader, deck } = await setup();
    const moderator = await moderatorUser();
    const id = (await flag(reader.token, { deck_id: deck.id, reason: "illegal" })).body.flags[0].id;
    const res = await moderate(moderator.token, id, { action: "delete_account", message: "Illegale kopieën." });
    assert.equal(res.status, 200);
    const row = (await pool.query(
      `SELECT banned_at, deletion_requested_at FROM users WHERE id = $1`, [owner.user.id])).rows[0];
    assert.ok(row.banned_at);
    // Niet in verwijdering: alles blijft bestaan, alleen ontoegankelijk.
    assert.equal(row.deletion_requested_at, null);
    // Oude token werkt niet meer.
    assert.equal((await todo(owner.token)).status, 401);

    // Een beheerder als eigenaar: niet te verwijderen.
    const admin = await freshUser();
    process.env.ADMIN_USERS = admin.user.username;
    try {
      const adminDeck = await createDeck(admin.user.id, "Beheer");
      await createAcceptedShare(adminDeck.id, admin.user.id, reader.user.id);
      const fid = (await flag(reader.token, { deck_id: adminDeck.id, reason: "illegal" })).body.flags[0].id;
      const denied = await moderate(moderator.token, fid, { action: "delete_account", message: "Illegale kopieën." });
      assert.equal(denied.status, 403);
      assert.equal(denied.body.code, "protected_account");
    } finally {
      delete process.env.ADMIN_USERS;
    }
  });

  test("geblokkeerd account kan niet inloggen", async () => {
    const argon2 = (await import("argon2")).default;
    const u = await freshUser();
    await pool.query(
      `UPDATE users SET password_hash = $2, banned_at = now() WHERE id = $1`,
      [u.user.id, await argon2.hash("geheim-wachtwoord-1")]
    );
    const res = await request(app).post("/v2/auth/login")
      .send({ identifier: u.user.username, password: "geheim-wachtwoord-1" });
    assert.equal(res.status, 403);
    assert.equal(res.body.code, "account_blocked");
  });

  test("illegale inhoud komt bij een beheerder (ADMIN_USERS) zonder vlag", async () => {
    const { reader, deck } = await setup();
    const admin = await freshUser();
    process.env.ADMIN_USERS = admin.user.username;
    try {
      await flag(reader.token, { deck_id: deck.id, reason: "illegal" });
      const list = (await moderation(admin.token)).body.flags.filter((x) => x.deck_id === deck.id);
      assert.equal(list.length, 1);
    } finally {
      delete process.env.ADMIN_USERS;
    }
  });

  test("edited_since: pas waar als de kaart na de melding is aangepast", async () => {
    const { owner, reader, deck, card1 } = await setup();
    await flag(reader.token, { deck_id: deck.id, card_ids: [card1.id], reason: "typo" });
    await flag(reader.token, { deck_id: deck.id, reason: "incomplete" });
    let list = (await todo(owner.token)).body.flags.filter((x) => x.deck_id === deck.id);
    assert.ok(list.every((x) => x.edited_since === false));
    await new Promise((r) => setTimeout(r, 20));
    await pool.query(`UPDATE cards SET question = 'nieuw', updated_at = now() WHERE id = $1`, [card1.id]);
    list = (await todo(owner.token)).body.flags.filter((x) => x.deck_id === deck.id);
    assert.ok(list.every((x) => x.edited_since === true), "kaartmelding én deckmelding");
  });

  test("edited_since: een blokkade is geen aanpassing van de eigenaar", async () => {
    const { reader, deck } = await setup();
    const { user: mod, token } = await freshUser();
    await pool.query(`UPDATE users SET is_moderator = true WHERE id = $1`, [mod.id]);
    const res = await flag(reader.token, { deck_id: deck.id, reason: "inappropriate" });
    const id = res.body.flags[0].id;
    const done = await request(app).post(`/v2/flags/${id}/moderate`)
      .set("Authorization", `Bearer ${token}`).send({ action: "block_deck", message: "x" });
    assert.equal(done.status, 200);
    const { rows: [r] } = await pool.query(
      `SELECT d.updated_at > f.updated_at AS edited FROM content_flags f JOIN decks d ON d.id = f.deck_id
        WHERE f.id = $1`, [id]);
    assert.equal(r.edited, false);
  });

  // ── Decks blokkeren (migratie 066) ─────────────────────────────────────
  const auth = (r, token) => r.set("Authorization", `Bearer ${token}`);
  const getDeck = (token, id) => auth(request(app).get(`/v2/decks/${id}`), token);
  const blockAction = (token, id, verb, body = {}) =>
    auth(request(app).post(`/v2/flags/blocks/${id}/${verb}`), token).send(body);

  test("deck blokkeren: iedereen houdt het (grijs), niet te vinden, te volgen, te delen of te oefenen", async () => {
    const { owner, editor, reader, stranger, deck, card1 } = await setup();
    const moderator = await moderatorUser();
    const title = `Blok-${Date.now()}`;
    await pool.query(`UPDATE decks SET is_public = true, title = $2 WHERE id = $1`, [deck.id, title]);
    await createProgress(reader.user.id, card1.id);
    const due = async (u) => (await auth(request(app).get(`/v2/review/due?deck_id=${deck.id}`), u.token)).body;
    assert.equal((await due(reader)).length, 1);
    const fid = (await flag(reader.token, { deck_id: deck.id, reason: "illegal" })).body.flags[0].id;

    assert.equal((await moderate(moderator.token, fid, { action: "block_deck" })).status, 400, "zonder bericht");
    const res = await moderate(moderator.token, fid, { action: "block_deck", message: "Foto's met auteursrecht." });
    assert.equal(res.status, 200);
    assert.equal(res.body.status, "resolved");

    // Niemand verliest het deck; het staat als geblokkeerd bij iedereen.
    for (const u of [owner, editor, reader]) {
      const d = await getDeck(u.token, deck.id);
      assert.equal(d.status, 200);
      assert.ok(d.body.blocked_at, "blocked_at in de deck-rij");
    }
    assert.equal((await due(reader)).length, 0, "niet te oefenen");
    const prog = await auth(request(app).post("/v2/review/progress"), reader.token)
      .send({ card_id: card1.id, remote_score: 3, stable_score: 3, due_date: new Date().toISOString(), repetitions: "x" });
    assert.ok([403, 400].includes(prog.status), `geen voortgang op een geblokkeerd deck (${prog.status})`);
    // De scores blijven.
    const { rows: [p] } = await pool.query(
      `SELECT deleted_at FROM user_card_progress WHERE user_id = $1 AND card_id = $2`, [reader.user.id, card1.id]);
    assert.equal(p.deleted_at, null);

    const pub = await auth(request(app).get(`/v2/decks/public?search=${encodeURIComponent(title)}`), stranger.token);
    assert.equal(pub.body.filter((x) => x.id === deck.id).length, 0, "niet in Ontdekken");
    assert.equal((await auth(request(app).post(`/v2/decks/${deck.id}/follow`), stranger.token).send({})).status, 404);
    const share = await auth(request(app).post(`/v2/decks/${deck.id}/share`), owner.token)
      .send({ recipient_id: stranger.user.id });
    assert.ok([403, 409].includes(share.status), `delen geweigerd (${share.status})`);

    const blocks = (await todo(owner.token)).body.blocks;
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0].message, "Foto's met auteursrecht.");
  });

  test("vrijgave aanvragen, afwijzen, opnieuw aanvragen en vrijgeven", async () => {
    const { owner, editor, reader, stranger, deck, card1 } = await setup();
    const moderator = await moderatorUser();
    await createProgress(reader.user.id, card1.id);
    const fid = (await flag(reader.token, { deck_id: deck.id, reason: "inappropriate" })).body.flags[0].id;
    await moderate(moderator.token, fid, { action: "block_deck", message: "Scheldwoorden eruit." });
    const blockId = (await todo(owner.token)).body.blocks[0].id;

    // Een deelrij die tijdens de blokkade ontstaat blijft geparkeerd.
    await createAcceptedShare(deck.id, owner.user.id, stranger.user.id);
    assert.equal((await getDeck(stranger.token, deck.id)).status, 404, "geparkeerd");

    assert.equal((await blockAction(owner.token, blockId, "request")).status, 400, "toelichting verplicht");
    assert.equal((await blockAction(reader.token, blockId, "request", { note: "x" })).status, 404);
    assert.equal((await blockAction(owner.token, blockId, "request", { note: "Aangepast." })).status, 200);
    const mod = (await moderation(moderator.token)).body;
    assert.equal(mod.requests.find((r) => r.id === blockId).request_note, "Aangepast.");

    assert.equal((await blockAction(moderator.token, blockId, "refuse")).status, 400, "reden verplicht");
    assert.equal((await blockAction(moderator.token, blockId, "refuse", { note: "Kaart 3 nog niet." })).status, 200);
    let b = (await todo(owner.token)).body.blocks[0];
    assert.equal(b.refused_note, "Kaart 3 nog niet.");
    assert.equal(b.requested_at, null);

    await blockAction(owner.token, blockId, "request", { note: "Nu echt." });
    assert.equal((await blockAction(stranger.token, blockId, "lift")).status, 404);
    assert.equal((await blockAction(moderator.token, blockId, "lift", { note: "Prima zo." })).status, 200);

    for (const u of [editor, reader, stranger]) {
      const d = await getDeck(u.token, deck.id);
      assert.equal(d.status, 200, "toegang (weer)");
      assert.equal(d.body.blocked_at, null);
    }
    assert.equal((await getDeck(editor.token, deck.id)).body.can_edit, true);
    const due = (await auth(request(app).get(`/v2/review/due?deck_id=${deck.id}`), reader.token)).body;
    assert.equal(due.length, 1, "weer te oefenen, voortgang intact");
    b = (await todo(owner.token)).body.blocks[0];
    assert.ok(b.lifted_at);
    assert.equal((await blockAction(owner.token, blockId, "seen")).status, 204);
    assert.equal((await todo(owner.token)).body.blocks.length, 0);
  });

  test("moderator verwijdert een deck: weg voor iedereen, met ieders voortgang", async () => {
    const { owner, reader, editor, deck, card1 } = await setup();
    const moderator = await moderatorUser();
    await createProgress(reader.user.id, card1.id);
    await createProgress(owner.user.id, card1.id);
    await flag(reader.token, { deck_id: deck.id, reason: "illegal" });
    const res = await auth(request(app).post(`/v2/flags/moderation/decks/${deck.id}/moderate`), moderator.token)
      .send({ action: "delete_deck" });
    assert.equal(res.status, 200);
    for (const u of [owner, editor, reader]) {
      assert.equal((await getDeck(u.token, deck.id)).status, 404);
    }
    const { rows } = await pool.query(
      `SELECT count(*)::int AS n FROM user_card_progress WHERE card_id = $1 AND deleted_at IS NULL`, [card1.id]);
    assert.equal(rows[0].n, 0);
  });

  test("deckweergave voor moderators: kaarten, open meldingen en het log van de eigenaar", async () => {
    const { owner, reader, deck } = await setup();
    const moderator = await moderatorUser();
    await flag(reader.token, { deck_id: deck.id, reason: "illegal", note: "kopie" });
    await auth(request(app).post(`/v2/flags/moderation/decks/${deck.id}/moderate`), moderator.token)
      .send({ action: "warn", message: "Eerste waarschuwing." });
    await flag(reader.token, { deck_id: deck.id, reason: "inappropriate" });
    const view = await auth(request(app).get(`/v2/flags/moderation/decks/${deck.id}`), moderator.token);
    assert.equal(view.status, 200);
    assert.equal(view.body.cards.length, 2);
    assert.equal(view.body.flags.length, 1);
    assert.equal(view.body.owner_log.username, owner.user.username);
    assert.equal(view.body.owner_log.warnings[0].message, "Eerste waarschuwing.");
    assert.equal(view.body.deck.followers, 2);
    assert.equal((await auth(request(app).get(`/v2/flags/moderation/decks/${deck.id}`), reader.token)).status, 404);
    const d = await auth(request(app).post(`/v2/flags/moderation/decks/${deck.id}/moderate`), moderator.token)
      .send({ action: "dismiss" });
    assert.equal(d.body.closed, 1);
  });

  test("account verwijderen blokkeert alleen het gemelde deck; het andere blijft werken maar is onvindbaar", async () => {
    const { owner, reader, deck } = await setup();
    const moderator = await moderatorUser();
    const title = `Tweede-${Date.now()}`;
    const other = await createDeck(owner.user.id, title);
    await createCard(other.id);
    await pool.query(`UPDATE decks SET is_public = true WHERE id = $1`, [other.id]);
    await createAcceptedShare(other.id, owner.user.id, reader.user.id);
    const fid = (await flag(reader.token, { deck_id: deck.id, reason: "illegal" })).body.flags[0].id;
    assert.equal((await moderate(moderator.token, fid, { action: "delete_account", message: "Illegale kopieën." })).status, 200);
    const { rows } = await pool.query(
      `SELECT count(*)::int AS n FROM decks WHERE user_id = $1 AND blocked_at IS NOT NULL`, [owner.user.id]);
    assert.equal(rows[0].n, 1);
    const d = await getDeck(reader.token, other.id);
    assert.equal(d.status, 200);
    assert.equal(d.body.blocked_at, null);
    const cards = await auth(request(app).get(`/v2/cards?deck_id=${other.id}`), reader.token);
    assert.equal(cards.body.length, 1);
    const pub = await auth(request(app).get(`/v2/decks/public?search=${title}`), moderator.token);
    assert.equal(pub.body.length, 0);
  });

  test("melder krijgt de afhandeling met toelichting en de kaart van nu; gezien = weg", async () => {
    const { editor, reader, deck, card1 } = await setup();
    const id = (await flag(reader.token, {
      deck_id: deck.id, card_ids: [card1.id], reason: "incorrect",
    })).body.flags[0].id;
    assert.equal((await todo(reader.token)).body.updates.filter((x) => x.id === id).length, 0);

    await pool.query(`UPDATE cards SET question = 'Merel (Turdus merula)' WHERE id = $1`, [card1.id]);
    await request(app).post(`/v2/flags/${id}/handle`)
      .set("Authorization", `Bearer ${editor.token}`).send({ status: "resolved", note: "Latijnse naam erbij" });

    const updates = (await todo(reader.token)).body.updates.filter((x) => x.id === id);
    assert.equal(updates.length, 1);
    assert.equal(updates[0].status, "resolved");
    assert.equal(updates[0].handled_note, "Latijnse naam erbij");
    assert.equal(updates[0].handled_by_username, editor.user.username);
    assert.equal(updates[0].card_question, "Merel (Turdus merula)");
    assert.equal(updates[0].can_handle, false);

    // Een ander kan hem niet als gezien markeren.
    const other = await request(app).post(`/v2/flags/${id}/seen`).set("Authorization", `Bearer ${editor.token}`);
    assert.equal(other.status, 404);
    const seen = await request(app).post(`/v2/flags/${id}/seen`).set("Authorization", `Bearer ${reader.token}`);
    assert.equal(seen.status, 204);
    assert.equal((await todo(reader.token)).body.updates.filter((x) => x.id === id).length, 0);
  });

  test("melder krijgt ook bericht als het niet wordt aangepast (kaart en deck)", async () => {
    const { editor, reader, deck, card1 } = await setup();
    for (const body of [{ card_ids: [card1.id] }, {}]) {
      const id = (await flag(reader.token, {
        deck_id: deck.id, reason: "incorrect", ...body,
      })).body.flags[0].id;
      await request(app).post(`/v2/flags/${id}/handle`)
        .set("Authorization", `Bearer ${editor.token}`).send({ status: "rejected", note: "Klopt wel" });
      const update = (await todo(reader.token)).body.updates.find((x) => x.id === id);
      assert.equal(update?.status, "rejected");
      assert.equal(update.handled_note, "Klopt wel");
    }
  });

  test("wie zijn eigen melding afhandelt krijgt er geen bericht over", async () => {
    const { editor, deck } = await setup();
    const id = (await flag(editor.token, { deck_id: deck.id, reason: "unclear" })).body.flags[0].id;
    await request(app).post(`/v2/flags/${id}/handle`)
      .set("Authorization", `Bearer ${editor.token}`).send({ status: "rejected" });
    assert.equal((await todo(editor.token)).body.updates.filter((x) => x.id === id).length, 0);
  });

  test("beheerder zet iemand moderator; anderen krijgen 404", async () => {
    const admin = await freshUser();
    const someone = await freshUser();
    process.env.ADMIN_USERS = admin.user.username;
    try {
      const denied = await request(app).put(`/v2/admin/users/${someone.user.id}/moderator`)
        .set("Authorization", `Bearer ${someone.token}`).send({ is_moderator: true });
      assert.equal(denied.status, 404);
      const ok = await request(app).put(`/v2/admin/users/${someone.user.id}/moderator`)
        .set("Authorization", `Bearer ${admin.token}`).send({ is_moderator: true });
      assert.equal(ok.status, 200);
      assert.equal(ok.body.is_moderator, true);
      const users = await request(app).get("/v2/admin/users").set("Authorization", `Bearer ${admin.token}`);
      const row = users.body.users.find((u) => u.id === someone.user.id);
      assert.equal(row.is_moderator, true);
      assert.equal(users.body.users.find((u) => u.id === admin.user.id).is_admin, true);
    } finally {
      delete process.env.ADMIN_USERS;
    }
  });

  const fixRoute = (token, id, body) =>
    request(app).post(`/v2/flags/${id}/fix`).set("Authorization", `Bearer ${token}`).send(body);
  const deckFlags = (token, id) =>
    request(app).get(`/v2/flags/deck/${id}`).set("Authorization", `Bearer ${token}`);
  const editCard = (token, card, question) =>
    request(app).put(`/v2/cards/${card.id}`).set("Authorization", `Bearer ${token}`)
      .send({ question, answer: "a", is_core: false });

  test("illegaal: na een waarschuwing open tot de aanpassing is goedgekeurd", async () => {
    const { owner, editor, reader, deck, card1 } = await setup();
    const moderator = await moderatorUser();
    const count = async () => (await todo(moderator.token)).body.moderation_count;
    const mine = async () => (await moderation(moderator.token)).body.fixes.filter((x) => x.deck_id === deck.id);
    const before = await count();
    const f = (await flag(reader.token, { deck_id: deck.id, card_ids: [card1.id], reason: "illegal" })).body.flags[0];
    assert.deepEqual((await deckFlags(owner.token, deck.id)).body.fixes, [], "nog geheim voor de eigenaar");
    await moderate(moderator.token, f.id, { action: "warn", message: "Haal dit weg." });

    // Rood: staat nog op de lijst, telt niet als werk voor de moderator.
    let list = await mine();
    assert.equal(list.length, 1);
    assert.equal(list[0].fix_state, "todo");
    assert.equal(list[0].card_id, card1.id);
    assert.equal(await count(), before);
    const own = (await deckFlags(owner.token, deck.id)).body.fixes;
    assert.deepEqual(own.map((x) => [x.card_id, x.state, x.message]), [[card1.id, "todo", "Haal dit weg."]]);
    assert.equal((await todo(owner.token)).body.fixes.length, 1);
    assert.deepEqual((await deckFlags(editor.token, deck.id)).body.fixes, [], "alleen de eigenaar");
    assert.deepEqual((await deckFlags(reader.token, deck.id)).body.fixes, []);

    // Verplaatsen telt niet, de inhoud wijzigen wel; daarna zelf markeren: oranje.
    const submit = () => request(app).post(`/v2/flags/${list[0].id}/fix/submit`)
      .set("Authorization", `Bearer ${owner.token}`);
    await pool.query(`UPDATE cards SET sort_key = 'zz' WHERE id = $1`, [card1.id]);
    assert.equal((await mine())[0].fix_state, "todo");
    assert.equal((await submit()).body.code, "not_changed");
    assert.equal((await editCard(owner.token, card1, "Nieuwe vraag")).status, 200);
    assert.equal((await mine())[0].fix_state, "todo", "wijzigen alleen is niet genoeg");
    assert.equal((await deckFlags(owner.token, deck.id)).body.fixes[0].changed, true);
    assert.equal(await count(), before);
    assert.equal((await submit()).status, 200);
    assert.equal((await mine())[0].fix_state, "edited");
    assert.equal((await deckFlags(owner.token, deck.id)).body.fixes[0].state, "edited");
    assert.equal(await count(), before + 1);

    // Afgewezen: weer rood, met een nieuwe waarschuwing.
    const id = list[0].id;
    assert.equal((await fixRoute(owner.token, id, { action: "accept" })).status, 404);
    assert.equal((await fixRoute(moderator.token, id, { action: "refuse" })).status, 400);
    assert.equal((await fixRoute(moderator.token, id, { action: "refuse", message: "Het antwoord ook." })).status, 200);
    assert.equal((await mine())[0].fix_state, "todo");
    const w = (await todo(owner.token)).body.warnings.find((x) => x.message === "Het antwoord ook.");
    assert.equal(w.card_id, card1.id);

    // Goedgekeurd: overal weg.
    await editCard(owner.token, card1, "Nog nieuwer");
    assert.equal((await fixRoute(moderator.token, id, { action: "accept" })).status, 200);
    assert.equal((await mine()).length, 0);
    assert.deepEqual((await deckFlags(owner.token, deck.id)).body.fixes, []);
    assert.equal((await fixRoute(moderator.token, id, { action: "accept" })).status, 404);
    assert.ok(!(await todo(owner.token)).body.warnings.some((x) => x.card_id === card1.id),
      "na akkoord geen oude waarschuwing meer");
    // En de eigenaar hoort dat het akkoord is, tot hij het zag.
    const ok = (await todo(owner.token)).body.approvals;
    assert.deepEqual(ok.map((x) => [x.id, x.card_id, x.card_question]), [[id, card1.id, "Nog nieuwer"]]);
    const seen = (token) => request(app).post(`/v2/flags/${id}/fix/seen`).set("Authorization", `Bearer ${token}`);
    assert.equal((await seen(reader.token)).status, 404);
    assert.equal((await seen(owner.token)).status, 204);
    assert.deepEqual((await todo(owner.token)).body.approvals, []);
  });

  test("aanpassing: kaart verwijderd; hele deck zonder melding; niet vindbaar tot akkoord", async () => {
    const { owner, reader, deck, card1, card2 } = await setup();
    const moderator = await moderatorUser();
    const listable = async () => (await pool.query(
      `SELECT ${listableDeckSql("d")} AS ok FROM decks d WHERE id = $1`, [deck.id])).rows[0].ok;
    const mine = async () => (await moderation(moderator.token)).body.fixes.filter((x) => x.deck_id === deck.id);
    // Twee melders en twee kaarten: per kaart één regel.
    await flag(reader.token, { deck_id: deck.id, card_ids: [card1.id, card2.id], reason: "illegal" });
    const f = (await flag(owner.token, { deck_id: deck.id, card_ids: [card1.id], reason: "illegal" })).body.flags[0];
    await moderate(moderator.token, f.id, { action: "warn", message: "Weg ermee." });
    assert.equal((await mine()).length, 2);
    assert.equal(await listable(), false);
    assert.equal((await todo(owner.token)).body.warnings.length, 1);
    await pool.query(`UPDATE cards SET deleted_at = now() WHERE id = ANY($1::uuid[])`, [[card1.id, card2.id]]);
    // Voor de eigenaar klaar, voor de moderator pas na "opgelost".
    assert.deepEqual((await todo(owner.token)).body.warnings, [], "kaart weg, waarschuwing weg");
    assert.equal(await listable(), true);
    assert.deepEqual((await deckFlags(owner.token, deck.id)).body.fixes, []);
    const gone = await mine();
    assert.deepEqual(gone.map((x) => x.fix_state), ["deleted", "deleted"]);
    assert.ok(gone[0].card_question, "de moderator ziet nog waar het om ging");
    assert.equal((await fixRoute(moderator.token, gone[0].id, { action: "refuse", message: "x" })).status, 409);
    for (const g of gone) assert.equal((await fixRoute(moderator.token, g.id, { action: "accept" })).status, 200);
    assert.equal((await mine()).length, 0);

    // Ongepast vraagt geen goedkeuring; een besluit zonder melding gaat over het deck.
    await flag(reader.token, { deck_id: deck.id, reason: "inappropriate" });
    const viaDeck = (body) => request(app).post(`/v2/flags/moderation/decks/${deck.id}/moderate`)
      .set("Authorization", `Bearer ${moderator.token}`).send(body);
    await viaDeck({ action: "warn", message: "Netjes." });
    assert.equal((await mine()).length, 0);
    await viaDeck({ action: "warn", message: "Illegaal." });
    const [whole] = await mine();
    assert.equal(whole.card_id, null);
    assert.equal(whole.fix_state, "todo");
    await viaDeck({ action: "warn", message: "Nogmaals." });
    assert.equal((await mine()).length, 1, "geen tweede regel");
    // Een heel deck: pas naar de moderator als de eigenaar zegt dat het klaar is.
    const submit = (token) => request(app).post(`/v2/flags/${whole.id}/fix/submit`)
      .set("Authorization", `Bearer ${token}`);
    const ownFix = async () => (await deckFlags(owner.token, deck.id)).body.fixes[0];
    const waiting = (await todo(moderator.token)).body.moderation_count;
    assert.equal((await ownFix()).changed, false);
    let r = await submit(owner.token);
    assert.deepEqual([r.status, r.body.code], [409, "not_changed"]);
    await pool.query(`UPDATE decks SET title = 'Andere titel' WHERE id = $1`, [deck.id]);
    assert.equal((await mine())[0].fix_state, "todo");
    assert.deepEqual([(await ownFix()).state, (await ownFix()).changed], ["todo", true]);
    assert.equal((await submit(reader.token)).status, 404);
    assert.equal((await submit(owner.token)).status, 200);
    assert.equal((await submit(owner.token)).status, 200, "nog eens mag");
    assert.equal((await mine())[0].fix_state, "edited");
    assert.equal((await ownFix()).state, "edited");
    assert.equal((await todo(moderator.token)).body.moderation_count, waiting + 1);
    // Afgewezen: weer aan de eigenaar, en opnieuw voorleggen na een wijziging.
    assert.equal((await fixRoute(moderator.token, whole.id, { action: "refuse", message: "Nog niet." })).status, 200);
    assert.deepEqual([(await ownFix()).state, (await ownFix()).changed], ["todo", false]);
    r = await submit(owner.token);
    assert.equal(r.status, 409);
    await pool.query(`UPDATE decks SET title = 'Derde titel' WHERE id = $1`, [deck.id]);
    const view = await request(app).get(`/v2/flags/moderation/decks/${deck.id}`)
      .set("Authorization", `Bearer ${moderator.token}`);
    assert.equal(view.body.fixes.length, 1);

    // Blokkeren: blijft open, alleen op te lossen via vrijgeven.
    await viaDeck({ action: "block_deck", message: "Dicht." });
    assert.equal((await mine())[0].deck_blocked, true);
    assert.equal((await fixRoute(moderator.token, whole.id, { action: "accept" })).status, 409);
    assert.equal((await submit(owner.token)).body.code, "deck_blocked");
    const block = (await todo(owner.token)).body.blocks[0];
    assert.equal(block.owner_seen, false);
    await pool.query(`UPDATE decks SET title = 'Vierde titel' WHERE id = $1`, [deck.id]);
    assert.equal((await request(app).post(`/v2/flags/blocks/${block.id}/request`)
      .set("Authorization", `Bearer ${owner.token}`).send({ note: "Klaar." })).status, 200);
    assert.equal((await mine())[0].fix_state, "edited", "het verzoek telt als klaar");
    assert.equal((await request(app).post(`/v2/flags/blocks/${block.id}/lift`)
      .set("Authorization", `Bearer ${moderator.token}`).send({})).status, 200);
    assert.equal((await mine()).length, 0);
    const after = (await todo(owner.token)).body;
    assert.equal(after.blocks[0].owner_seen, false);
    assert.ok(!after.approvals.some((x) => x.id === whole.id), "de vrijgave is het bericht");
    assert.equal(after.approvals.length, 2, "de twee verwijderde kaarten");
  });

  test("deckweergave: een privédeck dat de moderator niet volgt, met blokken en volgorde", async () => {
    const { reader, deck, card1, card2 } = await setup();
    const moderator = await moderatorUser();
    const block = "11111111-1111-4111-8111-111111111111";
    await pool.query(`UPDATE decks SET blocks = $2::jsonb WHERE id = $1`,
      [deck.id, JSON.stringify([{ id: block, name: "Zangvogels" }])]);
    await pool.query(`UPDATE cards SET block_id = $2, sort_key = 'b' WHERE id = $1`, [card1.id, block]);
    const view = () => request(app).get(`/v2/flags/moderation/decks/${deck.id}`)
      .set("Authorization", `Bearer ${moderator.token}`);
    assert.equal((await view()).status, 404, "zonder melding blijft het dicht");
    const f = (await flag(reader.token, { deck_id: deck.id, card_ids: [card2.id], reason: "illegal" })).body.flags[0];
    assert.ok((await moderation(moderator.token)).body.flags.some((x) => x.id === f.id));
    const { body } = await view();
    assert.equal(body.deck.blocks[0].name, "Zangvogels");
    assert.equal(body.cards.length, 2);
    const c = body.cards.find((x) => x.id === card1.id);
    assert.equal(c.block_id, block);
    assert.equal(c.sort_key, "b");
    const own = await request(app).get("/v2/decks").set("Authorization", `Bearer ${moderator.token}`);
    assert.ok(!JSON.stringify(own.body).includes(deck.id), "niet in zijn decklijst");
  });

  test("verwijderd vóór of na het besluit: blijft bij de moderator tot opgelost", async () => {
    const { owner, reader, deck, card1 } = await setup();
    const moderator = await moderatorUser();
    const count = async () => (await todo(moderator.token)).body.moderation_count;
    const body = async () => (await moderation(moderator.token)).body;
    const before = await count();
    // Nog geen besluit, en de eigenaar haalt de kaart weg.
    const f = (await flag(reader.token, { deck_id: deck.id, card_ids: [card1.id], reason: "illegal" })).body.flags[0];
    assert.equal(await count(), before + 1);
    assert.equal((await request(app).delete(`/v2/cards/${card1.id}`)
      .set("Authorization", `Bearer ${owner.token}`)).status, 200);
    let b = await body();
    assert.ok(!b.flags.some((x) => x.id === f.id));
    const row = b.fixes.find((x) => x.id === f.id);
    assert.equal(row.fix_state, "deleted");
    assert.equal(row.deck_deleted, false);
    assert.equal(await count(), before + 1);
    assert.equal((await fixRoute(moderator.token, f.id, { action: "accept" })).status, 200);
    assert.equal(await count(), before);
    const heard = (await todo(reader.token)).body.updates.find((x) => x.id === f.id);
    assert.equal(heard.status, "resolved");
    assert.equal((await todo(owner.token)).body.warnings.length, 0);

    // Het hele deck weg, na een waarschuwing.
    await pool.query(`UPDATE deck_shares SET revoked_at = now() WHERE deck_id = $1`, [deck.id]);
    await request(app).post(`/v2/flags/moderation/decks/${deck.id}/moderate`)
      .set("Authorization", `Bearer ${moderator.token}`).send({ action: "warn", message: "Weg ermee." });
    assert.equal((await request(app).delete(`/v2/decks/${deck.id}`)
      .set("Authorization", `Bearer ${owner.token}`)).status, 200);
    b = await body();
    const whole = b.fixes.find((x) => x.deck_id === deck.id);
    assert.equal(whole.fix_state, "deleted");
    assert.equal(whole.deck_deleted, true);
    assert.equal(whole.deck_title, "Vogels");
    assert.deepEqual((await todo(owner.token)).body.fixes.filter((x) => x.deck_id === deck.id), []);
    assert.equal((await fixRoute(moderator.token, whole.id, { action: "accept" })).status, 200);
    assert.ok(!(await body()).fixes.some((x) => x.deck_id === deck.id));
  });

  test("moderator krijgt flags_changed als de gemelde kaart is aangepast", async () => {
    const { owner, reader, deck, card1 } = await setup();
    const moderator = await moderatorUser();
    const f = (await flag(reader.token, { deck_id: deck.id, card_ids: [card1.id], reason: "illegal" })).body.flags[0];
    await moderate(moderator.token, f.id, { action: "warn", message: "Haal dit weg." });
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    await new Promise((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
    ws.send(JSON.stringify({ type: "auth", token: moderator.token }));
    await new Promise((r) => setTimeout(r, 200));
    const got = new Promise((resolve) => ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === "flags_changed") resolve(msg);
    }));
    await editCard(owner.token, card1, "Aangepast");
    const msg = await Promise.race([got, new Promise((_, rej) => setTimeout(() => rej(new Error("geen event")), 3000))]);
    assert.equal(msg.payload[0].deck_id, deck.id);
    ws.close();
  });

  test("editors krijgen flags_changed over de WebSocket", async () => {
    const { editor, reader, deck } = await setup();
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    await new Promise((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
    ws.send(JSON.stringify({ type: "auth", token: editor.token }));
    // Even wachten tot de server het token heeft beoordeeld.
    await new Promise((r) => setTimeout(r, 200));
    const got = new Promise((resolve) => {
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString());
        if (msg.type === "flags_changed") resolve(msg);
      });
    });
    await flag(reader.token, { deck_id: deck.id, reason: "typo" });
    const msg = await Promise.race([got, new Promise((_, rej) => setTimeout(() => rej(new Error("geen event")), 3000))]);
    assert.equal(msg.payload[0].deck_id, deck.id);
    ws.close();
  });
});
