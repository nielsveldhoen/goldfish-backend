# Abonnementen & pro-features — plan

Status: het **abonnementen-fundament is gebouwd** (migratie 022,
`src/config/products.js`, `src/utils/entitlements.js`,
`src/middleware/entitlements.js`, `routes/subscriptions.js`,
`entitlements` in `GET /auth/me`, `test/subscriptions.test.js`). De drie
pro-features zelf zijn nog **niet** gebouwd; dit plan beschrijft hoe ze
er straks in schuiven zonder grote verbouwing.

## Samenvatting

Een account kan **meerdere abonnementen** tegelijk hebben — in eerste
instantie drie producten, uitbreidbaar naar meer zonder migratie. De
pro-features:

1. **Spraakherkenning in alle talen** (`speech_recognition`)
2. **AI-gestuurde antwoordcontrole** (`ai_answer_check`)
3. **Examens inplannen + examentraining** (`exam_planning`)

## Kernbeslissingen (fundament, gebouwd)

1. **Product ≠ feature.** Een abonnement koopt een `product_key`; wat
   dat ontgrendelt (de **entitlements**) staat alleen in
   `src/config/products.js`. Routes checken uitsluitend op entitlement
   via `requireEntitlement("...")`. Nieuw product of bundel ("pro_all")
   = één regel in de catalogus, nul route-wijzigingen, geen DDL.
2. **"Actief" is berekend, geen status-kolom.** `started_at <= nu` en
   (`expires_at` leeg of toekomst). `canceled_at` is informatief:
   opzeggen stopt verlenging, de betaalde periode loopt door
   (app-store-semantiek). Historie blijft staan als losse rijen.
3. **Geen schrijf-endpoint voor clients.** Rijen ontstaan server-side:
   nu handmatig (SQL), later via betaalprovider-webhooks.
   `source`/`external_ref` (+ unieke index) liggen daarvoor klaar.
   Webhooks komen te zijner tijd **buiten `/v2`** te hangen (providers
   sturen geen `X-Client-Build`) — zelfde uitzondering als de
   reset-/verificatie-browserflows in `app.js`.
4. **403 met `code: "entitlement_required"`** + de ontbrekende
   entitlement, zodat de client een gerichte upgrade-prompt kan tonen.
   Fail-closed bij DB-storing (zelfde afweging als de revocatie-check).
5. **Client leest de toestand op twee plekken:** `entitlements` zit in
   `GET /auth/me` (voor het snelle pad bij opstart) en volledig in
   `GET /subscriptions` (voor een abonnementen-scherm incl. historie).

## Feature 1 — Spraak: herkennen + natuurlijke docentstem (`speech_recognition`)

Besluit niels (2026-12-07): **Azure AI Speech** voor allebei. Reden:
alleen Azure kan met één stem midden in een zin van taal wisselen
(SSML `<lang xml:lang="sr-RS">`), en dat is een vereiste voor onze
taaltags (`{sr:bile}` in een Nederlandse zin). Google (Chirp 3 HD)
heeft wel `sr-RS`-stemmen maar alleen één taal per stem; ElevenLabs
en OpenAI hebben geen taaltag. Geen zelf-gehoste modellen (zie
spraakbesluit 2026-11-23). Valt Azure weg of is het budget op, dan
gebruikt de app de stem en herkenning van het apparaat (Web Speech /
`speech_to_text`), zoals nu in live mode.

Eén entitlement voor beide (`speech_recognition`; de naam blijft, er
hoort voortaan ook de stem bij). Komt in `pro_plus` en `pro_max`.

### 1a — Herkennen (STT)

- **Route:** `POST /v2/speech/transcribe` in nieuw `routes/speech.js`
  — `authMiddleware` → `requireEntitlement(SPEECH_RECOGNITION)` →
  budgetreservering (zie "Kostenafbakening spraak") → Azure.
- **Formaat vast:** WAV, PCM 16-bit, 16 kHz, mono. Dan is de lengte
  exact `databytes / 32000` s en hoeft de server niets te raden. Ander
  formaat → `415`. Eigen `express.raw` met limiet ±600 KB (= 15 s +
  header), alleen op dit pad; de globale 1 MB-limiet blijft.
- **Maximaal 15 s per opname** (na het knippen). Langer → `413`.
- **Stiltes knippen, twee keer:** de app knipt al (zodat het
  uploaden sneller gaat), en de **server knipt opnieuw** met dezelfde
  regels en rekent alleen wat er ná het knippen naar Azure gaat.
  Regels: stilte aan begin/eind weg, pauzes > 300 ms terug naar
  200 ms, 150 ms marge rond spraak.
- **Autogeluid = stilte:** spraakdetectie meet alleen de band
  300–3400 Hz (hoogdoorlaat ±250 Hz) tegen een meeschuivende
  ruisvloer (stillere momenten van de laatste seconden; spraak = ≥ 8–10
  dB erboven). In de browser `noiseSuppression: true`,
  `autoGainControl: false`. Radio/passagiers vallen hier buiten; komt
  dat in de praktijk voor, dan eerst overleggen over Silero VAD (in de
  browser, niet op de server).
- **Talen:** de server bepaalt ze zelf uit de kaart
  (`effectiveSpeech`): antwoordtaal + decktaal als kandidaten voor
  Azure's taalherkenning. De app stuurt alleen `card_id`.
- **Response:** `{ "text": "...", "language": "nl-NL" }`; de
  AI-controle blijft zoals in live mode.

### 1b — Docentstem (TTS)

- **Route:** `GET /v2/speech/tts?card_id=…&side=question|feedback…`
  → `audio/mpeg`. **Nooit vrije tekst van de client**: de server haalt
  de kaarttekst zelf op met `canReadDeckSql` (zelfde check als de
  antwoordcontrole). Feedback van de AI-controle krijgt een eigen
  route die alleen een `answer_check_id` accepteert van een check van
  dezelfde gebruiker; de server leest de tekst uit zijn eigen opslag.
  Zo kan niemand Goldfish als gratis voorleesdienst gebruiken.
- **SSML:** taaltags → `<lang xml:lang="…">`; tekst daarbuiten in
  `decks.language`. Eén vaste Multilingual-stem (keuze niels na
  luistertest), tempo via `<prosody rate>`, zinspauzes via
  `<mstts:silence>`. Maximaal 1.000 tekens per verzoek.
- **Cache:** audio wordt bewaard onder `sha256(stem + SSML)`
  (schijf: `backend/data/tts-cache/`, met een tabel voor grootte en
  laatste gebruik; opruimen op LRU). De sleutel rekent de **server**
  uit de kaarttekst uit; de client kan nooit op hash opvragen. Een
  cache-hit kost niets en wordt niet geboekt. Elke herhaling in de
  leerplanning is daardoor gratis; alleen nieuwe of gewijzigde
  kaarten kosten iets.

### 1c — Taalcheck (gebouwd 2026-12-07, migratie 050)

Of een stem een taal verstaanbaar uitspreekt, zie je niet aan de
stemmenlijst: Ava "kent" `sr-RS`, maar las Latijns Servisch als onzin,
en `sr-Latn-RS` kent ze niet (dan negeert Azure de tag en leest ze
Engels). Daarom meet de server het (`src/utils/speechCheck.js`): de stem
spreekt een testzin (`config/speechSamples.js`, alle 75 decktalen) uit,
de herkenner van die taal schrijft hem terug, en we vergelijken
woordelijk (schrift, accenten en leestekens tellen niet). Per stem ×
taal × schrift worden de mogelijke manieren geprobeerd (locale +
omzetting, bijv. `sr-RS` + naar Cyrillisch); elke uitslag staat in
`speech_voice_checks`, de beste geslaagde (score ≥ 0,8, < 90 dagen oud)
gebruikt `buildSsml` daarna voor iedereen.

- **Vanzelf:** het voorlezen controleert elke taal die een stem nog
  niet gehad heeft één keer (± 2–3 s, eenmalig). Een afgekeurde taal
  wordt niet bij elk verzoek opnieuw geprobeerd.
- **Met de hand:** lab tab 4 → "Taalcheck" (talen van de tekst, of alle).
- **Kosten:** systeemverbruik in `speech_usage` (`user_id` leeg,
  `source 'probe'`), niet op de gebruiker.
- **Later (echte routes):** bij het opslaan van deck-/kaartinstellingen
  met een nieuwe taal de check meteen draaien met de productiestem, en
  een melding aan niels als geen manier slaagt (dan stem van het
  apparaat voor die taal).

### Provider-abstractie

`src/utils/speechProvider.js`: `transcribe(wav, { languages })` en
`synthesize(ssml)`; geeft ook de **eenheden die Azure rekent** terug
(seconden, tekens). Env: `AZURE_SPEECH_KEY`, `AZURE_SPEECH_ENDPOINT`
(custom subdomain, zie hieronder), `SPEECH_PROVIDER=azure|fake`
(`fake` voor tests, zoals `AI_PROVIDER=fake`).

## Feature 2 — AI-antwoordcontrole (`ai_answer_check`)

LLM beoordeelt of een (vrij geformuleerd of getranscribeerd) antwoord
inhoudelijk klopt met de achterkant van de kaart.

- **Route:** `POST /v2/ai/check-answer` in nieuw `routes/ai.js` —
  zelfde sandwich: auth → `requireEntitlement(ENTITLEMENTS.AI_ANSWER_CHECK)`
  → eigen limiter.
- **Body:** `{ "card_id": "uuid", "given_answer": "..." }`. De server
  haalt zelf voor/achterkant op (met de bestaande
  `canReadDeckSql`-toegangscheck uit `utils/deckAccess.js`) — de client
  kan dan niet een andere "verwachte tekst" meesturen dan wat op de
  kaart staat.
- **Response:** `{ "verdict": "correct" | "partial" | "incorrect",
  "explanation": "..." }`. De client vertaalt het verdict naar de
  bestaande score-invoer; het SRS-model verandert niet.
- **Provider-abstractie:** `src/utils/aiProvider.js`
  (`AI_PROVIDER`/`AI_API_KEY` in env), prompt op één plek. Let op:
  kaartinhoud is gebruikersdata — in de prompt behandelen als data,
  nooit als instructies.

## Feature 3 — Examenplanning (`exam_planning`)

Puur CRUD + bestaande data, geen externe provider. Een **examen** heeft
een datum en een set decks ("vragenlijsten"); de app toont of je op
schema ligt en biedt examentraining.

- **Datamodel (migratie 023):**
  - `exams`: `id`, `user_id`, `title`, `exam_date timestamptz`,
    `created_at/updated_at/deleted_at` — zelfde soft-delete +
    `set_updated_at`-patroon als `decks`.
  - `exam_decks`: `exam_id`, `deck_id`, `added_at` (uniek paar). Alleen
    decks waar de user leestoegang toe heeft (`canReadDeckSql` bij
    toevoegen); een revoke laat de koppeling staan maar het deck telt
    niet meer mee (zelfde joins als elders).
- **Routes:** `routes/exams.js`, alles achter
  `requireEntitlement(ENTITLEMENTS.EXAM_PLANNING)`:
  `GET/POST /exams`, `PUT/DELETE /exams/:id`,
  `POST/DELETE /exams/:id/decks(/:deck_id)`,
  `GET /exams/:id/readiness`.
- **"Op schema"-berekening:** server-side uit bestaande tabellen, geen
  nieuwe voortgangsdata: per gekoppeld deck de core-tellingen en
  scores uit `cards`/`user_card_progress` (zelfde subqueries als
  `/sync/changes`) afgezet tegen de resterende tijd tot `exam_date`.
  Startpunt simpel: % kaarten "op niveau" + verwachte haalbaarheid;
  verfijnen kan zonder API-wijziging.
- **Examentraining** = bestaande review-flow op de kaarten van de
  gekoppelde decks; hooguit een `GET /review/exam/:exam_id`-variant
  die de bestaande due/new-queries hergebruikt met een
  `deck_id IN (…exam_decks…)`-filter.
- **Sync/offline:** eerste versie **online-only** (zoals contacten):
  lijst via REST + WS-events (`exam_updated`). Doordat `exams` wél
  `updated_at`/`deleted_at` draagt, kan het later alsnog als extra
  array in `/sync/changes` schuiven zonder schemawijziging.

## Gebruiksmeting

Voor AI is dit gebouwd: `ai_usage` (migratie 028) boekt elke call met
`shadow_cost_usd`, `src/utils/aiUsage.js` legt een dagcap per
entitlement op (`dailyCapUsd` in `products.js`) en reserveert vooraf
in het geheugen. Het oude `feature_usage`-idee vervalt.

Spraak krijgt een strengere variant (hieronder): de reservering staat
in de **database** en er is een cap per maand, per dag en voor alle
gebruikers samen. Werkt die goed, dan kan AI later naar hetzelfde
mechanisme.

## Kostenafbakening spraak

Doel (niels, 2026-12-07): **niemand kan meer spraakkosten maken dan
hij aan abonnement betaalt**, en niemand kan zijn kosten op een ander
afschuiven. Ook een aangepaste app, een gestolen sleutel of een
gelijktijdige stortvloed van verzoeken mag daar niets aan veranderen.

### Laag 1 — Azure neemt alleen verzoeken van onze server aan

- **Twee Azure Speech-resources** met elk een eigen sleutel:
  - `goldfish-speech-prod`, tier **S0**, alleen de productiesleutel.
  - `goldfish-speech-dev`, tier **F0** (gratis, stopt vanzelf bij de
    maandgrens), voor fedora en het testlab. Lekt die sleutel, dan
    kost dat niets.
- **Netwerkfirewall op prod:** in Azure bij *Networking* "Selected
  networks" kiezen en als enige toegestaan IP het publieke IPv4 van
  de productieserver opgeven. Daarvoor heeft de resource een **custom
  subdomain** nodig (`goldfish-speech-prod.cognitiveservices.azure.com`);
  dat kan alleen bij het aanmaken goed gezet worden. Een verzoek van
  een ander adres krijgt `403`, ook met de juiste sleutel: **een
  gelekte prod-sleutel is daarmee waardeloos.**
  Voorwaarde: de productieserver heeft een vast IP. Zo niet, dan
  alternatief: sleutel-authenticatie uitzetten (`disableLocalAuth`) en
  met Entra ID werken; dat is meer gedoe en minder sterk dan de
  IP-regel.
- **Sleutel alleen in `backend/.env`** van de server, nooit in de app,
  in logs of in foutmeldingen. Azure heeft twee sleutels: wisselen
  zonder onderbreking (key 2 erin, key 1 vernieuwen).
- **Budgetmelding in Azure** (Cost Management) op de prod-resource:
  mail bij 50/80/100 % van het maandbedrag. Dat is alleen een
  alarmbel, geen grens; de echte grenzen zitten in laag 2.

### Laag 2 — de server bepaalt wie betaalt en hoeveel

1. **Wie:** de kosten worden altijd geboekt op `req.user.id` uit het
   token (`authMiddleware`, met de bestaande intrekkingscheck). Een
   `user_id` of eigenaar in de body/query wordt nooit gelezen.
   Gedeelde decks: wie afspeelt, betaalt, niet de eigenaar van het
   deck. Er is geen "inloggen als"-route; die mag er voor spraak ook
   nooit komen.
2. **Mag het:** `requireEntitlement(SPEECH_RECOGNITION)` bij elk
   verzoek. Opzegging, terugboeking of verlopen (webhook zet
   `expires_at`) → direct `403`. Gratis accounts hebben nul toegang,
   dus extra accounts aanmaken levert niets op.
3. **Hoeveel:** de **server** meet wat Azure gaat rekenen, nooit de
   app. STT: seconden van de door de server geknipte WAV, naar boven
   afgerond (zo rekent Azure ook). TTS: tekens van de door de server
   gebouwde SSML (tags inbegrepen, ruim gerekend). Prijs per eenheid
   in `src/config/speechPricing.js` (zoals `aiPricing.js`).
4. **Vooraf reserveren, in de database, onder een slot:** tabel
   `speech_usage` (migratie t.z.t.): `id`, `user_id`, `kind`
   (`stt`/`tts`), `units`, `cost_usd`, `status`
   (`reserved`/`settled`/`failed`), `card_id`, `created_at`. Per
   verzoek, in één transactie:
   ```
   SELECT pg_advisory_xact_lock(hashtext('speech:' || user_id));
   -- som settled + reserved deze periode en vandaag
   -- past het niet → ROLLBACK, 429 speech_cap_reached
   INSERT … status 'reserved'
   COMMIT
   ```
   Daarna de Azure-call, daarna `settled` met de echte eenheden (of
   `failed` = 0 als Azure niets leverde). Het slot zorgt dat twintig
   gelijktijdige verzoeken van één gebruiker na elkaar de cap zien,
   ook over meerdere backend-processen en na een herstart. Een
   reservering die nooit afgerekend wordt (crash) blijft meetellen met
   de schatting: liever te hoog dan te laag. Alleen `failed` (Azure
   leverde aantoonbaar niets) telt niet. **Gebouwd (049,
   `src/utils/speechUsage.js`), nog zonder limiet; het lab boekt al.**
5. **Grenzen per gebruiker**, in `products.js` per product:
   `speech_cap_usd_month` (= abonnementsprijs × aandeel, zie open
   vragen) en `speech_cap_usd_day` (± 1/8 van de maand, zodat de maand
   niet in één avond op is). De **periode** loopt vanaf de
   abonnementsdatum (`started_at`), niet per kalendermaand. Meerdere
   actieve abonnementen: de hoogste cap, niet de som.
6. **Grens voor iedereen samen:** zelfde reservering, tweede slot
   `hashtext('speech:global')`, tegen `SPEECH_GLOBAL_CAP_USD_MONTH`
   (env). Ligt onder de Azure-budgetmelding. Bereikt → iedereen valt
   terug op de stem van het apparaat.
7. **Maximaal 2 lopende spraakverzoeken per gebruiker** (de rest
   `429 speech_busy`). Tegen misbruik, niet voor de kosten; die
   dekt punt 4 al.
8. **Cache-hits** (TTS) boeken niets. De eerste keer dat een tekst
   gemaakt wordt, betaalt degene die hem opvraagt.

**Rekensom van het ergste geval:** per account maximaal de eigen
maandcap, en die is altijd kleiner dan wat het account betaalt.
Bovendien geldt de grens voor allen samen. Een aangepaste app kan
alleen `card_id`'s en audio sturen; wat dat kost, meet en begrenst de
server.

**Wat dit niet tegenhoudt** (bewust geaccepteerd): iemand die zijn
eigen account deelt, verbruikt samen de cap van één account; een
deck-eigenaar die tekst blijft wijzigen, laat afspelers opnieuw
betalen, maar binnen hun eigen cap. Beide kunnen nooit boven de cap.

### Laag 3 — zichtbaar

- `GET /v2/speech/usage`: eigen verbruik en wat er nog over is (de
  app toont "natuurlijke stem nog X% deze maand"). Bij de cap valt de
  app stil terug op de stem van het apparaat, met één rustige melding.
- Beheerscherm (alleen niels, naast `/admin/users`): per gebruiker de
  kosten tegenover de abonnementsprijs, het totaal tegenover de
  globale cap, en een vlag bij 80%.

### Tests (verplicht vóór productie)

- Twintig gelijktijdige verzoeken net onder de cap → precies zoveel
  slagen als passen, rest `429`.
- `user_id` in body/query wordt genegeerd; kosten op de eigenaar van
  het token.
- Kaart uit een deck zonder leestoegang → `404`, niets geboekt.
- Verlopen abonnement → `403`, niets geboekt.
- WAV met verkeerd formaat / > 15 s → `415`/`413`, niets geboekt.
- Lange stilte in de opname → geboekt op lengte ná het knippen.
- Cache-hit → niets geboekt.
- Gecrashte call → reservering blijft meetellen.
- Globale cap bereikt → `429` voor iedereen.

### Open (niels)

1. Abonnementsprijs van `pro_plus` / `pro_max`, en welk deel daarvan
   maximaal naar spraakkosten mag (dat bepaalt `speech_cap_usd_month`).
2. Heeft de productieserver een vast publiek IPv4? (Nodig voor de
   Azure-firewall.)
3. Bedrag voor `SPEECH_GLOBAL_CAP_USD_MONTH` en de Azure-budgetmelding.
4. Stemkeuze na de luistertest in het testlab.

## Volgorde van bouwen

1. ✅ Fundament (migratie 022 + entitlement-laag) — gebouwd, migratie
   nog draaien (lokaal + remote, zie migrations/README.md).
2. Examenplanning (geen externe afhankelijkheden, direct waarde).
3. ✅ AI-antwoordcontrole (met `ai_usage` + dagcap).
4. Spraak, in deze volgorde:
   a. Testlab-sectie "Azure-stem" + "Ruisfilter auto" op de dev-resource
      (F0), alleen voor niels: luistertest, knippen en ruisvloer
      afstellen met echte autoritten (logs in `logs/speech-lab/`).
   b. `speech_usage` + reservering onder slot + tests uit
      "Kostenafbakening spraak" — **vóór** er een prod-sleutel bestaat.
   c. Routes `transcribe` + `tts` + TTS-cache achter de entitlement.
   d. Prod-resource met IP-firewall; `pro_plus` aanzetten.

Frontend kan per feature onafhankelijk volgen: de poort is overal
hetzelfde 403-contract (`entitlement_required`).
