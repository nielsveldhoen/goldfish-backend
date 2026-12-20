# End-to-end versleutelde decks — fullstack plan

Status: voorstel (18-12-2026), nog niets gebouwd.

## Samenvatting

Een gebruiker kan **per deck** end-to-end-versleuteling aanzetten. De app versleutelt de inhoud; de
server krijgt de sleutel nooit. Ook de beheerder kan het deck dan niet lezen uit de database, de logs of
een back-up. De prijs: AI, spraak en delen werken niet voor dat deck.

- Geen aparte ontgrendelzin: het gewone wachtwoord opent de decks, op elk apparaat.
- Wachtwoord kwijt: een eenmalig getoonde **herstelcode** opent ze alsnog.
- Gewone decks en accounts zonder versleuteld deck veranderen niet.
- Het ontwerp laat ruimte voor Google-login, passkeys en delen, maar die zitten niet in versie 1.

### Besloten (Niels, 18-12-2026)

1. De beheerder mag niet kunnen meelezen; servergestuurde versleuteling valt daarmee af.
2. Het is een keuze per deck. Wie het aanzet, accepteert dat AI daar niet werkt.

### Aannames, nog te bevestigen

1. Versie 1: alleen eigen, niet-gedeelde decks, zonder foto's en geluid.
2. Spraak staat volledig uit voor deze decks (zie "Spraak").
3. Voor accounts met een versleuteld deck geldt minimaal 12 tekens voor het wachtwoord (nu 8).

## Wat het wel en niet beschermt

| Situatie | Beschermd? |
|---|---|
| Gelekte database of back-up | ja, zolang het wachtwoord sterk is |
| Beheerder leest mee in database of logs | ja |
| Iemand kraakt een zwak wachtwoord met een gelekte database | nee; Argon2id vertraagt dit alleen |
| Aangepaste app of webapp die sleutels doorstuurt | **nee** |
| Iemand met toegang tot een ontgrendeld apparaat | nee |
| Back-ups van vóór het aanzetten | nee, die bevatten de leesbare versie |

De **webapp** is de zwakste plek: de server levert de code bij elk bezoek opnieuw, en de sleutel staat in
browseropslag. Schrijf daarom in de app "Goldfish kan dit deck niet lezen", niet "onkraakbaar".

**Wat de server blijft zien:** eigenaar, aantal kaarten, tijdstippen, taal, scores en planning, volgorde,
blokstructuur en afhankelijkheden (zonder bloknamen), en de lengte van de tekst bij benadering.

**Wat versleuteld wordt:** titel, beschrijving, tags, bloknamen, vraag, antwoord en de instellingen voor
antwoordcontrole (`answer_check`).

De **examennaam** staat los van het deck en blijft leesbaar. De app meldt dat bij een examen met een
versleuteld deck.

## Sleutels

```
wachtwoord --Argon2id(salt)--> root --HKDF--> auth_key   (naar de server, als inlogbewijs)
                                    \-HKDF--> pw_kek     (blijft op het apparaat)

hoofdsleutel MK   32 willekeurige bytes per gebruiker
  slot "password"   MK versleuteld met pw_kek
  slot "recovery"   MK versleuteld met HKDF(herstelcode)
  later             ander apparaat, passkey

decksleutel DK    32 willekeurige bytes per deck, versleuteld met MK
inhoud            versleuteld met DK
```

- **MK staat los van het wachtwoord.** Een nieuw wachtwoord of een extra inlogmethode verandert alleen een
  slot; decks hoeven nooit opnieuw versleuteld te worden.
- **Een sleutel per deck** maakt later delen mogelijk zonder MK prijs te geven.
- **Argon2id:** startpunt 64 MiB, 3 rondes, 1 thread, salt van 16 bytes. Definitief na de meting in fase 0.
  Parameters staan per gebruiker opgeslagen. De app weigert waarden onder een vast minimum, anders kan de
  server de afleiding verzwakken.
- **HKDF-SHA256** met vaste labels: `goldfish/auth/v1`, `goldfish/pw-kek/v1`, `goldfish/recovery-kek/v1`.
- **AES-256-GCM** met een willekeurige nonce van 12 bytes voor elke versleuteling.
- **Herstelcode:** 160 willekeurige bits in Crockford base32, in groepen van 4, plus controletekens tegen
  typefouten.

### Formaat

`sealed = "v1." + base64url(nonce || ciphertext || tag)`

De inhoud is JSON, vóór het versleutelen aangevuld tot een veelvoud van 64 bytes:

- kaart: `{ "q": "...", "a": "...", "check": {...} | null }`
- deck: `{ "title": "...", "description": "...", "tags": [...], "blocks": { "<blok-id>": "naam" } }`

De AAD (meegecontroleerd, niet geheim) bindt de tekst aan zijn plek. Zo kan de server geen inhoud
ongemerkt verwisselen:

- kaart: `goldfish/card/v1|<deck_id>|<card_id>`
- deck: `goldfish/deck/v1|<deck_id>`
- decksleutel: `goldfish/deck-key/v1|<user_id>|<deck_id>`
- slot: `goldfish/slot/v1|<user_id>|<soort>`

Een oude versie van dezelfde kaart terugzetten kan een kwaadwillende server nog wel. Dat accepteren we.

**Gevolg voor id's:** de server maakt nu deck- en kaart-id's. Voor versleutelde decks maakt de app zelf een
UUID, want dat id is nodig bij het versleutelen. Het id staat in de wachtrijregel, zodat opnieuw versturen
geen dubbele kaart geeft.

## Inloggen

Nu ontvangt `POST /v2/auth/login` het wachtwoord via HTTPS en vergelijkt het met een argon2-hash. Voor
accounts met sleutels mag de server het wachtwoord niet meer zien.

`users.auth_version`: `1` = zoals nu, `2` = met sleutels.

1. `POST /v2/auth/prelogin { identifier }` geeft `{ auth_version, kdf }`.
2. Bij versie 1 blijft alles zoals nu. Bij versie 2 leidt de app `auth_key` af en stuurt alleen die.
3. De server bewaart `argon2(auth_key)` in `password_hash` en geeft na het inloggen de slots mee.
4. De app opent MK en bewaart die in `flutter_secure_storage`.

- **Prelogin verraadt accounts.** Onbekende accounts krijgen versie 1 als antwoord. Een versie 2-antwoord
  verraadt dus dat het account bestaat. Daarom geldt `authLimiter`; het restrisico accepteren we.
- **Terugval naar versie 1.** Een kwaadwillende server kan "versie 1" antwoorden om het wachtwoord te
  krijgen. De app onthoudt per account dat versie 2 geldt en weigert dan. Op een nieuw apparaat helpt dat
  niet. Dat is pas opgelost als alle accounts op versie 2 staan (later).
- **Wachtwoordregels** (lengte, veelgebruikte wachtwoorden) kan de server bij versie 2 niet controleren.
  De app doet dat, met dezelfde lijst als `utils/commonPasswords.js`.
- **Account verwijderen** (`DELETE /auth/me`) vraagt nu het wachtwoord; bij versie 2 wordt dat `auth_key`.

### Eerste versleutelde deck

1. De app legt uit wat het betekent en vraagt het huidige wachtwoord.
2. De gebruiker kiest een **nieuw** wachtwoord, want het oude heeft de server al gezien.
3. De app maakt MK, beide slots en de herstelcode.
4. De gebruiker bewaart de code en typt een deel over ter controle.
5. `POST /v2/auth/keys/setup` zet in één transactie `auth_version`, de hash, de KDF-gegevens en beide slots.
   Andere sessies worden ingetrokken en de gebruiker krijgt een mail dat het wachtwoord gewijzigd is.

Pas daarna kan een deck versleuteld worden. Breekt het eerder af, dan verandert er niets.

### Wachtwoord wijzigen

Dit bestaat nog niet in de app; nu kan het alleen via de resetmail. Nodig:
`PUT /v2/auth/password` met oude `auth_key`, nieuwe `auth_key`, nieuwe KDF-gegevens en nieuw slot, in één
transactie. Ook: een nieuwe herstelcode maken, waarmee de oude vervalt.

### Wachtwoord vergeten

Het huidige formulier (`routes/passwordReset.js`) stuurt het nieuwe wachtwoord naar de server. Voor versie 2
verwijst de link daarom naar een scherm in de webapp, dat zelf afleidt en alleen `auth_key` stuurt. De
server weigert een gewoon wachtwoord voor deze accounts.

Na de reset vervalt het wachtwoordslot; het herstelslot blijft. Versleutelde decks zijn dan **vergrendeld**:

- Een apparaat dat MK nog heeft, maakt na opnieuw inloggen vanzelf een nieuw wachtwoordslot.
- Anders vraagt de app de herstelcode.
- Geen van beide: de decks blijven vergrendeld. De gebruiker kan later alsnog de code invoeren, of ze
  verwijderen en met een nieuwe MK beginnen. **Nooit automatisch wissen of overschrijven.**

### Uitloggen

- **Verlopen sessie** (JWT, 7 dagen): MK blijft op het apparaat.
- **Zelf uitloggen:** MK en de lokale inhoud van versleutelde decks gaan weg. Staan er nog ongesynchroniseerde
  wijzigingen, dan eerst waarschuwen. Dit wijkt af van gewone decks, die nu in Hive blijven staan.

## Database

Nieuwe migratie (067, of het eerstvolgende vrije nummer):

```sql
ALTER TABLE users
  ADD COLUMN auth_version smallint NOT NULL DEFAULT 1,
  ADD COLUMN kdf jsonb;              -- { alg, salt, m, t, p }

CREATE TABLE user_key_slots (
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind       text NOT NULL CHECK (kind IN ('password', 'recovery')),
  wrapped    text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, kind)
);

ALTER TABLE decks
  ADD COLUMN e2e        boolean NOT NULL DEFAULT false,
  ADD COLUMN e2e_key    text,        -- DK, versleuteld met MK
  ADD COLUMN sealed     text;
ALTER TABLE cards
  ADD COLUMN sealed     text;
```

De leesbare kolommen blijven bestaan en zijn bij een versleuteld deck leeg: `title = ''`, `tags = '{}'`,
`question = ''`, `answer = ''`, de rest `NULL`. De database dwingt dat af, zodat een vergeten route een fout
geeft in plaats van een lek:

- **CHECK op `decks`:** bij `e2e` zijn `sealed` en `e2e_key` gevuld, de leesbare velden leeg, en is het deck
  niet openbaar en niet vertaald.
- **Trigger op `cards`:** in een versleuteld deck heeft elke levende kaart `sealed` en geen leesbare tekst,
  media, geo of vertaling; in een gewoon deck nooit `sealed`.
- **Trigger op `deck_shares` en `group_decks`:** geen rijen voor een versleuteld deck.

In `decks.blocks` blijven id's, ouders, volgorde en afhankelijkheden staan. `name` wordt leeg;
`utils/deckBlocks.js` eist nu 1–100 tekens en moet dat voor deze decks toestaan.

De down-migratie weigert zolang er versleutelde decks of accounts met `auth_version = 2` zijn.

## Een deck omzetten

### Aanzetten

Voorwaarden: eigen deck, niet openbaar, niet gedeeld, niet in een groep of open uitnodiging, geen media of
topografie, niet geblokkeerd, geen open meldingen en geen lopende AI-taak.

1. De app synchroniseert eerst; de schrijfwachtrij voor dit deck moet leeg zijn.
2. De app maakt DK, versleutelt alles en uploadt in delen naar een tijdelijke tabel. Alles in één verzoek
   past niet: de JSON-limiet is 1 MB (`app.js`).
3. `POST /v2/decks/:id/e2e/commit` vergrendelt het deck en controleert dat **elke** levende kaart aanwezig is
   met een ongewijzigde `updated_at`. Klopt dat niet: `409`, en de app begint opnieuw.
4. Dezelfde transactie zet de versleutelde inhoud erin en wist alle leesbare tekst.

Te wissen:

- titel, beschrijving, tags, bloknamen, vragen, antwoorden, `answer_check`, alle vertalingen;
- de tekst van **verwijderde kaarten**: die blijven nu tot 90 dagen staan (`TOMBSTONE_RETENTION_DAYS`);
- AI-taken en -voorstellen, deckkennis, taalkeuze met eigen tags;
- inzichtvragen en gecombineerde kennis waarin dit deck voorkomt, ook als er andere decks in zitten;
- afgehandelde meldingen en decktitels in uitnodigingen.

De gebruiker ziet vooraf dat vertalingen, deckkennis en inzichtscores van dit deck verdwijnen. Oefenscores en
planning blijven.

Postgres ruimt oude rijversies pas bij `VACUUM` op, en back-ups en WAL houden ze langer. Voor echt geheime
inhoud raadt de app daarom een **nieuw** versleuteld deck aan. Daarvan staat nooit iets leesbaars op de
server: ook de titel gaat meteen versleuteld mee.

### Uitzetten

Omgekeerd, met dezelfde upload in delen. De gebruiker bevestigt dat Goldfish het deck dan weer kan lezen.
De server kan dit niet zelf, want hij heeft de sleutel niet.

Openbaar maken of delen: de app biedt aan de versleuteling eerst uit te zetten. Dat zijn twee aparte
stappen, zodat niemand per ongeluk publiceert.

## Backend

Nieuwe foutcode `409 { code: "deck_e2e" }` voor alles wat niet kan op een versleuteld deck.

| Onderdeel | Wijziging |
|---|---|
| `routes/auth.js`, `passwordReset.js` | prelogin, login v2, sleutels instellen, wachtwoord wijzigen, reset |
| `routes/decks.js` | `sealed`, eigen id, omzetten; `is_public` en `transfer` weigeren |
| `routes/cards.js` | `sealed` in plaats van vraag en antwoord bij aanmaken, bulk en wijzigen |
| `routes/sync.js`, `review.js` | velden meesturen; tellingen en planning werken al zonder tekst |
| `routes/shares.js`, `groups.js`, `invites.js` | weigeren |
| `routes/ai.js`, `insight.js`, `knowledge.js`, `translations.js` | weigeren |
| `routes/answerCheck.js` | weigeren op `deck_id`; zonder `deck_id` kan alleen de app dit tegenhouden |
| `routes/exams.js` | eigen examen mag, groepsexamen niet |
| `routes/topo.js`, media op kaarten | weigeren |
| `utils/validate.js` | `sealed` controleren op vorm en maximale lengte |

Eén hulpfunctie `assertNotE2e(deckIds)` voor alle weigeringen. Elke route die een deck verwerkt, krijgt een
test. Vraag, antwoord en `sealed` mogen nergens in foutmeldingen of logs komen.

## App

- **`lib/services/crypto/`:** afleiden, versleutelen en sleutelbeheer, los van de schermen.
- **Plek van versleutelen:** de laag tussen repository en server. Hive houdt leesbare tekst, al versleuteld
  met de apparaatsleutel; zoeken, sorteren en offline oefenen blijven daardoor werken. De wachtrij
  versleutelt bij het versturen.
- **Ontvangen:** sync, websocket, `409 stale_write` en volledige hersynchronisatie gaan allemaal door dezelfde
  ontsleutelfunctie.
- **Zonder MK:** het deck toont "Vergrendeld" met een knop om te ontgrendelen. De app bewaart `sealed` en
  schrijft nooit lege tekst terug.
- **Beschadigde kaart:** alleen die kaart toont een fout; de rest blijft bruikbaar.
- **Schermen:** schakelaar in de deckinstellingen en bij een nieuw deck, uitlegscherm, herstelcode, ontgrendelen,
  wachtwoord wijzigen, slotje op de deckkaart. Teksten in alle talen van de app.
- **Verborgen of uitgelegd bij dit deck:** AI-menu, vertalen, inzicht, delen, openbaar, media, spraak.
- **Gemengde sessies:** AI-controle en spraak per kaart uitzetten, niet per sessie.

### Spraak

Azure-spraak loopt via onze server. Ook de spraakherkenning en sommige stemmen van het toestel kunnen tekst
of geluid naar Google of Apple sturen, en de app kan dat niet overal betrouwbaar zien. Versie 1 zet
voorlezen en live mode daarom uit voor deze decks.

## Uitrol

1. Migratie op productie. Die is onschadelijk voor de oude code.
2. Backend bijwerken op **alle** plekken die de productiedatabase gebruiken, dus ook beide `dev.sh`-stapels.
3. Nieuwe app uitbrengen, functie nog verborgen.
4. `min_client_build` ophogen. Een oude app zou lege kaarten tonen en zijn geweigerde wijzigingen uit de
   wachtrij laten vallen.
5. Functie eerst alleen voor Niels aanzetten, daarna voor iedereen.
6. Voorwaarden, privacyverklaring (die ontbreekt nog) en veelgestelde vragen aanvullen.

Terugdraaien na stap 5 kan alleen door de functie te verbergen. Bestaande versleutelde decks moeten
leesbaar blijven, dus de code om te ontsleutelen blijft altijd in de app.

## Bouwfasen

| Fase | Inhoud | Klaar als |
|---|---|---|
| 0 | Proef met cryptopakket voor Dart | Argon2id is snel genoeg op web en een gewone Android-telefoon; testvectoren kloppen |
| 1 | Cryptolaag en database | formaat ligt vast, met testvectoren; CHECK en triggers getest |
| 2 | Inloggen v2, herstelcode, wachtwoord wijzigen en resetten | alle herstelroutes werken op twee apparaten |
| 3 | Nieuw versleuteld deck, kaarten en sync | offline maken, oefenen en synchroniseren werkt |
| 4 | Bestaand deck aan- en uitzetten | afbreken op elk punt geeft nooit een half deck |
| 5 | Schermen afmaken, weigeringen, uitrol | alle routes getest; proef door Niels |

Fase 0 bepaalt of het plan haalbaar is. Argon2 in pure Dart kan op web te traag zijn; dan is een
WebAssembly-versie nodig (de CSP staat `wasm-unsafe-eval` al toe). Kies een bestaand, onderhouden pakket en
schrijf geen eigen cryptografie. Laat fase 1 en 2 vóór de uitrol door iemand anders nakijken.

### Belangrijkste tests

- **Geen leesbare tekst op de server:** maak een deck met een herkenbaar woord, gebruik alle functies en zoek
  dat woord in een volledige databasedump en in de logs. Ook na het omzetten van een bestaand deck.
- Het wachtwoord komt bij versie 2 in geen enkel verzoek voor.
- Inloggen op een tweede apparaat, wachtwoord wijzigen, resetten met code, zonder code en met een nog
  ontgrendeld apparaat.
- Wijzigen op twee apparaten tegelijk, ook tijdens het omzetten.
- Verwisselde, ingekorte en gewijzigde `sealed`-waarden worden geweigerd.
- Een gewoon deck en een versie 1-account gedragen zich precies als voorheen.

## Later

- **Goedkeuren op een ander apparaat:** het nieuwe apparaat toont een QR-code met een tijdelijke publieke
  sleutel; het oude stuurt MK daarmee versleuteld terug.
- **Google- en Apple-login:** die leveren geen sleutel op. Ontgrendelen gaat dan via de herstelcode of een
  ander apparaat. Bouw goedkeuren op een ander apparaat dus eerst.
- **Passkey:** extra slot, waar het apparaat de PRF-uitbreiding ondersteunt.
- **Foto's en geluid:** versleuteld uploaden. De bestandsnaam is nu de sha256 van de inhoud, openbaar op te
  vragen; dat moet dan de hash van de versleutelde inhoud worden.
- **Delen:** sleutelpaar per gebruiker en DK per ontvanger versleuteld. Vraagt ook een oplossing voor
  groepen, uitnodigingslinks, moderatie en het controleren van elkaars publieke sleutel.
- **Alle accounts naar versie 2**, zodat de server geen enkel wachtwoord meer ziet.
