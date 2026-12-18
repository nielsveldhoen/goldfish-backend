-- Migratie 064 (2026-12-17): eigen "alleen kernkaarten" op geleende decks.
-- Uitvoeren als: postgres (app-user goldfish heeft geen DDL-rechten)
--
-- decks.core_only is de stand van de eigenaar. Een ontvanger kon de stand wel
-- kiezen, maar die bleef op zijn apparaat en werd bij de volgende sync
-- overschreven met die van de eigenaar. Nu staat zijn keuze per gebruiker per
-- deck naast zijn taalkeuze en eigen tags. NULL = niets gekozen = uit; de
-- stand van de eigenaar gaat een ontvanger niets aan.
--
-- Idempotent.
BEGIN;

ALTER TABLE deck_language_choice ADD COLUMN IF NOT EXISTS core_only boolean;

INSERT INTO schema_migrations (version)
VALUES ('064_own_core_only')
ON CONFLICT (version) DO NOTHING;

COMMIT;
