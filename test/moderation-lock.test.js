// Migratie 067 (moderatieplan): geblokkeerde inhoud echt op slot per rol,
// onvindbaar na een melding "illegaal", geblokkeerde accounts, verwijderde
// accounts herstellen, verzegelde decks en het bewijspakket.
import { test, describe, before, after, mock } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import WebSocket from "ws";
import request from "supertest";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "goldfish-067-"));
process.env.MEDIA_DIR = path.join(tmp, "media");
process.env.EVIDENCE_DIR = path.join(tmp, "evidence");
fs.mkdirSync(process.env.MEDIA_DIR);
delete process.env.EVIDENCE_PUBLIC_KEY;
delete process.env.EVIDENCE_MEDIA;

await import("../src/config/env.js");
const { default: app } = await import("../src/app.js");
const { pool } = await import("../src/db.js");
const { createWsServer, broadcastDeck } = await import("../src/ws.js");
const { mailer } = await import("../src/utils/sendVerificationEmail.js");
const { openPackage, sha256 } = await import("../src/utils/evidenceCrypto.js");
const { purgeEvidence } = await import("../src/utils/evidence.js");
const { purgeDeletedAccounts } = await import("../src/jobs/purgeDeletedAccounts.js");
const { userOfMediaKey, mediaKeyFor } = await import("../src/utils/mediaLock.js");
const {
  tokenFor, createUser, createDeck, createCardWith, createAcceptedShare, createProgress,
  cleanupUser, cleanupDeck, closePool,
} = await import("./helpers.js");

const removedMail = mock.method(mailer, "sendAccountRemovedEmail", async () => {});
const confirmMail = mock.method(mailer, "sendConfirmRestoreEmail", async () => {});
const urgentMail = mock.method(mailer, "sendModerationUrgentEmail", async () => {});

const userIds = [];
const deckIds = [];
async function freshUser() {
  const user = await createUser();
  userIds.push(user.id);
  return { user, token: tokenFor(user.id) };
}
async function moderator() {
  const u = await freshUser();
  await pool.query(`UPDATE users SET is_moderator = true WHERE id = $1`, [u.user.id]);
  return u;
}
let admin;

const call = (method, token, url, body) => {
  const r = request(app)[method](url).set("Authorization", `Bearer ${token}`);
  return body === undefined ? r : r.send(body);
};
const get = (u, url) => call("get", u.token, url);
const post = (u, url, body = {}) => call("post", u.token, url, body);
const moderateDeck = (u, deckId, body) => post(u, `/v2/flags/moderation/decks/${deckId}/moderate`, body);

const PHOTO = Buffer.from("geen echte foto, wel een bestand");
const PHOTO_ID = sha256(PHOTO);

async function setup({ photo = PHOTO_ID } = {}) {
  const [owner, editor, reader, stranger] = [await freshUser(), await freshUser(), await freshUser(), await freshUser()];
  const title = `Deck-${crypto.randomUUID()}`;
  const deck = await createDeck(owner.user.id, title);
  deckIds.push(deck.id);
  await pool.query(`UPDATE decks SET is_public = true, description = 'geheime beschrijving' WHERE id = $1`, [deck.id]);
  const card = await createCardWith(deck.id, "Vraag met inhoud", "Antwoord met inhoud");
  await pool.query(`UPDATE cards SET media = $2 WHERE id = $1`,
    [card.id, JSON.stringify({ question: [{ id: photo, ext: "jpg", kind: "image" }], answer: [] })]);
  const card2 = await createCardWith(deck.id, "Tweede", "Kaart");
  await createAcceptedShare(deck.id, owner.user.id, editor.user.id, { canEdit: true });
  await createAcceptedShare(deck.id, owner.user.id, reader.user.id);
  await createProgress(reader.user.id, card.id);
  return { owner, editor, reader, stranger, deck, card, card2, title };
}

let server, port, wss;
before(async () => {
  fs.writeFileSync(path.join(process.env.MEDIA_DIR, `${PHOTO_ID}.jpg`), PHOTO);
  server = http.createServer();
  wss = createWsServer(server);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  port = server.address().port;
  admin = await freshUser();
  process.env.ADMIN_USERS = admin.user.username;
});

after(async () => {
  delete process.env.ADMIN_USERS;
  wss.close();
  await new Promise((r) => server.close(r));
  await pool.query(`DELETE FROM evidence_cases WHERE deck_id = ANY($1::uuid[])`, [deckIds]);
  await pool.query(`DELETE FROM deck_inspections WHERE deck_id = ANY($1::uuid[])`, [deckIds]);
  await pool.query(`DELETE FROM content_flags WHERE deck_id = ANY($1::uuid[])`, [deckIds]);
  for (const id of deckIds) await cleanupDeck(id);
  for (const id of userIds) await cleanupUser(id);
  fs.rmSync(tmp, { recursive: true, force: true });
  await closePool();
});

const SECRET = /inhoud|geheime beschrijving/;

describe("geblokkeerd deck: inhoud op slot", () => {
  test("elke leesroute: volger en editor krijgen geen inhoud, eigenaar en moderator wel", async () => {
    const { owner, editor, reader, deck, card } = await setup();
    const mod = await moderator();
    const since = encodeURIComponent(new Date(Date.now() - 3_600_000).toISOString());
    const routes = [
      `/v2/cards`, `/v2/cards?deck_id=${deck.id}`, `/v2/cards/${card.id}`,
      `/v2/decks`, `/v2/decks/${deck.id}`, `/v2/review/decks/summary`,
      `/v2/review/due`, `/v2/review/new?deck_id=${deck.id}`, `/v2/review/deck/${deck.id}`,
      `/v2/review/deck/${deck.id}/scores`, `/v2/review/progress/${card.id}`,
      `/v2/review/core?since=${since}`, `/v2/review/core/scores`,
      `/v2/sync/changes?since=${since}`, `/v2/decks/${deck.id}/knowledge`, `/v2/flags/deck/${deck.id}`,
      `/v2/stats/decks?ids=${deck.id}`,
    ];
    // Vooraf: de lezer ziet de inhoud wel (anders bewijst de test niets).
    assert.match((await get(reader, `/v2/sync/changes?since=${since}`)).text, SECRET);

    assert.equal((await moderateDeck(mod, deck.id, { action: "block_deck", message: "Weg ermee" })).status, 200);

    for (const u of [editor, reader]) {
      for (const url of routes) {
        const res = await get(u, url);
        assert.doesNotMatch(res.text ?? "", SECRET, `${url} lekt inhoud (${res.status})`);
        assert.ok(res.status < 500, `${url} → ${res.status}`);
      }
      const d = (await get(u, `/v2/decks/${deck.id}`)).body;
      assert.equal(d.content_locked, true);
      assert.equal(d.can_edit, false);
      assert.ok(d.blocked_at);
      assert.equal("sealed_at" in d, false);
      assert.equal((await call("put", u.token, `/v2/cards/${card.id}`, { question: "x" })).status, 404);
    }
    const sync = (await get(reader, `/v2/sync/changes?since=${since}`)).body;
    assert.ok(sync.decks.find((d) => d.id === deck.id).content_locked);
    assert.equal(sync.cards.length, 0);

    assert.match((await get(owner, `/v2/cards?deck_id=${deck.id}`)).text, SECRET);
    assert.equal((await get(owner, `/v2/decks/${deck.id}`)).body.content_locked, false);
    assert.equal((await call("put", owner.token, `/v2/cards/${card.id}`, { question: "Nieuwe inhoud" })).status, 200);
    assert.match((await get(mod, `/v2/flags/moderation/decks/${deck.id}`)).text, SECRET);

    // Scores blijven, en na vrijgave levert de sync alle kaarten opnieuw.
    const { rows: [p] } = await pool.query(
      `SELECT deleted_at FROM user_card_progress WHERE user_id = $1 AND card_id = $2`, [reader.user.id, card.id]);
    assert.equal(p.deleted_at, null);
    const { rows: [now] } = await pool.query(`SELECT now() AS t`);
    const blockId = (await get(owner, "/v2/flags/todo")).body.blocks[0].id;
    assert.equal((await post(mod, `/v2/flags/blocks/${blockId}/lift`)).status, 200);
    const again = (await get(reader, `/v2/sync/changes?since=${encodeURIComponent(now.t.toISOString())}`)).body;
    assert.equal(again.cards.length, 2);
    assert.equal(again.decks[0].content_locked, false);
  });

  test("WebSocket: een aanpassing van de eigenaar gaat niet naar volgers", async () => {
    const { owner, reader, deck } = await setup();
    const mod = await moderator();
    await moderateDeck(mod, deck.id, { action: "block_deck", message: "x" });
    const open = async (u) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${u.token}`);
      const got = [];
      ws.on("message", (m) => got.push(JSON.parse(m.toString())));
      await new Promise((r) => ws.on("open", r));
      await new Promise((r) => setTimeout(r, 150));
      return { ws, got };
    };
    const a = await open(owner), b = await open(reader);
    await broadcastDeck(deck.id, "card_updated", { id: "x", question: "inhoud" });
    await broadcastDeck(deck.id, "share_resolved", { deck_id: deck.id });
    await new Promise((r) => setTimeout(r, 150));
    // flags_changed: de eigenaar ziet zijn gevraagde aanpassing oranje worden (069).
    assert.deepEqual(a.got.map((m) => m.type).sort(), ["card_updated", "flags_changed", "share_resolved"]);
    assert.deepEqual(b.got.map((m) => m.type), ["share_resolved"]);
    a.ws.close(); b.ws.close();
  });

  test("foto's: directe link dicht, met sleutel open voor eigenaar en moderator", async () => {
    const { owner, reader, deck } = await setup();
    const mod = await moderator();
    const url = `/media/${PHOTO_ID}.jpg`;
    // Andere testdecks gebruiken dezelfde foto: die mogen hem niet openhouden.
    await pool.query(
      `UPDATE cards SET media = NULL WHERE media IS NOT NULL AND deck_id = ANY($1::uuid[]) AND deck_id <> $2`,
      [deckIds, deck.id]);
    const open = await request(app).get(url);
    assert.equal(open.status, 200);
    assert.match(open.headers["cache-control"], /immutable/);
    await moderateDeck(mod, deck.id, { action: "block_deck", message: "x" });
    assert.equal((await request(app).get(url)).status, 404);
    const key = async (u) => (await get(u, "/v2/account/media-key")).body.key;
    assert.equal((await request(app).get(`${url}?k=${await key(reader)}`)).status, 404);
    for (const u of [owner, mod]) {
      const res = await request(app).get(`${url}?k=${await key(u)}`);
      assert.equal(res.status, 200);
      assert.equal(res.headers["cache-control"], "private, no-store");
    }
    // Staat dezelfde foto ook in een gewoon deck, dan blijft die werken.
    await setup();
    const { invalidateMediaLock } = await import("../src/utils/mediaLock.js");
    invalidateMediaLock();
    assert.equal((await request(app).get(url)).status, 200);
  });

  test("mediasleutel: niet te vervalsen en verloopt", () => {
    const id = crypto.randomUUID();
    const { key } = mediaKeyFor(id);
    assert.equal(userOfMediaKey(key), id);
    assert.equal(userOfMediaKey(key.replace(id, crypto.randomUUID())), null);
    assert.equal(userOfMediaKey(key, Date.now() + 13 * 3_600_000), null);
    for (const bad of ["", "a.b.c", undefined, ["x"]]) assert.equal(userOfMediaKey(bad), null);
  });

  test("eigenaar verwijdert een geblokkeerd deck: weg voor iedereen, geen opvolger", async () => {
    for (const bulk of [false, true]) {
      const { owner, editor, reader, deck } = await setup();
      const mod = await moderator();
      await moderateDeck(mod, deck.id, { action: "block_deck", message: "x" });
      const res = bulk
        ? await post(owner, "/v2/decks/bulk-delete", { deck_ids: [deck.id] })
        : await call("delete", owner.token, `/v2/decks/${deck.id}`);
      assert.equal(res.status, 200);
      for (const u of [editor, reader]) assert.equal((await get(u, `/v2/decks/${deck.id}`)).status, 404);
      const { rows: [d] } = await pool.query(`SELECT user_id, deleted_at FROM decks WHERE id = $1`, [deck.id]);
      assert.equal(d.user_id, owner.user.id);
      assert.ok(d.deleted_at);
    }
  });
});

describe("melden", () => {
  test("illegaal: meteen onvindbaar voor nieuwe mensen, volgers merken niets; na afwijzen weer vindbaar", async () => {
    const { reader, stranger, deck, title } = await setup();
    const mod = await moderator();
    const search = async () => (await get(stranger, `/v2/decks/public?search=${title}`)).body.length;
    assert.equal(await search(), 1);
    const f = await post(reader, "/v2/flags", { deck_id: deck.id, reason: "illegal" });
    assert.equal(f.status, 201);
    assert.equal(await search(), 0);
    assert.equal((await post(stranger, `/v2/decks/${deck.id}/follow`)).status, 404);
    assert.equal((await get(reader, `/v2/cards?deck_id=${deck.id}`)).body.length, 2);
    await post(mod, `/v2/flags/${f.body.flags[0].id}/moderate`, { action: "dismiss" });
    assert.equal(await search(), 1);
    // "Ongepast" wacht op een oordeel.
    await post(reader, "/v2/flags", { deck_id: deck.id, reason: "inappropriate" });
    assert.equal(await search(), 1);
  });

  test("een openbaar deck melden zonder het te volgen; geen kaarten, geen privédeck, geen inhoud terug", async () => {
    const { stranger, deck, card } = await setup();
    const res = await post(stranger, "/v2/flags", { deck_id: deck.id, reason: "inappropriate" });
    assert.equal(res.status, 201);
    assert.equal(res.body.flags[0].can_open, false);
    assert.equal((await post(stranger, "/v2/flags", { deck_id: deck.id, card_ids: [card.id], reason: "illegal" })).status, 404);
    await pool.query(`UPDATE decks SET is_public = false WHERE id = $1`, [deck.id]);
    assert.equal((await post(stranger, "/v2/flags", { deck_id: deck.id, reason: "illegal" })).status, 404);
  });

  test("melder ziet de kaart van een geblokkeerd deck niet via zijn melding", async () => {
    const { reader, deck, card } = await setup();
    const mod = await moderator();
    const f = await post(reader, "/v2/flags", { deck_id: deck.id, card_ids: [card.id], reason: "illegal" });
    await post(mod, `/v2/flags/${f.body.flags[0].id}/moderate`, { action: "block_deck", message: "x" });
    const { updates } = (await get(reader, "/v2/flags/todo")).body;
    assert.equal(updates.length, 1);
    assert.equal(updates[0].card_question, null);
  });

  test("privédeck bekijken: moderator niet, beheerder alleen met reden (en dat staat in het logboek)", async () => {
    const { deck } = await setup();
    await pool.query(`UPDATE decks SET is_public = false WHERE id = $1`, [deck.id]);
    const mod = await moderator();
    const url = `/v2/flags/moderation/decks/${deck.id}`;
    assert.equal((await get(mod, url)).status, 404);
    assert.equal((await get(mod, `${url}?reason=kijken`)).status, 404);
    const asked = await get(admin, url);
    assert.equal(asked.status, 403);
    assert.equal(asked.body.code, "reason_required");
    assert.equal((await get(admin, `${url}?reason=hulpvraag`)).status, 200);
    const { rows } = await pool.query(`SELECT actor_id, reason FROM deck_inspections WHERE deck_id = $1`, [deck.id]);
    assert.deepEqual(rows, [{ actor_id: admin.user.id, reason: "hulpvraag" }]);
  });
});

describe("geblokkeerd account", () => {
  test("alleen gemelde en geblokkeerde decks aanpassen, verder niets; deblokkade aanvragen", async () => {
    const { owner, reader, deck, card, card2 } = await setup();
    const mod = await moderator();
    const mk = async (t) => {
      const d = await createDeck(owner.user.id, t);
      deckIds.push(d.id);
      await createAcceptedShare(d.id, owner.user.id, reader.user.id);
      return { d, c: await createCardWith(d.id, "v", "a") };
    };
    const typo = await mk("Met typfout"), secret = await mk("Geheime melding"), plain = await mk("Gewoon");
    await post(reader, "/v2/flags", { deck_id: typo.d.id, reason: "typo" });
    await post(reader, "/v2/flags", { deck_id: secret.d.id, reason: "illegal" });

    assert.equal((await moderateDeck(mod, deck.id, { action: "block_account" })).status, 400, "reden verplicht");
    assert.equal((await moderateDeck(reader, deck.id, { action: "block_account", message: "x" })).status, 404);
    assert.equal((await moderateDeck(mod, deck.id, { action: "block_account", message: "Kopieën" })).status, 200);

    const me = await get(owner, "/v2/auth/me");
    assert.equal(me.status, 200);
    assert.equal(me.body.account_restricted, true);

    const block = (await get(owner, "/v2/account/block")).body;
    assert.equal(block.block.message, "Kopieën");
    assert.match(block.block.case_number, /^GF-\d+$/);
    assert.deepEqual(block.decks.map((d) => d.id).sort(), [deck.id, typo.d.id].sort(),
      "geheime melding en gewoon deck staan er niet bij");

    for (const [m, url, body] of [
      ["get", "/v2/decks"], ["get", "/v2/cards"], ["get", "/v2/stats/changes"], ["get", "/v2/sync/changes"],
      ["get", "/v2/review/due"], ["get", "/v2/flags/todo"],
      ["post", "/v2/cards", { deck_id: deck.id, question: "n", answer: "n" }],
      ["post", "/v2/decks", { title: "n" }], ["post", "/v2/media?kind=image"], ["post", "/v2/ai/jobs", {}],
      ["post", `/v2/decks/${plain.d.id}/share`, { recipient_id: reader.user.id }],
      ["post", "/v2/review/progress", { card_id: card.id }],
      ["put", `/v2/cards/${plain.c.id}`, { question: "x" }], ["delete", `/v2/cards/${plain.c.id}`],
      ["put", `/v2/cards/${secret.c.id}`, { question: "x" }], ["delete", `/v2/cards/${secret.c.id}`],
      ["put", `/v2/cards/${card.id}`, { question: "x", speech: {} }],
      ["put", `/v2/cards/${card.id}`, { media: { question: [{ id: "a".repeat(64), ext: "jpg" }], answer: [] } }],
      ["put", `/v2/decks/${deck.id}`, { is_public: false }],
      ["get", `/v2/account/block/../../decks`],
    ]) {
      const res = await call(m, owner.token, url, body);
      assert.equal(res.status, 403, `${m} ${url} → ${res.status}`);
      assert.equal(res.body.code, "account_restricted");
    }
    assert.equal((await get(owner, `/v2/account/block/decks/${plain.d.id}`)).status, 404);
    assert.equal((await get(owner, `/v2/account/block/decks/${secret.d.id}`)).status, 404);
    assert.equal((await get(owner, `/v2/account/block/decks/${deck.id}`)).body.cards.length, 2);

    assert.equal((await call("put", owner.token, `/v2/cards/${card.id}`, { question: "Netjes", media: null })).status, 200);
    assert.equal((await call("delete", owner.token, `/v2/cards/${card2.id}`)).status, 200);
    assert.equal((await call("put", owner.token, `/v2/decks/${deck.id}`, { title: "Nette titel" })).status, 200);
    assert.equal((await call("put", owner.token, `/v2/cards/${typo.c.id}`, { answer: "goed" })).status, 200);

    // WebSocket: dicht met een eigen code (niet uitloggen).
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${owner.token}`);
    assert.equal(await new Promise((r) => ws.on("close", r)), 4004);

    // Aanvragen → afwijzen → opnieuw → goedkeuren.
    assert.equal((await post(owner, "/v2/account/block/request")).status, 400);
    assert.equal((await post(owner, "/v2/account/block/request", { note: "Aangepast" })).status, 200);
    const mine = async () => (await get(mod, "/v2/flags/moderation")).body.account_requests
      .find((r) => r.id === block.block.id);
    assert.equal((await mine()).request_note, "Aangepast");
    assert.equal((await post(mod, `/v2/flags/accounts/${block.block.id}/refuse`, { note: "Nog niet" })).status, 200);
    assert.equal(await mine(), undefined);
    assert.equal((await get(owner, "/v2/account/block")).body.block.refused_note, "Nog niet");
    await post(owner, "/v2/account/block/request", { note: "Nu wel" });
    assert.equal((await post(reader, `/v2/flags/accounts/${block.block.id}/lift`)).status, 404);
    assert.equal((await post(mod, `/v2/flags/accounts/${block.block.id}/lift`)).status, 200);
    assert.deepEqual((await get(owner, "/v2/account/block")).body, { block: null });
    assert.equal((await get(owner, "/v2/decks")).status, 200);
    assert.ok((await get(owner, `/v2/decks/${deck.id}`)).body.blocked_at, "deck apart vrijgeven");
  });

  test("beheerder en zichzelf niet te blokkeren", async () => {
    const mod = await moderator();
    for (const u of [admin, mod]) {
      const d = await createDeck(u.user.id, "Beschermd");
      deckIds.push(d.id);
      const res = await moderateDeck(mod, d.id, { action: "block_account", message: "x" });
      assert.equal(res.body.code, "protected_account");
    }
  });
});

describe("verwijderd account herstellen", () => {
  test("mail met zaaknummer, bevestigen, herstellen (volledig of geblokkeerd) alleen door de beheerder", async () => {
    const argon2 = (await import("argon2")).default;
    for (const mode of ["full", "blocked"]) {
      const { owner, deck } = await setup();
      const mod = await moderator();
      await pool.query(`UPDATE users SET password_hash = $2, email_verified = true WHERE id = $1`,
        [owner.user.id, await argon2.hash("geheim-wachtwoord-1")]);
      const before = removedMail.mock.callCount();
      await moderateDeck(mod, deck.id, { action: "delete_account", message: "Illegaal" });
      assert.equal(removedMail.mock.callCount(), before + 1);
      const login = () => request(app).post("/v2/auth/login")
        .send({ identifier: owner.user.username, password: "geheim-wachtwoord-1" });
      const denied = await login();
      assert.equal(denied.status, 403);
      assert.match(denied.body.case_number, /^GF-\d+$/);
      assert.ok(denied.body.support_email.includes("@"));

      assert.equal((await get(mod, "/v2/admin/moderation")).status, 404);
      const item = (await get(admin, "/v2/admin/moderation")).body.accounts.find((a) => a.user_id === owner.user.id);
      assert.equal(item.case_number, denied.body.case_number);

      assert.equal((await post(admin, `/v2/admin/moderation/accounts/${item.id}/confirm`)).status, 200);
      const { token } = confirmMail.mock.calls.at(-1).arguments[1];
      assert.equal((await request(app).get(`/auth/confirm-restore?token=${token}`)).status, 200);
      assert.equal((await request(app).post("/auth/confirm-restore").type("form").send({ token })).status, 200);
      assert.equal((await request(app).post("/auth/confirm-restore").type("form").send({ token })).status, 400);
      assert.ok((await get(admin, "/v2/admin/moderation")).body.accounts.find((a) => a.id === item.id).confirmed_at);

      const url = `/v2/admin/moderation/accounts/${item.id}/restore`;
      assert.equal((await post(mod, url, { mode, note: "x" })).status, 404);
      assert.equal((await post(admin, url, { mode })).status, 400, "reden verplicht");
      assert.equal((await post(admin, url, { mode, note: "Vergissing" })).status, 200);
      const ok = await login();
      assert.equal(ok.status, 200);
      assert.equal(ok.body.account_restricted, mode === "blocked" ? true : undefined);
      assert.ok((await pool.query(`SELECT blocked_at FROM decks WHERE id = $1`, [deck.id])).rows[0].blocked_at);
    }
  });

  test("na 12 maanden gewist; niet tijdens een politiezaak of onderzoek", async () => {
    const ban = (id, when) => pool.query(`UPDATE users SET banned_at = now() - $2::interval WHERE id = $1`, [id, when]);
    const exists = async (id) => (await pool.query(`SELECT 1 FROM users WHERE id = $1`, [id])).rowCount === 1;
    const [old, recent, held] = [await freshUser(), await freshUser(), await freshUser()];
    await ban(old.user.id, "13 months");
    await ban(recent.user.id, "11 months");
    await ban(held.user.id, "13 months");
    const deckId = crypto.randomUUID();
    deckIds.push(deckId);
    await pool.query(
      `INSERT INTO evidence_cases (kind, deck_id, owner_id, content_hash, file_name, host, file_sha256, file_bytes, key_id, hold)
       VALUES ('illegal', $1, $2, 'x', 'x', 'elders', 'x', 1, 'x', true)`, [deckId, held.user.id]);
    await purgeDeletedAccounts();
    assert.equal(await exists(old.user.id), false);
    assert.equal(await exists(recent.user.id), true);
    assert.equal(await exists(held.user.id), true);
  });

  test("zelf verwijderd account met een geblokkeerd deck: het deck gaat niet naar een volger", async () => {
    const { owner, reader, deck } = await setup();
    await moderateDeck(await moderator(), deck.id, { action: "block_deck", message: "x" });
    await pool.query(`UPDATE users SET deletion_requested_at = now() - interval '30 days' WHERE id = $1`, [owner.user.id]);
    await purgeDeletedAccounts();
    const { rows: [d] } = await pool.query(`SELECT user_id, deleted_at FROM decks WHERE id = $1`, [deck.id]);
    assert.equal(d.user_id, null);
    assert.ok(d.deleted_at);
    assert.equal((await get(reader, `/v2/decks/${deck.id}`)).status, 404);
  });
});

describe("mogelijk kindermisbruik (verzegelen)", () => {
  test("alleen een moderator, met bevestiging; daarna dicht voor iedereen; beheerder draait terug", async () => {
    const { owner, editor, reader, deck, card } = await setup();
    const mod = await moderator();
    assert.equal((await post(reader, "/v2/flags", { deck_id: deck.id, reason: "csam" })).status, 400);
    assert.equal((await moderateDeck(reader, deck.id, { action: "seal_deck", confirm: true })).status, 404);
    assert.equal((await moderateDeck(mod, deck.id, { action: "seal_deck" })).body.code, "confirm_required");
    const f = await post(reader, "/v2/flags", { deck_id: deck.id, reason: "illegal" });
    const mails = urgentMail.mock.callCount();
    assert.equal((await moderateDeck(mod, deck.id, { action: "seal_deck", confirm: true, message: "zie foto" })).status, 200);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(urgentMail.mock.callCount(), mails + 1);

    for (const u of [editor, reader]) {
      assert.doesNotMatch((await get(u, `/v2/cards?deck_id=${deck.id}`)).text, SECRET);
      assert.doesNotMatch((await get(u, `/v2/decks/${deck.id}`)).text, /under_review|sealed|zie foto/);
    }
    // De melder leest alleen dat er iets gebeurd is.
    const up = (await get(reader, "/v2/flags/todo")).body.updates.find((x) => x.id === f.body.flags[0].id);
    assert.doesNotMatch(JSON.stringify({ ...up, moderation_action: undefined }), /seal|misbruik|zie foto/);
    assert.notEqual(up.moderation_action, "seal_deck");

    const block = (await get(owner, "/v2/account/block")).body;
    assert.equal(block.block.investigation, true);
    assert.deepEqual(block.decks, []);
    assert.doesNotMatch(JSON.stringify(block), /misbruik|zie foto/);
    assert.equal((await call("put", owner.token, `/v2/cards/${card.id}`, { question: "x" })).status, 403);
    assert.equal((await call("delete", owner.token, `/v2/cards/${card.id}`)).status, 403);
    assert.equal((await post(owner, "/v2/account/block/request", { note: "x" })).status, 404);

    // Ook de moderator en de beheerder zien het niet meer, ook geen foto.
    for (const u of [mod, admin]) {
      assert.equal((await get(u, `/v2/flags/moderation/decks/${deck.id}?reason=x`)).status, 404);
      const { key } = (await get(u, "/v2/account/media-key")).body;
      assert.equal((await request(app).get(`/media/${PHOTO_ID}.jpg?k=${key}`)).status, 404);
    }
    const { rows: [bl] } = await pool.query(`SELECT id FROM deck_blocks WHERE deck_id = $1`, [deck.id]);
    assert.equal((await post(mod, `/v2/flags/blocks/${bl.id}/lift`)).status, 404, "vrijgeven kan alleen de beheerder");

    const item = (await get(admin, "/v2/admin/moderation")).body.sealed.find((x) => x.deck_id === deck.id);
    assert.equal(item.note, "zie foto");
    assert.equal(item.moderator_username, mod.user.username);
    assert.equal((await post(mod, `/v2/admin/moderation/sealed/${deck.id}/undo`, { note: "x" })).status, 404);
    assert.equal((await post(admin, `/v2/admin/moderation/sealed/${deck.id}/undo`, { note: "Vals alarm" })).status, 200);
    assert.deepEqual((await get(owner, "/v2/account/block")).body, { block: null });
    assert.match((await get(reader, `/v2/cards?deck_id=${deck.id}`)).text, SECRET);
  });

  test("afronden: deck weg voor iedereen, account verwijderd", async () => {
    const { owner, reader, deck } = await setup();
    await moderateDeck(await moderator(), deck.id, { action: "seal_deck", confirm: true });
    const url = `/v2/admin/moderation/sealed/${deck.id}/finalize`;
    assert.equal((await post(admin, url, { note: "x" })).body.code, "confirm_required");
    assert.equal((await post(admin, url, { note: "Politie akkoord", confirm: true })).status, 200);
    assert.equal((await get(reader, `/v2/decks/${deck.id}`)).status, 404);
    const { rows: [u] } = await pool.query(`SELECT banned_at, blocked_at FROM users WHERE id = $1`, [owner.user.id]);
    assert.ok(u.banned_at);
    assert.equal(u.blocked_at, null);
  });
});

describe("bewijspakket", () => {
  const keyDir = path.join(tmp, "sleutel");
  const PASSWORD = "wegwerp-wachtwoord";
  const script = (name, args, input) =>
    execFileSync("node", [path.join("scripts", name), ...args], { input, encoding: "utf8" });
  const cases = async (deckId) => (await pool.query(
    `SELECT * FROM evidence_cases WHERE deck_id = $1 ORDER BY created_at`, [deckId])).rows;
  const fileOf = (c) => path.join(process.env.EVIDENCE_DIR, c.file_name);

  before(() => {
    script("evidence-key.mjs", [keyDir], `${PASSWORD}\n${PASSWORD}\n`);
    process.env.EVIDENCE_PUBLIC_KEY = path.join(keyDir, "goldfish-bewijs-publiek.pem");
  });
  after(() => {
    delete process.env.EVIDENCE_PUBLIC_KEY;
    delete process.env.EVIDENCE_MEDIA;
  });
  const privateKey = () => crypto.createPrivateKey({
    key: fs.readFileSync(path.join(keyDir, "goldfish-bewijs-privé.pem")), passphrase: PASSWORD,
  });

  test("melding illegaal legt vast wat er stond; aanpassen daarna verandert niets; terug te lezen met de sleutel", async () => {
    process.env.EVIDENCE_MEDIA = "true";
    const { owner, reader, deck, card } = await setup();
    await post(reader, "/v2/flags", { deck_id: deck.id, reason: "illegal", note: "kijk" });
    await call("put", owner.token, `/v2/cards/${card.id}`, { question: "Onschuldig" });
    const [c] = await cases(deck.id);
    const data = fs.readFileSync(fileOf(c));
    assert.equal(sha256(data), c.file_sha256);
    assert.equal(fs.statSync(fileOf(c)).mode & 0o777, 0o600);
    assert.doesNotMatch(data.toString("latin1"), SECRET, "versleuteld");

    const { manifest, files } = openPackage(privateKey(), data);
    const content = JSON.parse(files["deck.json"]);
    assert.ok(content.cards.some((x) => x.question === "Vraag met inhoud"));
    assert.equal(content.deck.owner_email, owner.user.email ?? content.deck.owner_email);
    assert.equal(content.flags[0].note, "kijk");
    assert.deepEqual(files[`${PHOTO_ID}.jpg`], PHOTO);
    assert.equal(manifest.files.length, 2);

    const bad = Buffer.from(data);
    bad[bad.length - 40] ^= 1;
    assert.throws(() => openPackage(privateKey(), bad));

    const out = script("evidence-open.mjs",
      [fileOf(c), path.join(keyDir, "goldfish-bewijs-privé.pem"), path.join(tmp, "uit")], `${PASSWORD}\n`);
    assert.match(out, /Uitgepakt/);
    assert.ok(fs.existsSync(path.join(tmp, "uit", "deck.json")));
    process.env.EVIDENCE_MEDIA = "";
  });

  test("standaard zonder foto's; zelfde inhoud niet twee keer; afwijzen wist; besluit geeft 6 maanden", async () => {
    const { reader, editor, deck } = await setup();
    const mod = await moderator();
    const f = await post(reader, "/v2/flags", { deck_id: deck.id, reason: "illegal" });
    await post(editor, "/v2/flags", { deck_id: deck.id, reason: "illegal" });
    let [c, ...rest] = await cases(deck.id);
    assert.equal(rest.length, 0);
    const { manifest, files } = openPackage(privateKey(), fs.readFileSync(fileOf(c)));
    assert.deepEqual(Object.keys(files), ["deck.json"]);
    assert.deepEqual(manifest.media, [`${PHOTO_ID}.jpg`]);

    // Eén van twee meldingen afwijzen: er staat er nog een open, dus bewaren.
    await post(mod, `/v2/flags/${f.body.flags[0].id}/moderate`, { action: "dismiss" });
    await new Promise((r) => setTimeout(r, 100));
    assert.ok(fs.existsSync(fileOf(c)));
    await moderateDeck(mod, deck.id, { action: "dismiss" });
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(fs.existsSync(fileOf(c)), false);
    assert.ok((await cases(deck.id))[0].erased_at);

    await post(reader, "/v2/flags", { deck_id: deck.id, reason: "illegal" });
    await moderateDeck(mod, deck.id, { action: "block_deck", message: "x" });
    c = (await cases(deck.id)).at(-1);
    assert.equal(c.decision, "block_deck");
    const months = (c.expires_at - c.decided_at) / 86_400_000;
    assert.ok(months > 180 && months < 185, `${months} dagen`);

    // Politiezaak: termijn stil; daarna verlopen = gewist.
    await pool.query(`UPDATE evidence_cases SET expires_at = now() - interval '1 day' WHERE id = $1`, [c.id]);
    const hold = (h) => call("put", admin.token, `/v2/admin/moderation/evidence/${c.id}/hold`, { hold: h, note: "politie" });
    assert.equal((await hold(true)).status, 200);
    await purgeEvidence();
    assert.ok(fs.existsSync(fileOf(c)));
    await hold(false);
    await purgeEvidence();
    assert.equal(fs.existsSync(fileOf(c)), false);
    const { log } = (await get(admin, `/v2/admin/moderation/evidence/${c.id}/log`)).body;
    assert.deepEqual(log.map((l) => l.event), ["captured", "decided", "hold_on", "hold_off", "erased"]);
    await assert.rejects(pool.query(`DELETE FROM evidence_log WHERE case_id = $1`, [c.id]), /append-only/);
    await assert.rejects(pool.query(`UPDATE evidence_log SET note = 'x' WHERE case_id = $1`, [c.id]), /append-only/);
  });

  test("verzegeld: pakket verloopt niet vanzelf en overleeft het account; een andere machine wist het niet", async () => {
    const { deck } = await setup();
    await moderateDeck(await moderator(), deck.id, { action: "seal_deck", confirm: true });
    for (let i = 0; i < 40 && (await cases(deck.id)).length === 0; i++) await new Promise((r) => setTimeout(r, 25));
    const [c] = await cases(deck.id);
    assert.equal(c.kind, "csam");
    assert.equal(c.expires_at, null);
    await pool.query(`UPDATE evidence_cases SET created_at = now() - interval '5 years' WHERE id = $1`, [c.id]);
    await purgeEvidence();
    assert.ok(fs.existsSync(fileOf(c)));

    const del = (body) => call("delete", admin.token, `/v2/admin/moderation/evidence/${c.id}`, body);
    assert.equal((await del({ note: "x" })).status, 400);
    await pool.query(`UPDATE evidence_cases SET host = 'elders' WHERE id = $1`, [c.id]);
    assert.equal((await del({ note: "x", confirm: true })).body.code, "evidence_elsewhere");
    await pool.query(`UPDATE evidence_cases SET host = $2 WHERE id = $1`, [c.id, os.hostname()]);
    assert.equal((await del({ note: "Op verzoek van de politie", confirm: true })).status, 200);
    assert.equal(fs.existsSync(fileOf(c)), false);
  });
});
