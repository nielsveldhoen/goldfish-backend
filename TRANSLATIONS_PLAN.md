# Vertalingen van decks — plan

Status: **gebouwd** (2026-12-11; backend 4557eec + 5c307e4, app a329412). Open punt 1 besloten: "Ja"
overschrijft ook nagekeken/eigen vertalingen. Vogeldecks: niet samengevoegd maar alleen nl gehouden (zie
"Zoals gebouwd").

Eén deck, meerdere talen. Het deck wordt gemaakt in één taal (de *brontaal*,
`decks.language`); iedereen die het deck kan zien kan er een vertaling bij
laten maken door de AI. Doel: Niels maakt alleen Engelse decks, en iemand in
Congo zet ze zelf in het Frans of Lingala — voor iedereen die het deck ziet.

## Besluiten van Niels (2026-12-11)

1. **Eén deck met vertalingen**, geen apart deck per taal. Voortgang hoort bij
   de kaart, dus blijft staan als je van taal wisselt.
2. **Iedereen die het deck kan zien mag een taal toevoegen die er nog niet
   is.** Er is per kaart per taal precies één vertaling.
3. **Een vertaling heeft dezelfde zichtbaarheid als het deck**: privé blijft
   privé, gedeeld is gedeeld in alle talen, publiek is publiek.
4. **Duidelijk label "AI-vertaling".**
5. **Een lezer kan een vertaling niet bewerken** — het is wat het is. Anders
   kan iemand het deck in zijn eigen taal te sterk veranderen. **Alleen wie
   schrijfrecht op het deck heeft** (eigenaar, `can_edit`) past vertalingen aan.
6. **De vertaling gaat van het AI-tegoed van de aanvrager.**
7. **Een schrijver past een kaart aan** → hij krijgt de vraag of de AI alle
   vertalingen van die kaart moet aanpassen (op zijn tegoed).
   - **Ja**: alle talen van die kaart worden opnieuw vertaald.
   - **Nee**: de vertalingen van die kaart worden **verwijderd**. Wie het deck
     in zo'n taal volgt krijgt die kaart **niet meer gevraagd**; bij het deck
     staat een waarschuwing dat de vertaling niet up-to-date is. Zo iemand
     kan de ontbrekende kaarten **met zijn eigen tegoed in zijn taal**
     laten bijwerken.

## Kernbeslissingen (voorstel)

- **Wat wordt vertaald**: alleen tekst *in de brontaal*. Bij een taaldeck
  (vraag "huis", antwoord "casa", brontaal nl) wordt "huis" → "house" en blijft
  "casa" staan. De AI krijgt dat expliciet mee (brontaal, en de
  spraakinstellingen van deck/kaart als hint welke kant in welke taal is). Bij
  twijfel laat de AI een stuk onvertaald — een half vertaalde kaart is erger
  dan een onvertaalde.
- **Ook mee**: decktitel, beschrijving, bloknamen en per kaart de
  geaccepteerde varianten (`answer_check.accepted`) en de controlepunten —
  anders keurt de antwoordcontrole een goede naam in de nieuwe taal af.
  **Niet** in v1: kennistekst en inzichtvragen (die maakt de AI al in de taal
  van de gebruiker, zie hieronder).
- **Label is een bron**, niet alleen "AI": `ai` (AI-vertaling),
  `reviewed` (AI-vertaling, nagekeken door een schrijver), `human` (door een
  schrijver geschreven), `external` (bijv. iNaturalist/Wikidata bij de
  vogelnamen). Het label staat per kaart, en op deckniveau een samenvatting
  ("AI-vertaling · 12 kaarten nagekeken").
- **Kosten**: purpose `translate`, entitlement `ai_authoring`, telt mee in de
  dagcap van de aanvrager (`ai_usage`, `usedTodayUsd`). Haiku (het enige model).
  Vooraf een schatting; past die niet in wat er vandaag over is → 429
  `ai_daily_cap_reached` met de schatting erbij, er wordt niets half gestart.
  Indicatie: ~200 korte kaarten ≈ enkele centen.
- **Brontekst verandert** (besluit 7). Er bestaat dus geen "verouderde"
  vertaling: een kaart is in een taal óf actueel vertaald, óf **ontbreekt**.
  - De vraag komt alleen als het deck vertalingen heeft én de *tekst*
    veranderde (vraag, antwoord, varianten/controle). Een blok, volgorde,
    kern, media of afhankelijkheden aanpassen raakt de vertaling niet.
  - Het dialoogje noemt de talen en de geschatte kosten. Geen
    `ai_authoring` of tegoed te kort → alleen "Nee" (met de reden erbij).
  - "Ja" geldt voor alle bronnen, ook `reviewed`/`human`/`external`: daarna
    is de kaart in elke taal weer `ai` (het nakijken begint opnieuw).
  - **Nieuwe kaart** in een deck met vertalingen: dezelfde vraag ("ook
    vertalen naar …?").
  - **Veel kaarten tegelijk** (AI-voorstellen accepteren, plakken, splitsen
    en samenvoegen): één vraag voor de hele partij.
  - Typen in de editor bewaart per veld; de vraag komt pas als je de kaart
    verlaat (bewaard + tekst anders dan vóór het bewerken), niet per toetsaanslag.
  - Een oudere app die de vraag niet kent: de server kiest "Nee" (veilig en
    gratis).
- **Ontbrekende kaarten voor de volger**: in zijn taal doet de kaart niet
  mee — niet in sessies, niet in tellers. Voor de blokpoort telt hij als
  niet-bestaand (houdt niets tegen), net als een kaart uit een inactief deck.
  Zijn voortgang op die kaart blijft bewaard en telt weer mee zodra de
  vertaling terug is. Bij het deck: "Vertaling niet up-to-date — N kaarten
  ontbreken · Bijwerken (≈ €x van je tegoed)". Bijwerken = alleen de
  ontbrekende kaarten in die taal, voor iedereen die die taal volgt.
  Een schrijver ziet dezelfde melding per taal.
- **Fout melden**: lezer tikt "meld vertaalfout" op een kaart → komt bij de
  schrijvers van het deck (zelfde weg als andere meldingen/WS). Plus de
  bestaande weg om schrijfrecht te vragen. Geen bewerkrecht voor lezers.
- **Taalkeuze per gebruiker per deck**: standaard de brontaal; bestaat er
  een vertaling in de app-taal, dan wordt dat bij het openen *voorgesteld*,
  niet stilletjes gekozen (nooit taal raden).
- **AI-uitleg en -beoordeling** (antwoordcontrole, inzicht, chat): de gekozen
  taal geldt als decktaal voor die gebruiker. Past bij [één deck → decktaal]:
  alleen is "decktaal" nu per gebruiker de gekozen taal.
- **Eigenaar kan vertalen uitzetten** per deck (`decks.translatable`,
  standaard aan) — bijv. voor een examen waar de taal er zelf toe doet.
  Bestaande vertalingen blijven dan zichtbaar maar er komen er geen bij.

## Datamodel (migratie 056)

```sql
-- Eén rij per deck per taal: dat de taal bestaat, wie hem aanvroeg, en de
-- vertaalde decktekst.
CREATE TABLE deck_translations (
  deck_id      uuid NOT NULL REFERENCES decks(id) ON DELETE CASCADE,
  language     text NOT NULL,             -- isDeckLanguage, ≠ decks.language
  title        text NOT NULL,
  description  text,
  blocks       jsonb,                     -- { <block_id>: "naam" }
  requested_by uuid REFERENCES users(id) ON DELETE SET NULL,
  status       text NOT NULL DEFAULT 'running'
               CHECK (status IN ('running', 'ready', 'failed')),
  created_at   timestamptz NOT NULL DEFAULT NOW(),
  updated_at   timestamptz NOT NULL DEFAULT NOW(),
  deleted_at   timestamptz,               -- tombstone voor de sync
  PRIMARY KEY (deck_id, language)
);

CREATE TABLE card_translations (
  card_id      uuid NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
  language     text NOT NULL,
  question     text NOT NULL,
  answer       text NOT NULL,
  answer_check jsonb,                      -- vertaalde accepted/checkpunten
  source       text NOT NULL CHECK (source IN ('ai', 'reviewed', 'human', 'external')),
  edited_by    uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at   timestamptz NOT NULL DEFAULT NOW(),
  deleted_at   timestamptz,
  PRIMARY KEY (card_id, language)
);

ALTER TABLE decks ADD COLUMN translatable boolean NOT NULL DEFAULT true;

-- Taalkeuze van een gebruiker per deck (eigenaar én ontvangers; null/geen
-- rij = brontaal).
CREATE TABLE deck_language_choice (
  user_id  uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  deck_id  uuid NOT NULL REFERENCES decks(id) ON DELETE CASCADE,
  language text NOT NULL,
  PRIMARY KEY (user_id, deck_id)
);
```

*Ontbrekend* is geen kolom: een kaart zonder (levende) rij in die taal.
Wie het deck in taal X volgt oefent alleen de kaarten met een rij in X.
Zichtbaarheid is geen kolom: wie het deck kan lezen (`deckAccess`) ziet alle
talen. Media blijven bij de kaart (gedeeld door alle talen, zie de vogeldecks).

## Backend

- `POST /v2/decks/:id/translations { language }` — lezen mag → vertalen mag
  (mits `translatable`, taal ≠ brontaal, bestaat nog niet, `ai_authoring`).
  Unieke sleutel voorkomt dubbel: tweede aanvrager krijgt 409 + de lopende.
  Start een job (ai/jobs.js, kind `translate`) die in batches van ~25 kaarten
  vertaalt en direct opslaat (net als de kennistekst: er valt niets te
  overschrijven, dus geen voorstellen). Voortgang via WS `ai_job_updated`.
  Mislukt halverwege → status `failed`, wat klaar is blijft; opnieuw
  aanvragen doet alleen wat ontbreekt.
- `GET /v2/decks/:id/translations` — talen, status, labels-samenvatting,
  aantal ontbrekende kaarten per taal.
- `PUT /v2/cards/:id/translations/:lang { question, answer, answer_check }` —
  alleen schrijfrecht. Bron wordt `reviewed` (was `ai`) of `human`.
- `PUT /v2/decks/:id/translations/:lang` — titel/beschrijving/bloknamen,
  alleen schrijfrecht. `DELETE` — taal weg, alleen schrijfrecht.
- `POST /v2/decks/:id/translations/:lang/fill` — de ontbrekende kaarten in
  die taal vertalen; elke lezer, eigen tegoed (schatting vooraf, 429 als het
  niet past).
- `POST /v2/cards/:id/translations/:lang/report { text }` — fout melden.
- `PUT /v2/decks/:id/language { language|null }` — eigen taalkeuze.
- **Kaart bewerkt of nieuw** (PUT/POST cards, bulk, AI-voorstellen
  accepteren): veld `translations: "update" | "drop"` (ontbreekt = `drop`).
  Veranderde de tekst niet, dan gebeurt er niets. `drop` → in dezelfde
  transactie de vertalingen van die kaart(en) tombstonen. `update` → eerst
  de dagcap controleren (429 → de app vraagt opnieuw, nu alleen "Nee"), dan
  na COMMIT een vertaaljob op het tegoed van de schrijver; tot die klaar is
  ontbreekt de kaart in die talen. Mislukt de job → de kaart blijft
  ontbreken (de waarschuwing bij het deck vangt het op).
- `GET /v2/decks/:id/translations/estimate?cards=…&lang=…` — geschatte
  kosten voor de dialoogjes (schrijver: alle talen; volger: één taal).
- **Sync**: `card_translations` en `deck_translations` gaan mee zoals de
  kaarten (updated_at-watermerk, tombstones) — alle talen, niet alleen de
  gekozen: een paar KB per taal, en wisselen werkt dan offline.
- **AI-routes** (antwoordcontrole, inzicht, chat) krijgen de taal van de
  gebruiker mee en lezen de kaarttekst in die taal (server lost op uit
  `card_translations`, valt terug op de bron).
- **Openbare bibliotheek**: per deck de beschikbare talen; filter op taal.
- **Prompt** (`ai/prompts.js`): bron- en doeltaal, kaart-JSON in batches,
  regel "vertaal alleen tekst in de brontaal", accepted-varianten in de
  doeltaal laten genereren (synoniemen, met/zonder lidwoord), output als
  JSON per kaart-id. Speech-instellingen afleiden: brontaalcode in
  `question_languages`/`answer_language` → doeltaal.

## App

- **Hive**: box `card_translations` (sleutel `cardId|lang`) en
  `deck_translations`; taalkeuze per deck in de deck (lokaal + sync).
- **Eén resolver** `CardText.of(card, lang)` → vraag/antwoord/check +
  bron, of null als de kaart in die taal ontbreekt. Alle plekken die nu `card.question`/`card.answer`
  tonen of naar de AI sturen gaan hierdoor (review, chatbubbels, spraak,
  editor in leesmodus, dashboard-zoek). Dit is het grootste werk: eerst
  inventariseren met grep, dan per plek. Sessieselectie
  (`session_cards.dart`), tellers en de blokpoort laten ontbrekende kaarten
  weg; de media-cache ook (`wantedMedia`: alleen wat je oefent).
- **Deck openen / instellingen**: taalkiezer met de bestaande talen en
  "Vertaal naar …" (met kostenschatting en het label "AI-vertaling"). Bij
  een andere app-taal met bestaande vertaling: voorstel, niet automatisch.
- **Review**: klein label "AI-vertaling" bij de kaart. Menu: "meld
  vertaalfout".
- **Deckkaart / startpaneel**: waarschuwing "Vertaling niet up-to-date — N
  kaarten ontbreken" met "Bijwerken" (kostenschatting, eigen tegoed).
- **Editor**:
  - lezer: ziet de gekozen taal, alleen-lezen (zoals nu de leesmodus);
  - schrijver: taalwisselaar bovenaan (bron + vertalingen). In een vertaling
    bewerk je vraag/antwoord/varianten; label per kaart (AI / nagekeken /
    eigen), filter "ontbreekt" en "AI, nog niet nagekeken". Structuur
    (blokken, volgorde, afhankelijkheden, media) alleen in de brontaal;
  - schrijver past brontekst aan of maakt een kaart: dialoogje "Ook de
    vertalingen aanpassen? (fr, ln — ≈ €x van je tegoed) · Ja / Nee, haal
    ze weg" met de uitleg dat volgers in die talen de kaart dan niet meer
    krijgen tot iemand bijwerkt.
- **Meldingen** van vertaalfouten bij de schrijvers (zelfde plek als andere
  deckmeldingen).

## Zoals gebouwd (afwijkingen van het plan hieronder)

- **Datamodel**: geen tabellen `deck_translations`/`card_translations`, maar jsonb-kolommen
  `cards.translations` (`{lang: {question, answer, accepted?, notes?, source: ai|reviewed|human, by, at}}`)
  en `decks.translations` (`{lang: {status: running|ready|failed, title, description, blocks, by, at}}`),
  plus `decks.translatable` en `deck_language_choice(user_id, deck_id, language NULL = bron)`,
  `translation_reports`. Gaat zo vanzelf mee in sync/WS (`c.*`/`d.*`).
- **"Nee" = verouderd** (migratie 057, besluit Niels 11-12; 056 haalde ze weg): trigger
  `cards_drop_translations` zet bij een tekstwijziging zonder nieuwe vertalingen `stale: true` op elke
  taal. Verouderde kaarten worden nog gevraagd, met elke keer een waarschuwing in de vraagbubbel en een
  label; "Bijwerken" vertaalt ontbrekende én verouderde kaarten. De app doet lokaal hetzelfde.
- **Cache**: de app bewaart per kaart alleen de vertaling waarin je oefent (CardLocal); bij een
  taalwissel haalt hij die op via `GET /translations/decks/:id/cards/:lang`, dat ook "Kaarten bekijken"
  voor andere talen voedt.
- **Andere talen en batches**: kanten in een andere taal (spraakinstellingen) blijven letterlijk;
  taaltags moeten ongewijzigd terugkomen; een mislukte batch blijft onvertaald (geen herkansing);
  voortgang in `translations[lang].progress`. Bij te weinig tegoed een (nog lege) "Upgrade naar Pro".
- **"Ja"** = `POST /translations/cards` via de schrijfwachtrij (`translate_cards`, ná de `update_card`);
  geen tegoed → laten vallen (kaart ontbreekt dan gewoon). De vraag komt centraal uit
  `CardRepository.updateCard/createCard(s)` (services/translation_prompt.dart), wijzigingen binnen ~1 s
  in één vraag.
- **Routes**: `/v2/translations` — estimate (ook met losse `cards`-teksten), `POST /` (nieuwe taal),
  `/fill`, `/cards`, `GET /decks/:id`, `PUT|DELETE /decks/:id/:lang`, `PUT /cards/:id/:lang`,
  `PUT /choice/:deckId`, `/report`, `/reports/:id/resolve`. Job `translate` (ai_jobs).
- **Tellers**: dashboard-summary en sync tellen in een vertaling alleen kaarten die in die taal bestaan.
- **App**: `effectiveDeckCards` geeft kaarten in de gekozen taal (`FlashCard.inLanguage`) en laat
  ontbrekende weg; talenpaneel in het deckmenu ("Talen"); taalbadge op de deckkaart (oranje = er
  ontbreken kaarten); AI-label + "Meld vertaalfout" in de review; schrijvers bewerken vertalingen in
  "Kaarten bekijken" of in de review (bewerkt dan de vertaling). Spraak: de brontaal in de instellingen
  wordt de gekozen taal.
- **Niet gebouwd**: bibliotheekfilter op taal, decktitel/blokken van een vertaling bewerken in de app
  (route bestaat), kennistekst/inzichtvragen vertalen (open punt 4).
- **Vogeldecks**: niet samengevoegd; `birds.mjs` bouwt één deck per regio in zijn eigen taal (Nederland nl, Europa en), `publish.mjs --delete`
  haalt de andere taaldecks weg. Vertalen kan nu per deck via de app.

## Vogeldecks samenvoegen (oorspronkelijk plan, niet zo gedaan)

Nu: per regio 10 decks (foto/geluid × 5 talen), kaart-ids per taal.

- Per regio en soort (foto, geluid) **één deck**, brontaal **en** (namen van
  iNaturalist zijn het consequentst). nl/de/fr/es als vertalingen met bron
  `external` (iNaturalist + Wikidata, zoals nu in `birds.mjs`), dus geen AI.
- **Kaart-ids**: de ids van de huidige *nl*-decks blijven (daar staat Niels'
  voortgang); `birds.mjs` krijgt een vaste deckKey zonder taal maar met de
  oude nl-ids als `stableId`-bron. De andere taaldecks worden soft-deleted
  (alleen Niels volgt ze; voortgang daarin vervalt — eerst nagaan of er
  iets van belang is, anders per soort (QID) overzetten).
- Niels' taalkeuze voor de samengevoegde decks: nl.
- `publish.mjs` schrijft ook `deck_translations`/`card_translations`.

## Volgorde van bouwen

1. Migratie 056 + backend-routes (aanvragen, lezen, bewerken, verwijderen,
   taalkeuze) + sync + tests. Job `translate` met de nep-AI (AI_PROVIDER=fake).
2. Prompt + echte vertaling, op een testdeck (nl → en, en een taaldeck
   nl-sr om "alleen brontaal" te controleren).
3. App: Hive, resolver, taalkiezer, review met label. (Daarna is het
   bruikbaar voor lezers.)
4. App: editor voor schrijvers (taalwisselaar, nakijken, ontbrekend).
5. Vraag bij aanpassen (update/drop), ontbrekend overslaan + waarschuwing
   + bijwerken door volgers, fout melden.
6. AI-routes in de gekozen taal; bibliotheekfilter.
7. Vogeldecks samenvoegen (na Niels' akkoord op het overzetten).

Migratie 056 moet op productie vóór dev.sh met deze code draait.

## Open punten (default staat erbij)

1. **"Ja" overschrijft ook nagekeken/eigen vertalingen** — *default: ja,
   alles wordt weer AI; de schrijver koos er zelf voor*.
2. **Gratis gebruikers zonder `ai_authoring`**: kunnen geen vertaling
   aanvragen, wel gebruiken — *default: ja zo*.
3. **Mag de eigenaar vertalen uitzetten** (`translatable`) — *default: ja,
   standaard aan*.
4. **Kennistekst en inzichtvragen vertalen** — *default: later; de AI legt
   nu al uit in de gekozen taal*.
5. **Maximale decksize voor één aanvraag** — *default: geen aparte grens,
   de dagcap begrenst het; schatting vooraf*.
6. **Wat als een vertaling slecht is en geen schrijver reageert** —
   *default: niets extra in v1; meldingen tellen we zodat we het zien*.
