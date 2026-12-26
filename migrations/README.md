# Database-migraties

SQL-migraties die als `postgres`-superuser gedraaid moeten worden (de
app-user `goldfish` heeft geen DDL-rechten).

**Op productie draai je ze niet met de hand:** `../scripts/deploy.sh` vergelijkt deze map met
`schema_migrations` op de server en voert het ontbrekende deel uit (na een DB-dump, via stdin,
in volgorde). Zie [../DEPLOY.md](../DEPLOY.md). Migratie 003 en hoger zijn transactioneel en
zetten zelf hun rij in `schema_migrations`; **001 en 002 zijn ouder dan die tracking** en
worden door het script overgeslagen — 002 mag maar één keer draaien.

**Een lege database begint bij `000_baseline.sql`.** De migraties 001..024 bouwen voort op
tabellen die ooit met de hand zijn aangemaakt; alleen `migrations/` draaien op een lege DB werkt
dus niet. `000_baseline.sql` is een schema-only snapshot op het niveau van 024 (plus de
`app_config`-rij uit 006 en de 22 rijen in `schema_migrations`), en is bedoeld als **vloer, niet
als spiegel**: hij blijft op 024 staan en migratie 025+ draai je er gewoon overheen. Regenereren
bij elke nieuwe migratie is niet nodig. Hij hoort alleen op een lege dev-database — `deploy.sh`
slaat hem over (`NEVER_RUN`), en tweemaal draaien faalt op bestaande tabellen. Zie
[../DEV_SETUP.md](../DEV_SETUP.md).

```bash
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f 000_baseline.sql
```

Handmatig (lokaal, of om een oude database bij te werken):

```bash
sudo -u postgres psql -d goldfish -f 001_progress_deleted_at.sql
sudo -u postgres psql -d goldfish -f 002_hash_verification_tokens.sql   # éénmalig!
sudo -u postgres psql -d goldfish -f 003_rename_ltm_remote_stm_stable_add_recent.sql
sudo -u postgres psql -d goldfish -f 004_rename_remote_core_type_columns.sql
sudo -u postgres psql -d goldfish -f 005_drop_legacy_ltm_stm.sql
sudo -u postgres psql -d goldfish -f 006_app_config_min_client_build.sql
sudo -u postgres psql -d goldfish -f 007_add_core_avg_scores.sql
sudo -u postgres psql -d goldfish -f 008_cleanup_orphan_progress.sql
sudo -u postgres psql -d goldfish -f 009_stats_updated_at_watermark.sql
sudo -u postgres psql -d goldfish -f 010_tombstone_purge_indexes.sql
sudo -u postgres psql -d goldfish -f 011_decks_inactive.sql
sudo -u postgres psql -d goldfish -f 012_deck_stats_totals.sql
sudo -u postgres psql -d goldfish -f 013_password_reset_and_token_revocation.sql
sudo -u postgres psql -d goldfish -f 014_decks_core_only.sql
sudo -u postgres psql -d goldfish -f 015_contacts.sql
sudo -u postgres psql -d goldfish -f 016_deck_sharing.sql
sudo -u postgres psql -d goldfish -f 017_groups.sql
sudo -u postgres psql -d goldfish -f 018_share_accept.sql
sudo -u postgres psql -d goldfish -f 019_deck_share_edit.sql
sudo -u postgres psql -d goldfish -f 020_orphan_decks.sql
sudo -u postgres psql -d goldfish -f 021_due_date_timestamptz.sql
sudo -u postgres psql -d goldfish -f 022_subscriptions.sql
```

| Bestand | Wat | Herhaalbaar? |
|---|---|---|
| `000_baseline.sql` | startschema voor een **lege dev-database**: alle 18 tabellen op het niveau van 024, de `app_config`-rij uit 006, en `schema_migrations` gevuld met 003..024. Geen data. Draait nooit op productie (`NEVER_RUN` in `deploy.sh`) | nee — alleen op een lege database |
| `001_progress_deleted_at.sql` | `deleted_at`-kolom op `user_card_progress` (progress reset + sync) | ja, idempotent |
| `002_hash_verification_tokens.sql` | bestaande verificatietokens sha256-hashen | **nee — precies één keer** |
| `003_rename_ltm_remote_stm_stable_add_recent.sql` | LTM→remote, STM→stable, nieuwe `recent`-kolom; sync-triggers voor oude clients + `schema_migrations`-tabel | **nee — precies één keer** (rerun faalt veilig op `ADD COLUMN`) |
| `004_rename_remote_core_type_columns.sql` | corrigeert de type-tellingen die in 003 abusievelijk `remote_*` heetten naar `core_*` (`core_cards_practiced`, `core_correct_first_try`, `total_core_cards`); werkt sync-triggers bij | ja, idempotent (RENAMEs met `IF EXISTS`-guards) |
| `005_drop_legacy_ltm_stm.sql` | verwijdert de oude `ltm_*`/`stm_*`-kolommen + sync-triggers/functies; nog maar één naamset. **Pas draaien als geen enkele client meer op de oude namen draait** | ja, idempotent (`DROP … IF EXISTS`) |
| `006_app_config_min_client_build.sql` | `app_config` key-value-tabel + seed `min_client_build = 0` (minimaal vereist Flutter buildNumber; server weigert te oude clients met 426) | ja, idempotent |
| `007_add_core_avg_scores.sql` | voegt `avg_core_remote_score`/`avg_core_stable_score`/`avg_core_recent_score` toe aan `deck_stats` en `user_daily_snapshot` (gemiddelden over alleen core-kaarten) | ja, idempotent (`ADD COLUMN IF NOT EXISTS`) |
| `008_cleanup_orphan_progress.sql` | softdeletet bestaande wees-`user_card_progress`-records waarvan de card of het deck al soft-deleted is (maakt core-telling consistent; cascade-fix in de DELETE-handlers voorkomt nieuwe) | ja, idempotent (al gesoftdelete records vallen buiten de `WHERE`) |
| `009_stats_updated_at_watermark.sql` | server-side `updated_at`-watermark voor `GET /stats/changes`: `set_updated_at()`-trigger op `deck_stats` + `user_daily_snapshot` (bumpt `updated_at` bij elke UPDATE) + index `(user_id, updated_at)` op beide. Reverse: `009_stats_updated_at_watermark_down.sql` | ja, idempotent (`IF NOT EXISTS` / `CREATE OR REPLACE` / `DROP … IF EXISTS` + `CREATE`) |
| `010_tombstone_purge_indexes.sql` | partial indexen `(deleted_at) WHERE deleted_at IS NOT NULL` op `user_card_progress`, `cards`, `decks` voor de dagelijkse tombstone-purge (`src/jobs/purgeTombstones.js`, hard-delete van soft-deletes ouder dan `TOMBSTONE_RETENTION_DAYS`) | ja, idempotent (`CREATE INDEX IF NOT EXISTS`) |
| `011_decks_inactive.sql` | `inactive`-kolom (`BOOLEAN NOT NULL DEFAULT false`) op `decks` (archiveerbaar; client verbergt inactieve decks, core-kaarten blijven trainen) | ja, idempotent (`ADD COLUMN IF NOT EXISTS`) |
| `012_deck_stats_totals.sql` | `total_cards`/`total_core_cards` (`INTEGER NULL`) op `deck_stats` — historische deckgrootte per `(deck, datum)`, zodat de client de "all decks"-stats uit `deck_stats` kan aggregeren i.p.v. `user_daily_snapshot`. Bestaande rijen blijven `null` (geen backfill) | ja, idempotent (`ADD COLUMN IF NOT EXISTS`) |
| `013_password_reset_and_token_revocation.sql` | `password_reset_tokens`-tabel (sha256-gehasht, single-use, 1 u geldig) voor de wachtwoord-reset-flow + `users.tokens_valid_after` (JWT-revocatie-watermerk voor `POST /auth/logout-all` en de reset). **Vereist vóór deploy van de juli-2026-backend**: het auth-middleware leest de kolom op elke request. Reverse: `013_..._down.sql` | ja, idempotent (`IF NOT EXISTS` overal) |
| `014_decks_core_only.sql` | `core_only`-kolom (`BOOLEAN NOT NULL DEFAULT false`) op `decks` ("alleen kernkaarten"-toestand; spiegelt `inactive` qua opslag/sync/WS maar zonder effect op aggregaten — client filtert zelf). Vanaf deze backend sluit `inactive = true` óók de core-kaarten van dat deck uit `/review/core*` (code, geen DDL). Reverse: `014_..._down.sql` | ja, idempotent (`ADD COLUMN IF NOT EXISTS`) |
| `015_contacts.sql` | `contacts`-tabel (vrienden op e-mailadres, `pending`/`accepted`, uniek per paar ongeacht richting) + GRANT DML aan app-rol `goldfish`. Online-only (geen sync-delta). Reverse: `015_..._down.sql` | ja, idempotent |
| `016_deck_sharing.sql` | `deck_shares`-tabel: één toegangswaarheid voor live gedeelde decks (`invited`/`subscribed`/`group`; `revoked_at` voedt `removed_deck_ids` in de sync; `inactive` = archiefvlag van de óntvanger) + partial unique indexes, sync-indexen, publieke-discovery-index op `decks`, `set_updated_at`-trigger, GRANT. **Vereist vóór deploy van de sharing-backend** (sync/decks-queries joinen op de tabel). Reverse: `016_..._down.sql` | ja, idempotent |
| `017_groups.sql` | groepen: `groups` (join-code + argon2-join-wachtwoord, soft-delete), `group_members` (owner/member, invited/active, `can_add_decks`), `group_decks` (catalogus) + FK `deck_shares.group_id → groups`, triggers, GRANT. Vereist 016. Reverse: `017_..._down.sql` | ja, idempotent |
| `018_share_accept.sql` | `accepted_at`-kolom op `deck_shares`: een directe share is voortaan een uitnodiging (`NULL` = pending, géén toegang); bestaande rijen worden gebackfilled naar geaccepteerd. Vereist 016. Reverse: `018_..._down.sql` | ja, idempotent |
| `019_deck_share_edit.sql` | `can_edit`-kolom (`BOOLEAN NOT NULL DEFAULT false`) op `deck_shares`: edit-recht (volledig kaartbeheer) dat de deck-owner per persoon uitdeelt (EDIT_RIGHTS_PLAN.md). Vereist 016/018. Reverse: `019_..._down.sql` | ja, idempotent |
| `020_orphan_decks.sql` | eigenaarloze decks + account-verwijdering (ACCOUNT_DELETION_PLAN.md): `decks.user_id`, `deck_shares.owner_id` en `groups.owner_id` worden nullable (deck/groep overleeft zijn eigenaar zolang er subscribers/share-rijen zijn) + `users.deletion_requested_at` (bedenktijd `DELETE /v2/auth/me`). **Vereist vóór deploy van de account-deletion-backend.** Reverse: `020_..._down.sql` (faalt zolang er eigenaarloze rijen bestaan) | ja, idempotent |
| `021_due_date_timestamptz.sql` | `user_card_progress.due_date` van `DATE` naar `TIMESTAMPTZ` (SRS v3, HOURLY_SRS_V3_PLAN.md): kaarten worden per uur due i.p.v. per dag; bestaande waarden worden 00:00 UTC. Reverse: `021_..._down.sql` | ja, idempotent (DO-block checkt kolomtype) |
| `022_subscriptions.sql` | `subscriptions`-tabel: meerdere abonnementen per account (PRO_FEATURES_PLAN.md). `product_key` verwijst naar `src/config/products.js` (product → entitlements, geen DDL bij nieuwe producten); "actief" is berekend (periode loopt), `canceled_at` informatief; `source`/`external_ref` voorbereid op betaalproviders + `set_updated_at`-trigger + GRANT. **Vereist vóór deploy van de abonnementen-backend** (`GET /v2/auth/me` leest de tabel). Reverse: `022_..._down.sql` | ja, idempotent |
| `023_group_join_approval.sql` | groepslid-goedkeuring (GROUP_APPROVAL_PLAN.md): `require_approval`-toggle op `groups` + status `'pending'` toegestaan in `group_members` (joiner wacht op goedkeuring door de owner). Reverse: `023_..._down.sql` (verwijdert pending-rijen) | ja, idempotent |
| `024_exams.sql` | examens (EXAM_PLAN.md): `exams` (persoonlijk of per groep, `exam_date timestamptz`, HARD delete — sync levert een volledige snapshot) + `exam_decks` (koppeltabel, deck mag in meerdere examens, `ON DELETE CASCADE` t.b.v. de tombstone-purge) + `user_card_progress.longest_in_streak_hours` (`INTEGER NULL`, client-berekende langste verdiende gap in de huidige streak, voedt examen-readiness) + trigger + GRANT. Vereist 017/020. **Vereist vóór deploy van de examens-backend.** Reverse: `024_..._down.sql` | ja, idempotent |
| `025_deck_stats_card_churn.sql` | kaartmutaties per (deck, datum) in `deck_stats`: `cards_added` en `cards_removed` (`INTEGER NOT NULL DEFAULT 0`), optelbare tellers zoals `cards_practiced` — geen absolute totalen zoals `total_cards`. Voeden de markering in de statistiekgrafiek die een scoredaling verklaart (een verse kaart telt als 0 in elk gemiddelde). Een gereset kaart telt als beide. Reverse: `025_..._down.sql` | ja, idempotent |
| `027_card_dependencies.sql` | `card_dependencies` (kaart hangt af van kaart; AI_PLAN.md §1). Cycli weigert de route. Reverse: `027_..._down.sql` | ja, idempotent |
| `028_ai_jobs_usage.sql` | `ai_jobs`, `ai_proposals` en `ai_usage` (AI-opdrachten, voorstellen, verbruik met schaduwkosten). Reverse: `028_..._down.sql` | ja, idempotent |
| `029_deck_knowledge.sql` | `deck_knowledge`: de kennistekst per deck + `set_updated_at`-trigger. Reverse: `029_..._down.sql` | ja, idempotent |
| `030_insight.sql` | `insight_sessions` en `insight_questions` (inzichtsessies en -score). Reverse: `030_..._down.sql` | ja, idempotent |
| `031_card_dependencies_same_deck.sql` | afhankelijkheden alleen binnen één deck: verwijdert bestaande randen tussen decks (en tikt de afhankelijke kaarten) + trigger die ze voortaan weigert. Reverse: `031_..._down.sql` (de verwijderde randen komen niet terug) | ja, idempotent |
| `032_ai_model_choice.sql` | `model`-kolom (`text`, NULL = standaard per doel) op `ai_jobs` en `insight_sessions`: het model dat de gebruiker per opdracht koos. Reverse: `032_..._down.sql` | ja, idempotent |
| `033_insight_instructions.sql` | `deck_knowledge.insight_instructions` (vaste instructies van de bewerker voor inzichtvragen; een rij mag alleen instructies hebben, met lege `content`) + `insight_sessions.instructions` (de instructies zoals ze naar het model gingen). Reverse: `033_..._down.sql` | ja, idempotent |
| `034_ai_language_saved_instructions.sql` | `deck_knowledge.language` (taal van AI-uitvoer per deck, NULL = herkennen), `insight_sessions.language` en `ai_jobs.language` (gebruikte taal / app-taal), tabel `ai_saved_instructions` (door de gebruiker bewaarde instructies). Reverse: `034_..._down.sql` | ja, idempotent |
| `035_card_answer_check.sql` | `cards.answer_check` (jsonb, NULL = standaard): controle-instellingen per kaart — punten voor de AI, goede antwoorden zonder AI, ongevoeligheid voor hoofdletters/spaties/enters/leestekens/accenten. Reverse: `035_..._down.sql` | ja, idempotent |
| `036_deck_language.sql` | `decks.language` (nl/en/de/fr/es, NULL = taal van de app): de taal waarin het deck geleerd wordt, een deckinstelling die meegaat in de sync. Neemt de keuze uit `deck_knowledge.language` over, die niet meer gelezen wordt. Reverse: `036_..._down.sql` | ja, idempotent |
| `037_insight_combinations.sql` | `insight_combinations` (per gebruiker en gesorteerde set decks: AI-combinatietekst met verbindingen, ideeën van de gebruiker, `based_on` = md5 van de kennisteksten) en `insight_questions.connection` (de verbinding waar een vraag over gaat). Reverse: `037_..._down.sql` | ja, idempotent |
| `043_remove_filler_decks.sql` | haalt het opvuldeck (040–042, nooit meer in de repo) weg: de gedeelde standaard-opvuldecks van systeemgebruiker `goldfish` en de automatische kopieën worden soft-deleted (shares ingetrokken, voortgang mee), eigen opvuldecks worden gewone decks, `decks.kind` en de indexen verdwijnen; de rijen 040–042 in `schema_migrations` gaan weg. De systeemgebruiker blijft (kan niet inloggen). **Vereist vóór (of direct na) deploy van een backend zonder opvuldeck.** Geen reverse | ja, idempotent (ook zonder 040–042) |
| `044_speech_settings.sql` | `decks.speech` en `cards.speech` (jsonb): spraakinstellingen voor live mode — vraagtalen, antwoordtaal, ongeschikt voor spraak; op de kaart leidend boven het deck (vorm in `src/utils/speech.js`). Reverse: `044_speech_settings_down.sql` | ja, idempotent |
| `045_order_and_mixed_deps.sql` | `cards.sort_key` (eigen volgorde, fractionele sleutel, NULL = op aanmaakdatum), tabel `card_block_dependencies` (kaart wacht op blok), trigger staat randen tussen losse kaarten toe (de wortel is ook een plek). Zie ORDER_PLAN.md. Reverse: `045_order_and_mixed_deps_down.sql` | ja, idempotent |
| `046_topo_geo.sql` | `cards.geo` (GeoJSON-vorm + `mode` benoemen/aanwijzen) en `decks.map` (bbox, contour, achtergrondlagen) voor topografie-decks; zie TOPOGRAFIE_PLAN.md. Reverse: `046_topo_geo_down.sql` | ja, idempotent |
| `047_srs_params.sql` | tabel `user_srs_params`: parameterblok van SRS v5 per gebruiker (jsonb, plus `version` en `checked_at` voor de winregel in `src/routes/srs.js`). Reverse: `047_srs_params_down.sql` | ja, idempotent |
| `070_drop_user_daily_snapshot.sql` | verwijdert de tabel `user_daily_snapshot` met alle rijen: de app rekent het dagtotaal uit `deck_stats` (TODO 108). **Pas draaien als de backend zonder deze tabel live is** (de oude leest hem bij elke `GET /stats/changes`); de nieuwe werkt met en zonder. Reverse: `070_drop_user_daily_snapshot_down.sql` (zet de tabel leeg terug) | ja, idempotent (`DROP TABLE IF EXISTS`) |
| `071_shared_card_churn.sql` | kaartmutaties van een ander tellen mee in `deck_stats.cards_added`/`cards_removed`: triggers op `cards` (bij ieder die het deck heeft, behalve de dader: `goldfish.actor`, `src/queries/statsActor.js`) en op `deck_shares` (gaan volgen = alle kaarten toegevoegd). Kaarten die uit staan tellen niet. Mag vóór of na de backend; alleen een bewerker telt met een oude backend tijdelijk dubbel. Reverse: `071_shared_card_churn_down.sql` | ja, idempotent |
| `072_updated_at_clock.sql` | `set_updated_at()` geeft `clock_timestamp()` in plaats van `NOW()`: het moment van schrijven, niet het begin van de transactie. Een wijziging die langer dan de sync-overlap moest wachten komt nu ook bij andere apparaten aan. Raakt geen rijen aan. Liefst na de backend van 25-12-2026; die werkt met en zonder. Reverse: `072_updated_at_clock_down.sql` | ja, idempotent (`CREATE OR REPLACE`) |
| `073_exam_expected_cards.sql` | `exams.expected_cards` (`integer`, NULL = geen schatting): op hoeveel kaarten het examen naar verwachting uitkomt, voor het dagdoel (EXAM_DAILY_GOAL_PLAN.md). Zonder deze migratie werkt de backend verder gewoon, alleen de schatting opslaan geeft een fout. Reverse: `073_exam_expected_cards_down.sql` | ja, idempotent |

**Minimale clientversie bijstellen** (geen migratie — gewoon DML):
```sql
UPDATE app_config SET value = '42', updated_at = now() WHERE key = 'min_client_build';
```

Volgorde aanhouden; nieuwe migraties krijgen het volgende nummer.
