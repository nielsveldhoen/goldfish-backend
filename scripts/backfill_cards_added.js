// Vult deck_stats.cards_added aan voor kaarten die nooit geteld zijn (TODO 156):
//   * AI-kaarten in eigen decks: tot 24-12-2026 was het websocket-event er eerder
//     dan het antwoord, en dan leek de kaart voor de app al bekend;
//   * gevolgde decks: telden helemaal niet, tot migratie 071. Wat er al in zat
//     telt op de dag dat je ging volgen, de rest op de dag van de kaart.
//
//   ./scripts/with-dev-db.sh node scripts/backfill_cards_added.js --user <naam|e-mail>
//   ./scripts/with-dev-db.sh node scripts/backfill_cards_added.js --user <naam|e-mail> --apply
//
// Opties: --all (iedereen, in plaats van --user), --skip <deck-id>[,<deck-id>…],
//         --tz <zone> (dag van de kaart, standaard Europe/Amsterdam)
//
// Zonder --apply alleen kijken. Een tweede keer vindt niets meer. Kaarten die nu
// uit staan of verwijderd zijn tellen niet mee: van wanneer is niet bekend.
//
// AI-voorstellen verdwijnen na 30 dagen, dus de kaart zelf is de bron. De app
// geeft created_at mee in milliseconden; bij AI zet de server NOW(), met
// microseconden. Een testdeck uit een script heeft die ook, maar meestal met één
// tijdstip voor alle kaarten; AI heeft er één per voorstel (bij splitsen hooguit
// MAX_PARTS kaarten). Wat er toch doorheen glipt sla je over met --skip.
import "../src/config/env.js";
import { pool } from "../src/db.js";

const MAX_PARTS = 10;
const KNOWN = { "--user": 1, "--skip": 1, "--tz": 1, "--all": 0, "--apply": 0 };

const argv = process.argv.slice(2);
const opts = {};
for (let i = 0; i < argv.length; i++) {
  const n = KNOWN[argv[i]];
  if (n === undefined || (n === 1 && (argv[i + 1] ?? "--").startsWith("--"))) {
    console.error(`Onbekende of onvolledige optie: ${argv[i]}`);
    process.exit(2);
  }
  const key = argv[i].slice(2);
  opts[key] = n ? argv[++i] : true;
}
if (!opts.user === !opts.all) {
  console.error("Geef --user <naam|e-mail> of --all");
  process.exit(2);
}
const skip = (opts.skip ?? "").split(",").filter(Boolean);

// Sinds 13-09-2026 (migratie 025) zijn er tellers; ervoor valt niets aan te vullen.
const FIND = `
  WITH c AS (
    SELECT c.id, c.deck_id, c.created_at, d.user_id AS owner_id,
           (c.created_at AT TIME ZONE $1)::date AS date,
           EXISTS (SELECT 1 FROM ai_proposals p
                    WHERE p.deck_id = c.deck_id AND p.decided_at = c.created_at
                      AND p.status = 'accepted' AND p.kind IN ('create', 'split'))
           OR (date_trunc('milliseconds', c.created_at) <> c.created_at
               AND COUNT(*) OVER (PARTITION BY c.deck_id, c.created_at) <= ${MAX_PARTS}) AS ai
    FROM cards c
    JOIN decks d ON d.id = c.deck_id AND d.deleted_at IS NULL
    WHERE c.deleted_at IS NULL AND c.geo IS NULL
  ), follow AS (
    SELECT recipient_id AS user_id, deck_id, MIN(accepted_at) AS since
    FROM deck_shares WHERE revoked_at IS NULL AND accepted_at IS NOT NULL
    GROUP BY 1, 2
  ), mine AS (
    SELECT c.id, c.owner_id AS user_id, c.deck_id, c.date, c.ai AS uncounted, false AS followed
    FROM c WHERE c.owner_id IS NOT NULL
    UNION ALL
    SELECT c.id, f.user_id, c.deck_id,
           GREATEST(c.date, (f.since AT TIME ZONE $1)::date), true, true
    FROM c JOIN follow f ON f.deck_id = c.deck_id AND f.user_id IS DISTINCT FROM c.owner_id
  ), per_day AS (
    SELECT m.user_id, m.deck_id, m.date, m.followed,
           COUNT(*) FILTER (WHERE m.uncounted)::int AS n,
           COUNT(*) FILTER (WHERE NOT m.uncounted)::int AS other
    FROM mine m
    LEFT JOIN user_card_progress p
      ON p.card_id = m.id AND p.user_id = m.user_id AND p.deleted_at IS NULL
    WHERE m.date >= '2026-09-13' AND NOT COALESCE(p.inactive, false)
    GROUP BY 1, 2, 3, 4
  )
  SELECT x.user_id, x.deck_id, x.date, u.username, d.title, x.n, x.followed,
         COALESCE(s.cards_added, 0) AS counted, s.id IS NOT NULL AS has_row,
         x.n - GREATEST(0, COALESCE(s.cards_added, 0) - x.other) AS missing
  FROM per_day x
  JOIN users u ON u.id = x.user_id
  JOIN decks d ON d.id = x.deck_id
  LEFT JOIN deck_stats s ON s.user_id = x.user_id AND s.deck_id = x.deck_id AND s.date = x.date
  WHERE x.n > GREATEST(0, COALESCE(s.cards_added, 0) - x.other)
    AND ($2::text IS NULL OR u.username = $2 OR lower(u.email) = lower($2))
    AND NOT (x.deck_id = ANY($3::uuid[]))
  ORDER BY x.date, u.username, d.title`;

// Zonder rij voor die dag: scores en grootte van de laatste dag ervoor, anders
// zakt de scorelijn naar 0. Is die er niet, dan is het deck nieuw (alles 0).
const ADD = `
  INSERT INTO deck_stats (user_id, deck_id, date, cards_added,
    core_cards_practiced, core_correct_first_try,
    avg_remote_score, avg_stable_score, avg_recent_score,
    avg_core_remote_score, avg_core_stable_score, avg_core_recent_score,
    total_cards, total_core_cards)
  SELECT $1::uuid, $2::uuid, $3::date, $4::int, 0, 0,
    COALESCE(l.avg_remote_score, 0), COALESCE(l.avg_stable_score, 0), COALESCE(l.avg_recent_score, 0),
    l.avg_core_remote_score, l.avg_core_stable_score, l.avg_core_recent_score,
    COALESCE(l.total_cards, 0) + $4::int, COALESCE(l.total_core_cards, 0)
  FROM (SELECT 1) one
  LEFT JOIN LATERAL (
    SELECT * FROM deck_stats
    WHERE user_id = $1::uuid AND deck_id = $2::uuid AND date < $3::date
    ORDER BY date DESC LIMIT 1
  ) l ON TRUE
  ON CONFLICT (user_id, deck_id, date) DO UPDATE
    SET cards_added = deck_stats.cards_added + EXCLUDED.cards_added`;

const client = await pool.connect();
try {
  await client.query(opts.apply ? "BEGIN" : "BEGIN READ ONLY");
  // Even vasthouden, zodat een sync niet tussen tellen en aanvullen komt.
  if (opts.apply) await client.query("LOCK TABLE deck_stats IN SHARE ROW EXCLUSIVE MODE");
  const { rows } = await client.query(FIND, [opts.tz ?? "Europe/Amsterdam", opts.user ?? null, skip]);
  for (const r of rows) {
    console.log(
      `${r.date}  +${String(r.missing).padEnd(4)} (${r.followed ? "gevolgd" : "AI"} ${r.n}, geteld ${r.counted}${r.has_row ? "" : ", nieuwe rij"})` +
        `  ${r.username ?? "?"}  ${r.title}  [${r.deck_id}]`
    );
    if (opts.apply) await client.query(ADD, [r.user_id, r.deck_id, r.date, r.missing]);
  }
  await client.query("COMMIT");
  const total = rows.reduce((n, r) => n + r.missing, 0);
  console.log(
    `${total} kaarten op ${rows.length} regels` +
      (opts.apply ? " aangevuld" : " te gaan (alleen gekeken; --apply om aan te vullen)")
  );
} catch (err) {
  await client.query("ROLLBACK").catch(() => {});
  console.error(err);
  process.exitCode = 1;
} finally {
  client.release();
  await pool.end();
}
