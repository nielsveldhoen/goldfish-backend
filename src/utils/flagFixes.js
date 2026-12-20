// Gevraagde aanpassingen na een melding "illegale inhoud" (migratie 069,
// besluit Niels 2026-12-19). Een waarschuwing of blokkade sluit de melding voor
// de melder, maar niet voor de moderators: de kaart (of het deck) blijft open
// staan tot een moderator de aanpassing goedkeurt.
//
//   todo    nog niet aangepast (rood omlijnd)
//   edited  aangepast, wacht op akkoord van een moderator (oranje omlijnd)
//
// Eén wijziging zegt niet dat het klaar is: de eigenaar markeert de kaart of het
// deck zelf als aangepast (submitFixes, besluit Niels 2026-12-19), en dat kan
// pas als de inhoud anders is dan toen erom gevraagd werd (fix_hash).
// Verplaatsen, vertalen of kern aan/uit telt niet. Markeren wist fix_hash:
// `edited` is dus een aanpassing met een lege fix_hash.
// Is de kaart of het deck verwijderd, dan valt er voor de eigenaar niets meer te
// doen, maar bij de moderators blijft hij staan (`deleted`) tot een van hen op
// "opgelost" drukt (besluit Niels 2026-12-19) of de verwijderde rij na de
// bewaartermijn gewist wordt (jobs/purgeTombstones.js).
//
// Na het akkoord zegt fix_hash of de eigenaar het bericht al zag: leeg = nog
// niet, FIX_SEEN = wel (of hij hoorde het al op een andere manier).
export const FIX_SEEN = "seen";

const cardHash = (c) => `md5(concat_ws(chr(31), ${c}.question, ${c}.answer, ${c}.media::text))`;
const fixHash = (f) => `(CASE WHEN ${f}.card_id IS NOT NULL
  THEN (SELECT ${cardHash("_hc")} FROM cards _hc WHERE _hc.id = ${f}.card_id)
  ELSE (SELECT md5(concat_ws(chr(31), _hd.title, _hd.description,
          (SELECT string_agg(_hc.id::text || ${cardHash("_hc")}, ',' ORDER BY _hc.id)
             FROM cards _hc WHERE _hc.deck_id = _hd.id AND _hc.deleted_at IS NULL)))
          FROM decks _hd WHERE _hd.id = ${f}.deck_id) END)`;

// SQL: heeft een moderator voor melding `f` nog geen akkoord gegeven?
export const unresolvedFixSql = (f) => `(${f}.fix_requested_at IS NOT NULL AND ${f}.fix_accepted_at IS NULL)`;

// SQL: en bestaat de kaart nog (dan is de eigenaar of de moderator aan zet)?
export const pendingFixSql = (f) => `(${unresolvedFixSql(f)}
  AND (${f}.card_id IS NULL OR EXISTS (
    SELECT 1 FROM cards _pc WHERE _pc.id = ${f}.card_id AND _pc.deleted_at IS NULL)))`;

// SQL: is de inhoud anders dan toen om de aanpassing gevraagd werd?
export const fixChangedSql = (f) => `(${f}.fix_hash IS DISTINCT FROM ${fixHash(f)})`;

export const fixStateSql = (f) => `(CASE WHEN ${f}.fix_hash IS NULL THEN 'edited' ELSE 'todo' END)`;

// De eigenaar is klaar: naar de moderator. Eén aanpassing ([flagId]) of alles
// wat op het deck gewijzigd is. Geeft of er iets is voorgelegd.
export async function submitFixes(db, deckId, flagId = null) {
  const { rowCount } = await db.query(
    `UPDATE content_flags f SET fix_hash = NULL
      WHERE f.deck_id = $1 AND ($2::uuid IS NULL OR f.id = $2) AND f.fix_hash IS NOT NULL
        AND ${pendingFixSql("f")} AND ${fixChangedSql("f")}`, [deckId, flagId]);
  return rowCount > 0;
}

const reset = (alias) => `fix_requested_at = now(), fix_accepted_at = NULL, fix_accepted_by = NULL,
  fix_hash = ${fixHash(alias)}`;

// Alles wat nog openstaat op het deck opnieuw vragen (weer rood).
export async function reopenFixes(client, deckId) {
  const { rowCount } = await client.query(
    `UPDATE content_flags f SET ${reset("f")} WHERE f.deck_id = $1 AND ${pendingFixSql("f")}`, [deckId]);
  return rowCount;
}

// Eén aanpassing afgewezen: weer rood.
export async function reopenFix(client, flagId) {
  await client.query(`UPDATE content_flags f SET ${reset("f")} WHERE f.id = $1`, [flagId]);
}

// Na een waarschuwing of blokkade. `closed` = de meldingen die dit besluit
// sloot ({ id, card_id, reason }). Per kaart (of deck) staat er hoogstens één
// aanpassing open. Zonder melding (besluit vanuit de deckweergave) gaat het om
// wat al openstond, en anders om het hele deck.
export async function requestFixes(client, { deckId, moderatorId, action, closed }) {
  const illegal = closed.filter((f) => f.reason === "illegal");
  if (closed.length && !illegal.length) return;
  if (!closed.length) {
    if (await reopenFixes(client, deckId)) return;
    const { rows: [f] } = await client.query(
      `INSERT INTO content_flags (deck_id, reason, status, moderation_action, handled_by, handled_at)
       VALUES ($1, 'illegal', 'resolved', $2, $3, now()) RETURNING id`,
      [deckId, action, moderatorId]);
    return reopenFix(client, f.id);
  }
  const targets = new Map(illegal.map((f) => [f.card_id, f.id]));
  for (const [cardId, flagId] of targets) {
    const { rows: [open] } = await client.query(
      `SELECT id FROM content_flags f
        WHERE deck_id = $1 AND card_id IS NOT DISTINCT FROM $2 AND ${unresolvedFixSql("f")} LIMIT 1`,
      [deckId, cardId]);
    await reopenFix(client, open?.id ?? flagId);
  }
}

// Alles op het deck opgelost (vrijgegeven, of er valt niets meer aan te passen).
// De eigenaar krijgt hier geen apart bericht van: de vrijgave is dat al.
export async function acceptFixes(client, deckId, moderatorId) {
  await client.query(
    `UPDATE content_flags SET fix_accepted_at = now(), fix_accepted_by = $2, fix_hash = '${FIX_SEEN}'
      WHERE deck_id = $1 AND fix_requested_at IS NOT NULL AND fix_accepted_at IS NULL`,
    [deckId, moderatorId]);
}
