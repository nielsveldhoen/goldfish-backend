-- Terugdraaien van 060. Uitvoeren als: postgres.
BEGIN;
DROP TABLE IF EXISTS user_prior_knowledge;
DELETE FROM schema_migrations WHERE version = '060_user_prior_knowledge';
COMMIT;
