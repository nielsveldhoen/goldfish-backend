# Vertalingen van decks — plan

Status: **plan, niets gebouwd** (2026-12-11). Eerst goedkeuring van Niels.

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
- **Brontekst verandert** (schrijver past de kaart aan, of nieuwe kaart):
  - vertaling met bron `ai` → wordt **automatisch opnieuw gemaakt**, op het
    tegoed van *de schrijver die de wijziging deed* (hij veroorzaakt het);
  - heeft die schrijver geen AI of is zijn tegoed op → de kaart staat in die
    taal als **verouderd**: de lezer ziet de brontekst met een melding, en
    elke lezer van die taal kan "bijwerken" tikken (eigen tegoed);
  - vertaling met bron `reviewed`/`human`/`external` → nooit overschreven,
    alleen gemarkeerd als verouderd voor de schrijvers.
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
  source_hash  text NOT NULL,              -- hash van de brontekst toen vertaald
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

*Verouderd* is geen kolom: `source_hash ≠ hash(huidige vraag+antwoord+check)`.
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
  aantal verouderd.
- `PUT /v2/cards/:id/translations/:lang { question, answer, answer_check }` —
  alleen schrijfrecht. Bron wordt `reviewed` (was `ai`) of `human`;
  `source_hash` = huidige brontekst (dus weer actueel).
- `PUT /v2/decks/:id/translations/:lang` — titel/beschrijving/bloknamen,
  alleen schrijfrecht. `DELETE` — taal weg, alleen schrijfrecht.
- `POST /v2/decks/:id/translations/:lang/refresh` — verouderde AI-kaarten
  opnieuw, elke lezer, eigen tegoed.
- `POST /v2/cards/:id/translations/:lang/report { text }` — fout melden.
- `PUT /v2/decks/:id/language { language|null }` — eigen taalkeuze.
- **Kaart bewerkt** (PUT cards, AI-voorstellen accepteren, nieuwe kaart):
  na COMMIT voor elke taal met bron `ai` een kleine vertaaljob op het
  tegoed van de schrijver; lukt dat niet, dan blijft hij verouderd.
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
  bron + verouderd. Alle plekken die nu `card.question`/`card.answer`
  tonen of naar de AI sturen gaan hierdoor (review, chatbubbels, spraak,
  editor in leesmodus, dashboard-zoek). Dit is het grootste werk: eerst
  inventariseren met grep, dan per plek.
- **Deck openen / instellingen**: taalkiezer met de bestaande talen en
  "Vertaal naar …" (met kostenschatting en het label "AI-vertaling"). Bij
  een andere app-taal met bestaande vertaling: voorstel, niet automatisch.
- **Review**: klein label "AI-vertaling" bij de kaart; bij verouderd de
  brontekst met "vertaling verouderd — bijwerken" (eigen tegoed). Menu:
  "meld vertaalfout".
- **Editor**:
  - lezer: ziet de gekozen taal, alleen-lezen (zoals nu de leesmodus);
  - schrijver: taalwisselaar bovenaan (bron + vertalingen). In een vertaling
    bewerk je vraag/antwoord/varianten; label per kaart (AI / nagekeken /
    eigen), filter "verouderd" en "AI, nog niet nagekeken". Structuur
    (blokken, volgorde, afhankelijkheden, media) alleen in de brontaal.
- **Meldingen** van vertaalfouten bij de schrijvers (zelfde plek als andere
  deckmeldingen).

## Vogeldecks samenvoegen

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
4. App: editor voor schrijvers (taalwisselaar, nakijken, verouderd).
5. Verouderd/automatisch hervertalen, fout melden.
6. AI-routes in de gekozen taal; bibliotheekfilter.
7. Vogeldecks samenvoegen (na Niels' akkoord op het overzetten).

Migratie 056 moet op productie vóór dev.sh met deze code draait.

## Open punten (default staat erbij)

1. **Hervertalen na een bronwijziging**: op het tegoed van de schrijver, en
   anders "bijwerken" door een lezer — *default zoals hierboven*.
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
