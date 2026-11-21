-- Migratie 042 (2026-11-21): de systeemgebruiker "goldfish".
-- Uitvoeren als: postgres (app-user goldfish heeft geen DDL-rechten)
--
-- Het standaard-opvuldeck (100 vragen over het geheugen, per taal) is één
-- deck van deze gebruiker dat met iedereen gedeeld wordt (deck_shares,
-- kind 'subscribed', zonder bewerkrecht), in plaats van een kopie per
-- gebruiker. POST /decks/filler maakt het deck per taal de eerste keer en
-- deelt het. Niemand kan als deze gebruiker inloggen: het wachtwoord is geen
-- geldige argon2-hash (verify geeft altijd false) en het e-mailadres bestaat
-- niet (.invalid, RFC 2606).
--
-- De id staat ook in src/content/fillerDeck.js (GOLDFISH_USER_ID). De
-- gebruikersnaam is "goldfish", of "goldfish_app" als die al bezet is.
--
-- Idempotent.

BEGIN;

INSERT INTO users (id, email, password_hash, username, email_verified)
SELECT '00000000-0000-4000-8000-00000000f15e',
       'goldfish@system.invalid',
       '!system-account-no-login',
       CASE WHEN EXISTS (SELECT 1 FROM users WHERE username = 'goldfish')
            THEN 'goldfish_app' ELSE 'goldfish' END,
       true
WHERE NOT EXISTS (SELECT 1 FROM users WHERE id = '00000000-0000-4000-8000-00000000f15e');

INSERT INTO schema_migrations (version)
VALUES ('042_goldfish_system_user')
ON CONFLICT (version) DO NOTHING;

COMMIT;
