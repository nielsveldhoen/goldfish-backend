// Kaarten die een gebruiker uit heeft staan ("doet niet mee", migratie 062,
// CARD_INACTIVE_PLAN.md). Zo'n kaart telt nergens mee: niet in sessies,
// tellingen, kernstatistieken of examens. De voortgang blijft bewaard.

// SQL-voorwaarde: kaart [card] doet mee voor gebruiker [userParam]. Voor
// queries waarin de voortgangsrij niet (of via een LEFT JOIN) beschikbaar is.
export function cardActiveSql(card, userParam) {
  return `NOT EXISTS (SELECT 1 FROM user_card_progress _ia
                       WHERE _ia.card_id = ${card}.id AND _ia.user_id = ${userParam}
                         AND _ia.inactive AND _ia.deleted_at IS NULL)`;
}

// Bovengrens voor één POST /review/progress/inactive: een heel blok van een
// groot deck past erin, een heel account niet.
export const INACTIVE_BATCH_MAX = 2000;
