-- Migratie 044 (2026-11-28): spraakinstellingen per deck en per kaart.
-- Uitvoeren als: postgres (app-user goldfish heeft geen DDL-rechten)
--
-- Voorbereiding op live mode met spraak. Vorm (gevalideerd in
-- src/utils/speech.js), op decks.speech én cards.speech:
--   { "question_languages": ["nl-NL", "sr-RS"],  -- talen waarin de vraag
--                                                --  voorgelezen kan worden;
--                                                --  de AI kiest per stuk tekst
--     "answer_language": "nl-NL",                -- de ene taal van het antwoord
--                                                --  (spraakherkenning, AI-controle)
--     "unsuitable": true }                       -- niet via spraak bevragen
-- Alle velden optioneel. Op de kaart betekent een ontbrekend veld "zoals het
-- deck"; een aanwezig veld is leidend (ook "unsuitable": false). Geen taal
-- (ook niet via het deck) = ongeschikt voor spraak; de app raadt nooit zelf.
--
-- Los van decks.language (036): dat is de taal waarin de AI uitlegt en
-- inzichtvragen stelt, niet de taal van vraag of antwoord.
--
-- decks.speech hoort bij de deckinstellingen (alleen de eigenaar), cards.speech
-- bij de kaart (bewerkrecht). Beide gaan mee in de sync (d.*, c.*).
-- NULL = niets ingesteld.
--
-- Idempotent.

BEGIN;

ALTER TABLE decks ADD COLUMN IF NOT EXISTS speech jsonb;
ALTER TABLE cards ADD COLUMN IF NOT EXISTS speech jsonb;

INSERT INTO schema_migrations (version)
VALUES ('044_speech_settings')
ON CONFLICT (version) DO NOTHING;

COMMIT;
