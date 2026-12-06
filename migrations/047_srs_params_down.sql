-- Reverse van 047_srs_params.sql: de parameterblokken gaan verloren (de app
-- valt terug op de gemeenschappelijke set en fit opnieuw).
BEGIN;
DROP TABLE IF EXISTS user_srs_params;
DELETE FROM schema_migrations WHERE version = '047_srs_params';
COMMIT;
