// Opslagquota per gebruiker. Ruim boven elk reëel gebruik (een grote
// Anki-import is een paar duizend kaarten), maar een grens: zonder quota kan
// één account met een script de schijf van de server volschrijven
// (500 kaarten × 10.000 tekens per bulk-request, onbeperkt herhaald).
//
// Kaarten tellen bij de EIGENAAR van het deck, ook als een bewerker met
// can_edit ze toevoegt: het deck is zijn opslag.
//
// Overschrijding → 403 { code: "quota_exceeded" }. Een 4xx laat de
// schrijfwachtrij van de client de rij laten vallen in plaats van eindeloos
// opnieuw te proberen.

function intFromEnv(name, def) {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n > 0 ? n : def;
}

export const QUOTA = Object.freeze({
  DECKS_PER_USER: intFromEnv("QUOTA_DECKS_PER_USER", 2_000),
  CARDS_PER_USER: intFromEnv("QUOTA_CARDS_PER_USER", 100_000),
});

export function quotaError(res, what, max) {
  return res.status(403).json({
    error: `Quota exceeded (max ${max} ${what})`,
    code: "quota_exceeded",
    quota: what,
    max,
  });
}

// Levende decks van deze eigenaar.
export async function deckCount(db, userId) {
  const { rows } = await db.query(
    `SELECT COUNT(*)::int AS n FROM decks WHERE user_id = $1 AND deleted_at IS NULL`,
    [userId]
  );
  return rows[0].n;
}

// Eigenaar van het deck en zijn aantal levende kaarten (over al zijn decks).
export async function ownerCardCount(db, deckId) {
  const { rows } = await db.query(
    `SELECT d.user_id AS owner_id,
            (SELECT COUNT(*)::int FROM cards c
             JOIN decks od ON od.id = c.deck_id
             WHERE od.user_id = d.user_id
               AND od.deleted_at IS NULL AND c.deleted_at IS NULL) AS n
     FROM decks d WHERE d.id = $1`,
    [deckId]
  );
  return rows[0] ?? null;
}
