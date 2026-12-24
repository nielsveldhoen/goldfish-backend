-- Migratie 071 (2026-12-24): kaartmutaties van een ander tellen ook mee.
-- Uitvoeren als: postgres (app-user goldfish heeft geen DDL-rechten)
--
-- deck_stats.cards_added/cards_removed werden alleen gevuld door de app van wie
-- de kaart zelf toevoegde of verwijderde. Wie een deck volgt zag dus nooit dat
-- er kaarten bij kwamen, terwijl zijn gemiddelde er wel door zakt (TODO 156).
-- Vanaf nu, in de database zodat elke route en elk script hem volgt:
--   * een ander voegt kaarten toe of verwijdert ze → telt bij ieder die het
--     deck heeft, behalve bij wie het deed (diens app telt zelf al);
--   * iemand krijgt toegang tot een deck → alle kaarten van dat moment tellen
--     als toegevoegd. Terug na een onderbreking → alleen wat er intussen bij kwam.
-- Kaarten die bij iemand uit staan (062) tellen bij hem niet.
--
-- Wie het deed geeft de backend door als goldfish.actor (set_config, alleen voor
-- de lopende transactie; src/queries/statsActor.js). Ontbreekt die (script,
-- oudere backend), dan geldt de eigenaar als de dader.
--
-- De dag is die in Nederland: de server kent de tijdzone van de gebruiker niet.
--
-- Idempotent. Raakt bestaande rijen niet aan; oude dagen aanvullen doet
-- scripts/backfill_cards_added.js.

BEGIN;

-- [rows]: [{user_id, deck_id, added, removed}], één per (user_id, deck_id).
-- Gemiddelden en deckgrootte rekent hij meteen na, met dezelfde regels als de
-- app (computeDeckAverages): kaarten die uit staan tellen niet, een nooit
-- geoefende kaart telt als 0.
CREATE OR REPLACE FUNCTION deck_stats_add_churn(rows jsonb) RETURNS void
  LANGUAGE sql AS $$
  INSERT INTO deck_stats AS s (user_id, deck_id, date, core_cards_practiced, core_correct_first_try,
    cards_added, cards_removed, total_cards, total_core_cards,
    avg_remote_score, avg_stable_score, avg_recent_score,
    avg_core_remote_score, avg_core_stable_score, avg_core_recent_score)
  SELECT r.user_id, r.deck_id, (now() AT TIME ZONE 'Europe/Amsterdam')::date, 0, 0,
         r.added, r.removed, a.n, a.core_n,
         COALESCE(a.remote, 0), COALESCE(a.stable, 0), COALESCE(a.recent, 0),
         a.core_remote, a.core_stable, a.core_recent
    FROM jsonb_to_recordset(rows) AS r(user_id uuid, deck_id uuid, added int, removed int)
   CROSS JOIN LATERAL (
     SELECT count(*)::int AS n,
            (count(*) FILTER (WHERE x.core))::int AS core_n,
            avg(x.remote) AS remote, avg(x.stable) AS stable, avg(x.recent) AS recent,
            avg(x.remote) FILTER (WHERE x.core) AS core_remote,
            avg(x.stable) FILTER (WHERE x.core) AS core_stable,
            avg(x.recent) FILTER (WHERE x.core) AS core_recent
       FROM (
         SELECT COALESCE(p.is_core, false) AS core,
                CASE WHEN COALESCE(p.repetitions, '') = '' THEN 0 ELSE COALESCE(p.remote_score, 0) END AS remote,
                CASE WHEN COALESCE(p.repetitions, '') = '' THEN 0 ELSE COALESCE(p.stable_score, 0) END AS stable,
                CASE WHEN COALESCE(p.repetitions, '') = '' THEN 0 ELSE COALESCE(p.recent_score, 0) END AS recent
           FROM cards c
           LEFT JOIN user_card_progress p
             ON p.card_id = c.id AND p.user_id = r.user_id AND p.deleted_at IS NULL
          WHERE c.deck_id = r.deck_id AND c.deleted_at IS NULL AND NOT COALESCE(p.inactive, false)
       ) x
   ) a
   WHERE r.added > 0 OR r.removed > 0
   ORDER BY r.user_id, r.deck_id
  ON CONFLICT (user_id, deck_id, date) DO UPDATE SET
    cards_added = s.cards_added + EXCLUDED.cards_added,
    cards_removed = s.cards_removed + EXCLUDED.cards_removed,
    total_cards = EXCLUDED.total_cards, total_core_cards = EXCLUDED.total_core_cards,
    avg_remote_score = EXCLUDED.avg_remote_score,
    avg_stable_score = EXCLUDED.avg_stable_score,
    avg_recent_score = EXCLUDED.avg_recent_score,
    avg_core_remote_score = EXCLUDED.avg_core_remote_score,
    avg_core_stable_score = EXCLUDED.avg_core_stable_score,
    avg_core_recent_score = EXCLUDED.avg_core_recent_score
$$;

-- [changes]: [{card_id, deck_id, added}] (added false = verwijderd).
CREATE OR REPLACE FUNCTION cards_count_churn(changes jsonb) RETURNS void
  LANGUAGE plpgsql AS $$
DECLARE
  actor uuid := NULLIF(current_setting('goldfish.actor', true), '')::uuid;
BEGIN
  IF jsonb_array_length(changes) = 0 THEN RETURN; END IF;
  PERFORM deck_stats_add_churn(COALESCE(jsonb_agg(to_jsonb(t)), '[]')) FROM (
    SELECT u.user_id, m.deck_id,
           count(*) FILTER (WHERE m.added) AS added,
           count(*) FILTER (WHERE NOT m.added) AS removed
      FROM jsonb_to_recordset(changes) AS m(card_id uuid, deck_id uuid, added boolean)
      JOIN decks d ON d.id = m.deck_id AND d.deleted_at IS NULL
     CROSS JOIN LATERAL (
       SELECT d.user_id WHERE d.user_id IS NOT NULL
       UNION
       SELECT s.recipient_id FROM deck_shares s
        WHERE s.deck_id = d.id AND s.revoked_at IS NULL AND s.accepted_at IS NOT NULL
     ) u
      LEFT JOIN user_card_progress p
        ON p.card_id = m.card_id AND p.user_id = u.user_id AND p.deleted_at IS NULL
     WHERE u.user_id IS DISTINCT FROM COALESCE(actor, d.user_id)
       AND NOT COALESCE(p.inactive, false)
     GROUP BY u.user_id, m.deck_id
  ) t;
END;
$$;

CREATE OR REPLACE FUNCTION cards_stats_on_insert() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  PERFORM cards_count_churn(
    (SELECT COALESCE(jsonb_agg(jsonb_build_object(
              'card_id', n.id, 'deck_id', n.deck_id, 'added', true)), '[]')
       FROM new_rows n WHERE n.deleted_at IS NULL));
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION cards_stats_on_update() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  PERFORM cards_count_churn(
    (SELECT COALESCE(jsonb_agg(jsonb_build_object(
              'card_id', n.id, 'deck_id', n.deck_id, 'added', n.deleted_at IS NULL)), '[]')
       FROM new_rows n JOIN old_rows o ON o.id = n.id
      WHERE (n.deleted_at IS NULL) <> (o.deleted_at IS NULL)));
  RETURN NULL;
END;
$$;

-- Triggers lopen op naam: cards_inactive_* (062) eerst, zodat een kaart die in
-- een uitgezet blok valt hier al uit staat.
DROP TRIGGER IF EXISTS cards_stats_insert ON cards;
CREATE TRIGGER cards_stats_insert
  AFTER INSERT ON cards
  REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION cards_stats_on_insert();

DROP TRIGGER IF EXISTS cards_stats_update ON cards;
CREATE TRIGGER cards_stats_update
  AFTER UPDATE ON cards
  REFERENCING NEW TABLE AS new_rows OLD TABLE AS old_rows
  FOR EACH STATEMENT EXECUTE FUNCTION cards_stats_on_update();

CREATE OR REPLACE FUNCTION deck_shares_count_cards() RETURNS trigger
  LANGUAGE plpgsql AS $$
DECLARE
  since timestamptz;
  n int;
BEGIN
  IF NEW.revoked_at IS NOT NULL OR NEW.accepted_at IS NULL THEN RETURN NULL; END IF;
  IF TG_OP = 'UPDATE' AND OLD.revoked_at IS NULL AND OLD.accepted_at IS NOT NULL THEN RETURN NULL; END IF;
  -- Had hij het deck al (eigenaar, of via een groep)? Dan is er niets nieuw.
  IF EXISTS (SELECT 1 FROM decks WHERE id = NEW.deck_id
              AND (user_id = NEW.recipient_id OR deleted_at IS NOT NULL))
     OR EXISTS (SELECT 1 FROM deck_shares s
                 WHERE s.deck_id = NEW.deck_id AND s.recipient_id = NEW.recipient_id
                   AND s.id <> NEW.id AND s.revoked_at IS NULL AND s.accepted_at IS NOT NULL) THEN
    RETURN NULL;
  END IF;
  -- Eerder gehad: alleen wat er sindsdien bij kwam. Zonder statistiekrijen heeft
  -- hij het deck nooit echt gehad.
  SELECT max(updated_at) INTO since FROM deck_stats
   WHERE user_id = NEW.recipient_id AND deck_id = NEW.deck_id;
  IF since IS NOT NULL AND TG_OP = 'UPDATE' AND OLD.accepted_at IS NOT NULL THEN
    since := COALESCE(OLD.revoked_at, since);
  END IF;
  SELECT count(*) INTO n
    FROM cards c
    LEFT JOIN user_card_progress p
      ON p.card_id = c.id AND p.user_id = NEW.recipient_id AND p.deleted_at IS NULL
   WHERE c.deck_id = NEW.deck_id AND c.deleted_at IS NULL
     AND NOT COALESCE(p.inactive, false)
     AND (since IS NULL OR c.created_at > since);
  PERFORM deck_stats_add_churn(jsonb_build_array(jsonb_build_object(
    'user_id', NEW.recipient_id, 'deck_id', NEW.deck_id, 'added', n, 'removed', 0)));
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS deck_shares_count_cards ON deck_shares;
CREATE TRIGGER deck_shares_count_cards
  AFTER INSERT OR UPDATE OF revoked_at, accepted_at ON deck_shares
  FOR EACH ROW EXECUTE FUNCTION deck_shares_count_cards();

INSERT INTO schema_migrations (version)
VALUES ('071_shared_card_churn')
ON CONFLICT (version) DO NOTHING;

COMMIT;
