// Toegangslaag voor deck-sharing (SHARING_PLAN.md + EDIT_RIGHTS_PLAN.md).
// Eén plek voor de SQL-fragmenten en de response-shaping, zodat alle routes
// uniform blijven.
//
// Model: één niet-gerevokete, geaccepteerde rij in deck_shares = leestoegang
// voor de recipient tot het deck (+ eigen progress erop). accepted_at IS NULL
// = uitnodiging in afwachting (alleen kind='invited'): nog géén toegang, de
// ontvanger accepteert of wijst af. Draagt zo'n rij can_edit, dan heeft de
// recipient bovendien volledig kaartbeheer (canEditDeckSql). Deck-writes,
// delen en catalogusbeheer blijven owner-only (isDeckOwnerSql).
import { pendingFixSql } from "./flagFixes.js";

// Heeft `userParam` (bijv. '$1') deck `alias`: eigenaar of een actieve
// deelrij. Zegt NIET dat hij de inhoud mag zien: een geblokkeerd deck houdt
// iedereen (met zijn scores), maar de kaarten zijn dan dicht. Alleen gebruiken
// voor de deck-rij zelf (via maskLockedDeck) en voor eigen voortgang; voor
// inhoud is er canReadDeckSql.
// LET OP: userParam komt meermaals in het fragment terug; de aanroeper moet
// dezelfde parameter-index gebruiken.
export function hasDeckSql(alias, userParam) {
  return `(${alias}.user_id = ${userParam} OR EXISTS (
    SELECT 1 FROM deck_shares _s
    WHERE _s.deck_id = ${alias}.id
      AND _s.recipient_id = ${userParam}
      AND _s.revoked_at IS NULL
      AND _s.accepted_at IS NOT NULL))`;
}

// Is de inhoud van deck `alias` dicht voor `userParam`? Geblokkeerd door een
// moderator (066): voor iedereen behalve de eigenaar. Verzegeld (067,
// mogelijk kindermisbruik): ook voor de eigenaar.
export function lockedDeckSql(alias, userParam) {
  return `(${alias}.sealed_at IS NOT NULL
    OR (${alias}.blocked_at IS NOT NULL AND ${alias}.user_id IS DISTINCT FROM ${userParam}))`;
}

// Mag `userParam` de inhoud (kaarten, vertalingen, kennis) lezen?
export function canReadDeckSql(alias, userParam) {
  return `(${hasDeckSql(alias, userParam)} AND NOT ${lockedDeckSql(alias, userParam)})`;
}

// De deck-rij zoals iemand hem krijgt voor wie de inhoud dicht is: titel en
// eigen instellingen blijven, de rest van de inhoud gaat eruit. `role` is
// 'owner' of iets anders. content_locked: de app wist dan zijn lokale kaarten.
// under_review: de eigenaar ziet "in onderzoek" (verzegeld).
export function maskLockedDeck(row) {
  const { sealed_at, ...deck } = row;
  const owner = deck.role === "owner";
  const locked = Boolean(sealed_at) || (Boolean(deck.blocked_at) && !owner);
  if (!locked) return { ...deck, content_locked: false };
  return {
    ...deck,
    content_locked: true,
    ...(owner ? { under_review: true } : {}),
    can_edit: false,
    ...("description" in deck ? { description: null } : {}),
    ...("blocks" in deck ? { blocks: [] } : {}),
    ...("map" in deck ? { map: null } : {}),
  };
}

// Mag deck `d` gevonden en gevolgd worden door mensen die het nog niet hebben?
// Niet als het geblokkeerd is, als er een open melding "illegaal" op ligt (tot
// het oordeel, of tot de gevraagde aanpassing is goedgekeurd; bestaande volgers
// merken niets) of als het account van de
// eigenaar geblokkeerd of verwijderd is.
export function listableDeckSql(alias) {
  return `(${alias}.blocked_at IS NULL AND ${alias}.sealed_at IS NULL
    AND NOT EXISTS (SELECT 1 FROM content_flags _lf
                     WHERE _lf.deck_id = ${alias}.id
                       AND ((_lf.status = 'open' AND _lf.reason = 'illegal') OR ${pendingFixSql("_lf")}))
    AND NOT EXISTS (SELECT 1 FROM users _lu
                     WHERE _lu.id = ${alias}.user_id
                       AND (_lu.blocked_at IS NOT NULL OR _lu.banned_at IS NOT NULL)))`;
}

// Kaartbeheer (create/update/delete van kaarten): de eigenaar óf een
// recipient met een actieve, geaccepteerde share-rij met can_edit. Het recht
// zit op de rij en sterft dus automatisch mee met een revoke/kick/unfollow.
// In een geblokkeerd deck kan alleen de eigenaar nog iets aanpassen.
export function canEditDeckSql(alias, userParam) {
  return `((${alias}.user_id = ${userParam} OR EXISTS (
    SELECT 1 FROM deck_shares _s
    WHERE _s.deck_id = ${alias}.id
      AND _s.recipient_id = ${userParam}
      AND _s.revoked_at IS NULL
      AND _s.accepted_at IS NOT NULL
      AND _s.can_edit)) AND NOT ${lockedDeckSql(alias, userParam)})`;
}

// Owner-only: deck-writes (PUT/DELETE /decks, bulk-delete), share-beheer en
// groepscatalogus. Bewust een apart fragment naast canEditDeckSql, zodat elke
// callsite expliciet zegt welk niveau hij bedoelt.
export function isDeckOwnerSql(alias, userParam) {
  return `(${alias}.user_id = ${userParam} AND ${alias}.sealed_at IS NULL)`;
}

// Effectieve archiefvlag: de eigenaar houdt de deck-kolom, een recipient
// krijgt de vlag van zíjn share-rij(en). bool_and over meerdere bronnen
// (contact-share + groep): pas "gearchiveerd" als alle rijen het zijn —
// PUT /decks/:id/share-state zet ze altijd allemaal tegelijk.
export function effectiveInactiveSql(alias, userParam) {
  return `(CASE WHEN ${alias}.user_id = ${userParam} THEN ${alias}.inactive
    ELSE COALESCE((SELECT bool_and(_si.inactive) FROM deck_shares _si
      WHERE _si.deck_id = ${alias}.id
        AND _si.recipient_id = ${userParam}
        AND _si.revoked_at IS NULL
        AND _si.accepted_at IS NOT NULL), false) END)`;
}

// Extra SELECT-kolommen voor deck-reads: role, owner_username, can_edit en de
// effectieve inactive. can_edit is het échte recht (owner of share-rij met
// can_edit), niet langer een owner-synoniem. Vereist de owner-join (via
// ownerJoinSql hieronder). Bij een eigenaarloos deck (user_id NULL,
// ACCOUNT_DELETION_PLAN.md) is owner_username NULL en role 'recipient'.
export function deckShareColumnsSql(alias, userParam) {
  return `
    CASE WHEN ${alias}.user_id = ${userParam} THEN 'owner' ELSE 'recipient' END AS role,
    _ou.username AS owner_username,
    ${canEditDeckSql(alias, userParam)} AS can_edit,
    ${effectiveInactiveSql(alias, userParam)} AS effective_inactive,
    (SELECT ch.language FROM deck_language_choice ch
      WHERE ch.deck_id = ${alias}.id AND ch.user_id = ${userParam}) AS chosen_language,
    ${effectiveTagsSql(alias, userParam)} AS effective_tags,
    ${effectiveCoreOnlySql(alias, userParam)} AS effective_core_only`;
}

// "Alleen kernkaarten" zoals de kijker hem zette (migratie 064): de eigenaar
// die van het deck, een ontvanger zijn eigen keuze (niets gekozen = uit).
export function effectiveCoreOnlySql(alias, userParam) {
  return `CASE WHEN ${alias}.user_id = ${userParam} THEN ${alias}.core_only
    ELSE COALESCE((SELECT ch.core_only FROM deck_language_choice ch
      WHERE ch.deck_id = ${alias}.id AND ch.user_id = ${userParam}), false) END`;
}

// De tags zoals de kijker ze ziet (migratie 059): de eigenaar die van het
// deck, een ontvanger zijn eigen (bij het krijgen overgenomen, eventueel
// vertaald). Zonder eigen rij — kan alleen vóór 059 — die van het deck.
export function effectiveTagsSql(alias, userParam) {
  return `CASE WHEN ${alias}.user_id = ${userParam} THEN ${alias}.tags
    ELSE COALESCE((SELECT ch.tags FROM deck_language_choice ch
      WHERE ch.deck_id = ${alias}.id AND ch.user_id = ${userParam}), ${alias}.tags) END`;
}

// LEFT JOIN: een geörphand deck (user_id NULL) moet in élke lijst blijven
// verschijnen — een INNER JOIN zou het stilletjes uit ieders resultaten laten
// vallen.
export function ownerJoinSql(alias) {
  return `LEFT JOIN users _ou ON _ou.id = ${alias}.user_id`;
}

// Zet een deck-rij met de extra kolommen om naar de response-vorm: inactive
// vervangen door de effectieve vlag, hulpkolom eruit. can_edit stuurt in de
// client álle bewerk-guards (role is puur weergave).
export function shapeDeckRow(row) {
  const { effective_inactive, effective_tags, effective_core_only, ...deck } = row;
  return {
    ...maskLockedDeck(deck),
    inactive: effective_inactive,
    ...(effective_tags !== undefined ? { tags: effective_tags } : {}),
    ...(effective_core_only !== undefined ? { core_only: effective_core_only } : {}),
  };
}

// Revoket share-rijen en soft-delete't de progress van de getroffen
// recipients op de betrokken decks — maar alléén waar geen andere actieve
// share (of eigendom) de toegang nog draagt. Gebruikt door: share intrekken,
// ontvolgen, deck uit groepscatalogus, lid verlaat/kick, groep verwijderen.
//
// `where`: { deckId?, deckIds?, recipientId?, groupId?, directOnly? }.
// Draait binnen de transactie van de aanroeper (client verplicht).
// Retourneert de (deck_id, recipient_id)-paren die hun LAATSTE toegang
// verloren — daar hoort een WS deck_removed bij.
export async function revokeShares(client, { deckId, deckIds, recipientId, groupId, directOnly } = {}) {
  const conds = ["revoked_at IS NULL"];
  const params = [];

  if (deckId) {
    params.push(deckId);
    conds.push(`deck_id = $${params.length}`);
  }
  if (deckIds) {
    if (deckIds.length === 0) return [];
    params.push(deckIds);
    conds.push(`deck_id = ANY($${params.length}::uuid[])`);
  }
  if (recipientId) {
    params.push(recipientId);
    conds.push(`recipient_id = $${params.length}`);
  }
  if (groupId) {
    params.push(groupId);
    conds.push(`group_id = $${params.length}`);
  }
  if (directOnly) {
    conds.push(`group_id IS NULL`);
  }

  // Minstens één echte selector verplicht — anders zou dit alles revoken.
  if (params.length === 0) {
    throw new Error("revokeShares: at least one selector is required");
  }

  const revoked = await client.query(
    `UPDATE deck_shares
     SET revoked_at = NOW(), updated_at = NOW()
     WHERE ${conds.join(" AND ")}
     RETURNING deck_id, recipient_id`,
    params
  );

  if (revoked.rowCount === 0) return [];

  const deckIdsArr = revoked.rows.map((r) => r.deck_id);
  const recipientIdsArr = revoked.rows.map((r) => r.recipient_id);

  // Paren die géén actieve share meer hebben = toegang volledig kwijt. Een
  // resterende pending uitnodiging telt niet als toegang en mag het
  // deck_removed-signaal dus niet onderdrukken.
  const removed = await client.query(
    `SELECT DISTINCT r.deck_id, r.recipient_id
     FROM unnest($1::uuid[], $2::uuid[]) AS r(deck_id, recipient_id)
     WHERE NOT EXISTS (
       SELECT 1 FROM deck_shares s
       WHERE s.deck_id = r.deck_id
         AND s.recipient_id = r.recipient_id
         AND s.revoked_at IS NULL
         AND s.accepted_at IS NOT NULL)`,
    [deckIdsArr, recipientIdsArr]
  );

  if (removed.rowCount > 0) {
    // Progress-cascade: zelfde redenering als DELETE /decks/:id — geen
    // wees-core-stats achterlaten bij wie de toegang verloor.
    await client.query(
      `UPDATE user_card_progress p SET deleted_at = NOW()
       FROM (SELECT DISTINCT deck_id, recipient_id
             FROM unnest($1::uuid[], $2::uuid[]) AS t(deck_id, recipient_id)) r
       JOIN cards c ON c.deck_id = r.deck_id
       WHERE p.card_id = c.id
         AND p.user_id = r.recipient_id
         AND p.deleted_at IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM deck_shares s
           WHERE s.deck_id = r.deck_id
             AND s.recipient_id = r.recipient_id
             AND s.revoked_at IS NULL
             AND s.accepted_at IS NOT NULL)`,
      [removed.rows.map((r) => r.deck_id), removed.rows.map((r) => r.recipient_id)]
    );
  }

  return removed.rows;
}

// Orphant decks (ACCOUNT_DELETION_PLAN.md §5): de eigenaar verdwijnt maar het
// deck blijft bestaan voor zijn actieve subscribers. Aanroeper bepaalt WELKE
// decks (alleen decks met ≥1 actieve geaccepteerde share horen hier); draait
// binnen de transactie van de aanroeper.
//
// `ownerId` is de vertrekkende eigenaar. `withOwnerTombstone` (deck-delete
// door een levende eigenaar): zet een synthetische, direct-gerevokete
// share-rij voor de ex-eigenaar neer zodat /sync/changes zijn (offline)
// apparaten het deck via removed_deck_ids laat opruimen — er is immers geen
// deleted_at en hij heeft zelf geen share-rij. Bij een account-purge is dat
// overbodig (alle apparaten zijn al uitgelogd) en wist de users-cascade zijn
// progress, dus dan withOwnerTombstone = false.
export async function orphanDecks(client, deckIds, ownerId, { withOwnerTombstone } = {}) {
  if (deckIds.length === 0) return;

  await client.query(
    `UPDATE decks
     SET user_id = NULL, is_public = false, updated_at = NOW()
     WHERE id = ANY($1::uuid[])`,
    [deckIds]
  );

  // Pending uitnodigingen revoken: niemand kan ze nog intrekken en de
  // uitnodiger bestaat straks niet meer. (Pending = nog geen toegang, dus
  // geen progress-cascade nodig zoals in revokeShares.)
  await client.query(
    `UPDATE deck_shares
     SET revoked_at = NOW(), updated_at = NOW()
     WHERE deck_id = ANY($1::uuid[])
       AND revoked_at IS NULL AND accepted_at IS NULL`,
    [deckIds]
  );

  // De share-rijen overleven de eigenaar; owner_id wordt nergens als
  // toegangsbron gebruikt (owner-checks lopen via de deck-rij).
  await client.query(
    `UPDATE deck_shares SET owner_id = NULL
     WHERE deck_id = ANY($1::uuid[]) AND owner_id = $2`,
    [deckIds, ownerId]
  );

  if (withOwnerTombstone) {
    // Eigen progress van de ex-eigenaar mee-softdeleten (zelfde redenering
    // als DELETE /decks/:id: geen wees-core-stats achterlaten).
    await client.query(
      `UPDATE user_card_progress SET deleted_at = NOW()
       WHERE user_id = $2 AND deleted_at IS NULL
         AND card_id IN (SELECT id FROM cards WHERE deck_id = ANY($1::uuid[]))`,
      [deckIds, ownerId]
    );

    // De no_self-CHECK (owner_id <> recipient_id) passeert met owner_id NULL;
    // de directe unique index kan niet botsen omdat een eigenaar nooit een
    // share-rij op zijn eigen deck had. ON CONFLICT toch, voor idempotentie.
    await client.query(
      `INSERT INTO deck_shares (deck_id, owner_id, recipient_id, kind, accepted_at, revoked_at)
       SELECT d, NULL, $2, 'invited', NOW(), NOW() FROM unnest($1::uuid[]) AS d
       ON CONFLICT (deck_id, recipient_id) WHERE group_id IS NULL
       DO UPDATE SET revoked_at = NOW(), updated_at = NOW()`,
      [deckIds, ownerId]
    );
  }
}

// ── Eigendom overdragen (besluit Niels 2026-12-17) ───────────────────────
// Een gedeeld of openbaar deck verdwijnt nooit zolang iemand het volgt: wie
// het verwijdert (of zijn account) geeft het door. Opvolger: een editor als
// die er is, anders de volger met de oudste toegang. Geblokkeerde of
// verwijderde accounts komen niet in aanmerking. Geeft de opvolger terug, of
// null als er niemand is (dan beslist de aanroeper: weggooien of wees).
export async function successorFor(client, deckId) {
  const { rows: [next] } = await client.query(
    `SELECT s.recipient_id AS id, u.username
       FROM deck_shares s JOIN users u ON u.id = s.recipient_id
      WHERE s.deck_id = $1 AND s.revoked_at IS NULL AND s.accepted_at IS NOT NULL
        AND u.banned_at IS NULL AND u.blocked_at IS NULL AND u.deletion_requested_at IS NULL
      ORDER BY s.can_edit DESC, s.accepted_at ASC, s.created_at ASC
      LIMIT 1`,
    [deckId]
  );
  return next ?? null;
}

// Maak `toUserId` eigenaar van het deck, binnen de transactie van de
// aanroeper. `previous`:
//   "editor"    — de oude eigenaar blijft als editor (zelf overgedragen);
//   "tombstone" — de oude eigenaar verwijderde het deck: zijn apparaten ruimen
//                 het op (ingetrokken rij), zijn voortgang gaat mee weg;
//   "none"      — account-purge: niets nodig (de users-cascade ruimt op).
export async function transferOwnership(client, deckId, fromUserId, toUserId, { previous }) {
  // De nieuwe eigenaar heeft geen deelrij meer nodig (eigenaar = de deck-rij).
  await client.query(
    `DELETE FROM deck_shares WHERE deck_id = $1 AND recipient_id = $2`,
    [deckId, toUserId]
  );
  await client.query(
    `UPDATE decks SET user_id = $2, updated_at = NOW() WHERE id = $1`,
    [deckId, toUserId]
  );
  // Alle overige rijen wijzen naar de nieuwe eigenaar; updated_at zodat de
  // volgers bij hun volgende sync de nieuwe eigenaarsnaam zien.
  await client.query(
    `UPDATE deck_shares SET owner_id = $2, updated_at = NOW() WHERE deck_id = $1`,
    [deckId, toUserId]
  );
  if (fromUserId && previous === "editor") {
    await client.query(
      `INSERT INTO deck_shares (deck_id, owner_id, recipient_id, kind, accepted_at, can_edit)
       VALUES ($1, $2, $3, 'invited', NOW(), true)
       ON CONFLICT (deck_id, recipient_id) WHERE group_id IS NULL
       DO UPDATE SET revoked_at = NULL, accepted_at = NOW(), can_edit = true,
                     owner_id = $2, updated_at = NOW()`,
      [deckId, toUserId, fromUserId]
    );
  }
  if (fromUserId && previous === "tombstone") {
    await client.query(
      `UPDATE user_card_progress SET deleted_at = NOW()
        WHERE user_id = $2 AND deleted_at IS NULL
          AND card_id IN (SELECT id FROM cards WHERE deck_id = $1)`,
      [deckId, fromUserId]
    );
    await client.query(
      `INSERT INTO deck_shares (deck_id, owner_id, recipient_id, kind, accepted_at, revoked_at)
       VALUES ($1, $2, $3, 'invited', NOW(), NOW())
       ON CONFLICT (deck_id, recipient_id) WHERE group_id IS NULL
       DO UPDATE SET revoked_at = NOW(), updated_at = NOW()`,
      [deckId, toUserId, fromUserId]
    );
  }
}

// ── Toegang houden bij groepen (besluit Niels 2026-12-17) ────────────────
// Gebruikers verliezen nooit de toegang tot een deck dat met ze gedeeld is.
// Gaat een groep weg, verlaat iemand hem of gaat een deck uit de catalogus,
// dan wordt de groepsdeling een gewone deling. Alleen een groepsrij naast een
// andere actieve toegang (of een nog niet geaccepteerde) verdwijnt gewoon.
// Zelfde selectors als revokeShares; geeft (net als die) de paren terug die
// toegang verloren — dat zijn er dus nooit.
export async function detachGroupShares(client, { groupId, deckId, deckIds, recipientId } = {}) {
  if (!groupId) throw new Error("detachGroupShares: groupId is required");
  if (deckIds && deckIds.length === 0) return [];
  const conds = ["s.revoked_at IS NULL", "s.group_id = $1"];
  const params = [groupId];
  if (deckId) { params.push(deckId); conds.push(`s.deck_id = $${params.length}`); }
  if (deckIds) { params.push(deckIds); conds.push(`s.deck_id = ANY($${params.length}::uuid[])`); }
  if (recipientId) { params.push(recipientId); conds.push(`s.recipient_id = $${params.length}`); }
  const { rows } = await client.query(
    `SELECT s.id, s.deck_id, s.recipient_id, s.accepted_at, s.can_edit, s.inactive,
            EXISTS (SELECT 1 FROM deck_shares o
                     WHERE o.deck_id = s.deck_id AND o.recipient_id = s.recipient_id
                       AND o.id <> s.id AND o.revoked_at IS NULL AND o.accepted_at IS NOT NULL
                       AND (o.group_id IS NULL OR o.group_id <> $1)) AS other_access
       FROM deck_shares s
      WHERE ${conds.join(" AND ")}
      FOR UPDATE OF s`,
    params
  );
  for (const r of rows) {
    if (r.accepted_at === null || r.other_access) {
      await client.query(
        `UPDATE deck_shares SET revoked_at = NOW(), updated_at = NOW() WHERE id = $1`, [r.id]);
      continue;
    }
    // Een oude (ingetrokken) directe rij bestaat misschien al: die hergebruiken.
    const { rowCount } = await client.query(
      `UPDATE deck_shares
          SET revoked_at = NULL, accepted_at = COALESCE(accepted_at, NOW()), can_edit = $3,
              inactive = $4, updated_at = NOW()
        WHERE deck_id = $1 AND recipient_id = $2 AND group_id IS NULL`,
      [r.deck_id, r.recipient_id, r.can_edit, r.inactive]
    );
    if (rowCount > 0) {
      await client.query(`DELETE FROM deck_shares WHERE id = $1`, [r.id]);
    } else {
      await client.query(
        `UPDATE deck_shares SET group_id = NULL, kind = 'invited', updated_at = NOW() WHERE id = $1`,
        [r.id]
      );
    }
  }
  return [];
}
