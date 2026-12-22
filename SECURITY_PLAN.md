# Security-stappenplan Goldfish backend

Doel: de veiligheid van gebruikers(data) garanderen en de app beschermen tegen aanvallen.
Herzien op 2026-07-12, na de sharing-releases (contacten, deck-shares, groepen,
edit-rechten, publieke bibliotheek — migraties 015 t/m 019). Die features hebben
het aanvalsoppervlak wezenlijk veranderd; de oude versie van dit plan ging nog uit
van "alle data is strikt van één user".

Regels voor de uitvoerder:

- **Lees eerst de memory-bestanden** `project_db_access.md` en `project_remote_deploy.md` volledig voordat je iets aan DB of server doet.
- Na elke backend-wijziging: **beide** `BACKEND_API.md`-bestanden bijwerken (backend + frontend) als de API-contracten veranderen.
- Elke stap: kleine commit, tests draaien (`npm test`), niets deployen zonder expliciete toestemming van Niels.

---

## Het autorisatiemodel (lees dit vóór je iets aan autorisatie raakt)

De oude vuistregel "elke query moet op `user_id = req.user.id` filteren" **geldt niet meer**
voor decks en cards. Sinds deck-sharing zijn er drie niveaus, en elke callsite moet
expliciet zeggen welk niveau hij bedoelt. De SQL-fragmenten staan op één plek:
`src/utils/deckAccess.js`.

| Niveau | Fragment | Wie | Waarvoor |
|---|---|---|---|
| Lezen | `canReadDeckSql` | owner + recipient met actieve, geaccepteerde share | deck/kaarten lezen, review, deck-stats |
| Kaartbeheer | `canEditDeckSql` | owner + recipient met `can_edit` op zijn share-rij | kaarten maken/wijzigen/verwijderen |
| Eigenaar | `isDeckOwnerSql` | alleen `decks.user_id` | deck-writes, delen, rechten uitdelen, groepscatalogus |

De invariant is dus niet meer "eigen rijen", maar:

1. De handelende identiteit komt **altijd** uit het JWT (`req.user.id`) — nooit uit body/params.
2. Elke deck- of card-query loopt via één van bovenstaande fragmenten; geen enkele route
   bouwt zijn eigen ad-hoc toegangs-SQL.
3. Per-user rijen (`user_card_progress`, `user_stats`, `deck_stats`) blijven wél strikt
   op `user_id = req.user.id` — ook op een gedeeld deck houdt iedereen zijn eigen voortgang.
4. Toegang zit uitsluitend in `deck_shares` (`revoked_at IS NULL AND accepted_at IS NOT NULL`).
   Lidmaatschap van een groep geeft op zichzelf géén toegang; pas het toevoegen van een
   catalogus-deck maakt een share-rij. Daardoor sterft toegang automatisch mee met
   revoke/kick/unfollow.

Elke nieuwe route die decks of kaarten raakt moet aan 1–4 voldoen.

## Al aanwezig — niet opnieuw bouwen

- `helmet()`, CORS-allowlist (localhost + `CORS_ORIGINS`), body-limits (1mb JSON / 10kb urlencoded) — `src/app.js`
- argon2-wachtwoordhashes, wachtwoordlengte-limieten, anti-enumeration op register/resend/forgot
- Verificatie- en reset-tokens: 32 bytes random, alleen als SHA-256-hash in de DB, single-use, met expiry
- JWT (7d) + revocatie-watermerk (`tokens_valid_after`, fail-closed) — `src/middleware/auth.js`
- Input-validatielaag op alle write-routes — `src/utils/validate.js`
- Request-log zonder query strings (tokens lekken niet in eigen logs)
- Geparametriseerde queries (pg met placeholders) — overal
- Groepen: join-wachtwoord argon2-gehasht, join-code niet geheim maar zonder wachtwoord onbruikbaar,
  404 bij zowel onbekende code als fout wachtwoord
- Uitnodigen (deck-share én groep) kan alleen naar een **wederzijds geaccepteerd contact** —
  dat is de belangrijkste rem op spam en op ongevraagde toegang
- Rate limiters (per IP, 15min-venster): `/auth/*` 20, password-reset 20, `/auth/verify-email` 20,
  `/groups/join` 20, `GET /decks/public` 120

---

## Fase 1 — Audit (uitgevoerd 2026-07-12, bevindingen hieronder)

**1.1 — IDOR/autorisatie-audit.** Alle routes in `src/routes/*.js` nagelopen tegen het model
hierboven. **Uitkomst: geen IDOR gevonden.** Decks/cards/review/stats gebruiken consequent
`canReadDeckSql`/`canEditDeckSql`/`isDeckOwnerSql`; progress- en stats-writes zijn op
`req.user.id` gekeyd; geen enkele route haalt een user-id uit de body of params om er
autorisatie op te baseren. `revokeShares()` weigert te draaien zonder selector.

**1.2 — Secrets-audit.** `.env` staat in `.gitignore` en komt niet voor in de git-historie
(`git log --all --full-history -- '*.env'` is leeg). Geen hardcoded secrets in `src/`.
*Open:* sterkte van `JWT_SECRET` op de server is nog niet geverifieerd (zie 3.6).

**1.3 — Dependency-audit.** `npm audit`: 5 bevindingen (1 high, 4 moderate), **allemaal
transitief** en geen van alle exploiteerbaar via dit aanvalsoppervlak (`form-data` CRLF —
wij sturen geen user-gestuurde multipart-veldnamen; `ip-address` XSS — wij emitten geen
HTML uit die lib; `qs.stringify` DoS — wij parsen alleen). Alle vijf oplosbaar met
patch-bumps. → afgehandeld in stap 2.0.

**1.4 — Error-lekken.** Geen enkele route stuurt `err.message`, stack traces of
DB-foutdetails naar de client; alles is `{ error: "Server error" }` met `console.error`
ernaast. Geen bevinding.

**1.5 — NIEUW: e-mail-enumeratie via contacten.** `POST /v2/contacts` neemt een e-mailadres
en antwoordt `404 user_not_found` als er geen account is. Dat is een orakel: elke
ingelogde gebruiker kan ongelimiteerd toetsen wélke e-mailadressen een Goldfish-account
hebben. De route had geen rate limiter. Het orakel is inherent aan "uitnodigen op
e-mailadres" (de UX moet kunnen zeggen "die persoon zit er nog niet op"), dus de
mitigatie is throttlen, niet verbergen. → stap 2.6.

## Fase 2 — Code-hardening (uitgevoerd 2026-07-12)

**✅ Stap 2.0 — Dependency-patches.** `npm audit fix` gedraaid (alleen patch-bumps).
`npm audit` meldt 0 vulnerabilities.

**✅ Stap 2.1 — WS-payload-limiet.** `maxPayload: 64 KiB` in `src/ws.js`; een groter
bericht sluit de socket met `1009`. De ws-default was 100 MiB (gratis geheugen-DoS).

**✅ Stap 2.2 — WS-verbindingslimiet per user.** Max 10 gelijktijdige sockets per userId;
bij een 11e gaat de **oudste** dicht met close-code `4002` (nieuwe weigeren zou iemand met
tien dode sockets buitensluiten).

**✅ Stap 2.3 — Globale rate limiter op `/v2`.** 600 req/15min per IP (`src/middleware/limiters.js`),
ruim boven normaal sync-gedrag. De strengere route-limiters staan er los naast.

**✅ Stap 2.4 — Timing-gelijke login.** Het onbekende-user-pad verifieert nu tegen een
vaste dummy-hash, zodat beide paden precies één `argon2.verify` doen. Een corrupt/legacy
hash telt als ongeldig (401) in plaats van 500.

**✅ Stap 2.5 — Wachtwoord-blocklist.** `src/utils/commonPasswords.js`, toegepast bij
register én reset, case-insensitief. Bevat alleen entries van ≥8 tekens (korter wordt al
door de minimumlengte geweigerd). Geen complexity-regels, geen externe API.

**✅ Stap 2.6 — Limiter op de uitnodigingsroutes (bevinding 1.5).** 30/15min, gesleuteld op
**user-id** (niet IP — de aanvaller is per definitie ingelogd, en een IP-sleutel gooit
gebruikers achter dezelfde NAT op één hoop). Geldt voor `POST /v2/contacts` (het
e-mail-orakel), `POST /v2/decks/:id/share` en `POST /v2/groups/:id/invites`.

**✅ Stap 2.7 — Token uit de WS-URL.** Backend én frontend klaar (frontend 12 juli): de server
accepteert het token als eerste bericht (`{"type":"auth","token":"..."}`, auth-timeout 5s) en
`lib/services/sync/realtime_sync_service.dart` stuurt het zo — het JWT staat bij nieuwe builds dus
niet meer in de URL. Tegen productie geverifieerd (door nginx heen): message-auth → 4001 bij
fout token, timeout-pad → 4001 na ~5s, oude query-pad werkt nog, en >64 KiB → 1009.
Als extra vangnet logt nginx sowieso geen query strings meer (zie 3.2).
*Sluitstuk later:* het query-token-pad uit `src/ws.js` verwijderen zodra `min_client_build`
de builds van vóór deze wissel uitsluit.

## Fase 3 — Infra-hardening (uitgevoerd 2026-07-12)

> **Correctie t.o.v. de oude versie van dit plan:** de reverse proxy is **nginx** (1.18,
> Ubuntu), niet Caddy. De `Caddyfile` in de repo is dood gewicht van vóór de
> domein/TLS-migratie. Configs staan in `/etc/nginx/sites-enabled/{goldfish,api-goldfishstudy}`.

**✅ Stap 3.1 — Netwerk-oppervlak.** Externe portscan: alleen **22/80/443** bereikbaar
(3000, 5432, 111 en 1022 gefilterd). Verder opgeruimd:
- `HOST=127.0.0.1` gezet in `src/.env` — de backend bond op `0.0.0.0:3000` en luistert nu
  alleen nog op loopback (nginx praat er via 127.0.0.1 mee). Defense-in-depth naast iptables.
- **`rpcbind`** luisterde op `0.0.0.0:111` zonder enige functie voor deze app → gestopt,
  `disable`d en `mask`ed (rpcbind is een bekende amplificatie-vector als hij ooit open komt te staan).
- **Weesproces opgeruimd:** een `sshd` van een afgebroken `do-release-upgrade` luisterde
  sinds 31 mei op poort 1022. Geen upgrade-proces actief; killed.
- **Nog te doen (OCI-console, alleen Niels):** controleer of de Ingress-regel voor poort
  3000 nog in de VCN Security List staat en haal hem weg. Extern is 3000 dicht (iptables),
  dus dit is opruimen, geen gat.

**✅ Stap 3.2 — TLS/headers (nginx).** HTTP→HTTPS-redirect werkt; Let's Encrypt via certbot
(`certbot.timer` actief). De **API** stuurde al HSTS + nosniff + frame-options (die komen van
`helmet()`), maar de **statische frontend** (`goldfishstudy.app`) had géén security-headers →
toegevoegd (HSTS 1 jaar + includeSubDomains, nosniff, SAMEORIGIN, Referrer-Policy).
- **Bonus (hoort bij 2.7):** de nginx access-log logde de **volledige query string**, dus het
  JWT van `/ws?token=...` stond leesbaar in `/var/log/nginx/access.log`. Er is nu een
  `noquery`-logformaat (`$uri` i.p.v. `$request`) actief op het API-serverblok.
- Opgeruimd: twee stale backup-configs in `sites-enabled/` (nginx laadde die mee; één
  serveerde de frontend nog over plain HTTP op het oude, verlopen IP `92.5.235.225`).

**✅ Stap 3.3 — SSH-hardening.** `PasswordAuthentication no` stond al goed; `PermitRootLogin`
stond op `without-password` en is nu **`no`**. Geverifieerd: `ubuntu`-login met key werkt,
`root@…` wordt geweigerd. `MaxStartups 100:30:200` (uit een eerdere sessie) blijft staan.
fail2ban is bewust **niet** geïnstalleerd: de SSH-resets kwamen van volle half-open slots,
en dat is met MaxStartups verholpen.

**✅ Stap 3.4 — Patches en runtime.**
- ✅ `unattended-upgrades` actief; Node **v22** (actieve LTS).
- ✅ **pm2 startte niet bij boot** — er was geen `pm2-ubuntu.service`. `pm2 startup` +
  `pm2 save` gedaan; na een reboot komt de backend nu vanzelf terug (getest).
- ✅ **OS-upgrade uitgevoerd: Ubuntu 20.04 → 22.04 → 24.04.4 LTS** (security-support tot
  april 2029, dus geen ESM/Pro meer nodig). Zie het kopje hieronder — er zaten drie
  voetangels in die bij een volgende machine weer opduiken.

### OS-upgrade 20.04 → 24.04 (12 juli 2026) — wat erbij kwam kijken

Blijft binnen **Always Free**: die hangt aan de *shape* (`VM.Standard.E2.1.Micro`, waarvan er
twee gratis zijn) en Ubuntu is een Always Free-eligible image; een in-place upgrade verandert
niets aan shape of storage. Boot-volume-snapshot vooraf is óók gratis (5 volume-backups
inbegrepen).

Vooraf: 2 GB **swap** aangemaakt (de VM heeft 952 MB RAM — een dist-upgrade OOM't daar zonder
swap; hij is tijdens de upgrade ook echt aangesproken). Verse DB-dump + alle serverconfigs
off-box gehaald, en Niels maakte een boot-volume-snapshot.

Drie dingen die misgingen of stil fout hadden kunnen gaan:

1. **NodeSource blokkeerde de upgrade.** `do-release-upgrade` faalde met
   `pkgProblemResolver::Resolve generated breaks` — in het log: `DEBUG Foreign: nodejs`. De
   Node uit de NodeSource-repo botst met die van Ubuntu. Oplossing: repo tijdelijk weg,
   `nodejs` verwijderen (de app ligt er dan uit), upgraden, en Node 22 daarna opnieuw
   installeren + `pm2 resurrect`. De `pm2`-module in `/usr/lib/node_modules` overleeft dat.
2. **Postgres migreert NIET vanzelf mee.** De release-upgrade liet `postgresql-12` gewoon
   staan (er was geen `postgresql`-metapakket), en bij het installeren van een nieuwe versie
   komt er een **lege** cluster naast de oude. Zonder `pg_upgradecluster` praat de app dus
   tegen een lege database. Gedaan: 12 → 14 (op jammy) en 14 → 16 (op noble), elke keer met
   een rij-controle vóór/na (`users=3 cards=811`, beide keren gelijk) en de oude cluster pas
   daarná gedropt.
3. **De non-interactieve upgrader reboot niet zelf** — `/var/run/reboot-required` blijft staan.
   Handmatig rebooten hoort bij de procedure.

Bonusvondst tijdens de nacontrole: `/etc/iptables/rules.v4` bevatte de regelset **dubbel**
(alles ná de `REJECT` is dode code), en dat verdubbelde bij elke boot. Bestand herschreven
naar één schone set; na een reboot blijft het nu op 7 regels staan.

**✅ Stap 3.5 — Database.**
- ✅ Postgres luistert alleen op `localhost`; `pg_hba` staat alleen peer (socket) en md5 op
  127.0.0.1 toe. App-rol `goldfish` is **geen** superuser (geen createdb/createrole) en heeft
  alleen DML; alle tabellen zijn eigendom van `postgres`.
- ✅ **Er was géén enkele backup.** Nu: `/usr/local/bin/goldfish-backup.sh` (pg_dump | gzip),
  dagelijks 03:30 via `/etc/cron.d/goldfish-backup` als user `postgres`, naar
  `/var/backups/goldfish`, **14 dagen retentie**, met een sanity-check op de dump. Dumps zijn
  leesbaar voor groep `ubuntu` (scp), niet voor de wereld.
- ✅ **Testrestore gelukt**: dump teruggezet in een tijdelijke database; rij-aantallen exact
  gelijk aan live (3 users, 52 decks, 811 cards, 7 deck_shares, 17 migraties).
- ✅ **Off-box-kopie actief.** Elke dump gaat na het dumpen naar de OCI-bucket
  `goldfish-backups` (Object Storage, eu-amsterdam-1) via een **write-only
  Pre-Authenticated Request**. De URL staat in `/etc/goldfish-backup.env`
  (root:postgres, 0640) — **niet in git**. Geverifieerd dat de PAR alleen schrijven toestaat:
  GET, LIST en DELETE geven alle drie 404. Dat is bewust: een aanvaller die deze server
  overneemt kan de backups niet lezen én niet wissen. Terugzetten gaat via de OCI-console/CLI,
  niet vanaf de server.
  - Mislukt de upload (bijv. **verlopen PAR** — een PAR heeft een expiry!), dan slaagt de
    lokale backup nog steeds en logt het script een luide waarschuwing naar
    `/var/log/goldfish-backup.log`. Zet een reminder vóór de expiry-datum.
  - Volume: ~95 KB/dag ≈ 35 MB/jaar; de gratis Object Storage-tier is 20 GB. Remote objecten
    worden niet opgeruimd (write-only kan niet deleten) — dat mag, gezien de omvang.

**✅ Stap 3.6 — `JWT_SECRET`.** 64 hex-tekens = **32 random bytes**. Sterk genoeg; geen rotatie
nodig (en rotatie logt iedereen uit).

## Fase 4 — Detectie en proces (uitgevoerd 2026-07-12)

**✅ Stap 4.1 — Security-logging.** `src/utils/securityLog.js`: één JSON-regel per gebeurtenis
naar stderr, met `"tag":"security"`. Gelogde events:
`login_failed` (reden: `bad_password` / `unknown_account`), `login_blocked`,
`token_rejected` (`missing` / `expired` / `invalid_signature` / `revoked` / `unknown_user`),
`ws_auth_failed` (`auth_timeout` / `expired` / `invalid_signature` / `revoked` / `unknown_user`),
`rate_limit_hit` (met limiter-naam) en `payload_too_large`.
- **Het log lekt zelf niets:** geen tokens, wachtwoorden of e-mailadressen — alleen IP,
  pad (zonder query string), user-id en een reden-code. Een mislukte login logt dus *niet* de
  ingetypte identifier; anders staat het adres van elke typefout in de logs en krijgt wie het
  log leest gratis een lijst geldige adressen. Er is een test die hierop faalt als iemand dat
  later toch toevoegt.
- Alle rate limiters zijn samengebracht in `src/middleware/limiters.js` (ze stonden verspreid
  over vijf route-bestanden). Eén gedeelde handler → elke limiet-hit wordt gelogd.
- **Logrotatie:** `pm2-logrotate` (10 MB, 14 bestanden, gecomprimeerd, dagelijks) en
  `/etc/logrotate.d/goldfish-backup` (maandelijks, 12 maanden). De pm2-logs groeiden tot
  dusver ongelimiteerd.
- Zoeken: `pm2 logs goldfish-backend --lines 200 --nostream | grep '"tag":"security"'`

**✅ Stap 4.2 — Dependency-proces.** `DEPLOY.md` volledig herschreven (die beschreef nog **Caddy**
en een verouderde flow) met een pre-deploy-checklist: `npm test` + **`npm audit`**, lockfile
altijd committen, `npm ci` op de server, en hoe je met een audit-melding omgaat (patch = doen;
major/breaking = eerst beoordelen of het lek dit aanvalsoppervlak raakt). De dode `Caddyfile`
is uit de repo verwijderd.

**✅ Stap 4.3 — Security-regressietests.** Alle kroonjuwelen gedekt:
(a) IDOR zonder share → `sharing.test.js`; (b) `can_edit` wel/niet → `edit-rights.test.js`;
(c) toegang weg na revoke/unfollow/kick → `sharing.test.js` + `groups.test.js`;
(d) verlopen/ingetrokken JWT → `auth-401.test.js` (REST) + `ws.test.js` (WS);
(e) rate limiters + blocklist + WS-limieten → `security-hardening.test.js`;
(f) oversized bodies → 413, kapotte JSON → 400 → `security-logging.test.js`.
Daarvoor is in `app.js` een **globale error-handler** toegevoegd: geen enkele onafgevangen
fout (ook geen async rejection in Express 5) bereikt de client nog als HTML/stack trace.
Dat sluit meteen het laatste gaatje van bevinding 1.4.

**◐ Stap 4.4 — Gebruikersdata en privacy.** Ontwerp + datamap staan in
**[ACCOUNT_DELETION_PLAN.md](ACCOUNT_DELETION_PLAN.md)**, geschreven op basis van de FK-regels
zoals ze **echt in productie staan**. Twee bevindingen die de implementatie sturen:
- **Een kale `DELETE FROM users` faalt vandaag.** `deck_shares.owner_id`/`recipient_id`,
  `deck_shares.deck_id`, `deck_shares.group_id` en `group_decks.deck_id` staan op `NO ACTION`.
  De opruimvolgorde is dus niet optioneel: eerst `deck_shares` + `group_decks`, dan pas `users`.
- **De cascade sloopt me ook andermans data.** `decks` → `cards` → `user_card_progress`
  cascadeert, dus als een eigenaar zijn account wist, verliezen alle volgers/ontvangers dat deck
  én hun eigen leerhistorie erop — zonder waarschuwing.
**Beslissing genomen (12 juli):** gedeelde decks blijven bij account- of deck-verwijdering
eigenaarloos bestaan zolang er actieve subscribers zijn; een sweep in de purge-job ruimt
eigenaarloze decks zonder subscribers op. Het volledige ontwerp (orphan-flow, migratie 020,
sweep, AVG-afweging) staat uitgewerkt in dat document.
*Nog te doen:* implementatie — migratie + endpoint + orphan-flow + sweep + tests (§8 aldaar).

---

## Stand van zaken (2026-07-12)

- **Fase 1 — klaar.** Geen IDOR, geen secrets in git, geen error-lekken. Eén nieuwe
  bevinding (1.5, e-mail-enumeratie via contacten) → gemitigeerd in 2.6.
- **Fase 2 — klaar op de frontend-helft van 2.7 na.** `npm test` groen (267 tests).
  **De code staat nog niet op de server** (branch `security-hardening-fase-2`).
- **Fase 3 — klaar op drie punten na** (die hieronder als ⚠️ staan). De infra-wijzigingen
  zijn al **live**: ze zitten in de serverconfig, niet in de repo, dus ze wachten niet op een deploy.
- **Fase 4 — ontwerp klaar, implementatie open.** De productbeslissing van 4.4 is genomen
  (12 juli: gedeelde decks blijven eigenaarloos bestaan zolang er subscribers zijn); het
  uitgewerkte ontwerp staat in [ACCOUNT_DELETION_PLAN.md](ACCOUNT_DELETION_PLAN.md).

**Wat nog moet:**

1. **Implementatie 4.4:** migratie 020, orphan-flow in deck-delete, `DELETE /v2/auth/me`
   met bedenktijd, sweep in de purge-job — stappenplan in §8 van
   [ACCOUNT_DELETION_PLAN.md](ACCOUNT_DELETION_PLAN.md).
2. **Later, geen haast:** het query-token-pad uit `src/ws.js` verwijderen zodra
   `min_client_build` de oude builds uitsluit (2.7-sluitstuk), en vóór de PAR-expiry een
   nieuwe upload-URL zetten (3.5).

**Fase 2 is gedeployd** (12 juli): `git pull` + `npm ci` (de audit-fixes zaten in de lockfile) +
`pm2 restart`. Live geverifieerd: `RateLimit-Policy: 600;w=900` op `/v2`, blocklist weigert
`password123`, 401 zonder token, `npm audit` op de server schoon, geen fouten in het pm2-log.

De server draait na de upgrade op: Ubuntu 24.04.4, kernel 6.17, nginx 1.24, PostgreSQL 16.14,
Node 22.23. Alle hardening uit fase 3 is ná twee release-upgrades en een reboot opnieuw
geverifieerd (loopback-bind, sshd, firewall, rpcbind, noquery-log, backup-cron, pm2-bij-boot).

Niet doen zonder overleg: `JWT_SECRET` roteren (logt iedereen uit), JWT-levensduur
verkorten/refresh-tokens invoeren (grote frontend-impact), dependencies major-updaten.

---

## Aanvullingen audit 2026-07-19 (hele-app-review)

Twee kleine code-fixes doorgevoerd:

- **Timing-oracle `/auth/resend-verification` gedicht.** Het bestaand-en-onbevestigd-pad
  wachtte op de Resend-API (honderden ms) waar het onbekende-adres-pad direct antwoordde —
  de uniforme response-tekst was dus via de klok te omzeilen. Nu fire-and-forget met
  `.catch()`, exact het patroon van `/auth/forgot-password`.
- **JWT-algoritme gepind** op `HS256` in `middleware/auth.js` én `ws.js`
  (`jwt.verify(..., { algorithms: ["HS256"] })`). Wij tekenen alleen HS256; zonder pin
  accepteert jsonwebtoken elk HMAC-algoritme dat bij het secret past. Defense-in-depth.

Open operationele punten uit die audit (server/infra, niet in de repo op te lossen):
fase-3-hardening repliceren op de Hetzner-box (o.a. sudo-user i.p.v. root-login),
off-box backup opzetten, `TRUST_PROXY=1` in de productie-.env verifiëren,
`limit_conn` per IP op het nginx-API-blok (anonieme WS-sockets), Oracle-restanten
en de rescue-dumps op de laptop opruimen, en het bestaande 2.7-sluitstuk
(query-token-pad uit `src/ws.js` zodra `min_client_build` het toelaat).

---

## Fase 5 — Ronde 2026-11-15 (analyse veiligheid + architectuur)

Aanleiding: een volledige review van backend, deploy-opzet en live headers. Geen IDOR of
injectie gevonden; de bevindingen zaten rond de backend. Alles hieronder is in de repo
gebouwd en getest (backend 448 tests groen, ook op een verse PG18 zonder `.env`); de
serverkant staat in `scripts/server-hardening.sh` en moet Niels zelf draaien.

**✅ 5.1 — WebSockets dicht bij intrekking.** `logout-all`, een wachtwoordreset en een
verwijderaanvraag sloten bestaande sockets niet: een gestolen token bleef broadcasts
ontvangen tot het verliep (7 dagen). Nu `closeUserSockets()` direct na het zetten van
`tokens_valid_after`, plus een hercontrole in de heartbeat (elke 30 s, één query voor alle
verbonden gebruikers) voor intrekkingen door een ander proces — `dev.sh` draait standaard
een tweede backend op de productie-DB.

**✅ 5.2 — Mails per adres afgeremd.** `forgot-password` en `resend-verification` hadden
alleen de IP-limiter; met roterende IP's kon één slachtoffer onbeperkt mails krijgen (en
dat kost Resend-tegoed). Nu max. 3 per uur per adres (`utils/mailThrottle.js`); daarboven
hetzelfde antwoord zonder mail, dus geen enumeratie.

**✅ 5.3 — Niet-string e-mail → 400** in plaats van een 500 (`email.toLowerCase` op een array).

**✅ 5.4 — Verificatielink in twee stappen.** De GET verbruikte het token; mailscanners die
links vooraf openen maakten de link zo ongeldig. Nu toont de GET een knop en bevestigt pas de
POST.

**✅ 5.5 — Melding na wachtwoordreset.** De eigenaar krijgt "je wachtwoord is gewijzigd" —
belangrijk omdat wie de mailbox heeft, ook kan resetten.

**✅ 5.6 — AI: één gebruiker kan de rest niet meer laten wachten.** De wachtrij draait 2 jobs
tegelijk voor de hele server; nu max. 2 actieve jobs per gebruiker (`429 ai_jobs_busy`,
geteld onder een advisory lock) en max. 4 gelijktijdige AI-calls per gebruiker (`429 ai_busy`).

**✅ 5.7 — Dagcap is nu hard(er).** De cap telde alleen `ai_usage`, en die rij komt ná de call:
parallelle calls zagen allemaal "nog ruimte". Nu reserveert elke call vooraf een geschatte
prijs (invoerlengte + 4.000 uitvoertokens) die de cap meetelt tot de echte rij er staat. De
overschrijding is daarmee hooguit één call. *Rest:* mislukt het wegschrijven van `ai_usage`,
dan telt die call niet mee (gelogd).

**✅ 5.8 — Opslagquota.** Geen limiet op decks/kaarten = één script kan de schijf vullen. Nu
2.000 decks per gebruiker en 100.000 kaarten per deck-eigenaar (`utils/quota.js`, via env
`QUOTA_*` aan te passen) → `403 quota_exceeded`.

**✅ 5.9 — API-limiter per gebruiker.** De 600/15 min gold per IP; een klas achter één
school-NAT deelde één budget. Nu per gebruiker (geldig JWT; alleen de HMAC, geen DB), met
een grof vangnet van 5.000 per IP. Bijvangst: de per-user-limiters gaven bij een ontbrekende
user `ipKeyGenerator(req, res)` — verkeerde signatuur — mee; nu `ipKeyGenerator(req.ip)`.

**✅ 5.10 — Dependencies.** `npm audit fix`: body-parser (DoS via gecomprimeerde body),
proxy-addr, ip-address, qs. `npm audit --omit=dev` = 0. Over: `minimatch` via `nodemon`
(alleen dev, niet op de server).

**✅ 5.11 — Security-headers en CSP op goldfishstudy.app.** De site en de webapp stuurden
géén enkele security-header (alleen de API had ze, via helmet). Nu
`nginx/goldfish-security-headers.conf` (HSTS, nosniff, frame-options, referrer-policy,
permissions-policy) en een CSP: site met de hashes van zijn twee inline scripts, app met een
header-CSP plus een `<meta>`-CSP met de hashes van de inline scripts van díe build
(`scripts/web-csp.py`, door `deploy-web.sh` bij elke deploy). De app wordt gebouwd met
`--csp --no-web-resources-cdn`: geen eval en CanvasKit van onze eigen server. Getest in de
lokale nginx (`test-site-local.sh`) én in headless Chromium: site en app laden zonder één
CSP-schending. *Niet getest:* de ingelogde schermen (er is lokaal geen account op productie);
`connect-src` dekt de API en de WebSocket.
Dit is ook de mitigatie voor het JWT in de browser (op web staat
`flutter_secure_storage` feitelijk in localStorage): een XSS op dezelfde origin kan het
token lezen; de CSP maakt die XSS veel moeilijker.

**✅ 5.12 — Off-box backup naar fedora (pull).** Er was geen enkele off-box kopie.
`scripts/backup-pull.sh` haalt elke ochtend een dump via een sleutel met forced command
(`restrict,command="runuser -u postgres -- pg_dump -Fc goldfish"`) — de server kent fedora
niet, dus een overgenomen server kan de backups niet wissen. Retentie 30 dagen + 12
maandkopieën; zondags een echte terugzet-test in een wegwerpcontainer; `dev.sh` waarschuwt
als de nieuwste dump ouder is dan 2 dagen. Installatie: DEPLOY.md, "Off-box backup".

**◐ 5.13 — Server (door Niels te draaien: `scripts/server-hardening.sh`).** nginx
`server_tokens off`, `limit_conn` 100 per IP op de API (open WebSockets), oude RSA-sleutel
van de laptop uit `authorized_keys`, sshd: root alleen met sleutel. Bewust **geen**
sudo-user: elke deploystap heeft root nodig (`runuser`, `sudo -u postgres`, nginx reload);
een sudo-user met NOPASSWD is in de praktijk root met een extra stap. Key-only root met één
sleutel is hier de winst.

**✅ 5.14 — CI.** `.github/workflows/test.yml` in backend (PG18-service, schema via
`scripts/db-from-scratch.sh`, `npm test`, `npm audit`) en frontend (`flutter analyze`,
`flutter test`). Tests krijgen nooit meer de echte Resend-sleutel (`npm test` zet een
nep-sleutel): de dev-`.env` bevat een echte, en tests die een ongemockte mail raakten,
probeerden echt te verzenden.

**Bewust niet veranderd:** `dev.sh` blijft standaard op de productie-DB (besluit Niels
2026-11-15, zolang de app niet breed is uitgerold).
