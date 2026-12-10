# Globale decks uit Wikidata — met foto's en geluid

Status: **eerste versie gebouwd** (2026-12-10): vogeldecks (Nederland,
Europa) met foto én geluid, als decks van `goldfish`, voorlopig alleen
gedeeld met Niels. Zie "Stand 2026-12-10" hieronder; de rest van dit plan
is het oorspronkelijke ontwerp.

## Stand 2026-12-10 — wat er gebouwd is

Besluiten van Niels (2026-12-10): beginnen met **vogels per streek**
(Nederland en Europa), **foto en geluid tegelijk**, decks op naam van
`goldfish`, **voorlopig alleen toegankelijk voor Niels** (niet publiek).

- **Migratie 053** (`cards.media`, jsonb) — geen aparte `media`-tabel: de
  naamsvermelding staat per item in de kaart-JSON (klein genoeg), en alleen
  het generatorscript zet media. Vorm: zie de migratie.
- **Backend**: `/media/<sha256>.<webp|m4a>` statisch vanuit `MEDIA_DIR`
  (standaard `backend/media/`), zonder token, `immutable`,
  `Cross-Origin-Resource-Policy: cross-origin`. `cards.media` gaat mee in
  de sync (`c.*`) en de review-routes. Test: `test/card-media.test.js`.
- **App**: `FlashCard.mediaJson` (HiveField 20), `CardMedia`-model,
  `CardMediaView` in de chatbubbel (foto met vaste verhouding, ▶-knop,
  ⓘ met maker/licentie/link naar Commons), één `CardAudio`-speler
  (`audioplayers`), autoplay bij de vraag, stil bij het sluiten.
- **Lijst van soorten: iNaturalist** (`observations/species_counts` per
  gebied, onderzoekswaardige waarnemingen) — Wikidata weet niet welke vogels
  ergens algemeen zijn. Namen: iNaturalist (consequent, in alle 5 talen),
  met de spelling van Wikidata als die hetzelfde zegt; Wikidata-alternatieven
  en de wetenschappelijke naam als `answer_check.accepted`. Soorten waarvan
  de iNaturalist-id niet in Wikidata staat (andere wetenschappelijke naam,
  bv. winterkoning) via de synoniemen + P225.
- **Generator** `scripts/decks/birds.mjs` (+ `lib.mjs`): per regio **twee
  decks** (besluit Niels 2026-12-10): "…: foto's" (foto → naam, ▶ op de
  antwoordkant) en "…: geluiden" (zang/roep → naam, foto op de
  antwoordkant; alleen soorten met geluid). De fotokaarten houden de ids van
  het eerdere gecombineerde deck. Blokken van 50 op volgorde van aantal waarnemingen, elk blok
  wacht op het vorige. Alle 5 talen; reviewpagina `out/birds-<regio>.html`.
  Foto's: Commons-thumbnail 800 px → WebP; geluid: max. 20 s, AAC mono
  64 kbps, loudnorm. Licenties: PD/CC0/CC BY/CC BY-SA, met maker.
- **Publiceren** `scripts/decks/publish.mjs` (via `with-dev-db.sh`):
  stabiele ids (UUID v5), alleen echte wijzigingen krijgen een nieuwe
  `updated_at`, verdwenen kaarten soft-deleted, delen als `subscribed`
  (read-only volgen). `is_public` blijft false.
- **Op het apparaat (Hive)**: `MediaRepository` + `MediaCacheLocal` (lazy
  box `card_media`, sleutel = sha256, inhoud wordt tegen de hash
  gecontroleerd). Foto's via `Image.memory`, geluid via `BytesSource` (op
  web een `data:`-URI). Na elke sync en na het laden van de kaarten van een
  deck haalt `prefetchAll` alles binnen wat de kaarten gebruiken en ruimt
  het onbruikte op; daarna werkt het offline. Gewist bij `HiveService.clear`.
- **Server**: `scripts/deploy-media.sh` zet `backend/media/` op de server
  (`/home/goldfish/backend/media`, alleen nieuwe bestanden, nooit
  `--delete`); `deploy.sh` laat `media/` en de generatorcache
  (`scripts/decks/.cache`, honderden MB) buiten de rsync. CSP in
  `nginx/goldfish-app-csp.conf`: `api.goldfishstudy.app` in `img-src` en
  `media-src`, plus `data:` in `media-src`.

Uitkomst: Nederland 150 fotokaarten + 98 geluidskaarten, Europa 200 + 127;
38 MB media.

Nog open: live mode met geluidskaarten (nu `speech.unsuitable`), contactadres in de User-Agent
(nu alleen de URL), meer decks (planten, bomen, dieren).

## Het idee in één alinea

Een generator (script, geen runtime-code) haalt met SPARQL gestructureerde
feiten uit Wikidata, haalt de bijbehorende foto's en geluiden van Wikimedia
Commons, controleert per bestand de licentie, verkleint/converteert ze, en
zet het resultaat als **publieke decks van de systeemgebruiker `goldfish`**
in de bibliotheek. Omdat Wikidata-labels meertalig zijn, levert één recept
meteen een deck in alle vijf app-talen (nl/en/de/fr/es). Gebruikers volgen
zo'n deck zoals elk publiek deck; verbeteringen bij een nieuwe run komen via
de gewone sync bij alle volgers aan, met behoud van hun voortgang.

## Waarom Wikidata

- **Data is CC0**: vrij te gebruiken zonder naamsvermelding.
- **Meertalig**: labels (`rdfs:label`) én alternatieve namen
  (`skos:altLabel`) per taal. Die alternatieven passen precies op
  `cards.answer_check.accepted` (035): "Den Haag" / "'s-Gravenhage" /
  "Haag" goed rekenen zonder AI.
- **Media zit eraan vast**: `P18` afbeelding, `P41` vlag, `P242`
  ligging-kaart, `P51` geluid (vogelzang, volksliedopnames), `P443`
  uitspraak (Lingua Libre, op lexemen), `P117` structuurformule, …
- **Ingebouwde moeilijkheidsmaat**: het aantal Wikipedia-sitelinks
  (`wikibase:sitelinks`) is een goede proxy voor "hoe bekend". Daarmee
  sorteren we kaarten en verdelen we ze in blokken (038).

## Haalbaarheid — gemeten op 2026-12-03

| Vraag | Uitkomst |
|---|---|
| Soevereine staten (Q3624078, zonder voormalige) | 197 |
| …met vlag (P41) | 197 (100%) |
| …met ligging-kaart (P242) | ruim gedekt (234 bestanden, sommige landen meerdere) |
| …met volkslied-opname (P85 → P51) | 173 (~88%) |
| Vogeltaxa met geluid (P51) | 1027 |
| Nederlandse lexemen met uitspraakopname (P443) | 3101 |
| Franse lexemen met uitspraak | telling liep in de 60s-timeout van WDQS — dat zijn er dus héél veel (Lingua Libre); per categorie bevragen |

Licentie-steekproef op 50 vogelgeluiden via de Commons-API:
CC BY-SA 4.0 (33), CC BY-SA 3.0 (8), Publiek domein (4), CC BY 2.5 (2),
CC BY 4.0 (2), CC0 (1). **Allemaal vrij bruikbaar, maar het merendeel
vraagt naamsvermelding** → attributie moet in het ontwerp zitten, niet
erachteraan. Formaten: mp3 (31), ogg (16), wav (3) → converteren is nodig
(Safari/iOS speelt geen Ogg Vorbis).

Conclusie: voor geografie, natuur, kunst, wetenschap en uitspraak is de
dekking ruim genoeg om zonder handwerk goede decks te maken.

## Wat er nu in Goldfish ligt (en wat ontbreekt)

- Kaarten zijn **puur tekst** (`cards.question/answer`). Er is géén
  mediaondersteuning: geen kolom, geen opslag, geen weergave, geen
  audiospeler. De Anki-import zet plaatjes/geluid al om in merktekens
  `[img:kat.jpg]` / `[sound:blaf.mp3]` (`html_text.dart`), maar het
  bestand zelf gaat verloren.
- **Systeemgebruiker `goldfish`** (`00000000-0000-4000-8000-00000000f15e`)
  bestaat nog (zie 043): kan niet inloggen, kan decks bezitten. Perfect als
  eigenaar van de globale decks.
- **Publieke decks + volgen** werken (PUBLIC_DECKS_PLAN.md); volgers zijn
  read-only en krijgen wijzigingen via sync.
- Bruikbaar voor de generator: `decks.language` (036), `decks.speech` /
  `cards.speech` (044), `cards.answer_check` (035), `decks.blocks` +
  `cards.block_id` (038), `cards.sort_key` + blok-afhankelijkheden (045).
- CSP van de app: `img-src 'self' data: blob:`, geen `media-src` (valt
  terug op `default-src 'self'`). Media op **goldfishstudy.app zelf**
  serveren vraagt dus geen CSP-wijziging; hotlinken naar
  upload.wikimedia.org wél.

**Dus: het grootste werk zit niet in Wikidata, maar in media op kaarten.**
Dat is ook los van dit plan waardevol (Anki-decks met plaatjes, eigen foto's
later).

---

## Deel A — Media op kaarten (voorwaarde)

### Datamodel (migratie 046)

```sql
-- Eén rij per uniek bestand, content-addressed.
CREATE TABLE media (
  id          text PRIMARY KEY,          -- sha256 van de geconverteerde bytes
  kind        text NOT NULL CHECK (kind IN ('image','audio')),
  mime        text NOT NULL,             -- image/webp, audio/mp4
  bytes       integer NOT NULL,
  width       integer, height integer,   -- image
  duration_ms integer,                   -- audio
  source      jsonb,  -- {"commons":"File:…","url":…,"license":"CC BY-SA 4.0",
                      --  "license_url":…,"author":"…(platte tekst)","wd":"Q…"}
  created_at  timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE cards ADD COLUMN IF NOT EXISTS media jsonb;
-- { "question": [{"id":"<sha>","kind":"image"}, {"id":"…","kind":"audio","autoplay":true}],
--   "answer":   [...] }
-- NULL = geen media. Reist mee in de sync (c.*), zoals speech/answer_check.
```

Waarom een kolom en geen `[img:…]`-merktekens in de tekst: TTS, de
antwoordcontrole, zoeken en de AI-prompts hoeven dan niets te filteren, en
de bewerkschermen tonen geen rauwe merktekens. De Anki-merktekens blijven
zoals ze zijn; een latere Anki-media-import kan ze naar dezelfde `media`-
kolom omzetten.

`source` reist **niet** mee per kaart in de sync; de app haalt attributie
op wanneer de gebruiker op ⓘ tikt (`GET /media/:id/info`), of we sturen een
compacte `credits`-lijst per deck mee. Licenties/auteurs zijn alleen
weergave.

### Opslag en serveren

- Bestanden onder `/var/lib/goldfish/media/<sha[0:2]>/<sha>.<ext>`,
  geserveerd door nginx op `https://goldfishstudy.app/media/…` met
  `Cache-Control: public, max-age=31536000, immutable` (hash = naam, dus
  nooit stale). Geen backend-route nodig voor het bestand zelf.
- Afbeeldingen: Commons-thumbnail op max. 800 px (`iiurlwidth`), daarna
  WebP q≈80. Vlag ≈ 5–20 kB, foto ≈ 40–80 kB.
- Audio: ffmpeg → AAC in `.m4a` (speelt overal: iOS, Android, Samsung
  Internet), mono, 64 kbps, ingekort tot max. 20 s met fade-out,
  loudness-genormaliseerd (`loudnorm`). Vogelgeluid ≈ 100–160 kB.
- Schatting eerste golf (~40 decks × 5 talen, media gedeeld over talen
  door de hash): ~2.000 afbeeldingen + ~1.500 geluiden ≈ **350 MB**. Prima.

### App

- `FlashCard`: `@HiveField(19) Map<String,dynamic>? mediaJson` + parsing;
  `flash_card.g.dart` regenereren.
- Weergave in de reviewschermen: afbeelding boven de tekst
  (`Image.network`, met vaste aspect-ratio uit width/height tegen
  layout-sprongen), audio als afspeelknop; `autoplay` bij het tonen van de
  kant. Nieuwe dependency voor audio (`just_audio` of `audioplayers`;
  `flutter_tts` kan geen bestanden afspelen).
- **Offline** (de app is offline-first): bij volgen/sync de media van dat
  deck op de achtergrond voorladen in een eigen cache (native: bestanden
  via `path_provider`; web: Cache Storage via een service worker of
  gewoon de HTTP-cache dankzij `immutable`). Zonder cache: placeholder +
  "media niet beschikbaar offline", kaart blijft bruikbaar.
- ⓘ-knopje op een kaart met media → auteur, licentie, link naar Commons.
  Plus per deck een "Bronnen"-scherm.
- **Live mode / spraak**: een kaart waarvan de vraag alléén een afbeelding
  is, is ongeschikt voor spraak → generator zet `speech.unsuitable: true`.
  Geluid als vraag ("welke vogel hoor je?") werkt juist mooi in live mode.
- Bewerken: een kaart met media toont de media read-only; eigen uploads
  komen later (zie "Later").

### Backend

- Sync en kaart-endpoints nemen `media` mee (zoals `speech`); validatie in
  `src/utils/media.js` (alleen bestaande `media.id`'s, max. 3 per kant).
- In deze eerste versie mag **alleen de systeemgebruiker** media zetten
  (via het generatorscript, direct in de DB). Geen upload-endpoint → geen
  misbruikrisico, geen opslagquota nodig.
- `GET /media/:id/info` voor attributie.
- `BACKEND_API.md` bijwerken.

---

## Deel B — De generator

Plek: `backend/scripts/wikidata/` (Node, zoals de andere scripts).

### Recepten

Elk deck is een declaratief recept (`recipes/*.js`):

```js
export default {
  key: 'flags-world',                 // stabiel, bepaalt deck-identiteit
  title: { nl: 'Vlaggen van de wereld', en: 'Flags of the world', … },
  tags:  { nl: ['aardrijkskunde','vlaggen'], … },
  sparql: `SELECT ?item ?flag ?continent ?sitelinks WHERE { … }`,
  card: row => ({
    question: { media: [{ image: row.flag }], text: t => t.whichCountry },
    answer:   { text: label(row.item) },
    accepted: altLabels(row.item),     // → answer_check.accepted
  }),
  blocks: { by: 'sitelinks', tiers: [50, 100, Infinity] },  // bekend → minder bekend
  speech: { unsuitable: true },
  exclude: ['Q…'],                    // handmatige uitzonderingen
}
```

Een recept kan ook een vaste QID-lijst krijgen in plaats van een query
(bijv. "de 100 meest voorkomende tuinvogels in NL" — Wikidata weet niet
welke vogels hier algemeen zijn).

### Pijplijn

1. **Query** WDQS (60 s timeout → grote sets opknippen; resultaat
   cachen in `scripts/wikidata/.cache/`).
2. **Labels** per taal ophalen; kaart vervalt in een taal waar het label
   ontbreekt (geen Engelse terugval in een Nederlands deck).
3. **Commons-metadata** in batches van 50 (`prop=imageinfo&iiprop=
   extmetadata|mime|size|url&iiurlwidth=800`): licentie, auteur (HTML →
   platte tekst), licentie-URL.
4. **Licentiefilter**: alleen PD, CC0, CC BY, CC BY-SA. Geen auteur of
   onbekende licentie → bestand overslaan (dan liever een kaart zonder
   media of een ander bestand uit dezelfde eigenschap).
5. **Downloaden + converteren** (ffmpeg staat al op deze machine; `cwebp`
   niet, maar ffmpeg kan ook WebP), hashen, kopiëren naar de mediamap.
6. **Diff** tegen de huidige stand in de DB → **reviewrapport** (HTML in
   de scratchpad of als artifact): nieuwe/gewijzigde/verdwenen kaarten,
   met thumbnails. **Niels keurt goed** voordat er iets live gaat.
7. **Publiceren** als `goldfish` in één transactie: decks upserten
   (`is_public = true`, `language`, `tags`, `blocks`, `speech`), kaarten
   upserten, verdwenen kaarten soft-deleten (zoals de gewone
   delete-route, zodat sync tombstones meestuurt), `updated_at` zetten en
   de gewone WS-notificatie laten afgaan.

### Stabiele identiteit (belangrijk voor voortgang)

Voortgang hangt aan `card.id`. Een nieuwe run mag dus nooit kaarten
opnieuw aanmaken. Nieuwe tabel:

```sql
CREATE TABLE generated_cards (
  recipe_key text, language text, source_key text,  -- bv. 'Q55' of 'Q55:flag'
  card_id uuid REFERENCES cards(id),
  PRIMARY KEY (recipe_key, language, source_key)
);
-- idem generated_decks (recipe_key, language) → deck_id
```

Gewijzigd antwoord (Wikidata-label aangepast) → zelfde kaart, nieuwe tekst.
Dat is gewenst: een correctie hoort bij de kaart.

### Beschermingen tegen slechte data

Wikidata is open bewerkbaar; vandalisme komt voor.
- Altijd de handmatige review van stap 6 (eerste versies volledig, daarna
  alleen de diff).
- **Afbreken** als een run meer dan ~10% van een deck wijzigt of
  verwijdert, tenzij expliciet `--force`.
- Alleen waarden met de **voorkeursrang** of normale rang; `wikibase:
  DeprecatedRank` overslaan; bij meerdere waarden de voorkeursrang.
- Per recept een `exclude`-lijst en eventueel een `override`-map
  (handmatige correcties die een run overleven).
- **Gevoelige onderwerpen** handmatig cureren: betwiste gebieden en
  hoofdsteden (Jeruzalem, Taiwan, Kosovo, Westelijke Sahara, …),
  levende personen (geen portretdecks van levende mensen — portretrecht),
  logo's/merken (P154 nooit gebruiken), anatomie/medisch beeld.
- **Geen veiligheidsdecks** op basis van open data: geen "eetbaar of
  giftig"-paddenstoelen, geen medicijndoseringen.

### Netiquette richting Wikimedia

- Eigen `User-Agent` met contactadres (verplicht volgens het
  Wikimedia-beleid) — welk adres: zie Open keuzes.
- Sequentieel, met `maxlag=5` op de API, resultaten cachen. Eén volledige
  run is een paar duizend requests: ruim binnen de grenzen.
- Draait handmatig of maandelijks; nooit vanuit de app.

---

## Deel C — De eerste decks

Elk ×5 talen. Met **blokken op bekendheid** (sitelinks) zodat beginners
eerst de bekende helft krijgen; blok 2 hangt van blok 1 af (045).

**Aardrijkskunde**
1. Vlaggen van de wereld — vlag → land (197)
2. Hoofdsteden per werelddeel — land (+ligging-kaart) → hoofdstad (blokken per
   werelddeel)
3. Waar ligt dit land? — ligging-kaart → land
4. Volksliederen — opname → land (173, audio; live-mode-geschikt)
5. Provincies van Nederland / deelstaten DE / regio's FR — kaart + vlag
6. Hoogste bergen / langste rivieren — foto → naam, met volgorde

**Natuur**
7. Tuinvogels van Nederland — **zang** → vogel, met foto op de antwoordkant
   (curated QID-lijst)
8. Vogels herkennen op foto (zelfde lijst, foto → naam)
9. Dierengeluiden voor kinderen (P51 op zoogdieren/huisdieren)
10. Bomen aan het blad (P18; curated lijst)

**Kunst & cultuur**
11. Beroemde schilderijen → schilder (P170 + P18, alleen publiek domein:
    maker > 70 jaar overleden; Commons dwingt dit grotendeels al af)
12. Bekende gebouwen → stad
13. Componisten ↔ bekende werken (tekst; audio waar PD-opname bestaat)

**Wetenschap**
14. Chemische elementen — symbool ↔ naam, met foto van het element
15. Sterrenbeelden — kaart → naam
16. Planeten en manen — foto → naam

**Geschiedenis**
17. Gebeurtenissen → jaartal (P585/P580), met `sort_key` op datum
    (tijdlijn-deck)
18. Koningen en koninginnen van NL/BE/UK — portret → naam (historisch,
    publiek domein)

**Talen** (de sterkste toepassing: beeld + uitspraak)
19. Beeldwoordenboek fr/de/es/en/nl — foto → woord, met **uitspraak-audio**
    van Lingua Libre op de antwoordkant. Via lexemen: `ontolex:sense`
    → `P5137` (item voor dit begrip) → `P18`; uitspraak via
    `ontolex:lexicalForm/P443`. `speech.answer_language` op de doeltaal,
    zodat spraakherkenning in live mode meteen werkt.
20. Getallen, kleuren, dieren, eten — dezelfde aanpak per thema.

Talendecks hebben een bron- én doeltaal; dat geeft 5×4 = 20 combinaties
per thema. Begin met nl→fr, nl→en, nl→de, en→fr, en→es.

## Bibliotheek

- Decks van `goldfish` krijgen een badge "Goldfish" in de bibliotheek en in
  de deck-kaart.
- Bovenaan de bibliotheek-tab (die nu leeg opent tot je zoekt) een rij
  **"Aanbevolen"**: de globale decks in de taal van de app. Dat sluit aan
  op het zoek-gestuurde besluit — het is geen lijst van álle publieke
  decks, alleen van onze eigen.
- Optioneel: nieuwe gebruikers krijgen bij de onboarding 2–3 globale decks
  aangeboden om te volgen.
- SEO_PLAN.md: publieke pagina's per globaal deck zijn goede
  landingspagina's ("vlaggen leren", "vogelgeluiden herkennen").

---

## Fasering

| Fase | Wat | Zichtbaar voor gebruikers |
|---|---|---|
| **0. Spike** | Generator die vlaggen + hoofdsteden + tuinvogels als JSON + mediamap lokaal maakt; reviewrapport; licentiestatistiek | nee |
| **1. Media-lezen** | Migratie 046, nginx `/media/`, sync van `cards.media`, Hive-veld, afbeelding tonen, ⓘ-attributie, offline-cache | ja, maar nog geen decks met media |
| **2. Publiceren** | `generated_*`-tabellen, publish-stap als `goldfish`, eerste ~10 tekst+beeld-decks ×5 talen, "Aanbevolen" in de bibliotheek | ja |
| **3. Audio** | Audiospeler, autoplay, live-mode-integratie; volksliederen, vogelzang, dierengeluiden | ja |
| **4. Talen** | Lexeme-recepten, beeldwoordenboek met uitspraak, `answer_check.accepted` uit altLabels | ja |
| **5. Onderhoud** | Maandelijkse run met diff-review, afbreekgrens, bronnenscherm per deck | — |

Fase 0 kan meteen, zonder iets aan de app te veranderen, en laat zien of de
kwaliteit goed genoeg is voordat we aan het kaartmodel komen.

**Later (niet in dit plan):** eigen foto's/geluid uploaden door gebruikers
(opslagquota, moderatie, misschien Pro), media uit Anki-imports echt
meenemen (zelfde `media`-tabel), AI-gegenereerde decks die voor feiten en
plaatjes Wikidata als bron gebruiken.

## Server-stappen (voor Niels, als het zover is)

Nodig in fase 1; komen als kant-en-klare commando's zodra het bouwen begint:
- mediamap `/var/lib/goldfish/media` aanmaken met de juiste eigenaar;
- nginx-`location /media/` in `goldfish-site.conf` (immutable cache,
  `nosniff`, alleen `.webp`/`.m4a`);
- migratie 046 als `postgres` draaien.

## Open keuzes

1. **Media als kolom (`cards.media`) of als merktekens in de tekst?**
   Advies: kolom (zie Deel A).
2. **Welke decks eerst?** Advies: vlaggen, hoofdsteden, tuinvogels
   (zang + foto) — dat dekt beeld, tekst en geluid in één keer en is
   direct aansprekend.
3. **Contactadres in de User-Agent** richting Wikimedia (verplicht): een
   algemeen adres van goldfishstudy.app, niet je privé-adres.
4. **Mogen volgers een globaal deck kopiëren en zelf aanpassen?** (Nu: nee,
   volgen is read-only.) Bij ja: kopie loskoppelen van updates.
5. **Bibliotheek "Aanbevolen"-rij**: past dat bij "de tab opent leeg tot je
   zoekt", of liever alleen een badge en verder via zoeken?
6. **Hoe streng met CC BY-SA?** Advies: toegestaan met attributie per
   bestand (ⓘ + bronnenscherm). Alternatief: alleen PD/CC0/CC BY — scheelt
   in de steekproef ~80% van de vogelgeluiden, dus afgeraden.
