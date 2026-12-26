# Goldfish Backend API

> **Bron:** `backend/BACKEND_API.md`. De kopie in `frontend/BACKEND_API.md` wordt hieruit overschreven
> met `backend/scripts/sync-api-doc.sh` — wijzig die kopie niet los; `deploy.sh` waarschuwt als ze uiteenlopen.

## Overzicht

- **Base URL:** productie `https://<domein>` (TLS via reverse proxy), lokaal `http://localhost:3000`
- **Formaat:** JSON (altijd `Content-Type: application/json` meesturen bij POST/PUT). Request-body's groter dan 1 MB worden geweigerd.
- **Authenticatie:** JWT Bearer token — stuur bij beveiligde endpoints (🔒):
  ```
  Authorization: Bearer <token>
  ```
- **Token geldigheid:** 7 dagen
- **401-semantiek:** een ontbrekend, ongeldig of verlopen token geeft op élk beveiligd endpoint altijd exact `401`. `403` betekent: geldig token, maar de resource is van een andere gebruiker (of: e-mail nog niet geverifieerd bij login).

---

## Veldnamen

De backend kent één naamset:

- **`remote_*`** — de long-term score (voorheen `ltm_score`): `remote_score`, `avg_remote_score`.
- **`stable_*`** — de short-term score (voorheen `stm_score`): `stable_score`, `avg_stable_score`.
- **`recent_*`** — recente score: `recent_score` (smallint, default 0), `avg_recent_score` (numeric, nullable).
- **`core_*`** — het kaarttype "core" (`is_core`) en de daarvan afgeleide tellingen + gemiddelden: `core_cards_practiced`, `core_correct_first_try`, `total_core_cards`, `total_core_count`, en de gemiddelde scores over alléén core-kaarten: `avg_core_remote_score`, `avg_core_stable_score`, `avg_core_recent_score` (numeric, nullable).

> `ltm` was vroeger twee dingen tegelijk — een **score** én een **kaarttype**. De score heet nu `remote`, het type `core`.

**`recent` is optioneel bij writes:**
- `recent_score` bij `POST /review/progress`: **weggelaten = waarde blijft onveranderd**.
- `avg_recent_score` en `avg_core_remote_score`/`avg_core_stable_score`/`avg_core_recent_score` in `deck_delta` bij `POST /stats/update`: weggelaten = bestaande waarde blijft staan. (`avg_remote_score`/`avg_stable_score` overschrijven daarentegen altijd, ook met `null`.)
- `total_cards`/`total_core_cards` in `deck_delta` bij `POST /stats/update`: absolute deckgroottes die de bestaande waarde overschrijven; weggelaten = onveranderd. Bestaande rijen zijn `null` (geen backfill). Oudere clients sturen ze niet mee.
- `cards_added`/`cards_removed` in `deck_delta` bij `POST /stats/update`: **optelbare tellers** (zoals `cards_practiced`), géén absolute waarden zoals `total_cards`. Weggelaten = delta 0, dus de stand blijft staan. Ze zijn nooit `null`: bestaande rijen staan op `0`. Een gereset kaart stuurt de client als beide tegelijk — zijn voortgang verdwijnt, dus hij verlaat de geoefende verzameling en komt als nieuwe kaart terug. De app stuurt alleen wat de gebruiker zelf deed (kaarten die uit staan tellen niet; uitzetten = verwijderd, aanzetten = toegevoegd). Wat een ánder aan het deck toevoegt of verwijdert, en alle kaarten van een deck dat je gaat volgen, telt de database zelf bij (migratie 071); dat komt binnen via `GET /stats/changes`.

**Paden:** alle endpoints zitten onder het prefix `/v2` (bijv. `/v2/review/due`). De paden in dit document staan voor de leesbaarheid zonder dat prefix; zet er in de praktijk `/v2` voor. Ongeprefixte paden bestaan niet meer.

**WebSocket:** de payloads van `/ws`-events (`core_set`, `progress_deleted`) bevatten voortgangsobjecten met de veldnamen hierboven. Payloads zijn altijd een **array** van objecten, ook bij één item (zie het WebSocket-hoofdstuk).

---

## Minimale clientversie

De server bewaakt een minimaal vereist **Flutter buildNumber** (het getal na de `+` in `version: x.y.z+build`). Dit minimum staat in de database (`app_config.min_client_build`) en wordt door de beheerder met SQL bijgesteld.

**De client moet bij élk verzoek zijn buildNumber meesturen in de header:**
```
X-Client-Build: 42
```

- Is de meegestuurde build **lager** dan het minimum (of ontbreekt de header — telt als `0`), dan weigert de server het verzoek met **`426 Upgrade Required`**:
  ```json
  { "error": "client_version_unsupported", "min_client_build": 42 }
  ```
- Bij minimum `0` (de standaard) wordt niets geblokkeerd.

**`GET /version`** (zonder auth, nooit geblokkeerd) meldt het actuele minimum, zodat de client bij het opstarten kan checken of hij nog mag draaien en anders een update-melding toont:
```json
{ "versions": ["v2"], "latest": "v2", "min": "v2", "min_client_build": 42 }
```

> De client hoort bij opstart `GET /version` te raadplegen en bij `eigen buildNumber < min_client_build` niet verder te draaien. De `426` op de API-calls is het vangnet voor clients die dat niet doen.

---

## Authenticatie (`/auth`)

### POST `/auth/register`
Registreer een nieuwe gebruiker. Na registratie wordt een verificatiemail gestuurd. De gebruiker kan pas inloggen nadat het e-mailadres is bevestigd.

**Rate limit:** 20 verzoeken per 15 minuten.

**Request body:**
```json
{
  "email": "user@example.com",      // max 254 tekens
  "password": "geheimwachtwoord",   // 8–128 tekens
  "username": "niels"   // optioneel (max 64 tekens) — wordt afgeleid van email als weggelaten
}
```

**Response `200`:**
```json
{
  "message": "Registration successful. Check your email to verify your account.",
  "email_sent": true
}
```

> Registratie is atomair: user en verificatietoken worden in één transactie aangemaakt. Faalt daarna alleen het versturen van de verificatiemail, dan is het account tóch aangemaakt en antwoordt de server `200` met `"email_sent": false` (en een afwijkende `message`). De gebruiker kan dan via `POST /auth/resend-verification` een nieuwe mail aanvragen.

> **Anti-enumeration:** bestaat het e-mailadres al, dan is de response *identiek* aan een geslaagde registratie (`200`) — er wordt dan geen account aangemaakt maar een "je hebt al een account"-mail gestuurd die naar de wachtwoord-reset wijst. De client kan een bestaand adres dus niet aan de response aflezen; dat is bewust.

> **Wachtwoord-blocklist:** naast de lengte-eis (8–128) wordt het wachtwoord getoetst aan een lijst van veelgelekte wachtwoorden (`password123`, `welkom123`, `qwerty123`, …; case-insensitief). Staat het erop → `400` `{ "error": "This password is too common. Choose a less predictable password." }`. Er zijn **geen** complexity-regels (hoofdletters/cijfers/tekens). Dezelfde toets geldt bij de wachtwoord-reset.

**Foutcodes:**
- `400` — ontbrekende velden, wachtwoord korter dan 8 of langer dan 128 tekens, wachtwoord op de blocklist, e-mail/username boven de maximale lengte, of username al bezet (`"Username already taken"`, alleen wanneer het e-mailadres nog vrij is)

---

### POST `/auth/login`
Login met email of username.

**Rate limit:** 20 verzoeken per 15 minuten.

**Request body:**
```json
{
  "email": "user@example.com",   // gebruik email of identifier, niet beide
  "password": "geheimwachtwoord"
}
```
> Je kunt ook `"identifier"` sturen in plaats van `"email"`. De waarde kan een e-mailadres of username zijn.

**Response `200`:**
```json
{
  "user": {
    "id": "uuid",
    "email": "user@example.com",
    "username": "niels"
  },
  "token": "eyJ...",
  "deletion_pending_until": "2026-07-26T00:00:00.000Z"   // alleen bij een openstaande verwijderaanvraag
}
```

> **`deletion_pending_until`** (alleen aanwezig bij een openstaande account-verwijdering, zie `DELETE /auth/me`): inloggen blijft tijdens de bedenktijd mogelijk. De client hoort dan een banner te tonen ("je account wordt op … gewist") met een knop naar `POST /auth/me/restore`.

**Foutcodes:**
- `400` — ontbrekende velden
- `401` — ongeldige inloggegevens (ook bij een identifier of wachtwoord ver boven de maximale lengte — zulke input kan nooit geldig zijn en wordt geweigerd zonder hash-verificatie)
- `403` — e-mailadres nog niet geverifieerd

---

### GET `/auth/verify-email` (zónder `/v2`-prefix)
Browser-flow voor de verificatielink uit de mail — de client hoeft hier niets mee. Twee stappen:

- `GET ?token=...` toont een HTML-pagina met een knop **E-mailadres bevestigen** en verbruikt het token **niet**. Mailscanners (Outlook Safe Links, bedrijfsvirusscanners) openen links in mails vooraf; zou de GET al bevestigen, dan was de link voor de gebruiker al "ongeldig".
- `POST` (formulier, `token=...`) bevestigt (`email_verified = true`), verbruikt het token en toont de bevestigingspagina.

Bij een ontbrekend, ongeldig of verlopen token: HTML-foutpagina met status `400`. Deze route staat **buiten** het `/v2`-prefix en buiten de client-versiegate, omdat een browser geen `X-Client-Build` meestuurt.

Token is 24 uur geldig en single-use: na de bevestiging (POST) toont dezelfde link de foutpagina.

**Query params:**
- `token` — de verificatietoken uit de mail

---

### POST `/auth/resend-verification`
Stuur een nieuwe verificatiemail. Geeft altijd dezelfde response terug, ook als het e-mailadres niet bestaat (voorkomt user enumeration).

**Rate limit:** 20 verzoeken per 15 minuten.

**Request body:**
```json
{
  "email": "user@example.com"
}
```

**Rate limit:** daarnaast hooguit **3 mails per uur per e-mailadres** (ongeacht IP). Daarboven blijft het antwoord exact hetzelfde, maar gaat er geen mail; de vorige link blijft geldig.

**Response `200`:**
```json
{
  "message": "If your email exists and is unverified, a new verification email has been sent."
}
```

**Foutcodes:**
- `400` — ontbrekend of ongeldig e-mailadres (geen string, of langer dan 254 tekens)

---

### POST `/auth/forgot-password`
Vraag een wachtwoord-reset-link aan. Geeft altijd dezelfde response terug, ook als het e-mailadres niet bestaat (voorkomt user enumeration). Bestaat het adres wél, dan wordt er een mail gestuurd met een link die **1 uur** geldig en single-use is; een nieuwe aanvraag vervangt de vorige link. De reset zelf verloopt via de browser (zie hieronder), niet via de app.

**Rate limit:** 20 verzoeken per 15 minuten.

**Request body:**
```json
{
  "email": "user@example.com"
}
```

**Rate limit:** daarnaast hooguit **3 mails per uur per e-mailadres** (ongeacht IP). Daarboven blijft het antwoord exact hetzelfde, maar gaat er geen mail; de vorige link blijft geldig.

**Response `200`:**
```json
{
  "message": "If your email exists, a password reset email has been sent."
}
```

**Foutcodes:**
- `400` — ontbrekend of ongeldig e-mailadres (geen string, of langer dan 254 tekens)

---

### GET / POST `/auth/reset-password` (zónder `/v2`-prefix)
Browser-flow voor de reset-link uit de mail — de client hoeft hier niets mee, maar voor de volledigheid: `GET ?token=...` toont een HTML-formulier; de `POST` (formulier of JSON `{ "token", "password" }`) voert de reset uit. Deze routes staan **buiten** het `/v2`-prefix en buiten de client-versiegate, omdat een browser geen `X-Client-Build` meestuurt.

Een geslaagde reset:
- zet het nieuwe wachtwoord (8–128 tekens, en niet op de wachtwoord-blocklist — zie `POST /auth/register`),
- zet `email_verified = true` (de reset bewijst bezit van de mailbox),
- **trekt alle bestaande JWT's van de gebruiker in** — elk apparaat krijgt op zijn eerstvolgende call een `401` en moet opnieuw inloggen; open WebSockets gaan direct dicht met `4001`,
- stuurt de eigenaar een mail "Je wachtwoord is gewijzigd".

---

### POST `/auth/logout-all` 🔒
Trekt **alle** JWT's van de ingelogde gebruiker per direct in (ook het token waarmee deze call gedaan is). Elk apparaat — inclusief dit — krijgt daarna `401` op API-calls; open WebSockets worden direct gesloten met `4001` (en een nieuwe handshake geeft ook `4001`). Daarna moet opnieuw ingelogd worden. Gebruik dit bij een kwijtgeraakt/gestolen apparaat.

**Response `200`:**
```json
{
  "message": "All sessions revoked"
}
```

> **Revocatie-mechanisme:** de server bewaart per gebruiker een watermerk (`tokens_valid_after`). Tokens die vóór dat moment zijn uitgegeven worden geweigerd door alle 🔒-endpoints en door de WS-handshake, en open sockets met zo'n token gaan dicht (direct, of uiterlijk bij de volgende server-heartbeat van ~30 s als de intrekking door een ander serverproces gebeurde). Een gewone logout in de app blijft client-side (token weggooien); `logout-all` en de wachtwoord-reset zetten het watermerk.

---

### GET `/auth/me` 🔒
Haal het profiel op van de ingelogde gebruiker.

**Response `200`:**
```json
{
  "id": "uuid",
  "email": "user@example.com",
  "username": "niels",
  "entitlements": ["speech_recognition"],                // actieve pro-features (zie hoofdstuk Abonnementen); [] = geen
  "deletion_pending_until": "2026-07-26T00:00:00.000Z"   // alleen bij een openstaande verwijderaanvraag
}
```

---

### DELETE `/auth/me` 🔒
Vraag verwijdering van het eigen account aan (ACCOUNT_DELETION_PLAN.md). Het **wachtwoord moet mee in de body** als herbevestiging — een gestolen JWT kan hiermee dus geen account wissen.

Een geslaagde aanvraag:
- zet de bedenktijd-klok: het account wordt **definitief gewist na 14 dagen** (`ACCOUNT_DELETION_GRACE_DAYS`),
- **trekt alle JWT's in** (zelfde watermerk als `logout-all`) — elk apparaat is per direct uitgelogd,
- stuurt een bevestigingsmail met de wisdatum en de herstel-instructie.

Tijdens de bedenktijd kan de eigenaar gewoon opnieuw inloggen (de login-response bevat dan `deletion_pending_until`) en de aanvraag annuleren via `POST /auth/me/restore`. Nogmaals aanvragen reset de klok.

**Wat er bij de definitieve wis gebeurt:** alle persoonsgegevens (e-mail, username, wachtwoord, voortgang, contacten, groepslidmaatschappen) verdwijnen. Decks **zonder** actieve volgers verdwijnen mee. Decks **mét** actieve volgers gaan over naar een opvolger (eerst een editor, anders de oudste volger; zie `DELETE /decks/:id`); alleen zonder geschikte opvolger blijven ze **eigenaarloos** bestaan (`owner_username` → `null`, niet langer publiek vindbaar). Volgers houden in beide gevallen het deck, hun voortgang en een eventueel edit-recht. Groepen van de gebruiker worden opgeheven (leden krijgen `group_removed` en houden hun decks). Een account dat een moderator verwijderde (`banned_at`) wordt nooit gewist.

**Rate limit:** 20 verzoeken per 15 minuten.

**Request body:**
```json
{ "password": "geheimwachtwoord" }
```

**Response `200`:**
```json
{
  "message": "Account deletion scheduled",
  "deletion_pending_until": "2026-07-26T00:00:00.000Z"
}
```

**Foutcodes:**
- `400` — wachtwoord ontbreekt
- `401` — wachtwoord onjuist (of token al ongeldig)

---

### POST `/auth/me/restore` 🔒
Annuleer een openstaande verwijderaanvraag. Vereist een geldige login van ná de aanvraag (de aanvraag zelf trok alle tokens in, dus wie hier komt heeft het wachtwoord opnieuw bewezen).

**Response `200`:**
```json
{ "message": "Account deletion cancelled" }
```

**Foutcodes:**
- `409` — `no_pending_deletion`: er staat geen verwijderaanvraag open

---

## Decks (`/decks`) 🔒

Alle deck-endpoints vereisen authenticatie. Gebruikers zien hun **eigen decks én de decks die met hen gedeeld zijn** (zie [Delen](#delen--publieke-bibliotheek-🔒)). Schrijven (deck/kaarten bewerken of verwijderen) kan alleen de eigenaar.

### GET `/decks`
Alle decks waar de ingelogde gebruiker toegang toe heeft (eigen + gedeeld), gesorteerd op aanmaakdatum (nieuwste eerst). Soft-deleted decks worden niet teruggegeven.

**Response `200`:**
```json
[
  {
    "id": "uuid",
    "user_id": "uuid",
    "title": "Frans vocabulaire",
    "description": "Basiswoorden Frans",
    "is_public": false,
    "inactive": false,
    "core_only": false,
    "tags": ["frans", "vocabulaire"],
    "created_at": "2024-01-01T00:00:00.000Z",
    "updated_at": "2024-01-02T00:00:00.000Z",
    "deleted_at": null,
    "role": "owner",              // "owner" | "recipient" — puur weergave
    "owner_username": "niels",    // username van de eigenaar
    "can_edit": true              // stuurt ALLE bewerk-guards in de client
  }
]
```

> **`role` / `owner_username` / `can_edit`** (sinds de sharing-release; `can_edit` écht sinds de edit-rechten-release/migratie 019): `can_edit` is de capability-vlag waar de client zijn **kaart**-bewerk-UI en write-queue-guards op stuurt. Voor de eigenaar altijd `true`; voor een recipient `true` zodra de eigenaar hem edit-recht gaf (`PUT /decks/:id/permissions/:user_id`) — dat betekent **volledig kaartbeheer** (kaarten aanmaken/bewerken/verwijderen), maar **géén** deck-writes: `PUT/DELETE /decks/:id` blijven owner-only. Eigenaarschap-beslissingen (deck verwijderen vs. van dashboard halen, archiefvlag via deck-PUT vs. share-state, delen, catalogus) moet de client dus op `role` keyen, **niet** op `can_edit`. `owner_username` is weergave (badge "gedeeld door X").
>
> **Eigenaarloze decks** (sinds de account-deletion-release/migratie 020): verwijdert een eigenaar zijn deck of account terwijl anderen het actief volgen, dan blijft het deck bestaan **zonder eigenaar** — `user_id` en `owner_username` zijn dan `null`, iedereen heeft `role: "recipient"`, en bestaande `can_edit`-rechten blijven werken. Toon in dat geval "verwijderde gebruiker" als eigenaar. Niemand kan zo'n deck nog hernoemen, delen of publiek maken; een dagelijkse sweep ruimt het op zodra de laatste volger afhaakt.
>
> **`inactive` en `core_only` voor recipients:** bij een gedeeld deck bevatten `inactive` en (sinds migratie 064) `core_only` de stand van de **ontvanger zelf** (gezet via `PUT /decks/:id/share-state`), niet die van de eigenaar — archiveren van een gedeeld deck raakt de eigenaar dus niet, en andersom.

> **`inactive`** (boolean, standaard `false`): een deck dat is "gearchiveerd". De client verbergt inactieve decks en sluit hun kaarten uit van de due/new-weergave. Sinds juli 2026 tellen **óók de core-kaarten** van een inactief deck **niet** meer mee: `/review/core`, `/review/core/summary` en `/review/core/scores` sluiten kaarten uit decks met `inactive = true` uit — analoog aan hoe kaarten in een soft-deleted deck al uit de core-stats vallen.
>
> **`core_only`** (boolean, standaard `false`): de toestand "alleen kernkaarten". Puur een client-side vlag: de client laat dan alleen de core-kaarten (`is_core = true`) van dit deck meetellen en negeert de rest. `core_only` heeft **geen** effect op de core-endpoints of op welke server-aggregatie dan ook — het wordt alleen opgeslagen, geretourneerd en gesynct (spiegelt `inactive` daarin volledig). Deze toestand neemt de rol over van het oude `inactive`-gedrag (waar core-kaarten van een inactief deck bleven meetellen).
>
> **`blocks`** (array, migratie 038, AI_PLAN.md §1b, ORDER_PLAN.md): de blokken van het deck in pre-order, `[{ "id": "uuid", "name": "Eonen", "depends_on": ["uuid", …], "parent_id"?: "uuid", "sort_key"?: "V", "depends_on_cards"?: ["uuid", …] }, …]`. `parent_id` weg = het blok staat in de wortel (hooguit 3 lagen); `sort_key` weg = staart (zie hieronder); `depends_on_cards` weg = leeg. Leeg = geen blokken. Gaat mee op elke deckrij (lijst, `GET /decks/:id`, `/sync/changes`, `deck_updated`); wijzigen via `PUT /decks/:id/blocks`. Welk blok een kaart heeft staat op de kaart (`block_id`).

> **`language`** (`nl`, `en`, `de`, `fr`, `es`; verplicht bij een nieuw deck, migratie 036): de taal waarin het deck **geleerd** wordt — niet de taal die eventueel geleerd wordt. Hierin schrijft de AI inzichtvragen, meerkeuzevragen, feedback, de antwoordcontrole en nieuwe kaarten over dít deck. Gaat een AI-opdracht over meerdere decks, dan geldt de taal van de app (de `language` die de client meestuurt). De client zet bij een nieuw deck standaard de taal van de app. Oude decks zonder taal (`null`) krijgen bij AI ook de taal van de app. De server raadt de taal nooit zelf: niet uit de kennistekst, de kaarten of de uitvoer van het model. Alleen de eigenaar zet hem (deckinstelling, zoals `title`/`tags`); gaat mee in de sync en in `deck_updated`.

---

### GET `/decks/:id`
Eén deck ophalen. Soft-deleted decks geven een 404.

**Response `200`:** zie hierboven (enkel object)
**Foutcodes:**
- `404` — deck niet gevonden (of niet van deze gebruiker, of malformed id)

---

### POST `/decks`
Nieuw deck aanmaken.

**Request body:**
```json
{
  "title": "Frans vocabulaire",       // verplicht, max 200 tekens
  "description": "Basiswoorden",      // optioneel, max 2000 tekens
  "is_public": false,                 // optioneel, standaard false
  "inactive": false,                  // optioneel, standaard false
  "core_only": false,                 // optioneel, standaard false
  "language": "nl",                   // verplicht: taal waarin geleerd wordt (nl/en/de/fr/es)
  "speech": { "answer_language": "fr-FR" },  // optioneel — spraakinstellingen (zie onder)
  "tags": ["frans", "school"]         // optioneel, standaard [] — max 50 tags van elk max 100 tekens
}
```

**Response `201`:**
```json
{
  "id": "uuid",
  "user_id": "uuid",
  "title": "Frans vocabulaire",
  "description": "Basiswoorden",
  "is_public": false,
  "inactive": false,
  "core_only": false,
  "tags": ["frans", "school"],
  "created_at": "2024-01-01T00:00:00.000Z",
  "updated_at": "2024-01-01T00:00:00.000Z",
  "deleted_at": null
}
```

**Foutcodes:**
- `400` — titel ontbreekt, veld boven de maximale lengte, veld met een nulbyte erin, of veld van het verkeerde type (tags geen string-array, is_public/inactive/core_only geen boolean, language ontbreekt of is geen van nl/en/de/fr/es)

> **Nulbytes.** Geen enkel tekstveld mag een nulbyte (`\u0000`) bevatten: Postgres
> weigert die in een text-kolom. Zulke invoer krijgt een `400`
> (`"<veld> must not contain null bytes"`) en niet een `500`. Dat verschil is er
> voor de client: op een `500` blijft een schrijfwachtrij het opnieuw proberen,
> op een `400` laat hij de rij vallen en gaat door.

**Quota:** hooguit 2.000 levende decks per gebruiker → daarboven `403` `{ "error": "Quota exceeded (max 2000 decks)", "code": "quota_exceeded", "quota": "decks", "max": 2000 }`.

---

### PUT `/decks/:id`
Deck bijwerken. Alleen meegestuurde velden worden bijgewerkt — niet-meegestuurde velden blijven ongewijzigd.

**Request body** (alle velden optioneel):
```json
{
  "title": "Nieuwe titel",
  "description": "Nieuwe omschrijving",
  "is_public": true,
  "inactive": true,
  "core_only": false,
  "tags": ["nieuw", "tag"],
  "client_updated_at": "2024-01-01T00:00:00.000Z"   // optioneel — ISO timestamp van de lokaal bekende versie
}
```

`inactive`, `core_only` (boolean), `language` en `speech` worden — net als `title`/`tags` — alleen bijgewerkt als ze zijn meegestuurd; ontbreken ze, dan blijft de huidige waarde staan. `language: null` mag niet (`400`). De `409`-`current` bevat het volledige deck-object, inclusief `inactive` en `core_only`.

**Spraakinstellingen (`speech`, migratie 044)** — voorbereiding op live mode met spraak; owner-only zoals alle deck-metadata, en per kaart te overschrijven (`PUT /cards/:id`):

```json
"speech": {
  "question_languages": ["nl-NL", "sr-RS"],  // 1–5 verschillende BCP-47-tags: talen waarin de vraag voorgelezen
                                             //   kan worden; de AI kiest per stuk tekst de stem, alleen hieruit
  "answer_language": "sr-RS",                // precies één BCP-47-tag: spraakherkenning en AI-controle
  "unsuitable": true                         // niet via spraak bevragen (live mode slaat over)
}
```

Alle velden optioneel; onbekende velden of een ongeldige tag → `400`. `null` of `{}` wist de instelling (opgeslagen als `null`). Los van `language`: dat is de taal waarin de AI uitlegt en inzichtvragen stelt. Gaat mee in elke deckrij (sync, `deck_updated`, `/review/decks/summary`).

**`is_public` is onomkeerbaar zodra iemand het deck heeft** (owner-only, zoals alle deck-metadata; besluit 2026-12-17: gebruikers verliezen nooit hun toegang): publiek maken kan altijd (`is_public: true`, idempotent); terug naar privé alleen zolang er **0 actieve, geaccepteerde deelrijen** zijn, anders `400` `{ "error": "is_public_irreversible", "followers": n }`.

Als `client_updated_at` meegestuurd wordt en de server heeft een nieuwere versie, wordt `409` teruggegeven. De conflict-check en de update zijn atomair (rij-lock in één transactie): twee apparaten die tegelijk schrijven kunnen elkaars write niet meer stilzwijgend overschrijven.

**Response `200`:** bijgewerkt deck-object

**Foutcodes:**
- `400` — veld boven de maximale lengte, veld met een nulbyte erin, of veld van het verkeerde type (zelfde limieten als `POST /decks`), of `{ "error": "is_public_irreversible", "followers": n }` bij `is_public: false` op een publiek deck dat iemand heeft
- `404` — deck niet gevonden (ook bij een malformed id)
- `409` — conflict: de server heeft een nieuwere versie
  ```json
  { "error": "stale_write", "current": { /* huidig deck-object */ } }
  ```

---

### PUT `/decks/:id/blocks`
Wijzigt de **blokken** van een deck (AI_PLAN.md §1b, migratie 038). Een deck wordt opgedeeld in blokken die je als geheel leert (bijv. geologische tijd: eonen → era's → perioden). Een blok kan afhangen van andere blokken uit hetzelfde deck. De nieuwe kaarten van een blok komen pas in een sessie als elk blok waar het van afhangt **gekend** is (elke kaart geoefend en `recent_score ≥ 30`); die poort regelt de client. Blokken zijn inhoud, geen deckmetadata: **schrijfrecht op de kaarten** volstaat (eigenaar of editor).

**Body**, een van beide (samen: `400` `blocks_invalid`):

**1. `block_changes`** — alleen wat de client veranderde. De server past het toe op de lijst van dat moment, met het deck op slot, zodat wat een andere bewerker intussen deed blijft staan:

```json
{ "block_changes": {
  "added":   [{ "id": "uuid", "name": "Eonen", "depends_on": [] }],
  "removed": ["uuid"],
  "changed": [{ "id": "uuid", "name": "Era's", "parent_id": null, "sort_key": "V",
                "depends_on": { "add": ["uuid"], "remove": ["uuid"] },
                "depends_on_cards": { "add": [], "remove": [] } }],
  "order":   [["uuid", "uuid"]]
} }
```

Alles is optioneel; in `changed` telt alleen wat erin staat (`null` = de wortel, resp. geen sleutel). `order` noemt per plek de broers en zussen in de nieuwe volgorde; een blok dat er niet in staat blijft waar het stond. De client kan achterlopen, dus dit is geen fout:
- een wijziging aan een verwijderd blok vervalt (het blok komt niet terug; terugzetten kan met `added`);
- een toegevoegd blok dat er al is blijft zoals het is (herhaald verzoek);
- een blok of kaart (`arrange`) waarvan het blok weg is komt in de wortel;
- een voorwaarde naar iets wat weg is of ergens anders staat vervalt (dus geen `dependency_not_sibling`, `dependency_unknown_card` of `block_unknown`).

Kan het samen echt niet (een cirkel, te diep, te veel blokken), dan volgt een `400` met daarbij `blocks`: de lijst zoals hij op de server staat.

**2. `blocks`** — de hele lijst, voor apps van vóór 25-12-2026: `{ "blocks": [{ "id": "uuid", "name": "Eonen", "depends_on": [] }, { "id": "uuid", "name": "Era's", "depends_on": ["<id van Eonen>"] }] }` — set-replace; wist wat een ander intussen aan de blokken deed.

Voor beide: de client maakt de ids (uuid). Maximaal **200** blokken; naam 1–100 tekens (getrimd). Per blok optioneel (ORDER_PLAN.md, migratie 045):
- `parent_id` — het blok waar dit blok in zit (`null`/weg = wortel); hooguit **3 lagen**, geen lus;
- `sort_key` — plek tussen de broers en zussen, in dezelfde sleutelruimte als `cards.sort_key` (alfabet `0-9A-Za-z`, 1–64 tekens, eindigt niet op `0`);
- `depends_on_cards` — kaarten waar dit blok op wacht.

De server slaat de lijst op in **pre-order** (ouder, dan zijn kinderen) en laat lege velden weg.

**Afhankelijkheden liggen altijd tussen broers en zussen**: items (kaarten en blokken) met dezelfde plek — hetzelfde ouderblok, of allebei in de wortel. Een **nieuwe** rand (die er vóór de wijziging nog niet was) die dat niet doet wordt geweigerd; een bestaande rand die door een verhuizing niet meer klopt wordt opgeruimd. Over alle soorten samen (kaart→kaart, kaart→blok, blok→blok, blok→kaart) geen cyclus. Elke afhankelijkheid is een poort (de client).

Kaarten waarvan het blok uit de lijst verdwijnt komen in de **wortel** (`block_id: null`, `sort_key: null`, `card_updated`); hun randen naar wat niet meer op dezelfde plek staat vervallen.

**Response `200`:** het deck-object (vorm van `GET /decks/:id`) met de genormaliseerde `blocks`.

**Fouten:**
- `400` `blocks_invalid` — geen array, te veel blokken, ongeldig id, dubbel id, lege of te lange naam, `depends_on` geen array van ids
- `400` `block_unknown` — `depends_on` noemt een blok dat niet in de lijst staat
- `400` `block_cycle` — een blok zou (indirect) van zichzelf afhangen
- `400` `block_parent_invalid` — `parent_id` onbekend, het blok zelf, of een lus in de ouderketen (ook: een ouder weggehaald terwijl zijn kind blijft)
- `400` `block_too_deep` — meer dan 3 lagen
- `400` `sort_key_invalid` — ongeldige sleutel
- `400` `dependency_not_sibling` — een nieuwe rand ligt niet tussen broers en zussen
- `400` `dependency_unknown_card` — `depends_on_cards` noemt geen levende kaart uit het deck
- `400` `dependency_cycle` — een cyclus over kaarten en blokken samen
- `404` — deck niet gevonden of geen schrijfrecht

**Realtime:** `deck_updated` (kale deckrij, met `blocks`), en `card_updated` voor kaarten die verhuisden of een rand verloren.

---

### POST `/decks/:id/arrange`
Verhuizen en herschikken in **één transactie** (ORDER_PLAN.md §5.2, migratie 045): de plek en sleutel van kaarten, en eventueel de blokken.

**Body:** `{ "cards": [{ "id": "uuid", "block_id"?: "uuid" | null, "sort_key": "a0V" | null }, …], "block_changes"?: { … } }` (of `blocks`; beide als bij `PUT /decks/:id/blocks`) — hooguit 500 kaarten, allemaal uit dit deck. `block_id` weglaten = de kaart blijft waar hij is. `sort_key: null` = staart.

**Volgorde binnen een plek** (de client sorteert): eerst items mét `sort_key` op sleutel (bytevolgorde; kaarten en blokken door elkaar), dan blokken zonder sleutel in de volgorde van `blocks`, dan kaarten zonder sleutel op `created_at`, `id`.

Daarna ruimt de server op zoals bij `PUT /decks/:id/blocks`: wat niet meer tussen broers en zussen ligt vervalt (alle vier de soorten), en een cyclus wordt geweigerd.

**Response `200`:** `{ "deck": { …deck-object… }, "cards": [ …alle gewijzigde kaartrijen, mét depends_on en depends_on_blocks… ] }`.

**Fouten:** als bij `PUT /decks/:id/blocks`, plus `400` `arrange_invalid` (geen array, dubbel of ongeldig id), `400` `block_unknown` (een `block_id` staat niet in de blokken), `404` (deck of kaart niet gevonden, of geen schrijfrecht).

**Realtime:** `deck_updated` als de blokken veranderden, `card_updated` met de gewijzigde rijen.

---

### DELETE `/decks/:id`
Het gedrag hangt af van of het deck **actieve volgers** heeft (geaccepteerde, niet-ingetrokken shares — pending uitnodigingen tellen niet):

**Zonder volgers — soft-delete:** zet `deleted_at` op de huidige tijd. Het deck verschijnt niet meer in normale GET-responses, maar wel in `/sync/changes`.

**Cascade:** de voortgangsrecords van alle kaarten in dit deck worden mee-gesoftdelete (`deleted_at` gezet). Ze verschijnen daarmee in `/sync/changes` met `deleted_at != null` — behandel ze als "verwijder het lokale voortgangsrecord" (zoals bij een progress-reset). Hierdoor tellen kaarten in een verwijderd deck ook niet meer mee in de core-stats (`/review/core/summary`).

**Mét volgers — overdracht** (besluit 2026-12-17): het deck wordt **niet** verwijderd maar gaat over naar een opvolger: eerst een editor, anders de oudste volger (actieve, geaccepteerde deelrij; geblokkeerde of te verwijderen accounts tellen niet; bij gelijke rol wie het eerst accepteerde). De deelrij van de opvolger verdwijnt, `decks.user_id` en alle `deck_shares.owner_id` wijzen naar hem; volgers houden alles. Alleen de eigen voortgang van de ex-eigenaar wordt gesoftdelete; voor hem verdwijnt het deck (`deck_removed`, en `removed_deck_ids` in `/sync/changes`). De opvolger krijgt `share_resolved` (zijn sync levert het deck met `role: "owner"`), de rest `shares_updated`. **Zonder geschikte opvolger** valt het terug op het oude **orphan**-gedrag (`user_id`/`owner_username` → `null`, `is_public` → `false`). De client hoort vóór deze call te waarschuwen ("N mensen hebben dit deck; het gaat over naar een editor of de eerste volger").

**Response `200`:**
```json
{ "message": "Deck deleted", "orphaned": false, "transferred_to": null, "subscribers": 0 }
```
of
```json
{ "message": "Deck released", "orphaned": false, "transferred_to": "anna", "subscribers": 3 }
```
(`orphaned: true`, `transferred_to: null` als er geen opvolger was.)

---

### POST `/decks/:id/transfer`
Eigenaar maakt een **editor** eigenaar: body `{ "user_id": "uuid" }` → `200 { "id", "owner_username" }`. De oude eigenaar krijgt een geaccepteerde directe deling met `can_edit: true` (de nieuwe eigenaar kan dat recht intrekken, niet de toegang). `400` `not_an_editor` (geen actieve editor, of geblokkeerd/te verwijderen account), `404` (niet jouw deck), `409` `deck_blocked`. **Realtime:** `share_resolved` naar oud en nieuw, `shares_updated` naar het deck.

**Foutcodes:**
- `404` — deck niet gevonden

---

### POST `/decks/bulk-delete`
Meerdere decks tegelijk verwijderen (max **100** ids per request), in één transactie. Per deck exact dezelfde semantiek als `DELETE /decks/:id`, inclusief de splitsing (decks met actieve volgers gaan naar een opvolger, of worden zonder opvolger eigenaarloos, i.p.v. verwijderd) en de cascade: de voortgangsrecords van alle kaarten in elk verwijderd deck worden mee-gesoftdelete, zodat ze via `/sync/changes` en de core-stats correct verdwijnen.

**Idempotent en tolerant:** ids die niet bestaan, al soft-deleted zijn of van een andere gebruiker zijn worden **stilzwijgend genegeerd** (zelfde stijl als het `ids`-filter van `GET /stats/decks`). Er komt géén `404` voor individuele ids — bij een `200` mag de client de hele batch als geslaagd behandelen. Een tweede call met dezelfde ids geeft gewoon `200` met `"deleted": 0`.

**Request body:**
```json
{
  "deck_ids": ["uuid", "uuid"]
}
```

**Response `200`:**
```json
{
  "deleted": 2,
  "ids": ["uuid", "uuid"],
  "orphaned_ids": ["uuid"]
}
```
`ids` bevat de ids die daadwerkelijk verwerkt zijn (genegeerde ids ontbreken); `orphaned_ids` is de deelverzameling die niet verwijderd werd maar overging naar een opvolger (of eigenaarloos werd). Voor de aanroeper is het effect gelijk: al deze decks zijn van zíjn dashboard verdwenen.

**Realtime:** er wordt **één** `deck_deleted`-event gebroadcast met als payload een array van `{ "id": "uuid", "deleted_at": "…" }`-objecten voor alle daadwerkelijk soft-deleted decks, plus **één** `deck_removed`-event (payload `{ "id": "uuid" }`-objecten) voor de geörphande decks. Genegeerde ids zitten niet in de arrays; wordt er niets verwijderd, dan komt er geen event.

**Foutcodes:**
- `400` — `deck_ids` ontbreekt, is leeg, of bevat meer dan 100 ids

---

## Kaarten (`/cards`) 🔒

Alle card-endpoints vereisen authenticatie. Lezen kan in elk deck waar de gebruiker toegang toe heeft (eigen + gedeeld). **Schrijven** (aanmaken, bewerken, verwijderen, bulk) kan in eigen decks én in gedeelde decks waar de eigenaar de gebruiker **edit-recht** gaf (`can_edit`, zie `PUT /decks/:id/permissions/:user_id`); zonder dat recht geven card-writes `403`/`404` zoals voorheen.

### GET `/cards`
Alle kaarten van de gebruiker. Optioneel filteren op deck. Soft-deleted kaarten en kaarten in soft-deleted decks worden niet teruggegeven.

**Query params:**
- `deck_id` (optioneel) — filter op een specifiek deck

**Response `200`:**
```json
[
  {
    "id": "uuid",
    "deck_id": "uuid",
    "question": "Wat is 'appel' in het Frans?",
    "answer": "pomme",
    "created_at": "2024-01-01T00:00:00.000Z",
    "updated_at": "2024-01-02T00:00:00.000Z",
    "deleted_at": null
  }
]
```

---

### GET `/cards/:id`
Één kaart ophalen.

**Response `200`:** zie hierboven (enkel object)
**Foutcodes:**
- `404` — kaart niet gevonden (of malformed id)

---

### POST `/cards`
Nieuwe kaart aanmaken.

**Request body:**
```json
{
  "deck_id": "uuid",            // verplicht
  "question": "Wat is appel?",  // verplicht, max 10000 tekens
  "answer": "pomme",            // verplicht, max 10000 tekens
  "created_at": "2026-01-15T09:30:00.000Z"  // optioneel — ISO timestamp, voor offline aangemaakte kaarten
}
```

> **`created_at`** (optioneel): de aanmaaktijd volgens de client, bedoeld voor kaarten die offline zijn aangemaakt en later gesynct worden. Ontbreekt het veld of is de waarde geen geldige timestamp, dan gebruikt de server de DB-klok.

**Response `201`:** kaart-object

**Foutcodes:**
- `400` — ontbrekende velden, vraag/antwoord boven de maximale lengte, of een nulbyte in vraag of antwoord
- `403` — geen schrijfrecht op dit deck: geen eigenaar en geen `can_edit` (ook bij een malformed deck_id)
- `403` `quota_exceeded` (`quota: "cards"`, `max`) — de **eigenaar** van het deck heeft al 100.000 levende kaarten (over al zijn decks; telt ook als een bewerker met `can_edit` toevoegt)


**`block_id`** (optioneel, uuid, migratie 038/039): de nieuwe kaart komt meteen in dit blok. Staat het blok niet in `blocks` van het deck (bijv. intussen verwijderd), dan komt de kaart los te staan — geen fout. Geldt ook per kaart in `POST /cards/bulk`.
---

### POST `/cards/bulk`
Meerdere kaarten tegelijk aanmaken in één deck (max **500** per request). Alle kaarten worden in een transactie ingevoegd — als één mislukt worden geen kaarten aangemaakt.

**Request body:**
```json
{
  "deck_id": "uuid",
  "cards": [
    { "question": "Wat is appel?", "answer": "pomme" },
    { "question": "Wat is peer?",  "answer": "poire", "created_at": "2026-01-15T09:30:00.000Z" }
  ]
}
```

Per kaart is `created_at` optioneel, met exact dezelfde semantiek als bij `POST /cards`: geldige ISO-timestamp → overgenomen, ontbrekend of ongeldig → DB-klok.

**Response `201`:** array van aangemaakte kaart-objecten.

> **Volgorde-garantie (hard contract):** de response-array heeft altijd exact dezelfde volgorde als de `cards`-array in de request. De client mag dus op index zijn lokale temp-ids aan de server-ids koppelen.

**Foutcodes:**
- `400` — ontbrekende velden, lege cards-array, meer dan 500 kaarten, of een vraag/antwoord boven de maximale lengte of met een nulbyte erin (max 10000 tekens; de hele batch wordt dan geweigerd)
- `403` — geen schrijfrecht op dit deck: geen eigenaar en geen `can_edit` (ook bij een malformed deck_id)
- `403` `quota_exceeded` (`quota: "cards"`, `max`) — de **eigenaar** van het deck heeft al 100.000 levende kaarten (over al zijn decks; telt ook als een bewerker met `can_edit` toevoegt)

---

### PUT `/cards/:id`
Kaart bijwerken. Alleen meegestuurde velden worden bijgewerkt.

**Request body** (alle velden optioneel):
```json
{
  "question": "Nieuwe vraag",
  "answer": "Nieuw antwoord",
  "answer_check": {                                  // optioneel — controle-instellingen, null wist ze
    "notes": "- moet het lidwoord bevatten",         //   punten waarop de AI let (max 2.000)
    "accepted": ["een hond"],                        //   goed zonder AI (max 50)
    "ignore": { "case": true, "spaces": true, "newlines": true, "punctuation": true, "accents": false }
  },
  "speech": { "unsuitable": false },                 // optioneel — spraakinstellingen van de kaart, null wist ze
  "client_updated_at": "2024-01-01T00:00:00.000Z"   // optioneel — ISO timestamp van de lokaal bekende versie
}
```

`answer_check` hoort bij de kaart en gaat mee in elke kaartrij (sync, `card_updated`). Ontbreekt hij in de body, dan blijft hij staan; `null` of een controle zonder punten, antwoorden of afwijkende vlaggen wordt opgeslagen als `null`. Lege regels en dubbele antwoorden vallen weg; ontbrekende vlaggen krijgen de standaard (alles negeren behalve accenten).

`speech` heeft dezelfde vorm als bij het deck (`PUT /decks/:id`) en vraagt bewerkrecht, zoals de kaart zelf. Een veld dat de kaart zet is leidend; een ontbrekend veld betekent "zoals het deck" — dus ook `"unsuitable": false` op een ongeschikt deck. Zonder vraag- of antwoordtaal (ook niet via het deck) telt de kaart als ongeschikt; er wordt nooit een taal geraden. Zelfde regels als `effectiveSpeech()` in `src/utils/speech.js` en `EffectiveSpeech` in de app. Ontbreekt `speech` in de body, dan blijft hij staan; `null` of `{}` wist hem.

Als `client_updated_at` meegestuurd wordt en de server heeft een nieuwere versie, wordt `409` teruggegeven. De conflict-check en de update zijn atomair (rij-lock in één transactie): twee apparaten die tegelijk schrijven kunnen elkaars write niet meer stilzwijgend overschrijven.

**Response `200`:** bijgewerkt kaart-object

**Foutcodes:**
- `400` — vraag/antwoord boven de maximale lengte (max 10000 tekens) of met een nulbyte erin
- `404` — kaart niet gevonden (ook bij een malformed id)
- `409` — conflict: de server heeft een nieuwere versie
  ```json
  { "error": "stale_write", "current": { /* huidig kaart-object */ } }
  ```

---

### POST `/cards/:id/split`
Een kaart met de hand splitsen (gratis, geen AI). De oude kaart **blijft bestaan als deel 1** (zelfde id), de andere delen zijn nieuwe kaarten direct erachter. Ieders voortgang blijft altijd behouden: elk nieuw deel krijgt van iedere gebruiker een kopie (log, scores, kern, "doet niet mee"). Verder krijgen de nieuwe delen het blok, de spraakinstellingen en de afhankelijkheden (kaart en blok, beide kanten op). Een AI-splitsing accepteren doet precies hetzelfde.

**Body:**
```json
{
  "base": { "question": "…", "answer": "…", "media": [{ "side": "question", "id": "…" }] },
  "parts": [
    { "question": "…", "answer": "…", "media": [{ "side": "question", "id": "…" }] },
    { "question": "…", "answer": "…" }
  ]
}
```
- `base` — de kaart zoals de bewerker hem zag; `media` weglaten = geen foto's of geluid.
- `parts` — 2 t/m 20, onderling verschillend. `media` kiest uit wat er op de oude kaart staat; wat geen deel krijgt, verdwijnt.

De controle (`answer_check`) van deel 1 vervalt als zijn tekst verandert. Een nieuw deel heeft nog geen vertalingen en doet, net als elke nieuwe kaart, in een vertaling pas mee als het vertaald is; tot dan houdt deel 1 daar zijn oude vertaling (`"stale": true`).

**Response `200`:** `{ "cards": [...], "deleted_card_ids": [], "created_card_ids": ["uuid"], "deck_id": "uuid", "deck_blocks"?: [...] }` — `cards` is deel 1, de nieuwe delen en elke andere kaart die meeveranderde (afhankelijkheden, plek), met de eigen voortgang. `deck_blocks` alleen als de blokken veranderden.

**Fouten:**
- `400` — ongeldige delen, of media die niet op de oude kaart staan
- `403` `quota_exceeded`
- `404` — kaart niet gevonden of geen schrijfrecht
- `409` `card_changed` (`current`) — de kaart is niet meer wat in `base` staat

**Realtime:** `card_created` (met de eigen voortgang van elke ontvanger), `card_updated`, en `deck_updated` als de blokken veranderden.

---

### PUT `/cards/:id/dependencies`
Vervangt de voorwaarden van een kaart (AI_PLAN.md §1, ORDER_PLAN.md §1.4): kaarten (`depends_on`) en blokken (`depends_on_blocks`, migratie 045). Elke voorwaarde is een **poort** (besluit 2026-11-30): een nieuwe kaart komt pas in een sessie als al haar voorwaarden gekend zijn (de client). Voorwaarden zijn altijd **broers en zussen**: kaarten op dezelfde plek (hetzelfde blok, of allebei los — de wortel is ook een plek) en blokken met die plek als ouder. Geen cyclus, ook niet via blokken. Schrijfrecht op het deck van de kaart is vereist.

**Body:** `{ "depends_on": ["uuid", …], "depends_on_blocks"?: ["uuid", …] }` — set-replace; een lege lijst wist. `depends_on_blocks` weglaten laat die set staan. Samen maximaal **50**, dubbele ids worden gededupliceerd.

**Response `200`:** het bijgewerkte kaart-object.

Elk kaart-object (hier, in `GET /cards`, in `/sync/changes` en in de `card_*`-events) draagt de velden **`depends_on`** (kaart-ids) en **`depends_on_blocks`** (blok-ids), leeg als de kaart nergens van afhangt, en **`sort_key`** (plek binnen zijn blok, `null` = staart). Wordt een voorwaarde verwijderd, dan verdwijnt hij uit de `depends_on` van de kaarten die ervan afhingen; die krijgen een nieuwe `updated_at` en komen dus mee in de delta-sync.

**Fouten:**
- `400` — `depends_on` is geen array van kaart-ids, of meer dan 50
- `400` `dependency_cycle` — de kaart zou (indirect) van zichzelf afhangen
- `400` `dependency_unknown_card` — een id is geen (levende) kaart uit hetzelfde deck
- `400` `dependency_other_block` — een voorwaardekaart staat op een andere plek dan de kaart
- `400` `dependency_not_sibling` — een voorwaardeblok staat op een andere plek dan de kaart
- `400` `block_unknown` — een voorwaardeblok bestaat niet in het deck
- `403` — geen schrijfrecht op het deck
- `404` — kaart niet gevonden

**Realtime:** `card_updated`.

---

### POST `/cards/set-block`
Zet kaarten in een **blok** (AI_PLAN.md §1b), of maakt ze los. Elk kaart-object draagt het veld **`block_id`** (uuid of `null` = los); het blok zelf staat in `blocks` van het deck.

**Body:** `{ "card_ids": ["uuid", …], "block_id": "uuid" | null }` — 1–500 kaarten, allemaal uit **één deck** waar je schrijfrecht op hebt; `block_id` moet in `blocks` van dat deck staan.

Een kaart die echt van blok wisselt verliest zijn `sort_key` (hij komt in de staart, op aanmaakdatum). Afhankelijkheden die daarna niet meer tussen broers en zussen liggen worden verwijderd, alle soorten (een trigger bewaakt kaart→kaart ook in de database). Voor verhuizen naar een bepaalde plek: `POST /decks/:id/arrange`.

**Response `200`:** array van gewijzigde kaartrijen (mét `depends_on`), ook van kaarten die alleen een afhankelijkheid verloren.

**Fouten:**
- `400` — `card_ids` leeg, te veel of geen ids; `block_id` geen uuid of `null`; kaarten uit meerdere decks
- `400` `block_unknown` — het blok staat niet in het deck
- `404` — een kaart bestaat niet of je hebt geen schrijfrecht

**Realtime:** `card_updated` met de gewijzigde rijen.

---

### DELETE `/cards/:id`
Soft-delete: zet `deleted_at` op de huidige tijd. De kaart verschijnt niet meer in normale GET-responses, maar wel in `/sync/changes`.

**Cascade:** het voortgangsrecord van deze kaart wordt mee-gesoftdelete (`deleted_at` gezet). Het verschijnt daarmee in `/sync/changes` met `deleted_at != null` — behandel het als "verwijder het lokale voortgangsrecord" (zoals bij een progress-reset). Hierdoor telt een verwijderde kaart ook niet meer mee in de core-stats (`/review/core/summary`).

**Response `200`:**
```json
{ "message": "Card deleted" }
```

**Foutcodes:**
- `404` — kaart niet gevonden

---

### POST `/cards/bulk-delete`
Meerdere kaarten tegelijk soft-deleten (max **500** ids per request), in één transactie. Per kaart exact dezelfde semantiek als `DELETE /cards/:id`, inclusief de cascade: het voortgangsrecord van elke verwijderde kaart wordt mee-gesoftdelete, zodat het via `/sync/changes` en de core-stats correct verdwijnt.

**Idempotent en tolerant:** ids die niet bestaan, al soft-deleted zijn of in een deck zitten waar de gebruiker geen schrijfrecht op heeft worden **stilzwijgend genegeerd** (zelfde stijl als het `ids`-filter van `GET /stats/decks`). Er komt géén `404` voor individuele ids — bij een `200` mag de client de hele batch als geslaagd behandelen. Een tweede call met dezelfde ids geeft gewoon `200` met `"deleted": 0`.

**Request body:**
```json
{
  "card_ids": ["uuid", "uuid", "uuid"]
}
```

**Response `200`:**
```json
{
  "deleted": 3,
  "ids": ["uuid", "uuid", "uuid"]
}
```
`ids` bevat de ids die daadwerkelijk verwijderd zijn (genegeerde ids ontbreken).

**Realtime:** er wordt **één** `card_deleted`-event gebroadcast met als payload een array van `{ "id": "uuid", "deck_id": "uuid", "deleted_at": "…" }`-objecten voor alle daadwerkelijk verwijderde kaarten. Genegeerde ids zitten niet in de array; wordt er niets verwijderd, dan komt er geen event.

**Foutcodes:**
- `400` — `card_ids` ontbreekt, is leeg, of bevat meer dan 500 ids

---

### POST `/cards/restore`
Verwijderde kaarten terugzetten ("Ongedaan maken" in de deck-editor), max **500** ids per request. Dezelfde kaart-id, met ieders voortgang zoals die bij het verwijderen was. Kan tot **7 dagen** na het verwijderen en alleen met schrijfrecht op het deck. Afhankelijkheden komen niet terug: de client zet ze daarna zelf (`PUT /cards/:id/dependencies`, `POST /decks/:id/arrange`). Een eigen foto of geluid is bij het verwijderen al gewist en gaat dan van de kaart af.

**Request body:** `{ "card_ids": ["uuid"] }`

**Response `200`:** `{ "restored_ids": ["uuid"], "cards": [...] }`. `cards` zijn alle gevraagde kaarten die er nu zijn (ook die al leefden: herhalen mag), in de vorm van `GET /review/deck/:id`. Een id dat ontbreekt kon niet terug.

**Realtime:** `card_created`, met bij ieder zijn eigen voortgang.

**Foutcodes:** `400` ongeldige `card_ids`; quotafout als de eigenaar aan zijn maximum aantal kaarten zit.

---

## Review / Spaced Repetition (`/review`) 🔒

De frontend berekent zelf de SRS-logica (score, volgende due_date) en stuurt het resultaat op naar de backend. De backend slaat de voortgang op en beantwoordt vragen over welke kaarten wanneer herhaald moeten worden.

Sinds SRS v3 is `due_date` een **volledige ISO-8601 UTC-timestamp op een heel uur** (kolomtype `timestamptz`, migratie 021); kaarten verlopen daardoor per uur i.p.v. per dag. De vergelijking is overal `due_date <= NOW()`. Een kale `YYYY-MM-DD` van een oudere client blijft geaccepteerd en wordt gelezen als 00:00 UTC.

---

### GET `/review/due`
Kaarten die nu herhaald moeten worden (`due_date <= nu`), gesorteerd op oudste due_date. Max 50 per keer.

**Query params:**
- `deck_id` (optioneel) — filter op een specifiek deck
- `core=true` (optioneel) — alleen core-kaarten

**Response `200`:** array van kaarten inclusief voortgangsdata
```json
[
  {
    "id": "uuid",                    // kaart-id
    "deck_id": "uuid",
    "question": "...",
    "answer": "...",
    "created_at": "...",
    "updated_at": "...",
    "progress_id": "uuid",           // id van het voortgangsrecord
    "remote_score": 2,
    "stable_score": 3,
    "recent_score": 1,               // null als nog geen voortgang
    "due_date": "2024-01-01T14:00:00.000Z",
    "repetitions": "...",
    "is_core": true,
    "progress_updated_at": "..."
  }
]
```

---

### GET `/review/new`
Kaarten in een deck die nog nooit zijn beantwoord (geen record of lege `repetitions`). Max 50.

**Query params:**
- `deck_id` (verplicht)

**Response `200`:** array van kaart-objecten (zonder voortgangsdata)

**Foutcodes:**
- `400` — `deck_id` ontbreekt

---

### GET `/review/deck/:deck_id`
Alle kaarten in een deck, inclusief voortgangsdata. Kaarten zonder voortgang hebben `null` voor voortgangsvelden.

**Response `200`:**
```json
[
  {
    "id": "uuid",                    // kaart-id
    "deck_id": "uuid",
    "question": "...",
    "answer": "...",
    "created_at": "...",
    "updated_at": "...",
    "progress_id": "uuid",           // null als nog nooit geoefend
    "remote_score": 2,                  // null als nog nooit geoefend
    "stable_score": 3,                  // null als nog nooit geoefend
    "recent_score": 1,                  // null als nog nooit geoefend
    "due_date": "...",               // null als nog nooit geoefend
    "repetitions": "...",          // null als nog nooit geoefend
    "is_core": false,           // null als nog nooit geoefend
    "progress_updated_at": "..."     // null als nog nooit geoefend
  }
]
```

---

### GET `/review/deck/:deck_id/scores` 🔒
Lichte score-index van alle kaarten in één deck — alleen de scores en types per kaart, zonder kaart-tekst. Bedoeld om deck-gemiddelden exact te berekenen zonder de volledige kaartdata te laden. Read-only, niet gepagineerd, gesorteerd op `card_id`.

Bevat ook nog-nieuwe kaarten (`is_new = true`); voor die kaarten zijn de scores `null`.

**Response `200`:** array van score-objecten — één per kaart
```json
[
  {
    "card_id": "uuid",
    "deck_id": "uuid",
    "is_core": true,        // type-aanduiding (false als nog geen voortgangsrecord)
    "is_new": false,        // true = geen actief voortgangsrecord OF lege repetitions
    "remote_score": 2,      // null wanneer is_new = true
    "stable_score": 3,      // null wanneer is_new = true
    "recent_score": 1       // null wanneer is_new = true
  }
]
```

**Foutcodes:**
- `403` — het deck is niet van deze gebruiker
- `404` — het deck bestaat niet (of is verwijderd)

---

### GET `/review/progress/:card_id` 🔒
Eén kaart inclusief voortgangsdata, in exact dezelfde rijvorm als een element van GET `/review/deck/:deck_id` (dezelfde `FlashCard.fromJson`). Bedoeld voor de save_progress-merge in de client: die heeft vóór het uploaden van een review-antwoord alleen het server-log (`repetitions`) van déze kaart nodig, niet het complete deck.

**Response `200`:** één object (geen array) met dezelfde velden als `/review/deck/:deck_id`; voortgangsvelden zijn `null` als de kaart nog nooit geoefend is (of de voortgang gereset is).

**Foutcodes:**
- `403` — de kaart is niet van deze gebruiker
- `404` — de kaart bestaat niet (of is verwijderd, of het id is geen geldig uuid)

---

### POST `/review/progress`
Sla de voortgang op na het beantwoorden van een kaart. Ondersteunt twee modi:

**Modus 1 — volledige upsert** (na het beantwoorden van een kaart):
```json
{
  "card_id": "uuid",                        // verplicht
  "remote_score": 2,                        // verplicht — long-term (remote) score
  "stable_score": 3,                        // optioneel, standaard 0 — short-term (stable) score
  "recent_score": 1,                        // optioneel — weggelaten = bestaande waarde blijft staan
  "due_date": "2024-02-01T14:00:00.000Z",   // verplicht — ISO-8601 UTC-timestamp op een heel uur (kale YYYY-MM-DD van oudere clients → 00:00 UTC)
  "repetitions": "...",                     // optioneel, standaard "" — intern formaat (max 4000 tekens), backend slaat op en geeft terug zonder te interpreteren
  "is_core": true,                          // optioneel — als weggelaten blijft de bestaande waarde behouden (eerste keer: false)
  "longest_in_streak_hours": 168,           // optioneel — langste verdiende gap (uren) in de huidige goed-streak (EXAM_PLAN.md); weggelaten = bestaande waarde blijft staan
  "client_updated_at": "2024-01-01T00:00:00.000Z"  // optioneel — echo van de server-versie waarop deze write gebaseerd is (zie conflictcheck)
}
```
Werkt als upsert. `is_core` wordt alleen overschreven als het expliciet meegestuurd wordt. Modus 1 broadcast **geen** WebSocket-event; andere apparaten halen de wijziging op via `/sync/changes`.

**Modus 2 — alleen `is_core` aanpassen:**
```json
{
  "card_id": "uuid",                        // verplicht
  "is_core": true,                          // verplicht
  "client_updated_at": "2024-01-01T00:00:00.000Z"  // optioneel
}
```
Werkt als update — past alleen `is_core` aan op een bestaand voortgangsrecord. Alle andere velden blijven ongewijzigd.

Als `client_updated_at` meegestuurd wordt en de server heeft een nieuwere versie, wordt `409` teruggegeven. De conflict-check en de write zijn atomair (rij-lock in één transactie): twee apparaten die tegelijk schrijven kunnen elkaars voortgang niet meer stilzwijgend overschrijven.

Stuur als `client_updated_at` de **server-versie** waarop de write gebaseerd is: de `progress_updated_at` uit GET `/review/progress/:card_id` (of `updated_at` uit een eerdere POST-response) — géén device-kloktijd. De check is daarmee een zuivere compare-and-swap (servertijd vs. servertijd, klokverschillen irrelevant): rij ongewijzigd → geaccepteerd; tussentijds door een ander device beschreven → `409` met `current`, waarna de client server- en lokale log merge't. Alleen weglaten bij een eerste write (nog geen voortgangsrecord om te bewaken). Het reviewmoment zelf hoeft niet apart meegestuurd te worden: dat zit op dagniveau in de `repetitions`-log.

**Response `200`:** voortgangsobject
```json
{
  "id": "uuid",
  "user_id": "uuid",
  "card_id": "uuid",
  "remote_score": 2,
  "stable_score": 3,
  "due_date": "2024-02-01T14:00:00.000Z",
  "repetitions": "...",
  "is_core": true,
  "longest_in_streak_hours": 168,           // null zolang nooit aangeleverd (oude client / nooit beantwoord)
  "updated_at": "2024-02-01T00:00:00.000Z",
  "deleted_at": null
}
```

De backend interpreteert `longest_in_streak_hours` niet (client-owned, de v3-scheduler berekent hem); hij wordt opgeslagen voor examen-readiness ("dekt de bewezen retentie de resterende tijd tot het examen?") en komt terug in `/sync/changes` en de `/review/*`-reads.

**Foutcodes:**
- `400` — ontbrekende of ongeldige velden: scores moeten integers binnen de smallint-range zijn, `due_date`/`client_updated_at` geldige datums/timestamps, `repetitions` max 4000 tekens, `is_core` een boolean, `longest_in_streak_hours` een integer 0–200000
- `403` — kaart is niet van deze gebruiker
- `404` — kaart niet gevonden (malformed card_id), of (modus 2) nog geen voortgangsrecord voor deze kaart
- `409` — conflict: de server heeft een nieuwere versie
  ```json
  { "error": "stale_write", "current": { /* huidig voortgangsobject */ } }
  ```

---

### POST `/review/progress/inactive` 🔒

Kaarten uit- of aanzetten ("doet niet mee", migratie 062, [CARD_INACTIVE_PLAN.md](CARD_INACTIVE_PLAN.md)). Dit gaat alleen over je eigen voortgangsrij.

```json
{ "card_ids": ["uuid", "..."], "inactive": true }
```

- `card_ids`: 1 tot 2000 kaarten, bijvoorbeeld een heel blok. `inactive`: verplicht, een boolean.
- Heeft een kaart nog geen voortgang, dan krijgt hij een rij (scores 0, `repetitions` leeg, zodat hij nieuw is). Een gereset rij (`deleted_at`) begint opnieuw; `is_core` blijft staan.
- Kaarten zonder leestoegang, en kaarten die weg zijn, worden overgeslagen.
- Antwoord `200`: `{ "progress": [rij + deck_id, ...], "skipped": ["uuid", ...] }`. Je andere apparaten krijgen de rijen via WebSocket als `inactive_set`.

Een kaart met `inactive = true` doet nergens meer mee: niet in `/review/due`, `/review/new`, `/review/core*` en de tellingen van `/review/decks/summary` en `/sync/changes`. De rijvormen (`/review/deck/:id`, `/review/progress/:id`, `/review/core`, sync-`progress`) dragen `inactive` mee.

Komt er een kaart bij in een blok, of verhuist hij erheen, en staan bij een gebruiker alle andere levende kaarten van dat blok uit, dan zet de database hem voor die gebruiker ook uit. Losse kaarten (`block_id` null) gelden als één blok. Dit gebeurt met een trigger uit 062.

### DELETE `/review/progress/:card_id` 🔒
Reset de voortgang van één kaart voor de ingelogde gebruiker (soft-delete van het voortgangsrecord). De kaart zelf blijft bestaan en telt daarna weer als "nieuw".

Idempotent: ook als er geen (actief) voortgangsrecord was, is de response `200`.

**Response `200`:**
```json
{ "message": "Progress reset" }
```

**Foutcodes:**
- `403` — kaart is niet van deze gebruiker
- `404` — kaart bestaat niet

**Sync naar andere apparaten:** het voortgangsrecord krijgt `deleted_at` gezet en verschijnt daarmee in `/sync/changes`. Clients moeten een progress-record met `deleted_at != null` behandelen als "verwijder het lokale voortgangsrecord van deze kaart". **Let op:** de overige velden van zo'n record (`remote_score`, `due_date`, `repetitions`, …) bevatten nog de oude waarden van vóór de reset — die dus niet toepassen. Daarnaast wordt realtime het WebSocket-event `progress_deleted` gebroadcast.

Een nieuwe review van dezelfde kaart (POST `/review/progress`) maakt het record weer actief (`deleted_at` wordt `null`); de server behoudt daarbij de bestaande `is_core`-waarde van het record, tenzij `is_core` expliciet wordt meegestuurd.

---

### DELETE `/review/progress/:card_id/all` 🔒
Zelfde reset, maar voor **iedereen die het deck heeft** — de eigenaar en alle actieve recipients. Bedoeld voor het moment dat de vraag inhoudelijk verandert: de statistieken van alle deelnemers slaan dan nergens meer op.

Vereist **bewerkrecht** op het deck (`can_edit`) — hetzelfde recht dat nodig is om de vraag zelf aan te passen. Idempotent: ook zonder actieve voortgangsrecords is de response `200`.

**Response `200`:**
```json
{ "message": "Progress reset", "affected": 3 }
```

`affected` = het aantal voortgangsrecords dat is gereset (over alle gebruikers heen).

**Foutcodes:**
- `403` — wel leestoegang tot het deck, geen bewerkrecht
- `404` — kaart bestaat niet, of de gebruiker heeft geen leestoegang

**Sync naar andere apparaten:** identiek aan de reset hierboven, maar per getroffen gebruiker: elk record krijgt `deleted_at` en verschijnt in díe gebruiker zijn `/sync/changes`; elk getroffen account krijgt realtime zijn eigen `progress_deleted`-event.

---

### GET `/review/core/summary`
Overzicht van alle core-kaarten (`is_core = true`) van de gebruiker (over alle decks). Kaarten uit **inactieve** decks (`inactive = true`) en uit soft-deleted decks tellen **niet** mee. `core_only` speelt hier geen rol.

**Response `200`:**
```json
{
  "total_core_count": "14",     // totaal aantal core-kaarten
  "due_count": "3",             // core-kaarten met due_date <= nu
  "avg_remote_score": "2.71",   // gemiddelde remote_score (null als geen core-kaarten)
  "avg_stable_score": "1.50",   // gemiddelde stable_score (null als geen core-kaarten)
  "avg_recent_score": "1.20"    // gemiddelde recent_score (null als geen core-kaarten)
}
```

---

### GET `/review/core/scores` 🔒
Lichte score-index van alle core-kaarten (`is_core = true`) van de gebruiker, over alle decks. Zelfde vorm als `/review/deck/:deck_id/scores`. Bedoeld om het core-gemiddelde exact te berekenen zonder de volledige kaartdata te laden. Read-only, niet gepagineerd, gesorteerd op `card_id`. Kaarten uit **inactieve** decks (`inactive = true`) en uit soft-deleted decks worden **niet** teruggegeven; `core_only` heeft geen effect.

Bevat ook core-kaarten die nog nieuw zijn (`is_new = true`); voor die kaarten zijn de scores `null`.

**Response `200`:** array van score-objecten — één per core-kaart
```json
[
  {
    "card_id": "uuid",
    "deck_id": "uuid",
    "is_core": true,        // altijd true in deze response
    "is_new": false,        // true = lege repetitions (nog nooit beantwoord)
    "remote_score": 2,      // null wanneer is_new = true
    "stable_score": 3,      // null wanneer is_new = true
    "recent_score": 1       // null wanneer is_new = true
  }
]
```

---

### GET `/review/core` 🔒
Incrementele core-delta: de core-kaarten van de gebruiker (over alle decks) waarvan de voortgang is **gewijzigd sinds `since`**. Zelfde stijl als `/sync/changes` — niet de volledige lijst, alleen het verschil — en bedoeld om de core-set in de client incrementeel bij te werken. Read-only, niet gepagineerd.

**Query params:**
- `since` (optioneel) — ISO 8601 timestamp. Alleen records met `progress.updated_at > since` worden teruggegeven. Leeg of weggelaten = epoch, dus de eerste sync geeft alle huidige core-kaarten terug.

Er wordt **niet hard op `is_core` gefilterd**: per kaart komt de actuele `is_core` mee. `is_core = true` → kaart toevoegen aan / bijwerken in de core-set; `is_core = false` → kaart is geen core meer en mag uit de core-set verwijderd worden.

Kaarten uit **inactieve** decks (`inactive = true`) en uit soft-deleted decks worden **niet** teruggegeven (consistent met `/review/core/summary` en `/review/core/scores`). Let op: het inactief maken van een deck bumpt alleen `decks.updated_at`, niet `progress.updated_at`, dus zo'n deck verdwijnt niet via déze delta uit de core-set — de client leert de inactief-status via `/sync/changes` en filtert de core-set daar lokaal op. `core_only` heeft geen effect op dit endpoint.

De kaart-objecten hebben exact dezelfde veldnamen als `/review/due` en `/review/deck/:deck_id` (dezelfde `FlashCard.fromJson`).

**Response `200`:** object met `cards` (delta) + `server_time` (volgend watermerk)
```json
{
  "cards": [
    {
      "id": "uuid",
      "deck_id": "uuid",
      "question": "...",
      "answer": "...",
      "created_at": "...",
      "updated_at": "...",
      "progress_id": "uuid",
      "remote_score": 2,
      "stable_score": 3,
      "recent_score": 1,
      "due_date": "2024-01-01T14:00:00.000Z",
      "repetitions": "...",
      "is_core": true,                  // true = in core-set, false = uit core-set
      "progress_updated_at": "..."
    }
  ],
  "server_time": "2026-05-09T12:00:00.000Z"
}
```
Geen wijzigingen sinds `since` → `"cards": []` met status `200`, plus de actuele `server_time`. De client stuurt `server_time` mee als `since` bij de volgende call. Filter en `server_time` gebruiken dezelfde tijdsbron (DB-klok), zodat er geen wijzigingen tussen twee calls in wegvallen.

> **Overlap-venster:** `server_time` wordt vóór de data-query genomen en staat bewust enkele seconden (default 5, `SYNC_WATERMARK_OVERLAP_SECONDS`) in het verleden. Writes die rond het query-moment committen vallen daardoor gegarandeerd binnen het volgende delta-venster — maar rijen uit die laatste seconden kunnen dus **dubbel** geleverd worden. De client moet deltas idempotent verwerken (upsert op id); dat deed hij al.

**Full-resync-signaal:** net als `/sync/changes` heeft dit endpoint een resync-horizon (`SYNC_RESYNC_HORIZON_DAYS`, default 75 d). `/review/core` signaleert core-verwijderingen via `is_core = false`-flips; is `since` ouder dan de horizon — of ontbreekt/leeg (epoch, dus eerste sync) — dan kan zo'n flip al gepurged zijn. De server geeft dan **geen delta** maar:

```json
{ "full_resync": true, "server_time": "2026-05-09T12:00:00.000Z" }
```

De client moet dan zijn lokale core-set wegdoen en die volledig opnieuw opbouwen (bijv. via `/review/core/scores`), en `server_time` als nieuwe `since` bewaren. Een normale delta-response bevat het veld `full_resync` **niet**.

**Foutcodes:**
- `400` — `since` meegegeven maar geen geldige ISO 8601

---

### GET `/review/decks/summary`
Overzicht van alle decks met het aantal due kaarten en nieuwe kaarten. Handig voor het dashboard.

**Response `200`:**
```json
[
  {
    "id": "uuid",
    "title": "Frans vocabulaire",
    "tags": ["Frans", "vocabulaire"],
    "inactive": false,         // gearchiveerd? client verbergt dan het deck; sinds juli 2026 tellen ook de core-kaarten niet meer mee in /review/core*
    "core_only": false,        // "alleen kernkaarten" van de kijker (ontvanger: de eigen keuze)
    "description": null,
    "is_public": false,
    "blocked_at": null,        // geblokkeerd door een moderator
    "due_count": "5",          // kaarten met due_date <= nu
    "new_count": "12",         // kaarten die nog nooit zijn beantwoord (repetitions leeg of geen record)
    "total_count": "20",       // totaal aantal kaarten in het deck
    "core_total_count": "3",   // totaal aantal core-kaarten in het deck (is_core = true, incl. nieuwe)
    "core_due_count": "1",     // core-kaarten met due_date <= nu (al beoordeeld)
    "core_new_count": "1",     // core-kaarten die nog nieuw zijn (nooit beantwoord)
    "avg_remote_score": "2.71",   // gemiddelde remote_score van geoefende kaarten (null als geen)
    "avg_stable_score": "1.50",   // gemiddelde stable_score van geoefende kaarten (null als geen)
    "created_at": "2024-01-01T00:00:00.000Z", // aanmaakdatum van het deck
    "last_reviewed_at": "2026-05-20"          // datum van de meest recente review-sessie (null als nooit)
  }
]
```

---

## Sync (`/sync`) 🔒

### GET `/sync/changes`
Geeft alle decks, kaarten en voortgangsrecords terug die gewijzigd zijn na `since`. Inclusief soft-deleted items (zodat de client lokaal kan verwijderen). Omvat naast eigen decks ook **met mij gedeelde decks** (zie [Delen](#delen--publieke-bibliotheek-🔒)); progress blijft strikt van de ingelogde gebruiker. Daarnaast bevat elke delta een **`exams`-snapshot**: de volledige actuele set toegankelijke examens (zie de noot onder de response).

**Deck-rijen en tallies.** Een deck komt in de delta als de deck-rij zelf wijzigde (ook tombstones), als zijn share-rij wijzigde, **of als een van zijn kaarten of de eigen voortgang daarop wijzigde sinds `since`**. Elke deck-rij draagt de tallies van de kijker (`total_count`, `new_count`, `due_count`, plus de `core_*`-tellingen), identiek berekend aan `/review/decks/summary`. Zo kan de client na een delta zijn dashboard bijwerken zonder de summary opnieuw op te halen — ook voor decks waarvan de kaarten niet lokaal staan.

**Query params:**
- `since` (optioneel) — ISO 8601 timestamp, bijv. `2026-05-01T00:00:00.000Z`
- `snapshots` (optioneel) — kommagescheiden uit `contacts`, `groups`. Levert die lijst(en) **integraal** mee als extra veld (`contacts`, `groups`), in dezelfde objectvorm als `GET /contacts` en `GET /groups`. Bedoeld voor sessiestart en na lang offline: de client vervangt zijn cache en leunt daarna op de `contact_*`/`group_*`-events. Onbekende namen worden genegeerd; zonder deze param ontbreken de velden. Bij een `full_resync`-antwoord komen ze niet mee.
- `tz` (optioneel) — tijdzone van de client als verschil met UTC in minuten, met per klokwissel `epoch-seconden:verschil`, oplopend: `60,1774746000:120,1792890000:60`. Met `tz` bevat het antwoord (ook bij `full_resync`) het veld **`due_days`**, zie hieronder.
- `due_since` (optioneel) — eigen cursor voor `due_days`: de `server_time` van het laatste antwoord dat `due_days` bevatte. Weg, leeg of ouder dan de resync-horizon = alles.

**Full-resync-signaal:** soft-deleted rijen (tombstones) worden server-side maar een beperkte tijd bewaard (`TOMBSTONE_RETENTION_DAYS`, default 90 d) en daarna hard verwijderd. Is `since` ouder dan de resync-horizon (`SYNC_RESYNC_HORIZON_DAYS`, default 75 d) — of ontbreekt/leeg, zoals bij een nieuwe installatie — dan kunnen er in dat venster al deletes gepurged zijn die de client nooit gezien heeft. De server geeft dan **geen delta** maar:

```json
{ "full_resync": true, "server_time": "2026-05-09T12:00:00.000Z" }
```

De client moet in dat geval zijn lokale state wegdoen en een **volledige** load doen (alle decks/kaarten/voortgang opnieuw ophalen), en `server_time` als nieuwe `since`-cursor bewaren. `server_time` komt uit de DB-klok, gelijk aan de normale response. Een delta-response (zie hieronder) bevat het veld `full_resync` **niet**.

**Response `200`:**
```json
{
  "server_time": "2026-05-09T12:00:00.000Z",
  "decks": [
    {
      "id": "uuid",
      "user_id": "uuid",
      "title": "Frans vocabulaire",
      "description": "...",
      "is_public": false,
      "inactive": false,
      "core_only": false,
      "tags": ["frans"],
      "created_at": "...",
      "updated_at": "...",
      "deleted_at": null,
      "role": "owner",           // "owner" | "recipient"
      "owner_username": "niels",
      "can_edit": true,          // stuurt alle bewerk-guards in de client
      "total_count": "12",       // kaarten in het deck (zoals /review/decks/summary)
      "new_count": "4",          // kaarten zonder voortgang
      "due_count": "2",          // kaarten met due_date <= nu
      "core_total_count": "3",   // totaal aantal core-kaarten in het deck (is_core = true)
      "core_due_count": "1",     // core-kaarten met due_date <= nu
      "core_new_count": "1"      // core-kaarten die nog nooit beoordeeld zijn
    }
  ],
  "cards": [
    {
      "id": "uuid",
      "deck_id": "uuid",
      "question": "...",
      "answer": "...",
      "created_at": "...",
      "updated_at": "...",
      "deleted_at": null
    }
  ],
  "progress": [
    {
      "id": "uuid",
      "user_id": "uuid",
      "card_id": "uuid",
      "deck_id": "uuid",                // deck van de kaart, zodat de client de juiste tallies bijwerkt
      "remote_score": 2,
      "stable_score": 3,
      "due_date": "...",
      "repetitions": "...",
      "is_core": true,
      "longest_in_streak_hours": 168,   // null zolang nooit aangeleverd
      "updated_at": "...",
      "deleted_at": null
    }
  ],
  "removed_deck_ids": ["uuid"],
  "exams": [ { /* examen-object, zie hoofdstuk Examens */ } ]
}
```

> **Gedeelde decks in de delta:** accepteer je een deck-uitnodiging, volg je een publiek deck of voeg je een groepsdeck toe, dan komt het deck **én al zijn kaarten integraal** mee in de eerstvolgende delta — ook al zijn hun `updated_at`'s ouder dan `since` (het nieuw-gedeeld-venster kijkt naar de share-rij). Een nog niet geaccepteerde uitnodiging reist **niet** mee. Voor recipients bevatten `inactive` en `core_only` de eigen stand (share-state), niet die van de eigenaar, en `can_edit` het effectieve edit-recht — een toggle door de eigenaar (`PUT /decks/:id/permissions/:user_id`) bumpt de share-rij en brengt het deck dus vanzelf met de nieuwe `can_edit` in de delta.
>
> **`removed_deck_ids`:** decks waarvoor de toegang sinds `since` is **ingetrokken** (revoke door de eigenaar, zelf ontvolgd, kick uit een groep, groep opgeheven). Er is dan geen tombstone — het deck bestaat nog bij de eigenaar. De client verwijdert deck + kaarten + eigen progress lokaal. Alleen decks zonder énige resterende toegangsbron staan erin. Bij `full_resync` is dit veld irrelevant (de client herbouwt toch alles). Oudere clients mogen het veld negeren.

> **`exams` is een snapshot, geen delta:** dit veld bevat bij élke aanroep de **volledige** set examens waar de gebruiker nu toegang toe heeft (eigen + van actieve groepslidmaatschappen), ongeacht `since`. De client vervangt zijn lokale examens-box integraal (set-replace). Verwijderde examens en toegangsverlies (groep verlaten/gekickt/opgeheven) hebben dus geen tombstones of removed-lijst nodig: wat er niet meer in staat, bestaat lokaal niet meer. Oudere clients mogen het veld negeren.
>
> **Progress-resets:** een progress-record met `deleted_at != null` betekent dat de voortgang van die kaart gereset is (via DELETE `/review/progress/:card_id`, mogelijk op een ander apparaat). Verwijder dan het lokale voortgangsrecord; de kaart telt weer als nieuw.

> **`due_days` (planning per dag, alleen met `tz`):** `{ "day": "2026-12-24", "full": false, "decks": { "<deck_id>": { "all": { "0": 14, "1": 9 }, "core": { "1": 2 } } } }`. Per deck het aantal kaarten dat op een lokale dag due is; de sleutel is het aantal dagen na `day`, achterstand telt op `0`, nieuwe en uitgezette kaarten tellen niet. `core` ontbreekt zonder kernkaarten. `full: true` = alle decks met een planning (vervang alles); anders alleen decks waarvan kaarten, eigen voortgang, taalkeuze of deelrij sinds `due_since` wijzigden, met een lege `all` als er niets meer gepland staat. De client bewaart dit voor decks waarvan de kaarten niet lokaal staan. Bij een andere tijdzone, of om alles te verversen, laat hij `due_since` weg.

> **Overlap-venster:** `server_time` wordt vóór de data-queries genomen en staat bewust enkele seconden (default 5, `SYNC_WATERMARK_OVERLAP_SECONDS`) in het verleden. Writes die rond het query-moment committen vallen daardoor gegarandeerd binnen het volgende delta-venster — maar rijen uit die laatste seconden kunnen dus **dubbel** geleverd worden. De client moet deltas idempotent verwerken (upsert op id); dat deed hij al.

**Foutcodes:**
- `400` — `since` of `due_since` meegegeven maar geen geldig ISO 8601-formaat, of ongeldige `tz`

---

## Statistieken (`/stats`) 🔒

Alle stats-endpoints vereisen authenticatie. Data is altijd gefilterd op de ingelogde gebruiker.

---

### POST `/stats/update`
Verwerk één beantwoorde kaart: tel delta's op in `deck_stats`. Wordt per kaart aangeroepen direct na het beantwoorden.

**Request body:**
```json
{
  "date": "2026-05-14",       // verplicht — lokale datum van de gebruiker (YYYY-MM-DD)
  "deck_id": "uuid",          // verplicht

  "deck_delta": {             // verplicht — counters (0 of 1) + huidige gemiddelde scores van dit deck
    "cards_practiced": 1,
    "cards_correct_first_try": 1,
    "core_cards_practiced": 0,
    "core_correct_first_try": 0,
    "cards_added": 48,               // optioneel — kaarten die deze dag in dit deck kwamen (telt op; weglaten = 0)
    "cards_removed": 0,              // optioneel — kaarten die deze dag uit dit deck gingen (telt op; weglaten = 0)
    "total_cards": 42,               // optioneel — absoluut aantal kaarten in dit deck (overschrijft; weglaten = onveranderd)
    "total_core_cards": 18,          // optioneel — absoluut aantal core-kaarten in dit deck (overschrijft; weglaten = onveranderd)
    "avg_remote_score": 3.40,        // actuele gemiddelde remote_score over alle kaarten (overschrijft)
    "avg_stable_score": 1.80,        // actuele gemiddelde stable_score over alle kaarten (overschrijft)
    "avg_recent_score": 2.10,        // optioneel — gemiddelde recent_score over alle kaarten (weglaten = onveranderd)
    "avg_core_remote_score": 3.80,   // optioneel — gemiddelde remote_score over alleen core-kaarten
    "avg_core_stable_score": 2.40,   // optioneel — gemiddelde stable_score over alleen core-kaarten
    "avg_core_recent_score": 2.90    // optioneel — gemiddelde recent_score over alleen core-kaarten
  }
}
```

**Response `200`:**
```json
{
  "deck_stats": {
    "id": "uuid",
    "user_id": "uuid",
    "deck_id": "uuid",
    "date": "2026-05-14",
    "cards_practiced": 5,
    "cards_correct_first_try": 3,
    "core_cards_practiced": 2,
    "core_correct_first_try": 1,
    "cards_added": 0,
    "cards_removed": 0,
    "total_cards": 42,
    "total_core_cards": 18,
    "avg_remote_score": "3.40",
    "avg_stable_score": "1.80",
    "avg_recent_score": "2.10",
    "avg_core_remote_score": "3.80",
    "avg_core_stable_score": "2.40",
    "avg_core_recent_score": "2.90",
    "updated_at": "2026-05-14T14:32:00.000Z"
  },
  "daily_snapshot": null
}
```

`total_cards`/`total_core_cards` op `deck_stats` zijn de per-deck deckgroottes op die datum; ze zijn `null` zolang ze nog nooit gezet zijn (geen backfill). `cards_added`/`cards_removed` zijn de mutaties van die dag en staan standaard op `0`; de client gebruikt ze om een scoredaling in de grafiek te verklaren, want een verse kaart telt in elk gemiddelde als 0 en verdunt de score dus zichtbaar.

**Vervallen velden:** oude clients sturen misschien nog `daily_delta` en `daily_snapshot` mee. De server negeert ze zonder fout; `daily_snapshot` in de response is altijd `null`. Het dagtotaal over alle decks rekent de client uit `deck_stats` (gewogen op `total_cards` per datum).

**Validatie:** de tellervelden (`cards_practiced`, `cards_correct_first_try`, `core_*`, `cards_added`, `cards_removed`) moeten niet-negatieve integers zijn (max 10000 per request) — negatieve of absurde deltas zouden de cumulatieve tellers permanent corrumperen. `total_cards`/`total_core_cards` zijn niet-negatieve integers; de `avg_*`-velden eindige getallen; `date` een geldige datum.

**Foutcodes:**
- `400` — ontbrekende velden (`date`, `deck_id` of `deck_delta`) of een veld dat de validatie hierboven niet haalt
- `403` — deck is niet van deze gebruiker (ook bij een malformed deck_id)

---

### GET `/stats/changes` 🔒
Incrementele stats-delta: alle `deck_stats`-rijen van de gebruiker die **gewijzigd zijn sinds `since`**. Zelfde stijl als `/review/core` en `/sync/changes` — niet de volledige lijst, alleen het verschil — bedoeld om de stats op andere apparaten incrementeel bij te werken. **Aparte cursor**, los van `/sync/changes`. Read-only, niet gepagineerd.

Alleen levende rijen worden teruggegeven; er is **geen soft-delete**. Een `deck_stats`-rij verdwijnt alleen als het deck verdwijnt, en deck-deletes lopen al via `/sync/changes` — de client ruimt de bijbehorende lokale stats-orphans zelf op.

**Query params:**
- `since` (optioneel) — ISO 8601 timestamp. Alleen rijen met `updated_at > since` (strikt `>`) worden teruggegeven. Leeg of weggelaten = epoch, dus de eerste sync geeft de volledige historie terug.

De rij-objecten hebben exact dezelfde veldnamen als `/stats/deck/:deckId`. De `avg_core_*`-velden zijn `null` als er geen core-kaarten geoefend zijn (niet `0`). `deck_stats.total_cards`/`total_core_cards` zijn `null` voor rijen waar ze nog nooit gezet zijn. `date` is `YYYY-MM-DD`.

> **Vervallen:** `daily_snapshots` is altijd een lege lijst en staat er alleen nog voor oude clients. Het dagtotaal over alle decks rekent de client uit `deck_stats`.

**Response `200`:** object met `deck_stats` (delta) + `server_time` (volgend watermerk)
```json
{
  "deck_stats": [
    {
      "id": "uuid",
      "user_id": "uuid",
      "deck_id": "uuid",
      "date": "2026-06-25",
      "cards_practiced": 5,
      "cards_correct_first_try": 3,
      "core_cards_practiced": 2,
      "core_correct_first_try": 1,
      "cards_added": 0,
      "cards_removed": 0,
      "total_cards": 42,
      "total_core_cards": 18,
      "avg_remote_score": "3.40",
      "avg_stable_score": "1.80",
      "avg_recent_score": "2.10",
      "avg_core_remote_score": null,
      "avg_core_stable_score": null,
      "avg_core_recent_score": null,
      "updated_at": "2026-06-25T10:00:00.000Z"
    }
  ],
  "daily_snapshots": [],
  "server_time": "2026-06-25T10:00:01.000Z"
}
```
Geen wijzigingen sinds `since` → `"deck_stats": []` met status `200`, plus de actuele `server_time`. De client stuurt `server_time` mee als `since` bij de volgende call. Filter en `server_time` gebruiken dezelfde tijdsbron (DB-klok); `updated_at` wordt server-side bij elke wijziging bijgewerkt, dus de client-klok is nooit de bron van het watermerk.

> **Overlap-venster:** `server_time` wordt vóór de data-queries genomen en staat bewust enkele seconden (default 5, `SYNC_WATERMARK_OVERLAP_SECONDS`) in het verleden. Writes die rond het query-moment committen vallen daardoor gegarandeerd binnen het volgende delta-venster — maar rijen uit die laatste seconden kunnen dus **dubbel** geleverd worden. De client moet deltas idempotent verwerken (upsert op id); dat deed hij al.

**Foutcodes:**
- `400` — `since` meegegeven maar geen geldige ISO 8601

---

### GET `/stats/decks`
Alle dagelijkse deck-statistieken van de gebruiker **in één request**, gegroepeerd per deck — de batch-variant van `GET /stats/deck/:deckId`. Bedoeld voor het dashboard: één call in plaats van één per deck.

**Query-parameters:**

| Parameter | Type | Verplicht | Beschrijving |
|-----------|------|-----------|--------------|
| `ids` | string | nee | Komma-gescheiden deck-UUID's. Weggelaten of leeg → alle levende decks van de gebruiker. |

Alleen **levende** (niet-verwijderde) decks van de ingelogde gebruiker tellen mee; verwijderde of andermans deck-id's in `ids` worden stilzwijgend genegeerd. Elk levend (gevraagd) deck krijgt een key in de response, ook als er nog geen stats-rijen zijn (lege array) — zo is "deck zonder stats" te onderscheiden van "deck niet teruggekregen".

**Response `200`:** object met per deck-id een array rij-objecten, per deck gesorteerd van nieuw naar oud. De rij-objecten zijn identiek aan die van `GET /stats/deck/:deckId`.
```json
{
  "3f2a...uuid": [
    {
      "id": "uuid",
      "user_id": "uuid",
      "deck_id": "3f2a...uuid",
      "date": "2026-05-14",
      "cards_practiced": 5,
      "cards_correct_first_try": 3,
      "core_cards_practiced": 2,
      "core_correct_first_try": 1,
      "cards_added": 0,
      "cards_removed": 0,
      "avg_remote_score": "3.40",
      "avg_stable_score": "1.80",
      "avg_recent_score": "2.10",
      "avg_core_remote_score": "3.80",
      "avg_core_stable_score": "2.40",
      "avg_core_recent_score": "2.90",
      "updated_at": "2026-05-14T14:32:00.000Z"
    }
  ],
  "9b1c...uuid": []
}
```

**Foutcodes:**
- `400` — `ids` meegegeven maar geen geldige komma-gescheiden UUID's

---

### GET `/stats/deck/:deckId`
Alle dagelijkse statistieken voor één deck, gesorteerd van nieuw naar oud. Meerdere decks nodig (bijv. dashboard)? Gebruik `GET /stats/decks` — één request voor alles. Een malformed of onbekend deck-id geeft een lege array.

**Response `200`:**
```json
[
  {
    "id": "uuid",
    "user_id": "uuid",
    "deck_id": "uuid",
    "date": "2026-05-14",
    "cards_practiced": 5,
    "cards_correct_first_try": 3,
    "core_cards_practiced": 2,
    "core_correct_first_try": 1,
    "cards_added": 0,
    "cards_removed": 0,
    "total_cards": 42,
    "total_core_cards": 18,
    "avg_remote_score": "3.40",
    "avg_stable_score": "1.80",
    "avg_recent_score": "2.10",
    "avg_core_remote_score": "3.80",
    "avg_core_stable_score": "2.40",
    "avg_core_recent_score": "2.90",
    "updated_at": "2026-05-14T14:32:00.000Z"
  }
]
```

---

## Contacten (`/contacts`) 🔒

Vrienden op e-mailadres: je stuurt een uitnodiging, de ander accepteert of wijst af. Zolang niet geaccepteerd staat de relatie "in behandeling"; bij afwijzen verdwijnt hij aan beide kanten; bij accepteren zijn beide personen elkaars contact.

**Snapshot, geen delta.** Contacten kennen **geen** `deleted_at`/soft-delete en **geen** sync-watermerk; een verwijderde relatie wordt **hard verwijderd**. De client krijgt de lijst integraal via `GET /contacts` (pull-to-refresh) of als `contacts`-snapshot in `GET /sync/changes?snapshots=contacts` (sessiestart, na lang offline) en verwerkt tussentijdse mutaties via de WebSocket-events `contact_invited` / `contact_accepted` / `contact_rejected`. Voor `contact_`-events schuift de client zijn sync-cursor bewust **niet** door.

### Het contact-object

Overal waar een contact wordt teruggegeven of ge-pusht, is dit het object, **berekend t.o.v. de gebruiker die het ontvangt**:

```json
{
  "id": "uuid",                 // relatie-id — hiermee doet de client accept/delete
  "user_id": "uuid",            // de ANDERE gebruiker (t.o.v. de ontvanger)
  "username": "niels",          // van die andere gebruiker
  "status": "pending_outgoing", // zie afleiding
  "created_at": "2026-07-09T12:00:00.000Z"
}
```

**Afleiding van `status`** voor gebruiker U die het object ontvangt:
- relatie `accepted` → `"accepted"`
- relatie `pending` en U heeft uitgenodigd → `"pending_outgoing"`
- relatie `pending` en U moet nog reageren → `"pending_incoming"`

`user_id`/`username` zijn altijd die van de **andere** persoon dan U. Het e-mailadres van de ander staat er bewust niet bij (2026-12-16). Het relatie-`id` is voor beide gebruikers hetzelfde.

### GET `/contacts`
Alle relaties waarin de ingelogde gebruiker betrokken is (als uitnodiger óf uitgenodigde). Elk item als het contact-object hierboven, berekend t.o.v. de ingelogde gebruiker.

**Response `200`:** array van contact-objecten (leeg → `[]`).

### POST `/contacts`
Nodig iemand uit op e-mailadres.

**Request body:** `{ "email": "iemand@example.com" }`

Verwerking:
1. Zoek een gebruiker met dit e-mailadres (**case-insensitief**). Niet gevonden → `404` `{ "error": "user_not_found" }`.
2. Is dat de ingelogde gebruiker zelf → `400` `{ "error": "cannot_invite_self" }`. Ontbrekend/ongeldig e-mailformaat → `400` `{ "error": "invalid_email" }`.
3. Bestaat er al een relatie tussen dit paar (welke richting/status dan ook) → `409` `{ "error": "already_exists" }`.
4. Anders: maak de relatie aan (`pending`).

> **Let op — e-mail enumeration:** `404 user_not_found` onthult of een adres een account is. Dit wijkt bewust af van het anti-enumeration-gedrag bij `/auth/register` en `/auth/forgot-password`, omdat de contacten-UX ("geen gebruiker met dit adres") het nodig heeft. Bewust geaccepteerd, maar **wel afgeremd**: zie de rate limit hieronder.

**Rate limit:** 30 verzoeken per 15 minuten, geteld **per gebruiker** (niet per IP). Overschrijding → `429` `{ "error": "Too many invitations, try again later" }`. Dezelfde limiter geldt voor `POST /decks/:id/share` en `POST /groups/:id/invites`.

**Response `201`:** het contact-object t.o.v. de **afzender** (`status: "pending_outgoing"`, `user_id` = de uitgenodigde).

**Realtime:** `contact_invited` naar **de uitgenodigde** (`pending_incoming`) én naar **de afzender zelf** (eigen andere devices, `pending_outgoing`) — elk in diens eigen perspectief.

### POST `/contacts/:id/accept`
Accepteer een openstaand **inkomend** verzoek. `:id` = relatie-id.

- Alleen toegestaan als de ingelogde gebruiker de uitgenodigde is van een `pending`-relatie. Onbekend / niet van jou (of jij bent de uitnodiger) → `404`. Relatie niet meer `pending` → `409` `{ "error": "not_pending" }`.
- Zet de relatie op `accepted`.

**Response `200`:** contact-object t.o.v. de accepteerder (`status: "accepted"`).

**Realtime:** `contact_accepted` naar **beide** gebruikers, elk met het object t.o.v. die gebruiker (beide `accepted`).

### DELETE `/contacts/:id`
Één call voor **afwijzen** (inkomend), **annuleren** (uitgaand) én **verwijderen** (bestaand contact). `:id` = relatie-id.

- Toegestaan als de ingelogde gebruiker bij de relatie betrokken is (elke status). Anders `404`.
- **Hard delete** van de relatie.

**Response `204`** (geen body).

**Realtime:** `contact_rejected` naar **de andere** gebruiker (én eigen andere devices) met payload `[ { "id": "<relatie-id>" } ]` — alleen het id volstaat; de client verwijdert de lokale rij daarmee.

---

## Uitnodigingslinks

Migratie 063. Een link nodigt iemand uit voor Goldfish en geeft eventueel meteen decks mee. De uitnodiger verstuurt hem zelf; de server mailt niets. Adres: `<app>/invite/<code>`. Een link werkt 30 dagen en voor hooguit 50 mensen.

- **Nieuw account:** stuur `"invite": "<code>"` mee met `POST /auth/register`. De decks komen bij de **eerste login** (ook als de mail op een ander apparaat is bevestigd); het loginantwoord heeft dan eenmalig `invite_result`. Een ongeldige code houdt registreren niet tegen.
- **Bestaand account:** `POST /invites/:code/claim`.
- Alleen eigen decks van de uitnodiger en publieke decks mogen mee; een besloten deck dat met hem gedeeld is niet. Wordt een deck verwijderd, dan gaat het niet meer mee en staat de titel in `missing`.
- Alleen lezen, direct geaccepteerd. De eigenaar kan de toegang intrekken; de link nog eens openen geeft die niet terug.
- Decks van `goldfish` zelf kunnen nog niet mee (`403` `deck_not_shareable`).

**`invite_result` / antwoord op claim:**

```json
{
  "invite_id": "uuid", "inviter_username": "niels",
  "valid": true,        // false: link ingetrokken of vol sinds het registreren
  "already": false,     // true: al eerder gebruikt, niets veranderd
  "added": [{ "id": "uuid", "title": "Frans" }],
  "missing": ["Duits"]  // titels van decks die er niet meer zijn
}
```

| Route | Wat |
|-------|-----|
| `POST /invites` 🔒 | `{ "deck_ids": [] }` (max 50) → `201` `{ id, code, expires_at, max_uses }`. De code komt alleen hier terug. Deck onbekend, of besloten en niet van jou → `404` `deck_not_found`. |
| `GET /invites` 🔒 | Eigen links die nog werken: `id, created_at, expires_at, uses, max_uses, deck_titles`. |
| `DELETE /invites/:id` 🔒 | Link intrekken, `204`. Wie hem al gebruikte houdt zijn decks. |
| `GET /invites/:code` | Zonder login: `{ inviter_username, expires_at, decks: [{ title, card_count }] }`. Onbekend, verlopen, ingetrokken of vol → `404` `invite_invalid`. |
| `POST /invites/:code/claim` 🔒 | Link gebruiken. Eigen link → `400` `own_invite`. |
| `POST /invites/:id/contact` 🔒 | Contactverzoek aan de uitnodiger, alleen na gebruik van de link. `201` contact-object, `409` als er al een relatie is. |

---

## Delen & publieke bibliotheek 🔒

Decks worden **live** gedeeld — geen kopieën. Een recipient ziet hetzelfde deck en dezelfde kaarten als de eigenaar (read-only), met volledig eigen voortgang/scores (`user_card_progress` is per user). Eén toegangsmodel: een actieve, **geaccepteerde** rij in `deck_shares` = leestoegang, ongeacht de bron:

- **`invited`** — door de eigenaar met een **geaccepteerd contact** gedeeld. Begint als **uitnodiging** (`accepted_at = null`): de ontvanger accepteert of wijst af; tot die tijd géén toegang en reist het deck niet mee in de sync;
- **`subscribed`** — zelf gevolgd (publiek deck; eigen actie → direct geaccepteerd);
- **`group`** — zelf toegevoegd uit een groepscatalogus (eigen actie → direct geaccepteerd; zie [Groepen](#groepen-groups-🔒)).

Een recipient mag: alles lezen, eigen progress schrijven/resetten, eigen stats loggen, zijn eigen archiefvlag zetten en zelf afhaken. Writes op deck/kaarten geven `404` (zelfde als "bestaat niet") — **tenzij** de eigenaar hem **edit-recht** gaf (`can_edit`, per persoon per deck via `PUT /decks/:id/permissions/:user_id`): dan heeft hij volledig **kaartbeheer** (kaarten aanmaken/bewerken/verwijderen, incl. bulk; last-write-wins/`409 stale_write` zoals tussen eigen devices). Deck-writes (`PUT/DELETE /decks/:id`, bulk-delete, delen, catalogus) blijven altijd owner-only. Het recht zit op de share-rij en vervalt dus automatisch mee bij intrekken/afhaken/kick; bij her-delen/her-volgen/her-toevoegen ná een revoke begint de rij weer op `can_edit: false`.

### POST `/decks/:id/share`
Deel een eigen deck met een geaccepteerd contact. Maakt een **uitnodiging** aan (`accepted_at = null`): het deck verschijnt bij de ontvanger in de accepteer/afwijs-lijst (`GET /shares/received`), niet meteen op het dashboard.

**Request body:** `{ "recipient_id": "uuid" }` (het `user_id` uit het contact-object)

- Alleen de eigenaar; onbekend/andermans deck → `404`.
- `recipient_id` geen wederzijds geaccepteerd contact → `403` `{ "error": "not_a_contact" }`.
- Jezelf → `400` `{ "error": "cannot_share_with_self" }`.
- Her-delen na intrekken/afwijzen = upsert → nieuwe uitnodiging, met **gereset edit-recht** (`can_edit: false`). Her-delen van een nog openstaande of al geaccepteerde share verandert de status én het edit-recht niet (dubbel delen degradeert niets).

**Rate limit:** 30 verzoeken per 15 minuten **per gebruiker** (gedeeld met `POST /contacts` en `POST /groups/:id/invites`) → `429`.

**Response `201`:** de share-rij. **Realtime:** `share_received` naar de ontvanger — alleen zolang het een openstaande uitnodiging is.

### POST `/decks/:id/share/accept`
Ontvanger accepteert een openstaande uitnodiging. Deck + kaarten komen daarna integraal mee in de eerstvolgende sync-delta (nieuw-gedeeld-venster). Geen openstaande uitnodiging → `404`.

**Response `200`:** de share-rij. **Realtime:** `share_resolved` (`[ { "deck_id" } ]`) naar eigen andere devices, en `shares_updated` (`[ { "deck_id" } ]`) naar **de eigenaar** — zijn `GET /shares/sent`/`overview`-cache is verouderd. **Afwijzen** = `DELETE /decks/:id/follow` (zie hieronder).

### GET `/shares/received`
Mijn openstaande deck-uitnodigingen (de accepteer/afwijs-lijst): `[ { deck_id, deck_title, description, owner_username, created_at, card_count } ]`.

### DELETE `/decks/:id/share/:recipient_id`
Eigenaar trekt een **openstaande uitnodiging** in, of een directe share naast een groepsshare die de toegang blijft dragen. Een geaccepteerde deling die de enige toegang is → `409` `{ "code": "access_permanent" }`: wie een deck heeft, verliest het nooit (besluit 2026-12-17; editrechten intrekken kan wel via `PUT /decks/:id/permissions/:user_id`, afhaken via `DELETE /decks/:id/follow` door de ontvanger zelf). Idempotent → `204`. **Realtime:** `deck_removed` naar de recipient als die zijn laatste toegang verloor.

### GET `/shares/sent`
Actieve directe shares op mijn decks (om in te trekken): `[ { deck_id, deck_title, recipient_id, recipient_username, kind, created_at, pending, can_edit } ]` — `pending: true` zolang de ontvanger de uitnodiging nog niet accepteerde. Geen e-mailadressen. Groepsshares lopen via de groep (zie `GET /shares/overview` voor het volledige beeld).

### GET `/shares/overview`
Met wie (personen én groepen) deel ik welke decks — het "Gedeeld met"-overzicht voor de eigenaar. Online-only (geen sync/Hive), usernames, nooit e-mailadressen.

**Response `200`:**
```json
[
  {
    "deck_id": "uuid",
    "deck_title": "Frans",
    "is_public": true,
    "people": [
      { "user_id": "uuid", "username": "anna",
        "direct": true,               // heeft een directe (contact)share
        "via_groups": ["Studieclub"], // groepsshares waarlangs ze het deck heeft
        "pending": false,             // true = nog géén enkele rij geaccepteerd
        "can_edit": true }            // effectief edit-recht (OR over de rijen)
    ],
    "groups": [
      { "group_id": "uuid", "name": "Studieclub",
        "members_with_deck": 3,       // leden die het catalogus-deck toevoegden
        "member_count": 7 }           // actieve leden totaal
    ],
    "follower_count": 12              // publieke volgers (alleen een aantal)
  }
]
```

- `people` is gededupliceerd per persoon over al zijn actieve rijen (direct + groepen); publieke volgers staan er **niet** in (alleen in `follower_count`).
- Decks zonder enige share/catalogus-vermelding/volger ontbreken.

### PUT `/decks/:id/permissions/:user_id`
Eigenaar geeft een persoon **edit-recht** op dit deck of trekt het in. Edit-recht = volledig **kaartbeheer** (kaarten aanmaken/bewerken/verwijderen, incl. bulk); deck-writes blijven owner-only.

**Request body:** `{ "can_edit": true }`

- Zet `can_edit` op **ál** iemands niet-gerevokete rijen op dit deck tegelijk (direct + groep), zodat het effectieve recht eenduidig is.
- Werkt ook op een nog openstaande uitnodiging (response: `"pending": true`) — het recht gaat dan in zodra de ontvanger accepteert.
- Publieke volgers (`kind: "subscribed"`) zijn uitgesloten → `404` (edit-recht loopt via een contact-share of groep).
- Alleen de eigenaar; onbekend/andermans deck of geen share-rij → `404`; `can_edit` geen boolean → `400`.

**Response `200`:** `{ "deck_id", "user_id", "can_edit", "pending" }`

**Realtime:** `deck_access_changed` (`[ { "deck_id", "can_edit" } ]`) naar de recipient (alleen als die het deck al heeft, dus minstens één geaccepteerde rij) en `shares_updated` (`[ { "deck_id" } ]`) naar de eigen andere devices. De recipient krijgt het deck bovendien met de bijgewerkte `can_edit` in zijn eerstvolgende sync-delta (de share-`updated_at` is gebumpt).

### GET `/decks/public`
Publieke bibliotheek (discovery), gepagineerd. Eigen decks worden uitgesloten.

**Query params:** `search` (**verplicht**, minimaal 2 tekens na trimmen; ILIKE-substring op titel + tags, dus ook het midden van een woord matcht), `limit` (default 20, max 50), `offset`.

**Response `200`:** `[ { id, title, description, tags, created_at, owner_username, card_count } ]`

**Foutcodes:** `400` `{ "error": "search_required" }` — geen of te korte zoekterm (er is bewust geen ongefilterde catalogus-listing); `400` `Invalid search` — zoekterm boven de maximale titellengte.

### GET `/decks/public/popular`
Meest gevolgde publieke decks: wat de bibliotheek toont zolang er geen zoekterm is. Max. 50, eigen decks uitgesloten (goldfish-decks alleen voor beheerders, net als bij zoeken).

**Ranglijst:** een globale momentopname in `popular_decks` (migratie 061), gesorteerd op actieve volgers (`kind: "subscribed"`), bij gelijke stand nieuwste eerst — decks zonder volgers vullen de lijst dus aan. Hooguit **1x per week** opnieuw berekend: het eerste verzoek na 7 dagen rekent hem uit (advisory lock, één tegelijk). Binnen die week blijven volgorde en `follower_count` gelijk; titel, beschrijving, kaartaantal enz. zijn wel actueel, en verwijderde decks vallen meteen weg. Zonder migratie 061 wordt live gerekend (niets opgeslagen).

**Response `200`:** `[ { id, title, description, tags, created_at, language, translation_languages, owner_username, card_count, follower_count } ]`

### POST `/decks/:id/follow` / DELETE `/decks/:id/follow`
Publiek deck volgen (`201`, share `kind: "subscribed"`, direct geaccepteerd) of een gedeeld deck van je dashboard halen (`204`). Follow op een niet-publiek/onbekend/eigen deck → `404`. **Unfollow geldt voor élke bron** (invited, subscribed én group) — een ontvanger mag altijd zelf afhaken — en is ook het **afwijzen van een openstaande uitnodiging**. Eigen progress op het deck wordt bij unfollow soft-deleted.

### PUT `/decks/:id/share-state`
Deckstatus van de **ontvanger** op een gedeeld deck: `inactive` (archief) en `core_only` ("alleen kernkaarten", migratie 064). Minstens één van de twee; een weggelaten veld blijft staan.

**Request body:** `{ "inactive": false, "core_only": true }` → **Response `200`:** `{ "deck_id": "…", "inactive": false, "core_only": true }` (alleen de gestuurde velden). Geen actieve **geaccepteerde** share → `404`. **Realtime:** `shared_deck_state` naar eigen andere devices.

> `is_public` uitzetten kan alleen zolang niemand het deck heeft (`PUT /decks/:id` → anders `400` `is_public_irreversible`). Een volger eruit zetten kan niet (`409` `access_permanent`); verwijderen draagt het deck over aan een editor of de eerste volger.

---

## Groepen (`/groups`) 🔒

Besloten clubs met een deelbare **join-code** (identificatie, niet geheim) en een **join-wachtwoord** (geheim, argon2-gehasht). Elke groep heeft een **deck-catalogus**: leden met `can_add_decks` zetten er eigen decks in, en elk lid kiest zélf welke catalogus-decks hij aan zijn dashboard toevoegt (opt-in) — pas dát geeft toegang (share `kind: "group"`).

**Snapshot, zoals contacten:** groepen kennen geen delta. De client leest `GET /groups` (pull-to-refresh) of de `groups`-snapshot in `GET /sync/changes?snapshots=groups` (sessiestart, na lang offline) en verwerkt mutaties via de WS-events `group_updated` / `group_invite_received` / `group_removed`. In group-responses staan **nooit e-mailadressen** — alleen `user_id` + `username`.

### Het group-object

Eén canonieke vorm voor alle kijkers; de client leidt zijn eigen rol/rechten af uit `members[]` (hij kent zijn eigen `user_id`):

```json
{
  "id": "uuid",
  "name": "Studieclub",
  "description": null,
  "join_code": "K7NPQ2WX",
  "owner_id": "uuid",
  "require_approval": false,
  "created_at": "…",
  "updated_at": "…",
  "members": [
    { "user_id": "uuid", "username": "niels", "role": "owner",
      "status": "active", "can_add_decks": true, "created_at": "…" }
  ],
  "decks": [
    { "deck_id": "uuid", "title": "Frans", "description": null,
      "added_by": "uuid", "added_by_username": "anna",
      "added_at": "…", "card_count": "42" }
  ]
}
```

`status`: `"active"`, `"invited"` (uitnodiging wacht op acceptatie door het lid) of `"pending"` (join-aanvraag wacht op goedkeuring door de owner, zie `require_approval`). Het join-wachtwoord(-hash) komt nooit in een response.

`require_approval` (migratie 023): staat deze toggle aan, dan komt iedereen die via code+wachtwoord joint eerst binnen als `pending` en moet de owner goedkeuren of afwijzen. Een `pending` lid heeft **nergens** rechten (geen decks toevoegen, inviten of dashboard-adds) maar ziet wel het group-object — wie code+wachtwoord heeft kon bij toggle-uit toch al binnen. Invites blijven buiten de goedkeuring: dat is al een expliciete uitnodiging door een actief lid.

**Pro-gating (💰 = entitlement `group_management` vereist, anders `403` `entitlement_required`):** aanmaken en wijzigen is pro; **joinen, opruimen en modereren blijven vrij** zodat een verlopen abonnement nooit iemand opsluit. Vrij: alle GET's, join, invite accepteren/afwijzen, approve, kick/zelf vertrekken, groep opheffen, dashboard-add en het terugtrekken van je eigen deck uit de catalogus.

### GET `/groups`
Alle groepen waar ik lid van ben, inclusief openstaande invites (mijn member-rij heeft dan `status: "invited"`) en lopende join-aanvragen (`status: "pending"`).

### POST `/groups` 💰
`{ "name": "…", "password": "…", "description?": "…", "require_approval?": false }` → `201` group-object. Wachtwoord min. 8 tekens. De maker wordt owner; de response bevat de gegenereerde `join_code`.

### POST `/groups/join`
`{ "code": "K7NPQ2WX", "password": "…" }` → `201` group-object. Met `require_approval` aan wordt de joiner `pending` in plaats van `active` (de eigen member-rij in de response toont dat). Onbekende code **én** fout wachtwoord geven allebei `404` `{ "error": "group_not_found" }` (geen onderscheid). Al lid → `409` `{ "error": "already_member" }`; aanvraag loopt al → `409` `{ "error": "approval_pending" }`. Een openstaande invite wordt door een geslaagde join geactiveerd (de invite verslaat de toggle). **Zwaar rate-limited** (zelfde profiel als `/auth`). **Realtime:** `group_updated` naar alle leden.

### PUT `/groups/:id` 💰
Owner: `{ "name?", "description?", "require_approval?" }` → `200` group-object. `require_approval` op `false` zetten activeert **alle** openstaande `pending`-aanvragen meteen (die hebben code+wachtwoord al bewezen). **Realtime:** `group_updated`.

### POST `/groups/:id/members/:user_id/approve`
Owner keurt een `pending` join-aanvraag goed → `200` group-object (lid wordt `active`). Geen pending-rij / geen owner → `404`. **Afwijzen** heeft geen eigen route: `DELETE /groups/:id/members/:user_id` verwijdert een pending-rij al; de aanvrager kan zijn aanvraag zelf intrekken via datzelfde endpoint met zijn eigen id. **Realtime:** `group_updated` naar alle leden (ook de aanvrager).

### PUT `/groups/:id/password` 💰
Owner: `{ "password": "…" }` → `200`. Wissel het wachtwoord na een kick — anders joint het ex-lid gewoon opnieuw (de join-code blijft gelijk).

### DELETE `/groups/:id`
Owner heft de groep op → `204`. Niemand verliest een deck (besluit 2026-12-17): een groepsshare die de enige toegang is wordt een directe deling (`group_id` → `null`, `kind` → `invited`, zelfde `can_edit`/`inactive`); naast een andere toegang of nog niet geaccepteerd wordt hij ingetrokken. **Realtime:** `group_removed` naar alle leden.

### POST `/groups/:id/invites` 💰
Actief lid nodigt een **eigen geaccepteerd contact** uit: `{ "user_id": "uuid" }` → `201`. Geen contact → `403` `{ "error": "not_a_contact" }`; al lid/uitgenodigd → `409`. **Rate limit:** 30 per 15 minuten **per gebruiker** (gedeeld met `POST /contacts` en `POST /decks/:id/share`) → `429`. **Realtime:** `group_invite_received` naar het doelwit, `group_updated` naar de leden.

### POST `/groups/:id/invites/accept` / DELETE `/groups/:id/invites`
De uitgenodigde accepteert (→ `200` group-object, lid wordt `active`) of wijst af (→ `204`, member-rij hard verwijderd). **Realtime:** `group_updated` resp. `group_removed` (eigen devices) + `group_updated` (leden).

### PUT `/groups/:id/members/:user_id` 💰
Owner zet bevoegdheden: `{ "can_add_decks": false }` → `200` group-object. Niet op de owner zelf (→ `404`).

### DELETE `/groups/:id/members/:user_id`
Owner kickt een lid, óf een lid verlaat zelf (`:user_id` = eigen id) → `204`. De owner zelf → `400` `{ "error": "owner_cannot_leave" }` (die heft de groep op). Gevolgen: zijn eigen toegevoegde decks gaan mee de catalogus uit; wie een deck via de groep had (ook het vertrekkende lid zelf) houdt het als directe deling (zie groep opheffen). **Realtime:** `group_removed` naar het lid, `group_updated` naar de rest. De UI hoort de owner na een kick aan het wachtwoord-wisselen te herinneren.

### POST `/groups/:id/decks` 💰
Actief lid met `can_add_decks` zet een **eigen** deck in de catalogus: `{ "deck_id": "uuid" }` → `201` group-object. Geen bevoegdheid → `403`; andermans/onbekend deck → `404`; al in de catalogus → `409`. **Realtime:** `group_updated`.

### DELETE `/groups/:id/decks/:deck_id`
De toevoeger (eigen deck terugtrekken) of de group-owner haalt een deck uit de catalogus → `204`. Leden die het deck al hadden houden het (als directe deling, zie groep opheffen). **Carve-out:** je éigen deck terugtrekken (toevoeger of deck-eigenaar) is altijd vrij; haalt de group-owner **andermans** deck weg, dan is dat catalogusbeheer en geldt 💰 (`403` `entitlement_required` zonder `group_management`). **Realtime:** `group_updated`.

### POST `/groups/:id/decks/:deck_id/add`
Actief lid voegt een catalogus-deck aan zijn **eigen dashboard** toe → `201` share-rij (`kind: "group"`). Eigen deck → `400` `{ "error": "own_deck" }`. Het deck komt daarna binnen via de normale sync; weghalen = `DELETE /decks/:id/follow`.

---

## Examens (`/exams`) 🔒

Een **examen** (EXAM_PLAN.md) is een benoemde deadline met een set decks: de client-side scheduler past voor kaarten uit die decks het vervalalgoritme aan richting `exam_date`. Een examen is **persoonlijk** (`group_id: null`) of hoort bij een **groep** (zichtbaar voor alle actieve leden).

**Hive-first via snapshot:** examens reizen mee in `GET /sync/changes` als het veld `exams` — altijd de **volledige** actuele set, de client vervangt zijn lokale box integraal. Verwijderen is een **hard delete** (geen tombstones). Of een kaart een examenvraag is bepaalt de client zelf: `card.deck_id` ∈ `deck_ids` van een examen met toekomstige `exam_date` (meerdere examens: vroegste toekomstige datum wint).

**Rechten:** lezen is gratis (ook voor free groepsleden). Schrijven (`POST`/`PUT`) vereist 💰 entitlement `exam_planning` én — voor groepsexamens — een actieve membership met role `owner` of `can_add_decks`. `DELETE` vereist **geen** entitlement (opruimen is vrij: een examen jaagt de scheduling op, ook na een verlopen abonnement moet het weg kunnen), wel het gewone schrijfrecht.

### Het examen-object

```json
{
  "id": "uuid",
  "owner_id": "uuid",                        // maker; null na account-verwijdering (orphan, alleen bij groepsexamens)
  "group_id": null,                          // null = persoonlijk; uuid = groepsexamen
  "name": "Anatomie deeltoets 2",
  "exam_date": "2026-09-14T07:00:00.000Z",   // timestamptz — mag een expliciete (UTC-)tijd dragen
  "deck_ids": ["uuid", "uuid"],
  "expected_cards": 300,                     // schatting van het uiteindelijke aantal kaarten; null = geen
  "created_at": "…",
  "updated_at": "…"
}
```

`expected_cards` (geheel getal, 1 t/m 100000) gebruikt alleen de client, voor de portie nieuwe kaarten per dag. De server rekent er niet mee.

`deck_ids` wordt per lezer gefilterd: bij een persoonlijk examen alleen decks die de lezer mag lezen, bij een groepsexamen alleen decks die nog in de groepscatalogus staan; soft-deleted decks vallen er altijd uit. Een examen "krimpt" dus vanzelf mee zonder aparte events.

**Due-datums:** de server verandert ze niet als een examen wijzigt (tot 2026-12-26 zette hij alle kaarten van een nieuw gekoppeld deck op vervallen). De client rekent ze uit het repetitielog en uploadt ze via `POST /review/progress`.

### GET `/exams`
Alle toegankelijke examens (eigen + van actieve groepslidmaatschappen), gesorteerd op `exam_date` oplopend. Verlopen examens blijven staan tot ze verwijderd worden (de client negeert ze voor de scheduling).

### POST `/exams` 💰
`{ "name": "…", "exam_date": "2026-09-14T07:00:00.000Z", "group_id?": "uuid", "deck_ids?": ["uuid"], "expected_cards?": 300 }` → `201` examen-object. Max **50** decks; dubbele ids worden gededupliceerd. Scope-regels voor `deck_ids`: persoonlijk → elk deck leesbaar voor de maker (anders `400` `deck_not_accessible`); groepsexamen → elk deck in de groepscatalogus (anders `400` `deck_not_in_group`). `group_id` van een groep waar je geen actief lid van bent → `404`; wel lid maar geen `can_add_decks`/owner → `403` `not_allowed_to_manage_exams`. **Realtime:** `exam_updated` (eigen devices resp. alle groepsleden).

### PUT `/exams/:id` 💰
`{ "name?", "exam_date?", "deck_ids?", "expected_cards?", "client_updated_at?" }` → `200` examen-object. `expected_cards` weglaten laat de schatting staan, `null` wist hem. `deck_ids` is **set-replace** (de meegestuurde lijst vervangt de hele koppeling; zelfde scope-validatie als POST). De scope zelf (`group_id`) is onveranderbaar. `client_updated_at` werkt als bij `PUT /decks/:id`: is de server nieuwer, dan `409` `{ "error": "stale_write", "current": { …examen-object… } }`. **Realtime:** `exam_updated`.

### DELETE `/exams/:id`
Hard delete → `200` `{ "success": true }`. Géén entitlement nodig (wel schrijfrecht: eigen examen, of groepsexamen als owner/`can_add_decks`-lid). **Realtime:** `exam_removed` (`{ "id": "uuid" }`).

---

## AI (`/ai`) 🔒

AI-functies op vragenlijsten (AI_PLAN.md): kaarten bewerken, genereren, splitsen, samenvoegen, afhankelijkheden voorstellen (binnen het deck) en een kennistekst afleiden. Alles is **online-only** en loopt niet via de write-queue.

**AI wijzigt zelf niets.** Een opdracht is een **job**; de uitkomst is een rij **voorstellen**. Pas `accept` voert een voorstel uit, in één transactie en via dezelfde paden als handwerk. De gewone sync en de `card_*`-events zien daarna gewone kaartwijzigingen.

**Beschikbaarheid en rechten:**
- Staat er op de server geen `AI_PROVIDER` ingesteld, dan antwoorden de routes die een AI-call doen met `503` `{ "code": "ai_unavailable" }`.
- Een job starten vereist 💰 entitlement `ai_authoring` en schrijfrecht op het deck. Lezen en beslissen (jobs, voorstellen, accept/reject) vereist alleen schrijfrecht: een voorstel moet ook na een verlopen abonnement nog afgehandeld kunnen worden.
- Op een server met een lokale driver (`claude-cli`, `fake`) heeft elke gebruiker de AI-entitlements zonder abonnementsrij.
- **Dagcap:** per gebruiker en per entitlement een bedrag aan schaduwkosten per dag (UTC); standaard $5 voor `ai_authoring` en $2 voor `ai_insight`. Daarboven: `429` `{ "code": "ai_daily_cap_reached" }`.

**Foutcodes van de AI-laag** (naast de gewone `400`/`403`/`404`): `ai_unavailable` (503), `ai_daily_cap_reached` (429), `ai_failed` en `ai_bad_output` (502: de aanroep mislukte of leverde geen bruikbare uitkomst).

### Het job-object

```json
{
  "id": "uuid",
  "user_id": "uuid",
  "deck_id": "uuid",
  "kind": "edit",                 // edit | generate | split | merge | dependencies | blocks | knowledge
  "prompt": "Check op grammatica",
  "source_deck_id": null,         // vervallen: altijd null (afhankelijkheden blijven binnen het deck)
  "model": null,                  // het gekozen model; null = de standaard per doel
  "status": "running",            // queued | running | done | failed
  "error": null,                  // foutcode bij failed
  "progress_total": 30,           // kaarten in de opdracht
  "progress_done": 12,
  "proposal_count": 6,
  "unchanged_count": 24,          // kaarten waar AI niets aan wilde veranderen
  "pending_count": 6,             // voorstellen waarover nog niet beslist is
  "card_count": 30,
  "created_at": "…",
  "finished_at": null
}
```

Een job draait op de achtergrond, in stukken van 30 kaarten. De voortgang komt via het event `ai_job_updated` en is ook op te halen met `GET /ai/jobs/:id`.

### Het voorstel-object

```json
{
  "id": "uuid",
  "job_id": "uuid",
  "deck_id": "uuid",
  "kind": "update",               // update | create | delete | split | merge | dependency | knowledge
  "source_card_ids": ["uuid"],    // de kaart(en) waar het voorstel over gaat; leeg bij create en knowledge
  "payload": { … },
  "status": "pending",            // pending | accepted | rejected
  "keep_scores": null,            // de keuze bij het accepteren
  "decided_at": null,
  "created_at": "…"
}
```

`payload` per soort. `before` is steeds de stand van de bronkaarten toen het voorstel gemaakt werd (`[{ "id", "question", "answer" }]`), `note` een korte toelichting van AI.

| `kind` | `payload` | Accepteren doet |
|---|---|---|
| `update` | `question`, `answer`, `note`, `before` | de kaart aanpassen |
| `create` | `question`, `answer`, `note` | een nieuwe kaart toevoegen |
| `delete` | `note`, `before` | de kaart verwijderen (soft-delete) |
| `split` | `cards: [{ question, answer }]` (2 t/m 20), `note`, `before` | de bronkaart wordt deel 1, de andere delen zijn nieuwe kaarten (zie `POST /cards/:id/split`) |
| `merge` | `question`, `answer`, `note`, `before` | de bronkaarten vervangen door één kaart |
| `dependency` | `depends_on: [uuid]`, `prerequisites: [{ id, question, answer }]`, `before` | de voorgestelde voorwaarden aan de kaart toevoegen (wat een cirkel zou maken valt weg); met een eigen `depends_on` wordt dat de hele set |
| `knowledge` | `content` | de kennistekst van het deck vervangen |

### GET `/ai/usage`
Het AI-verbruik van de gebruiker. Geen entitlement nodig; `enabled: false` betekent dat de server geen AI heeft.

**Query params:** `since` (optioneel, ISO 8601; standaard 30 dagen terug).

**Response `200`:**
```json
{
  "enabled": true,
  "provider": "claude-cli",
  "local": true,                        // lokale driver: kosten zijn schaduwkosten, er wordt niets afgerekend
  "pricing_date": "2026-11-11",         // peildatum van de prijstabel
  "models": { "edit": "claude-sonnet-5-5", "knowledge": "claude-opus-5-5", "…": "…" },   // standaard per doel
  "model_choices": [                    // wat de gebruiker per opdracht mag kiezen, goedkoop naar sterk
    { "id": "claude-haiku-5-5", "input_usd_per_mtok": 0.1, "output_usd_per_mtok": 0.5 },
    { "id": "claude-sonnet-5-5", "input_usd_per_mtok": 2, "output_usd_per_mtok": 10 }
  ],
  "since": "…",
  "totals": {
    "calls": 14, "input_tokens": 52100, "output_tokens": 9800,
    "cache_read_tokens": 0, "cache_write_tokens": 0,
    "shadow_cost_usd": 0.31,            // wat het via de API gekost zou hebben
    "billed_cost_usd": 0,               // het deel dat via een betaalde driver liep
    "reported_cost_usd": 0.29           // wat de driver zelf opgaf, als hij dat doet
  },
  "by_day": [ … ],
  "by_purpose": [ … ],
  "by_model": [ … ],
  "caps": [
    { "entitlement": "ai_authoring", "cap_usd": 5, "used_usd": 0.31, "reached": false },
    { "entitlement": "ai_insight", "cap_usd": 2, "used_usd": 0, "reached": false }
  ]
}
```

De rijen in `by_day`, `by_purpose` en `by_model` dragen dezelfde tellers als `totals`, plus hun eigen sleutel.

`model_choices` komt uit `src/config/ai.js` (overschrijfbaar met `AI_MODELS`, komma-gescheiden); de prijzen zijn `null` voor een model zonder bekende prijs.

### POST `/ai/jobs` 💰
Start een job → `202` `{ "job": { … } }`.

**Body:**
```json
{
  "deck_id": "uuid",
  "kind": "edit",
  "prompt": "Voeg bij elk antwoord een korte grammaticale uitleg toe",
  "card_ids": ["uuid", "uuid"],
  "model": "claude-haiku-5-5"
}
```

- `prompt` — verplicht bij `edit` en `generate`, bij de andere soorten een aanvulling. Max 20.000 tekens.
- `card_ids` — verplicht bij `edit`, `split`, `merge` en `dependencies`; alle kaarten moeten in `deck_id` staan. Max **500** (bij `merge` max **120**, minimaal 2). De client stuurt de uitkomst van zijn filter of selectie; de server kent geen filters.
- `model` — optioneel: een id uit `model_choices` van `GET /ai/usage`. Geldt voor elke AI-call van deze job. Weglaten of `null` = de standaard per doel. Een ander model geeft `400` `model_not_allowed`.
- `dependencies` zoekt voorwaarden alleen in `deck_id` zelf. Een `source_deck_id` die daarvan afwijkt geeft `400` `dependency_other_deck`.
- `blocks` (migratie 039) stelt over de gekozen kaarten één complete blokindeling voor: één voorstel van soort `blocks` met `payload.blocks = [{ id, name, existing, depends_on: [blockId], card_ids, cards: [{id, question, answer}] }]` en `payload.before` (de blokken van toen). Accepteren zet die blokken vooraan in `decks.blocks` (bestaande blokken die niet genoemd worden blijven erachter staan), verhuist de kaarten en geeft `deck_blocks` terug (ook in `accept-all`), plus `deck_updated`/`card_updated`. Aanpassen: `payload: { blocks: [{ id, name? }] }` — alleen blokken uit het voorstel, in de gewenste volgorde; weggelaten blokken komen er niet.
- `generate` en `knowledge` werken op het hele deck en negeren `card_ids`.
- `rebuild` — optioneel, alleen bij `knowledge`: `true` maakt de kennistekst helemaal opnieuw uit alle kaarten in plaats van alleen bij te werken (bijv. naar een nieuw formaat). Tot het voorstel is geaccepteerd telt de tekst als verouderd.
- `language` — verouderd en genegeerd: nieuwe kaarten volgen de `language` van het deck (deckinstelling).

**Fouten:** `400` bij een ongeldige body, `400` `too_many_cards` (met `max`), `400` `dependency_other_deck`, `400` `model_not_allowed`, `403` zonder schrijfrecht, `403` `entitlement_required`, `404` deck niet gevonden, `429` `ai_jobs_busy` (met `max`: er staan al 2 jobs van deze gebruiker in de wachtrij of lopen nog), `429` `ai_daily_cap_reached`, `503` `ai_unavailable`.

### POST `/ai/check-answer` 💰
AI legt een getypt antwoord uit een gewone reviewsessie naast de kaart. Het oordeel is een voorstel: de gebruiker kiest zelf goed of fout. Entitlement `ai_answer_check`; telt mee in de dagcap van `ai_insight`. Er wordt niets opgeslagen behalve de verbruiksregel (tokens en kosten, geen inhoud).

`{ "question": "…", "expected": "…", "answer": "…", "answer_check?": { … }, "deck_id": "uuid", "language?": "nl", "model?": "…" }` → `200`
```json
{ "verdict": "wrong", "feedback": "Het lidwoord ontbreekt.", "matched": false, "model": "claude-haiku-5-5", "language": "nl" }
```
- `verdict`: `correct` of `wrong` — half goed bestaat niet. Typfouten, accenten en hoofdletters tellen niet, tenzij de controlepunten iets anders zeggen.
- `answer_check`: de controle-instellingen van de kaart (zie `PUT /cards/:id`). Komt het antwoord na normaliseren overeen met `expected` of een van de `accepted`, dan `correct` met `matched: true`, zonder AI-call (`model` en `language` zijn dan `null`). Anders gaan de `notes` als controlepunten mee naar de AI; die wegen zwaarder dan de standaardregels.
- `deck_id` is verplicht (`400`; een deck dat de gebruiker niet kan lezen: `404`). 
- Taal van de feedback: de `language` van het deck (deckinstelling); heeft het deck er geen, de meegestuurde `language` (taal van de app, anders `nl`). De uitvoer wordt niet op taal gecontroleerd.
- Leeg antwoord: meteen `wrong`, zonder AI-call. Velden max 4.000 tekens. Standaardmodel: Haiku.

**Fouten:** `400` ongeldige body of `model_not_allowed`, `403` `entitlement_required`, `404` deck niet gevonden, `429` `ai_daily_cap_reached`, `502` `ai_bad_output`, `503` `ai_unavailable`.

### POST `/ai/check-answer/chat` 💰
Doorpraten over een gecontroleerd antwoord ("waarom is dit fout?", "geef een voorbeeld"). Na `/ai/check-answer` stuurt de client de kaart, het antwoord, het oordeel en het gesprek tot nu toe mee; de server bewaart niets behalve de verbruiksregel (`ai_usage`, doel `answer_chat`). Entitlement `ai_answer_check`; telt mee in de dagcap van `ai_insight`. Leesrecht op het deck zoals bij `/ai/check-answer`.

Kan ook zonder controle vooraf, als er geen antwoord of geen oordeel is (todo #154).

`{ "question": "…", "expected": "…", "answer?": "…", "verdict?": "wrong", "feedback?": "…", "answer_check?": { … }, "messages": [{ "role": "learner", "text": "Waarom is dit fout?" }], "deck_id": "uuid", "language?": "nl", "model?": "…" }` → `200`
```json
{ "reply": "De kaart vraagt alleen het zelfstandig naamwoord …", "proposal": null, "can_edit": true, "model": "claude-haiku-5-5", "language": "nl", "cost": { "reference_model": "claude-haiku-5-5", "reference_usd": 0.0004, "input_tokens": 512, "output_tokens": 60, "calls": 1 } }
```
- `verdict`: het eerdere oordeel, `correct` of `wrong`; `feedback` (optioneel) de uitleg erbij. Weglaten of `null` (sinds todo #154) = er is geen oordeel; `answer` mag dan ook ontbreken of leeg zijn (kaart omgedraaid, geen idee) en de AI doet niet alsof er een fout antwoord was. Met `verdict` is `answer` verplicht. Een oudere server geeft zonder `verdict` `400`. Het gesprek verandert het oordeel niet: de gebruiker kiest zelf.
- `proposal` (todo #128): `null`, of `{ "question": "…" | null, "answer": "…" | null, "reason": "…" }` — een door de AI voorgestelde verbetering van de kaart als in het gesprek blijkt dat die niet klopt (`null` = dat deel blijft). Alleen een voorstel: de server slaat niets op. Accepteert de gebruiker het, dan bewaart de client het via de gewone `PUT /cards/:id` (bewerkrecht vereist) en eventueel `DELETE /review/progress/:card_id` (statistieken resetten). De tekst is al gerepareerd voor taaltags (losse accolades ge-escaped). `can_edit`: of de gebruiker de kaarten van het deck mag bewerken; zonder dat recht is `proposal` altijd `null`.
- `messages`: oud → nieuw, `role` `learner` of `tutor`, hooguit **20** berichten van elk hooguit **2.000** tekens; het laatste is een niet-leeg `learner`-bericht. Stuur bij een langer gesprek alleen de laatste 20 mee.
- `question`, `expected`, `answer`, `feedback`: max 4.000 tekens. `deck_id` verplicht (`400`; niet leesbaar: `404`). Taal van het antwoord zoals bij `/ai/check-answer`. `reply` max 2.000 tekens. Standaardmodel: Haiku.

**Fouten:** `400` ongeldige body of `model_not_allowed`, `401` niet ingelogd, `403` `entitlement_required`, `404` deck niet gevonden, `429` `ai_daily_cap_reached` / `ai_busy`, `502` `ai_bad_output`, `503` `ai_unavailable`.

### POST `/ai/suggest-description` 💰
Voorstel voor de beschrijving van een **eigen** deck (deckinstellingen). Entitlement `ai_authoring`, doel `description_suggest` (Haiku). Er wordt niets bewaard; de app zet het voorstel in het veld en de eigenaar slaat zelf op.

**Request body:** `{ deck_id, title?, tags?, description?, language?, model? }` — naam, tags en beschrijving zoals ze nu in het paneel staan (nog niet opgeslagen); ontbreken ze, dan die van het deck. De AI krijgt daarnaast het aantal kaarten, een gelijkmatige steekproef van max. 60 kaarten (vraag/antwoord, ingekort) en het begin van de kennistekst. Taal: die van het deck, anders `language` (de app).

**Response `200`:** `{ description, model, language }` (max. 1000 tekens). Niet de eigenaar of onbekend deck → `404`; lege AI-uitkomst → `502` `ai_bad_output`.

### POST `/ai/suggest-tags` 💰
Tags voorstellen voor een deck (deckinstellingen). Entitlement `ai_authoring`, doel `tag_suggest` (Haiku). Ook voor een deck van een ander dat je mag lezen (dan gaat het om je eigen tags, migratie 059). Er wordt niets bewaard; de app toont de voorstellen en de gebruiker tikt aan wat hij wil.

**Request body:** `{ deck_id, title?, description?, tags?, existing_tags?, language?, model? }` — naam, beschrijving en tags zoals ze nu in het paneel staan; ontbreken ze, dan die van het deck. `existing_tags`: alle tags die de gebruiker al op zijn decks heeft (max. 500, elk max. 100 tekens). De AI krijgt daarnaast het aantal kaarten, een steekproef van max. 60 kaarten en het begin van de kennistekst. Taal van nieuwe tags: die van het deck, anders `language`.

**Response `200`:** `{ existing, new, model, language }` — `existing`: max. 8 tags uit `existing_tags` die passen; `new`: max. 4 nieuwe tags (kleine letters, max. 40 tekens). Alles genormaliseerd naar kleine letters, zonder wat het deck al heeft; een "nieuwe" tag die al bestaat staat onder `existing`. Niets bruikbaars → `502` `ai_bad_output`. Onbekend of onleesbaar deck → `404`.

### POST `/ai/suggest-check` 💰
Stelt controlepunten en goede varianten voor één kaart voor. Alleen een voorstel: er wordt niets opgeslagen; de bewerker bewaart het zelf via `PUT /cards/:id`. Entitlement `ai_authoring`.

`{ "question": "…", "answer": "…", "deck_id": "uuid", "language?": "nl", "model?": "…" }` → `200` `{ "notes": "- …", "accepted": ["…"], "model": "…", "language": "nl" }`. `deck_id` verplicht (zie `/ai/check-answer`); taal zoals daar. Varianten die na normaliseren gelijk zijn aan `answer` vallen weg. Standaardmodel: Sonnet.

### Bewaarde instructies (`/ai/instructions`)
Instructies die de gebruiker zelf bewaarde om bij een volgende opdracht met één tik terug te zetten. Alleen op verzoek; de server bewaart hier nooit zelf iets. Gratis.

- `GET /ai/instructions?purpose=insight&deck_ids=uuid,uuid` → `{ "saved": [ { "id", "purpose", "text", "deck_ids", "created_at", "updated_at" } ], "recent": [ { "text" } ] }`. `purpose`: `insight`, `generate` of `edit`. `saved`: eerst die bij een van deze decks horen, dan de algemene (`deck_ids` leeg). `recent`: tot 10 eerdere instructies bij deze decks, uit wat al bestond (de prompt van eerdere AI-opdrachten, het eigen deel van eerdere inzichtsessies), zonder wat al bewaard is. Niet apart opgeslagen.
- `POST /ai/instructions` `{ "purpose", "text", "deck_ids?": [] }` → `201`. Dezelfde tekst nog eens bewaren voegt de decks samen. Max 200 per gebruiker (`409` `too_many_instructions`).
- `PATCH /ai/instructions/:id` `{ "text?", "deck_ids?" }` → `200`.
- `DELETE /ai/instructions/:id` → `204`.

### GET `/ai/jobs?deck_id=…`
De laatste 30 jobs van een deck, nieuwste eerst → `{ "jobs": [ … ] }`. Zonder schrijfrecht op het deck (of zonder `deck_id`) een lege lijst.

### GET `/ai/jobs/:id`
→ `{ "job": { … } }`. `404` als de job niet bestaat of de gebruiker het deck niet mag bewerken.

### GET `/ai/jobs/:id/proposals`
→ `{ "job": { … }, "proposals": [ … ] }`, in de volgorde van de kaarten in de opdracht. Ook de al besliste voorstellen staan erin.

### POST `/ai/proposals/:id/accept`
Voert één voorstel uit.

**Body (alles optioneel):**
```json
{
  "keep_scores": true,
  "payload": { "question": "…", "answer": "…" }
}
```

- `keep_scores` (standaard `true`) — of de voortgang meegaat. De keuze geldt voor **alle gebruikers** van het deck. Bij `update` blijft de voortgang staan of wordt hij gewist; bij `split` telt de keuze niet: de voortgang blijft altijd; bij `merge` krijgt de nieuwe kaart per gebruiker de zwakste voortgang van de bronkaarten, voor wie op alle bronkaarten voortgang had. Zonder behoud beginnen de nieuwe kaarten blanco.
- `payload` — een door de gebruiker aangepaste versie. Toegestaan: `question`/`answer` (update, create, merge), `cards` (split, 2 t/m 20), `depends_on` (dependency: de gebruiker kiest zelf, max 50 kaarten uit hetzelfde deck; dit **vervangt** de hele set van de kaart) en `content` (knowledge).

**Response `200`:**
```json
{
  "proposal_id": "uuid",
  "kind": "split",
  "status": "accepted",
  "cards": [ { /* kaart-object, met de eigen voortgang van de aanroeper */ } ],
  "deleted_card_ids": ["uuid"],
  "created_card_ids": ["uuid"],
  "deck_id": "uuid",
  "knowledge_updated": false
}
```

`cards` zijn de nieuwe en gewijzigde kaarten in de vorm van de deck-fetch, zodat de client ze direct lokaal kan opslaan. Daar horen ook kaarten in andere decks bij waarvan de afhankelijkheden meeschoven.

**Fouten:**
- `400` `invalid_payload` — de aangepaste `payload` klopt niet
- `400` `dependency_unknown_card` / `dependency_cycle` — een eigen `depends_on` bevat een kaart buiten het deck, of zou een cirkel maken; het voorstel blijft openstaan
- `404` — voorstel niet gevonden (of geen schrijfrecht op het deck)
- `409` `proposal_not_pending` — er is al over beslist
- `409` `proposal_stale` — een bronkaart is gewijzigd of verwijderd sinds het voorstel gemaakt werd; het voorstel kan niet meer uitgevoerd worden

**Realtime:** de gewone `card_created`/`card_updated`/`card_deleted`-events, en `progress_deleted` voor elke gebruiker wiens voortgang gewist is.

### POST `/ai/proposals/:id/reject`
→ `200` `{ "proposal_id": "uuid", "status": "rejected" }`. `409` `proposal_not_pending` als er al over beslist is.

### POST `/ai/jobs/:id/accept-all`
Accepteert alle wachtende voorstellen van een job, elk in zijn eigen transactie. **Body:** `{ "keep_scores?": true }`.

**Response `200`:**
```json
{
  "accepted": 5,
  "stale": 1,          // overgeslagen: de bronkaart was intussen gewijzigd
  "failed": 0,
  "cards": [ … ],
  "deleted_card_ids": [ … ],
  "created_card_ids": [ … ],
  "deck_id": "uuid",
  "knowledge_updated": false,
  "job": { … }
}
```

Verouderde voorstellen blijven `pending` staan; de client kan ze tonen en laten afwijzen.

### POST `/ai/jobs/:id/reject-all`
Wijst alle wachtende voorstellen af → `200` `{ "rejected": 4, "job": { … } }`.

---

## Kennistekst (`/decks/:id/knowledge`) 🔒

Per deck één **kennistekst**: alles wat een gebruiker na afloop van de vragenlijst moet weten, in een vorm die AI kan lezen. AI leidt hem af uit de kaarten (job `kind: "knowledge"`, het resultaat is een voorstel); de bewerker kan hem daarna met de hand aanpassen. Inzichtsessies gebruiken deze tekst als bron.

### GET `/decks/:id/knowledge`
Leesrecht op het deck volstaat.

**Response `200`:**
```json
{
  "deck_id": "uuid",
  "exists": true,
  "content": "…",
  "edited_by_user": false,     // true zodra iemand hem met de hand heeft aangepast
  "stale": true,               // de kaarten zijn gewijzigd sinds de tekst gemaakt is
  "card_count": 120,
  "can_edit": true,
  "updated_at": "…",
  "insight_instructions": "Gebruik bij Servisch het cyrillisch; vraag nooit om een cyrillisch antwoord.",
  "language": "nl"             // = decks.language (deckinstelling), alleen ter informatie
}
```

Bestaat er nog geen tekst, dan is `exists` `false` en `content` leeg. `insight_instructions` zijn vaste aanwijzingen van de bewerker voor inzichtvragen over dit deck (taal, schrift, waarin de leerling mag antwoorden); ze kunnen er ook zonder tekst al zijn. Leeg = geen.

### PUT `/decks/:id/knowledge`
`{ "content?": "…", "insight_instructions?": "…", "language?": "nl" }` → `200` het bijgewerkte object. `language` is verouderd (voor oudere clients): hij zet de deckinstelling `language` (zie `PUT /decks/:id`), alleen voor de eigenaar (anders `403`). Minstens één veld; wat ontbreekt blijft staan. `content` max 200.000 tekens en niet leeg; `insight_instructions` max 4.000 tekens, leeg wist ze. Vereist schrijfrecht op het deck (`403`), géén entitlement: met de hand schrijven is gratis.

---

## Inzicht (`/insight`) 🔒

**Inzichtsessies**: de gebruiker kiest één of meer decks en krijgt open vragen die verbanden leggen over de kennisteksten heen. AI maakt de vragen op het moment zelf en beoordeelt het vrije antwoord. Daaruit volgt een aparte **inzichtscore** per deck, los van de gewone voortgang.

Een sessie starten en een antwoord laten beoordelen vereist 💰 entitlement `ai_insight`; teruglezen en de scores zijn gratis.

### Het vraag-object

```json
{
  "id": "uuid",
  "session_id": "uuid",
  "position": 0,
  "deck_ids": ["uuid"],            // de decks waar deze vraag op leunt
  "question": "Waarom …?",
  "answer": null,                  // het antwoord van de gebruiker
  "score": null,                   // 0–100, na beoordeling
  "feedback": null,
  "answered_at": null,
  "model_answer": "…",             // alleen aanwezig ná het antwoorden
  "criteria": ["…", "…"]           // idem
}
```

### POST `/insight/sessions` 💰
`{ "deck_ids": ["uuid"], "count?": 5, "model?": "claude-opus-5-5", "instructions?": "…", "language?": "nl" }` → `201`. `instructions` (max 4.000 tekens) zijn extra aanwijzingen voor deze sessie. **Meerdere decks:** eerst is een combinatietekst nodig (`POST /insight/combination`, anders `409` `combination_missing`). De vragen komen uit de kennisteksten aan elkaar, elk onder een kop `# <titel>` (zie `/insight/combined`), plus die combinatietekst; de ideeën bij de combinatie gaan als instructie mee (ook bij het beoordelen). De server kiest per vraag een **verbinding** uit de combinatietekst: steeds de minst gevraagde voor deze set decks (over eerdere sessies heen), bij gelijke stand willekeurig. De vraag moet die verbinding testen; zijn `deck_ids` zijn de decks die de verbinding bij titel noemt plus de `deck_refs` van het model. Heeft de combinatie geen verbindingen (de decks hebben niets gemeen), dan verdeelt de server de vragen om en om over de decks zoals voorheen: dat deck staat dan vooraan in de `deck_ids` van de vraag. **Taal:** bij één deck de `language` van dat deck (deckinstelling); bij meerdere decks, of een deck zonder taal, de meegestuurde `language` (de taal van de app; zonder: `nl`). De kennistekst bepaalt de taal niet en de uitvoer wordt niet op taal gecontroleerd. Vragen, modelantwoorden en feedback komen in die taal; de sessie bewaart hem als `language`. Samen met de `insight_instructions` van de gekozen decks gaan ze naar het model bij het maken én bij het beoordelen; de sessie bewaart de samengevoegde tekst als `instructions`. Een gekozen `model` (uit `model_choices`) geldt voor de hele sessie: vragen maken én de antwoorden beoordelen; anders `400` `model_not_allowed`.
```json
{
  "session": { "id": "uuid", "user_id": "uuid", "deck_ids": ["uuid"], "model": null, "instructions": "", "created_at": "…" },
  "questions": [ { … } ],
  "stale_deck_ids": ["uuid"],      // decks waarvan de kennistekst verouderd is; de sessie gaat wel door
  "combination_stale": false       // de combinatietekst is ouder dan een kennistekst; idem
}
```

Max **10** decks en **10** vragen per sessie (standaard 5). Leesrecht op elk deck is vereist (`404`). De server geeft de laatste 30 vragen over dezelfde combinatie decks mee aan AI, zodat vragen niet terugkomen.

**Fouten:** `409` `knowledge_missing` met `deck_ids` (deze decks hebben nog geen kennistekst), `409` `combination_missing` (meerdere decks zonder combinatietekst), `429` `ai_daily_cap_reached`, `502` `ai_bad_output`, `503` `ai_unavailable`.

### GET `/insight/sessions/:id`
→ `{ "session": { … }, "questions": [ … ] }`. Alleen eigen sessies.

### GET `/insight/combined?deck_ids=a,b`
De samengevoegde kennistekst van minstens twee decks, waaruit een inzichtsessie over die decks haar vragen maakt: hun kennisteksten volledig aan elkaar, elk onder een kop `# <titel>`, in de volgorde van `deck_ids`. Geen AI, niets opgeslagen: hij volgt de deckteksten vanzelf. Leesrecht op elk deck nodig (`404`), geen entitlement; elk deck heeft een kennistekst nodig (`409` `knowledge_missing`).
```json
{ "deck_ids": ["uuid", "uuid"], "stale": false, "content": "# Werkwoorden\n\n## Afbakening\n…" }
```
`stale`: een deck heeft kaarten gewijzigd sinds zijn kennistekst.

Daarnaast `combination`: de opgeslagen combinatietekst van déze gebruiker voor deze set decks (volgorde maakt niet uit), of `null`:
```json
{ "deck_ids": ["uuid", "uuid"],          // gesorteerd
  "ideas": "Ik kan geen cyrillisch typen, wel lezen.",
  "content": "## Rollen\n…\n## Verbindingen\n- Woorden + Werkwoorden: …",
  "connections": ["Woorden + Werkwoorden: …"],   // de "- "-regels onder ## Verbindingen
  "exists": true, "stale": false, "edited_by_user": false, "model": null, "updated_at": "…" }
```
`stale`: een kennistekst is veranderd sinds de combinatie gemaakt (of met de hand bewaard) werd. `exists: false`: er zijn alleen ideeën bewaard.

### POST `/insight/combination` 💰
`{ "deck_ids": ["uuid", "uuid"], "ideas?": "…", "model?": "…", "language?": "nl" }` → `201` het `combination`-object hierboven. Taal: de meegestuurde `language` (de taal van de app), zoals bij `/insight/sessions` met meerdere decks. Maakt (of vernieuwt) de combinatietekst met AI (doel `insight_combine`, standaard het grotere model, telt mee in de dagcap van `ai_insight`). De kennisteksten zelf staan er niet in — die gaan bij elke sessie letterlijk mee — alleen hoe de decks samenkomen, onder vaste koppen: `## Rollen`, `## Verbindingen` (één verbinding per `- `-regel, met de decks bij titel, de richting en een voorbeeld), `## Leemtes`, `## Produceren en herkennen` (wat de leerling zelf moet kunnen maken en wat alleen herkennen), `## Vraagrichtingen`. `ideas` (max 4.000 tekens) zijn aanwijzingen van de gebruiker voor deze combinatie; weggelaten = de bewaarde ideeën. Bestaat er al een tekst, dan gaat die mee als vorige versie (eigen bewerkingen blijven zoveel mogelijk staan). Minstens twee decks, leesrecht op elk (`404`), elk met een kennistekst (`409` `knowledge_missing`). Entitlement `ai_insight`.

### PUT `/insight/combination`
`{ "deck_ids": [...], "content?": "…", "ideas?": "…" }` → `200` het `combination`-object. Met de hand bewerken, zonder AI en zonder entitlement. Minstens één van beide; `content` mag niet leeg zijn (max 50.000 tekens). Een bewaarde tekst geldt als bij (`stale: false`) en krijgt `edited_by_user: true`.

### POST `/insight/questions/:id/answer` 💰
`{ "answer": "…", "language?": "nl" }` (max 8.000 tekens) → `200` het vraag-object, nu met `score`, `feedback`, `model_answer`, `criteria` en `connection` (de verbinding die de vraag testte, of `null`). Een vraag kan één keer beantwoord worden: daarna `409` `already_answered`.

### POST `/insight/questions/:id/chat` 💰
Doorpraten met de AI over een **beantwoorde** vraag (anders `409` `not_answered`). Beoordelen en doorpraten gebeuren in de `language` van de sessie; een oude sessie zonder taal volgt de regel van `/insight/sessions` met de meegestuurde `language` (taal van de app). Het gesprek wordt niet bewaard: de client stuurt het tot nu toe mee, oud → nieuw.
```json
{ "messages": [
  { "role": "learner", "text": "Waarom telde mijn tweede punt niet?" },
  { "role": "tutor",   "text": "…" },
  { "role": "learner", "text": "En als …?" }
] }
```
`role` is `learner` of `tutor`; het laatste bericht is van de leerling. Max 40 berichten, 4.000 tekens per bericht. → `200 { "reply": "…" }` in de taal van de sessie. De vraag, het antwoord, de score, de feedback en de rubric gaan als context mee; de score verandert niet. Doel `insight_chat` (eigen regel in het verbruik, telt mee in de dagcap van `ai_insight`), met het model van de sessie.

### POST `/insight/quiz` 💰
Meerkeuzevragen uit de kennisteksten, puur om te oefenen. **Er wordt niets bewaard** (alleen de verbruiksregel) en geen enkele score verandert; daarom gaat het goede antwoord gewoon mee.

`{ "deck_ids": ["uuid"], "count?": 5, "kinds?": ["single", "multiple", "match"], "previous_questions?": ["…"], "model?": "…" }` → `200`:
```json
{
  "questions": [
    { "kind": "single", "question": "…", "options": ["…", "…", "…", "…"], "correct_index": 2, "correct_indices": [2], "explanation": "…", "deck_ids": ["uuid"] },
    { "kind": "multiple", "question": "…", "options": ["…", "…", "…", "…", "…"], "correct_indices": [0, 3], "explanation": "…", "deck_ids": ["uuid"] },
    { "kind": "match", "question": "…", "left": ["…", "…", "…"], "right": ["…", "…", "…"], "matches": [2, 0, 1], "explanation": "…", "deck_ids": ["uuid"] }
  ],
  "language": "nl",
  "deck_ids": ["uuid"],
  "skipped_deck_ids": ["uuid"],
  "stale_deck_ids": []
}
```
`count` 1–10. `deck_ids` tot 500 (de play-knop zonder selectie = alles wat in beeld staat): decks die de gebruiker niet kan lezen vallen weg (niets leesbaars: `404`), decks zonder kennistekst komen in `skipped_deck_ids` (geen enkel deck met tekst: `409` `knowledge_missing` met `deck_ids`). Uit de rest kiest de server per aanroep willekeurig hooguit 10 decks binnen 150.000 tekens kennistekst (`deck_ids` in het antwoord): een volgende ronde kan dus over andere decks gaan. Een combinatietekst is niet nodig. `previous_questions` (max 60, elk max 1.000 tekens) is wat de client deze sessie al vroeg; het model herhaalt die niet. `kinds` (standaard `["single"]`, voor oudere apps) zegt welke soorten de client kan tonen: `single` (één goed antwoord: het goede antwoord en drie afleiders), `multiple` (2–3 goede antwoorden en 1–3 afleiders, hooguit 5 opties; de leerling kiest ze allemaal) en `match` (3–5 paren verbinden: `left` in volgorde, `right` geschud, `matches[i]` = plek in `right` die bij `left[i]` hoort). Het model levert goede antwoorden en afleiders apart; de server schudt ze (`options`, met `correct_indices`, en bij `single` ook `correct_index`), maakt van een `multiple` met één goed antwoord een `single`, en laat onbruikbare vragen weg (een `single` met minder dan twee echte afleiders, een `match` met minder dan drie paren, een soort die niet gevraagd is) (niets over: `502` `ai_bad_output`). De `insight_instructions` van de decks gaan mee; taal zoals bij `/insight/sessions`: één deck in deze ronde → de taal van dat deck, meerdere → de meegestuurde `language` (taal van de app). Doel `quiz_generate` (standaard het snelle model, eigen regel in het verbruik, telt mee in de dagcap van `ai_insight`). Entitlement `ai_insight`.

### GET `/insight/scores`
```json
{
  "decks": [
    { "deck_id": "uuid", "score": 72, "questions": 8, "last_answered_at": "…" }
  ],
  "total": 72,
  "min_questions": 3
}
```

De score per deck is een gewogen gemiddelde van de beoordelingen, waarbij recente antwoorden zwaarder tellen. Onder de `min_questions` beantwoorde vragen is `score` `null`. Een vraag die op meerdere decks leunt telt voor elk van die decks. `total` is het gemiddelde van de decks die een score hebben, of `null`.

---

## Meldingen "moet bewerkt worden" (`/flags`) 🔒

Migratie 065. Iedereen die een deck mag lezen kan een kaart (of meerdere) of het hele deck melden.
Per melder is er per kaart/deck hooguit één open melding: opnieuw melden past reden en toelichting aan.

**Gewone redenen** (`incorrect`, `incomplete`, `wrong_media`, `no_attribution`, `unclear`, `typo`,
`duplicate`, `other` — bij `other` is `note` verplicht, anders `400` `note_required`): de eigenaar en
alle editors hebben open meldingen op hun Te doen-lijst; één van hen sluit hem met "wordt niet
aangepast" (`rejected`) of, als `edited_since` waar is, "markeer als afgehandeld" (`resolved`). Bij een
deckmelding toont de app "Deck aangepast" pas na minstens één aanpassing (`edited_since`, of lokaal: een
kaart, de volgorde, een blok of een voorwaarde); een deckmelding opent het deck zonder filter, met de
deckmeldingen bovenin, een kaartmelding opent het met `?filter=flags`.

**Moderatie** (`illegal`, `inappropriate`): alléén bij de moderators (`users.is_moderator`, en altijd
`ADMIN_USERS`), niet bij eigenaar of editors. Een open `illegal`-melding maakt een openbaar deck meteen
**onvindbaar voor nieuwe mensen** (bibliotheek, volgen, uitnodigingslinks); wie het heeft merkt niets, en
de eigenaar ook niet. Een openbaar deck is te melden zonder het te volgen.
Gemelde decks staan niet in de decklijst van de moderator; hij bekijkt ze in view mode
(`GET /flags/moderation/decks/:id`) en besluit daar of vanuit de melding: afwijzen, waarschuwen, deck
blokkeren, deck verwijderen, het account van de eigenaar blokkeren of verwijderen, of "mogelijk
kindermisbruik" (`seal_deck`).

**Melder:** is een melding gesloten, dan staat hij in `updates` van de melder tot `POST /flags/:id/seen`.
Bij een moderatiebesluit zonder naam van de moderator en zonder toelichting. `seal_deck` ziet de melder
als `block_deck`.

Het meldingsobject:

```json
{ "id": "uuid", "deck_id": "uuid", "deck_title": "Vogels", "card_id": "uuid | null",
  "card_question": "…", "card_answer": "…", "reason": "incorrect", "note": "… | null",
  "reporter_username": "piet | null", "mine": false,
  "status": "open | resolved | rejected", "handled_note": "… | null",
  "handled_by_username": "… | null", "moderation_action": "dismiss | warn | block_deck | delete_deck | block_account | delete_account | null",
  "handled_at": "… | null", "can_open": true, "can_handle": true, "edited_since": false,
  "created_at": "…", "updated_at": "…" }
```

`edited_since`: de kaart (bij een deckmelding: het deck of een kaart erin) is aangepast na de laatste
melding. Op de moderatiepagina daarnaast `owner_id`, `owner_username`, `owner_is_moderator`,
`owner_is_admin`, `owner_warnings` (eerdere waarschuwingen) en `is_public`.

### POST `/flags`
Body `{ "deck_id", "card_ids"?: [uuid, …] (max 200; leeg/weg = het hele deck), "reason", "note"? (max 1000) }`
→ `201 { "flags": [ … ] }`. `404` als je het deck niet mag lezen of een kaart niet bij het deck hoort.

### GET `/flags/todo`
→ `{ "flags", "updates", "warnings", "fixes", "approvals", "is_moderator", "moderation_count" }`. `flags`: open gewone meldingen
op decks die ik mag bewerken. `updates`: mijn gesloten meldingen die ik nog niet zag. `warnings`:
`[{ id, reason, message, deck_title, card_question, deck_id, card_id, created_at }]`, waarschuwingen aan mij
(`deck_id`/`card_id` zijn `null` als het deck of de kaart niet meer te openen is; migratie 068). De app
toont ze meteen als dialoog.

### GET `/flags/moderation` (moderators; anders `404`)
Alle open moderatiemeldingen, oudste eerst → `{ "flags": [ … ], "requests": [ … ], "account_requests": [ … ] }`
(open verzoeken om een deck vrij te geven, en om een account te deblokkeren).

### GET `/flags/deck/:id`
Open meldingen op één deck → `{ "can_edit": bool, "flags": [ … ] }`. Een editor krijgt alle gewone
meldingen, een lezer alleen zijn eigen; moderatiemeldingen alleen de melder zelf.

### POST `/flags/:id/handle` (editor, gewone meldingen)
Body `{ "status": "resolved" | "rejected", "note"?: "voor de melder" (max 1000) }` → `{ "id", "status" }`.
Al gesloten door een ander: `200` met de bestaande status. Moderatiemelding: `404`.

### POST `/flags/:id/moderate` (moderators)
Body `{ "action": "dismiss" | "warn" | "block_deck" | "delete_deck" | "block_account" | "delete_account" |
"seal_deck", "message"?: "…", "confirm"?: true }` (`message` verplicht bij `warn`, `block_deck`,
`block_account` en `delete_account`, max 2000; `confirm: true` verplicht bij `seal_deck`, anders `400`
`confirm_required`) → `{ "id", "status", "action" }`. `dismiss` → alleen deze
melding `rejected`. Elk ander besluit gaat over het **hele deck** en sluit **alle** open
moderatiemeldingen erop (`resolved`, met dezelfde `moderation_action`):
- `warn`: waarschuwing op de Te doen-lijst van de eigenaar (de app zet er "bij herhaling kan je account
  verwijderd worden" bij); staat in het log;
- `block_deck`: het deck blokkeren (zie hieronder);
- `delete_deck`: het deck verdwijnt voor **iedereen**, met ieders voortgang (soft-delete van deck en
  `user_card_progress`; `deck_deleted` naar eigenaar en ontvangers, tombstone via de sync);
- `block_account`: dit deck geblokkeerd en het account beperkt (zie "Geblokkeerd account");
- `delete_account`: de eigenaar kan meteen niet meer inloggen (`users.banned_at`, alle tokens ongeldig,
  sockets dicht; inloggen → `403` `account_blocked` met `case_number` en `support_email`,
  `POST /auth/me/restore` werkt niet). Hij krijgt een mail met reden en zaaknummer. Alleen dit deck wordt
  geblokkeerd; zijn andere decks blijven werken voor wie ze heeft, maar zijn onvindbaar. Er wordt pas na
  **12 maanden** gewist; tot dan kan de beheerder herstellen (zie Beheer);
- `seal_deck` (mogelijk kindermisbruik): het deck is meteen dicht voor iedereen, ook de eigenaar en de
  moderators, en het account van de eigenaar staat in onderzoek (`kind: "investigation"`). Alleen de
  beheerder handelt het verder af.

`409` `no_owner` (deck zonder eigenaar bij `warn`/`block_account`/`delete_account`), `403` `protected_account`
(beheerder, jezelf, of een moderator terwijl je zelf geen beheerder bent).

### POST `/flags/moderation/decks/:id/moderate` (moderators)
Zelfde besluiten vanuit de deckweergave, ook zonder melding. `dismiss` wijst alle open
moderatiemeldingen op het deck af → `{ "id", "action", "closed": n }`; de rest → `{ "id", "action" }`.

### Gevraagde aanpassingen (migratie 069)
Een melding **illegale inhoud** is pas klaar als een moderator de aanpassing goedkeurt. `warn`, `block_deck`
en `block_account` sluiten de melding voor de melder, maar zetten per gemelde kaart (of voor het hele deck)
een open aanpassing: `todo` (nog niet aangepast, rood omlijnd) of `edited` (aangepast en voorgelegd, wacht op
akkoord, oranje omlijnd). Gewijzigd = vraag, antwoord of media van de kaart (deck: ook titel, beschrijving
en kaarten erbij of eraf); verplaatsen of vertalen telt niet. Het wordt pas
`edited` als de eigenaar de kaart of het deck als aangepast markeert (`fix/submit`, of het vrijgaveverzoek bij een
geblokkeerd deck). Is de kaart of het deck verwijderd, dan
verdwijnt hij bij de eigenaar, maar blijft hij bij de moderators staan als `deleted` (ook een melding waar
nog geen besluit over was) tot een van hen `accept` stuurt of de bewaartermijn van verwijderde rijen om is.
Tot akkoord is het deck niet te vinden of te volgen voor nieuwe mensen.

- `GET /flags/todo` en `GET /flags/deck/:id` geven de **eigenaar** `fixes: [{ id, deck_id, card_id, state }]`;
  bij `/flags/deck/:id` ook `changed` (is de inhoud gewijzigd sinds het verzoek) en `message`: het laatste bericht van de moderator over die kaart of het deck (of `null`).
- `GET /flags/moderation` en `GET /flags/moderation/decks/:id` geven `fixes`: meldingsobjecten met
  `fix_state` (`todo` | `edited` | `deleted`), `fix_requested_at`, `deck_blocked` en `deck_deleted`.
  `moderation_count` telt `deleted` en `edited` mee (`edited` niet van een geblokkeerd deck: dat loopt via
  het vrijgaveverzoek).
- `POST /flags/:id/fix/submit` (eigenaar): naar de moderator →
  `{ "id", "state": "edited" }`. 409 `not_changed` (niets gewijzigd) of `deck_blocked`.
- Na `accept` staat de kaart of het deck bij de eigenaar in `approvals` van `GET /flags/todo`
  (`{ id, deck_id, deck_title, card_id, card_question, accepted_at }`) tot `POST /flags/:id/fix/seen` → 204.
  `blocks` hebben `owner_seen`: of de eigenaar het laatste besluit (blokkade, afwijzing, vrijgave) zag.
- `POST /flags/:id/fix` `{ "action": "accept" | "refuse", "message"? }` (moderators). `refuse` (`message`
  verplicht) stuurt de eigenaar een nieuwe waarschuwing en zet hem terug op `todo`. `409` `deck_blocked`:
  vrijgeven (`/flags/blocks/:id/lift`) keurt alles op het deck goed. `409` `deleted`: afwijzen kan niet als
  de kaart of het deck weg is.
- Wijzigt er iets in een deck met een open aanpassing, dan krijgen de eigenaar en de moderators `flags_changed`.

### POST `/flags/:id/seen` · POST `/flags/warnings/:id/seen`
Gezien → `204`.

### DELETE `/flags/:id`
Eigen open melding intrekken → `204`.

### Geblokkeerde decks (migratie 066)
Een geblokkeerd deck (`decks.blocked_at`, in elke deckrij via `d.*`) is de **4e deckstatus**, alleen door
een moderator te zetten (besluit 2026-12-17). Iedereen die het had **houdt** het (deelrijen en voortgang
blijven), maar: in de app grijs met een badge, due en nieuw op 0 (ook `/review/decks/summary`), niet in
`/review/due` of `/review/new`, en `POST /review/progress` → `403`; de scores blijven. Niet in
`/decks/public(/popular)`, niet te volgen, niet in groepscatalogi of uitnodigingslinks;
`POST /decks/:id/share`, een deck aan een groep toevoegen en `POST /decks/:id/transfer` → `409`
`deck_blocked`. Een deelrij die tijdens de blokkade **nieuw** actief zou worden, blijft geparkeerd
(trigger: `revoked_at` + `blocked = true`) en komt bij vrijgeven alsnog tot leven. Blokkeren en vrijgeven
sturen `share_resolved` naar iedereen met het deck (de sync levert de deckrij opnieuw) en `flags_changed`
naar de eigenaar; `is_public` blijft bewaard.

**Inhoud op slot (migratie 067).** Alleen de eigenaar (en de moderator in view mode) krijgt de inhoud van
een geblokkeerd deck. Voor ieder ander heeft de deckrij `content_locked: true`, zonder beschrijving, tags
en blokken; kaarten, kennistekst en statistieken per kaart komen niet mee. De client **wist** de kaarten
en media van zo'n deck lokaal en haalt ze na vrijgeven opnieuw op. Bij een verzegeld deck geldt dat ook
voor de eigenaar. De gewone media-URL's geven dan `404`; wie de inhoud wel mag zien haalt een sleutel bij
`GET /account/media-key` en zet die als `?k=` achter de URL. Verwijdert de eigenaar een geblokkeerd deck,
of wordt zijn account gewist, dan verdwijnt het voor iedereen (geen overdracht).

**Niet-gedeeld deck bekijken.** `GET /flags/moderation/decks/:id` werkt voor een privédeck alleen voor de
beheerder, en alleen met `?reason=…` (anders `403` `reason_required`); elke inzage komt met reden in
`deck_inspections`.

`GET /flags/todo` geeft ook `blocks`: mijn geblokkeerde decks en vrijgaven die ik nog niet zag
(`{ id, deck_id, deck_title, reason, message, created_at, requested_at, request_note, refused_at,
refused_note, lifted_at, lift_note }`). `GET /flags/deck/:id` geeft de eigenaar `block` (of `null`).
`GET /flags/moderation` geeft ook `requests` (open vrijgaveverzoeken, met `owner_username`,
`owner_warnings`, `owner_blocks`); `moderation_count` telt ze mee.

- `GET /flags/moderation/decks/:id` (moderators) → `{ deck: { id, title, description, blocks, language, is_public, blocked_at,
  owner_id, owner_username, owner_is_moderator, owner_is_admin, followers }, cards: [{ id, deck_id, question, answer,
  media, block_id, sort_key, geo, answer_check, speech, created_at, updated_at }], flags: [ open moderatiemeldingen ], owner_log: { user_id, username, banned_at, warnings: [{ id,
  reason, message, deck_title, card_question, created_at }], blocks: [{ id, deck_id, deck_title, reason,
  message, created_at, requested_at, refused_at, refused_note, lifted_at }] } | null }`: het deck bekijken
  zonder toegang (view mode), met het moderatielog van de eigenaar.
- `POST /flags/blocks/:id/request` `{ note }` (eigenaar, verplicht) → vrijgave aanvragen.
- `POST /flags/blocks/:id/lift` `{ note? }` (moderator) → vrijgeven.
- `POST /flags/blocks/:id/refuse` `{ note }` (moderator, verplicht) → verzoek afwijzen; de eigenaar ziet
  `refused_note` en kan opnieuw aanvragen.
- `POST /flags/blocks/:id/seen` (eigenaar) → vrijgave gezien, `204`.

Na elke wijziging krijgen de editors (gewone reden) of de moderators (moderatiereden), plus de melder
en een gewaarschuwde, het WS-event `flags_changed`.

### Geblokkeerd account (migratie 067)
Een geblokkeerd account kan inloggen (login en `GET /auth/me` geven `account_restricted: true`), maar elke route buiten een vaste
lijst geeft `403` `account_restricted` en de WebSocket sluit met `4004`. Wel toegestaan: de routes
hieronder, de eigen sessie (uitloggen, account verwijderen), `PUT`/`DELETE` `/cards/:id` en titel en
beschrijving via `PUT /decks/:id`, voor eigen gemelde of geblokkeerde decks. Foto's weghalen mag, toevoegen niet. Voortgang blijft bewaard; de client
houdt zijn wachtrij vast tot na de deblokkade.

- `GET /account/block` → `{ "block": null }` of waarom, zaaknummer (`GF-<n>`), `support_email` en de decks
  die aangepast mogen worden. In onderzoek: alleen `investigation: true`, zaaknummer en adres. Een open
  `illegal`-melding wordt hier **nooit** genoemd.
- `GET /account/block/decks/:id` → de kaarten en gewone meldingen van zo'n deck. Met `fix_state` (zie "Gevraagde aanpassingen") per kaart en op het deck.
- `POST /account/block/request` `{ note }` → deblokkade aanvragen.
- `GET /account/media-key` → kortlevende sleutel voor media van geblokkeerde decks (`?k=`).
- `POST /flags/accounts/:id/lift` `{ note? }` · `POST /flags/accounts/:id/refuse` `{ note }` (moderators).

### PUT `/admin/users/:id/moderator` (alleen ADMIN_USERS)
Body `{ "is_moderator": bool }` → `{ "id", "is_moderator" }`. `GET /admin/users` geeft per gebruiker
ook `is_moderator` en `is_admin`.

## Abonnementen (`/subscriptions`) 🔒

Een account kan **meerdere abonnementen** tegelijk hebben (migratie 022). Elk abonnement is een periode op één **product** (`product_key`); welke features een product ontgrendelt staat in `src/config/products.js` als **entitlements**. De client checkt features altijd op entitlement, nooit op product — zo kunnen bundels later dezelfde features ontgrendelen.

**Tier-opzet** (EXAM_PLAN.md, besluit 2026-07-19): `pro` ontgrendelt alle extra features zonder externe API-kosten; daarboven komen t.z.t. `pro_plus` en `pro_max` voor de features mét API-kosten (spraak, AI-check), als superset van de lagere tiers. De getoonde namen ("Pro+"/"Pro Max") zijn puur frontend — de keys zijn definitief.

Huidige producten → entitlements:

| `product_key` | entitlements |
|---|---|
| `pro` | `exam_planning` — examens inplannen + examentraining; `group_management` — groepen aanmaken/beheren + catalogus |
| `pro_plus` *(volgt)* | `pro` + `speech_recognition` — spraakherkenning in alle talen |
| `pro_max` | `pro` + `ai_authoring` — AI: kaarten maken, aanpassen, splitsen, samenvoegen, kennistekst; `ai_insight` — inzichtsessies en inzichtscore. Spraak en `ai_answer_check` (AI-antwoordcontrole) komen erbij zodra ze gebouwd zijn |

**"Actief"** = `started_at <= nu` en (`expires_at` leeg of in de toekomst). `canceled_at` is informatief ("verlengt niet meer"): wie opzegt houdt toegang tot `expires_at`, zoals bij de app-stores.

Er is **geen schrijf-endpoint** voor clients: abonnementen ontstaan server-side (nu handmatig via SQL, later via betaalprovider-webhooks).

Endpoints achter een ontbrekende entitlement antwoorden met **`403`**:
```json
{ "error": "Subscription required", "code": "entitlement_required", "entitlement": "speech_recognition" }
```
De client hoort op `code == "entitlement_required"` een gerichte upgrade-prompt te tonen (géén generieke foutmelding).

### GET `/subscriptions`
Alle abonnementsrijen van de gebruiker (ook verlopen — voor "verlopen op …"-weergave) plus de actieve entitlements.

**Response `200`:**
```json
{
  "subscriptions": [
    {
      "id": "uuid",
      "product_key": "pro_speech",
      "started_at": "2026-07-01T00:00:00.000Z",
      "expires_at": "2026-08-01T00:00:00.000Z",   // null = doorlopend
      "canceled_at": null,
      "source": "manual",                          // manual | stripe | app_store | play_store
      "active": true
    }
  ],
  "entitlements": ["speech_recognition"]
}
```

---

## WebSocket (`/ws`)

Realtime push-notificaties voor alle schrijfoperaties. De server broadcast naar alle open verbindingen van dezelfde gebruiker. **Deck- en kaart-events fannen sinds de sharing-release ook uit naar alle actieve recipients** van het betreffende deck (`deck_updated`, `deck_deleted`, `card_created/updated/deleted`); `deck_created` en alle progress-/stats-events blijven per-user.

### Verbinding maken

Er zijn twee manieren om te authenticeren. **Voorkeur: het auth-bericht** — een query string belandt in de access-logs van de reverse proxy, een WebSocket-bericht niet.

**(a) Token als eerste bericht (aanbevolen):**
```
wss://<domein>/ws        (productie)
ws://localhost:3000/ws   (lokaal)
```
Stuur direct na `open` als eerste bericht:
```json
{ "type": "auth", "token": "<jwt>" }
```
De server heeft **5 seconden** om het auth-bericht te ontvangen; blijft het uit, dan sluit hij met `4003` (auth-timeout — er is geen token beoordeeld, de client hoort gewoon te reconnecten). Vóór authenticatie worden andere berichten genegeerd (de timeout loopt door). Bij succes volgt geen bevestiging — de verbinding blijft simpelweg open en events beginnen te stromen.

**(b) Token in de query string (verouderd, blijft voorlopig werken):**
```
wss://<domein>/ws?token=<jwt>
```
Dit pad blijft ondersteund zolang er clients zijn die het gebruiken, maar verdwijnt zodra `min_client_build` de oude clients uitsluit. Nieuwe clients gebruiken (a).

**Sluitcodes:**

| Code | Betekenis | Reconnecten? |
|------|-----------|--------------|
| `4001` | Ongeldig, ontbrekend of verlopen token. Verloopt het token terwijl de verbinding openstaat, dan sluit de server eveneens met `4001`. Advies aan de client: verifieer met `GET /v2/auth/me` vóór het weggooien van de sessie — alleen een echte `401` betekent opnieuw inloggen. | **Nee** — opnieuw inloggen (na REST-verificatie) |
| `4002` | Te veel gelijktijdige verbindingen voor deze gebruiker (max. 10); de **oudste** socket wordt gesloten om plaats te maken | Ja (met backoff) |
| `4003` | Auth-timeout: geen (parseerbaar) auth-bericht binnen 5 s na de upgrade. Zegt niets over het token. | Ja (met backoff) |
| `4004` | Het account is geblokkeerd door een moderator (`account_restricted`). Haal `GET /account/block` op en toon het blokkadescherm. | **Nee** — pas na deblokkade |
| `1009` | Bericht groter dan 64 KiB (`maxPayload`) | Ja |

### Berichtformaat

Alle berichten zijn JSON. `payload` is **altijd een array van objecten**, ook als het event maar één item betreft:
```json
{
  "type": "event_type",
  "payload": [ /* array van objecten, ook bij één item */ ],
  "server_time": "2024-01-01T00:00:00.000Z"
}
```

Bulk-endpoints sturen dus **één** event met alle items in de array (geen event per item). Een lege array wordt nooit verstuurd: als een bulk-delete niets verwijdert, komt er geen event.

> **`server_time`** komt uit dezelfde klokbron als de REST-sync (de Postgres-`updated_at`/`deleted_at` van de payload-rijen, jongste van de batch, minus het overlap-venster `SYNC_WATERMARK_OVERLAP_SECONDS`, default 5 s), zodat de client hem veilig naar dezelfde `lastSync`-cursor kan schrijven als de `server_time` van `/sync/changes`. De marge zorgt dat rijen die in dezelfde transactie iets eerder geschreven zijn, of net later klaar waren, bij de volgende delta alsnog meekomen.

### Eventtypen

| `type`            | Trigger                              | `payload` (array van …)          |
|-------------------|--------------------------------------|----------------------------------|
| `deck_created`    | POST `/decks`                        | volledige deck-objecten (incl. `inactive` en `core_only`) |
| `deck_updated`    | PUT `/decks/:id`                     | bijgewerkte deck-objecten (incl. `inactive` en `core_only`) |
| `deck_deleted`    | DELETE `/decks/:id` of POST `/decks/bulk-delete` (één event voor de hele batch) | `{ "id": "uuid", "deleted_at": "…" }` |
| `card_created`    | POST `/cards` of POST `/cards/bulk` (één event voor de hele batch), of een splitsing | volledige kaart-objecten; na een splitsing met de voortgangsvelden van de ontvanger erbij |
| `card_updated`    | PUT `/cards/:id`                     | bijgewerkte kaart-objecten       |
| `card_deleted`    | DELETE `/cards/:id` of POST `/cards/bulk-delete` (één event voor de hele batch) | `{ "id": "uuid", "deck_id": "uuid", "deleted_at": "…" }` |
| `core_set`        | POST `/review/progress` (modus 2)    | voortgangsobjecten               |
| `progress_deleted`| DELETE `/review/progress/:card_id` (+ `/all`) | voortgangsobjecten (met `deleted_at` gezet) |
| `contact_invited` | POST `/contacts`                     | contact-object (perspectief per ontvangende gebruiker) |
| `contact_accepted`| POST `/contacts/:id/accept`          | contact-object (`accepted`, perspectief per ontvanger) |
| `contact_rejected`| DELETE `/contacts/:id`               | `{ "id": "<relatie-id>" }`       |
| `share_received`  | POST `/decks/:id/share` (naar de ontvanger) | `{ "deck_id", "title", "owner_username" }` — **uitnodiging**: hoort in de accepteer/afwijs-lijst; het deck zelf komt pas na accepteren via de sync |
| `share_resolved`  | POST `/decks/:id/share/accept` (eigen andere devices) | `{ "deck_id" }` — uitnodiging is geaccepteerd: uit de pending-lijst halen en bijsyncen |
| `deck_removed`    | toegang verloren: uitnodiging ingetrokken of afgewezen, ontvolgd, eigen deck aan een opvolger overgedragen bij verwijderen | `{ "id": "<deck-id>" }` — client verwijdert deck + kaarten + eigen progress lokaal (en haalt een eventuele uitnodiging uit de pending-lijst) |
| `shared_deck_state` | PUT `/decks/:id/share-state` (eigen andere devices) | `{ "id": "<deck-id>", "inactive"?: bool, "core_only"?: bool }` |
| `deck_access_changed` | PUT `/decks/:id/permissions/:user_id` (naar de recipient, alle devices) | `{ "deck_id", "can_edit": bool }` — client werkt de `can_edit` van het lokale deck bij |
| `shares_updated`  | PUT `/decks/:id/permissions/:user_id` (eigen andere devices van de owner) | `{ "deck_id" }` — hint om een open "Gedeeld met"-overzicht te verversen Ook naar de eigenaar zodra een ontvanger accepteert (`POST /decks/:id/share/accept`). |
| `group_updated`   | elke groepsmutatie (join, invite, leden, bevoegdheden, catalogus, naam) — naar alle leden | volledig group-object (client upsert zijn Hive-box) |
| `group_invite_received` | POST `/groups/:id/invites` (naar het doelwit) | volledig group-object (eigen member-rij heeft `status: "invited"`) |
| `group_removed`   | je bent geen lid meer (kick, zelf verlaten, invite afgewezen, groep opgeheven) | `{ "id": "<group-id>" }` |
| `exam_updated`    | POST `/exams` of PUT `/exams/:id` — eigen devices, of alle groepsleden bij een groepsexamen | volledig examen-object (client upsert zijn Hive-box) |
| `exam_removed`    | DELETE `/exams/:id` | `{ "id": "<exam-id>" }` — wie het event mist wordt bij de volgende sync-snapshot alsnog consistent |
| `ai_job_updated`  | een AI-job verandert van status of voortgang — naar de devices van wie hem startte | het job-object |
| `flags_changed`   | POST `/flags`, POST `/flags/:id/handle`, `/seen`, DELETE `/flags/:id` — gewone reden naar eigenaar en editors, illegal/inappropriate alleen naar moderators; altijd ook de melder | `{ "deck_id" }` — hint: Te doen-lijst en open deck-editor opnieuw ophalen |

> **Let op — gedeelde decks:** de payload van `deck_updated`/`card_*` is de kale DB-rij (eigenaar-perspectief) en bevat **geen** `role`/`can_edit`/recipient-`inactive`/recipient-`core_only`. Een recipient-client moet die velden bij de merge uit zijn lokale deck behouden (de sync levert ze wél volledig geshaped).
>
> **Let op:** de payload-items van `core_set` en `progress_deleted` zijn voortgangsobjecten en bevatten dus **geen** `deck_id` — wel `card_id`. Clients die het bijbehorende deck nodig hebben, moeten dat lokaal opzoeken via de kaart. Bij `progress_deleted` bevatten de overige velden nog de oude waarden van vóór de reset; alleen de verwijdering toepassen.

### Ping/pong en berichten van de client

- De server beantwoordt WebSocket `ping`-frames altijd met een `pong`-frame. Gebruik dit om de verbinding levend te houden.
- De server stuurt zelf periodiek (elke ~30 s) een `ping`-frame en sluit verbindingen die niet binnen ~60 s ponggen. Native WebSocket-implementaties beantwoorden pings automatisch; daar hoeft de client niets voor te doen.
- Behalve het auth-bericht (zie "Verbinding maken") maken tekstberichten van de client geen deel uit van het protocol: ze worden genegeerd (ook onparseerbare, zoals de losse string `"ping"` van oudere clients) en veroorzaken nooit een disconnect.
- **Limieten:** berichten mogen maximaal **64 KiB** zijn (groter → close `1009`) en een gebruiker mag maximaal **10** gelijktijdige verbindingen open hebben (bij een 11e sluit de server de oudste met `4002`).

---

## Algemene foutresponses

| Status | Betekenis |
|--------|-----------|
| `400` | Ontbrekende of ongeldige velden |
| `401` | Niet ingelogd of token verlopen |
| `403` | Geen toegang (resource van andere gebruiker) |
| `404` | Resource niet gevonden |
| `409` | Conflict — server heeft een nieuwere versie (`stale_write`) |
| `426` | Clientversie te oud (`client_version_unsupported`) — update vereist |
| `429` | Te veel verzoeken (rate limit) |
| `500` | Serverfout |

Alle fouten hebben het formaat:
```json
{ "error": "Omschrijving van het probleem" }
```

### Rate limits (overzicht)

Alle vensters zijn 15 minuten; overschrijding geeft `429`.

| Bereik | Limiet | Geteld per |
|--------|--------|------------|
| Hele `/v2`-API (vangnet) | 600 verzoeken | **gebruiker** (geldig JWT), anders IP |
| Hele `/v2`-API (grof vangnet) | 5.000 verzoeken | IP |
| Mail versturen via `forgot-password` / `resend-verification` | 3 per **uur** (zelfde antwoord, geen mail) | **e-mailadres** |
| `/auth/*` (register, login, resend, forgot) | 20 | IP |
| `/auth/reset-password`, `/auth/verify-email` (browser-flows) | 20 | IP |
| `POST /groups/join` | 20 | IP |
| `GET /decks/public`, `GET /decks/public/popular` | 120 (samen) | IP |
| `GET /invites/:code` | 200 | IP |
| `POST /contacts`, `POST /decks/:id/share`, `POST /groups/:id/invites`, `POST /invites` (en claim/contact) | 30 | **gebruiker** |
| `POST /flags` | 60 | **gebruiker** |
| `POST /ai/jobs`, `POST /insight/sessions`, `POST /insight/questions/:id/answer`, `POST /insight/questions/:id/chat`, `POST /insight/quiz` | 120 | **gebruiker** |

**AI-calls in het algemeen:** hooguit 4 tegelijk lopende AI-calls per gebruiker (`429` `ai_busy`), en de dagcap telt lopende calls al mee met een geschatte prijs — parallelle verzoeken kunnen er dus niet samen overheen.

De globale limiet van 600/15 min ligt ruim boven normaal client-gedrag (een actieve sessie doet er tientallen); een client die hem raakt, doet iets ongebruikelijks. De per-gebruiker-limiet op de uitnodigingsroutes remt zowel spam als het e-mail-orakel van `POST /contacts` af.

## SRS v5 (`/srs`) 🔒

Parameterblok van de planner per gebruiker (migratie 047,
`HOURLY_SRS_V5_PLAN.md` B6). De app fit zelf; de server bewaart alleen het
blok en kijkt niet in de parameters.

### GET `/srs/params`

`200 { block, updated_at }`; `block` is `null` als er nog geen is.

### PUT `/srs/params`

Body `{ block }` met minstens `format: 1`, `version` (geheel getal ≥ 0),
`common` (naam van de gemeenschappelijke set), `params` (1–64 namen →
eindige getallen), optioneel `checkedAt`/`switchedAt` (ISO-tijd). Maximaal
16 KB. Overige velden (trapmethode, verliezen) gaan ongezien mee.

Aangenomen (`200 { block, updated_at }`) als de versie hoger is dan die op de
server, of gelijk met een recentere `checkedAt`. Anders `409 { error, block,
updated_at }` met het blok van de server: de app neemt dat over. `400` bij
een ongeldige vorm.

### GET `/srs/logs`

`200 { logs: [{ card_id, repetitions }] }`: alle niet-lege, niet-verwijderde
logs van de gebruiker, voor de fit in de app.

## Spraak-testlab (`/speech-lab/*`, alleen developer-account)

Losse AI-hulpjes voor het spraak-testlab in de app (Instellingen → Debug).
Alleen voor gebruikersnamen in `SPEECH_LAB_USERS` (komma's, standaard `niels`);
iedereen anders krijgt 404. Purpose in `ai_usage`: `speech_lab`. Talen komen
altijd van de client (BCP-47, max. 4); de AI kiest alleen daartussen.

- `POST /speech-lab/mark-languages { text, languages }` → `{ segments: [{ text, lang }] }`
- `POST /speech-lab/interpret { alternatives: [{ transcript, confidence }], recognizer_lang, languages, context? }` → `{ text, segments, note }`
- `POST /speech-lab/complete-check { transcript, context? }` → `{ complete, reason }`
- `POST /speech-lab/log { section, run, lines, meta? }` → 204. Schrijft één JSON-regel naar `SPEECH_LAB_LOG_DIR` (standaard `backend/logs/speech-lab/<YYYY-MM-DD>.jsonl`, UTC). De app stuurt de logs van elk onderdeel vanzelf.

Zie `src/routes/speechLab.js`.

## Beheer (`/admin/*`, alleen ADMIN_USERS)

Alleen voor gebruikersnamen in `ADMIN_USERS` (komma's, standaard `niels`); iedereen anders krijgt 404.

### Moderatiezaken (`/admin/moderation`, migratie 067)
Elk besluit vraagt `note` (`400` `note_required`); wissen ook `confirm: true` (`400` `confirm_required`).

- `GET /admin/moderation` → `{ accounts, sealed, evidence }`: verwijderde accounts die nog te herstellen
  zijn, verzegelde decks (zonder inhoud) en bewijspakketten.
- `POST …/accounts/:id/confirm` → mail met bevestigingslink naar het accountadres (`502` `mail_failed`).
- `POST …/accounts/:id/restore` `{ mode: "full" | "blocked", note }` → volledig, of als geblokkeerd account.
- `POST …/sealed/:deckId/undo` `{ note }` → onterecht: alles terug. `POST …/sealed/:deckId/finalize`
  `{ note, confirm }` → na overleg met de politie: deck en media definitief wissen.
- `GET …/evidence/:id/log` · `POST …/evidence/:id/log` `{ event: "opened" | "transferred", note }` ·
  `PUT …/evidence/:id/hold` `{ hold, note }` · `DELETE …/evidence/:id` `{ note, confirm }` (`409`
  `evidence_elsewhere`: het pakket staat op een andere machine).

### GET `/admin/users`
Alle gebruikers met hun gebruikscijfers, nieuwste activiteit eerst → `200`
```json
{ "server_time": "…", "users": [{
  "id": "uuid", "username": "…", "email": "…", "created_at": "…", "email_verified": true,
  "deletion_requested_at": null, "subscription": "pro_max",   // actief product of null
  "decks": 3, "cards": 120, "shared_with_me": 1,              // eigen decks/kaarten (niet verwijderd)
  "blocks": 5,                                                // blokken in die decks (decks.blocks)
  "exams": 2,                                                 // aangemaakte examens (owner_id, ook groepsexamens)
  "cards_studied": 80,                                        // kaarten met een herhalingslog
  "practiced_total": 900, "practiced_7d": 40, "practiced_30d": 210, // deck_stats.cards_practiced
  "active_days_30d": 12, "last_practice_date": "2026-11-27",
  "ai_calls": 55, "ai_calls_30d": 20, "ai_usd": 0.42, "ai_usd_30d": 0.13, // ai_usage (shadow_cost_usd)
  "last_active_at": "…"                                       // laatste voortgang, AI-call of oefendag
}]}
```
