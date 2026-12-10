// Kaarttekst met taaltags en de accoladeregel (src/utils/cardText.js).
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import app from "../src/app.js";
import { parseCardText, invalidCardText, plainCardText, repairCardText } from "../src/utils/cardText.js";
import { tokenFor, createUser, createDeck, createCard, cleanupUser, closePool } from "./helpers.js";

describe("parser", () => {
  test("taaltags en escapes", () => {
    assert.deepEqual(parseCardText("Wat betekent {sr:bile}?").segments, [
      { text: "Wat betekent ", lang: null }, { text: "bile", lang: "sr" }, { text: "?", lang: null },
    ]);
    assert.deepEqual(parseCardText("{sr-RS:a \\{b\\}}").segments, [{ text: "a {b}", lang: "sr-RS" }]);
    assert.equal(plainCardText("x \\{1, 2\\} {sr:y}"), "x {1, 2} y");
    assert.equal(plainCardText("geen accolades"), "geen accolades");
  });

  test("fouten", () => {
    const kind = (t) => parseCardText(t).error?.kind;
    assert.equal(kind("a } b"), "stray_close");
    assert.equal(kind("{1, 2}"), "bad_tag");
    assert.equal(kind("{xx:hoi}"), "unknown_language");
    assert.equal(kind("{sr:a {nl:b}}"), "nested");
    assert.equal(kind("{sr: }"), "empty_tag");
    assert.equal(kind("{sr:open"), "unclosed");
    assert.match(invalidCardText("{1}", "question"), /question has .* at position 0/);
    assert.equal(invalidCardText("{sr:ok} \\{", "question"), null);
  });

  test("ongeldige tekst: zoals hij is tonen; repareren escapet alleen wat fout is", () => {
    assert.equal(plainCardText("{1, 2}"), "{1, 2}");
    assert.equal(repairCardText("{sr:bile} en {1, 2}"), "{sr:bile} en \\{1, 2\\}");
    assert.equal(repairCardText("{{c1::kat}}"), "\\{\\{c1::kat\\}\\}");
    assert.equal(repairCardText("{sr:a {b}}"), "\\{sr:a \\{b\\}\\}");
    for (const t of ["{1, 2}", "{{c1::kat}}", "a } {sr:x} {", "{sr:a \\{"]) {
      assert.equal(parseCardText(repairCardText(t)).error, null, t);
      assert.equal(repairCardText(repairCardText(t)), repairCardText(t), "idempotent");
    }
    assert.equal(repairCardText("al {sr:goed} \\{"), "al {sr:goed} \\{");
  });
});

describe("kaartroutes", () => {
  let user, token, deck, card;
  const put = (body) => request(app).put(`/v2/cards/${card.id}`).set("Authorization", `Bearer ${token}`).send(body);

  test("losse accolade → 400, escapes en taaltags mogen", async () => {
    user = await createUser();
    token = tokenFor(user.id);
    deck = await createDeck(user.id);
    card = await createCard(deck.id);
    assert.equal((await put({ question: "Verzameling {1, 2}" })).status, 400);
    assert.equal((await put({ answer: "{xx:hoi}" })).status, 400);
    const ok = await put({ question: "Verzameling \\{1, 2\\} in het {sr:srpski}" });
    assert.equal(ok.status, 200);
    const bad = await request(app).post("/v2/cards").set("Authorization", `Bearer ${token}`)
      .send({ deck_id: deck.id, question: "a {", answer: "b" });
    assert.equal(bad.status, 400);
  });

  after(async () => {
    if (user) await cleanupUser(user.id);
    await closePool();
  });
});
