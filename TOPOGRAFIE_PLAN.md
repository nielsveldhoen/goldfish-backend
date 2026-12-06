# Topografie-decks — kaart zonder tekst, zelf samengesteld

Status: **ontwerp + proef gedaan** (2026-12-04). Besluiten van Niels
(2026-12-04): gratis voor iedereen, aanwijzen ("tik aan waar") zit er meteen
in, géén kant-en-klare decks van `goldfish`. Proefresultaten: zie
"Fase 0 — uitkomst" onderaan.

## Het idee in één alinea

De gebruiker kiest op een kaart een gebied (land, provincie, stad of een
getekende rechthoek), vinkt aan wat hij wil leren (hoofdsteden, steden,
provincies, meren, rivieren, snelwegen, …) en de app maakt daar een deck
van. Elke kaart toont een **kaart zonder één letter tekst** met het object
gemarkeerd; de gebruiker zegt of typt wat het is. Tijdens het reviewen kan
hij **vrij in- en uitzoomen en schuiven**. Bijna alles gebeurt in de app
zelf: de data komt rechtstreeks van OpenStreetMap (Overpass), de
achtergrondkaart van OpenFreeMap, beide gratis en zonder sleutel. De
backend slaat alleen de vorm per kaart op en synct die zoals de rest.

## Bouwstenen

| Wat | Dienst | Kosten / grenzen |
|---|---|---|
| Achtergrondkaart | **OpenFreeMap** vectortegels (`tiles.openfreemap.org`, OpenMapTiles-schema) | gratis, geen sleutel, "geen limiet op views/requests" (gecontroleerd 2026-12-04) |
| Kaart tekenen | **MapLibre** in de app, met **eigen stijl** | — |
| Objecten + vormen | **Overpass API** (`overpass-api.de`, FOSSGIS) vanaf het toestel | gratis, fair use (~10k verzoeken/dag per IP) |
| Gebied zoeken | **Nominatim** (OSM-geocoder) | max. 1 verzoek/s, **geen autocomplete** (zoekknop) |
| Namen in andere talen | Wikidata-API `wbgetentities` (via `wikidata=Q…`-tag uit OSM) | licht; niet de SPARQL-dienst |

Waarom geen `tile.openstreetmap.org`: dat zijn PNG's met ingebakken tekst,
en het OSM-tegelbeleid verbiedt zwaar gebruik vanuit apps.

## 1. De kaart zonder tekst — eigen stijl

In MapLibre kan tekst (en elk icoon) **alleen** via lagen van het type
`symbol` op de kaart komen. Onze eigen stijl heeft er geen enkele en geen
`glyphs`-URL (dus ook geen fonts om te laden). OpenFreeMaps eigen
stijlen gebruiken we niet: die hebben 19 symbol-lagen en kunnen wijzigen.

`frontend/assets/map/examen.json` — ±12 lagen op bron
`https://tiles.openfreemap.org/planet` (bronlagen gecontroleerd: `water`,
`waterway`, `landcover`, `landuse`, `park`, `boundary`, `transportation`,
`building`, …):

| Laag | Bronlaag | Stijl |
|---|---|---|
| achtergrond | — | lichtbeige land |
| zee/meren | `water` | zacht blauw |
| rivieren/kanalen | `waterway` | blauwe lijn, dikker bij `class=river` |
| bos/natuur | `landcover`, `park` | heel licht groen |
| bebouwing | `landuse` (`residential`, `industrial`) | lichtgrijs — laat zien *dat* er een stad is, niet welke |
| landsgrenzen | `boundary` `admin_level=2` | donkergrijs |
| provinciegrenzen | `boundary` `admin_level=4` | gestippeld, alleen als het deck dat wil |
| snelwegen / hoofdwegen | `transportation` `class in (motorway, trunk, primary)` | grijs, vanaf zoom 6 |
| gebouwen | `building` | alleen vanaf zoom 14, heel licht |

Bewust **weg**: `place`, `water_name`, `transportation_name`,
`aerodrome_label` (dat zijn alleen de symbol-lagen die tekst geven) en
`aeroway`.

**Per deck lagen aan/uit** (`decks.map.base`): een snelwegdeck toont andere
snelwegen grijs als context, een provinciedeck toont provinciegrenzen, een
hoofdstedendeck misschien juist alleen landsgrenzen.

**Bewaking**: een test die `examen.json` laadt en faalt als er een laag
`type: symbol` is, of een eigenschap `text-field`/`icon-image`, of een
`glyphs`-sleutel. Zelfde check draait in de app bij het laden van de stijl
(laag weggooien + log), zodat er nooit per ongeluk tekst verschijnt.

**Bronvermelding**: "© OpenStreetMap · OpenFreeMap" als klein ⓘ-knopje in
de hoek (MapLibre-attributie, ingeklapt). Verraadt niets.

## 2. Reviewen — met zoomen

- Kaart vult de vraagkant. Startbeeld = het **deckgebied** (`decks.map.bbox`),
  zodat je leert waar iets ligt ten opzichte van het geheel.
- **Zoomen en schuiven** met knijpen/scrollen/dubbeltik; knop **⟲** zet terug
  naar het startbeeld. Grenzen:
  - `maxBounds` = deckgebied + ruime marge (niet wegdwalen naar Australië);
  - `minZoom` = iets verder uit dan het startbeeld;
  - `maxZoom` = ruim (bv. 15), want er is op geen enkel zoomniveau tekst —
    de stijl heeft geen symbol-lagen, ook niet bij hoge zoom.
- Het object is een **eigen laag** bovenop de stijl (GeoJSON-bron), ook
  zonder tekst:
  - punt (stad, berg): fel bolletje met witte rand, vaste grootte in pixels,
    dus altijd zichtbaar ongeacht zoom;
  - lijn (rivier, snelweg): dikke felle lijn, iets dikker bij uitzoomen;
  - vlak (provincie, meer, gemeente): halftransparante vulling + rand.
- **Klein object in groot gebied** (gemeente in een landsdeck, kort stuk
  snelweg): pulserende cirkel eromheen bij het startbeeld, zodat je weet
  waar je moet inzoomen.
- Antwoordkant: dezelfde kaart (zoomstand blijft), plus de naam als gewone
  app-tekst onder de kaart — niet in de kaart.
- Rotatie en kantelen uit (verwarrend, voegt niets toe).

### Twee vraagvormen

1. **Benoemen** (standaard): kaart met object → "Welke stad?" → naam typen of
   zeggen. Gaat via de gewone antwoordcontrole (035); `accepted` krijgt
   `name:<taal>`, `alt_name`, `official_name`, `short_name`.
2. **Aanwijzen** (vanaf fase 1): "Waar ligt Zwolle?" → tik op de kaart (inzoomen
   mag). Goed als de tik binnen het vlak / binnen een straal rond het punt /
   dicht bij de lijn valt; straal schaalt mee met de grootte van het
   deckgebied. Na het tikken: object + jouw tik + afstand ("12 km ernaast").

Per objectsoort kiest de gebruiker bij het maken: benoemen, aanwijzen of
beide (twee kaarten per object).

### Live mode / spraak

Benoemen werkt in live mode: vraag niet voorlezen (`speech.question:
false`), antwoord inspreken mag. Aanwijzen is ongeschikt voor live mode
(`speech.unsuitable: true`).

## 3. Deck maken — in de app

Nieuw scherm `frontend/lib/screens/topo_builder/`, bereikbaar via
"Nieuw deck → Topografie".

### Stap 1: gebied

- **Zoeken**: "Gelderland", "Frankrijk", "Utrecht" → Nominatim (op
  zoekknop, niet per toets) → lijst met type ("provincie", "stad") → kies.
  We bewaren de OSM-relatie (`r47554`) én de bbox.
- **Of tikken**: tik op de kaart → Overpass `is_in` → "Je tikte in:
  Nederland › Gelderland › Arnhem" → kies een niveau.
- **Of tekenen**: rechthoek slepen (voor "Randstad" en zo).
- Het gekozen gebied wordt meteen getoond (vlak + bbox).

### Stap 2: wat leren

| Soort | Overpass | Vorm | Filter in de app |
|---|---|---|---|
| Hoofdsteden | `node[place][capital=yes]` + `capital~"^[24]$"` | punt | — |
| Steden / dorpen | `node[place~"^(city|town|village)$"]` | punt | min. inwoners (`population`) |
| Landen / provincies / gemeenten | `relation[boundary=administrative][admin_level=N]` | vlak | admin_level per land (NL: 4 provincie, 8 gemeente; DE: 4 deelstaat, …) |
| Meren | `way/relation[natural=water][water~"^(lake|reservoir)$"]` | vlak | min. oppervlak |
| Zeeën, baaien | `node[place=sea]`, `natural=bay` | punt/vlak | — |
| Rivieren / kanalen | `relation[type=waterway][waterway~"^(river|canal)$"]` | lijn | min. lengte |
| Snelwegen | `way[highway=motorway][ref]` | lijn | samengevoegd per `ref` |
| Bergen | `node[natural=peak][name]` | punt | min. hoogte (`ele`) |
| Eilanden | `way/relation[place=island]` | vlak | min. oppervlak |
| Nationale parken | `relation[boundary=national_park]` | vlak | — |
| Stations / vliegvelden | `railway=station` / `aeroway=aerodrome[iata]` | punt | alleen met `iata`/grote stations |

Eerst `out count` → "Gevonden: 412 dorpen — te veel? Verhoog de drempel."
Daarna een **voorbeeldlijst met vinkjes** (alles aan, per object uit te
zetten) en een voorbeeldkaart.

### Stap 3: verwerken (allemaal Dart, in de app)

- **Vormen bouwen**: `out geom` geeft de punten van wegen/relaties; ringen
  van multipolygonen (provincies, meren met eilanden) aan elkaar knopen.
  Eigen ring-assembler (~150 regels) of een bestaand pakket — uitzoeken in
  de spike.
- **Snelwegen samenvoegen** per `ref` (A2 = honderden losse stukken) tot
  één MultiLineString; rijbanen dicht bij elkaar mogen samenvallen.
- **Knippen** op het deckgebied + marge (de Rijn hoeft niet tot Zwitserland).
- **Vereenvoudigen** (Douglas–Peucker) met tolerantie ≈ 1/2000 van de
  breedte van het deckgebied; coördinaten op 5 decimalen (≈1 m).
  **Max. 20 kB per kaart**; te groot → harder vereenvoudigen.
- **Namen**: `name:<decktaal>`, anders via `wikidata`-tag ophalen bij
  Wikidata, anders `name`. Ontbreekt een naam in de decktaal: object
  markeren in de lijst ("geen Franse naam — overslaan / lokale naam
  gebruiken").
- Ook het **gebiedscontour** zelf vereenvoudigen en op het deck bewaren
  (`decks.map.outline`, zie offline).

### Stap 4: aanmaken

Gewoon een deck met kaarten via de bestaande opslag en sync:
- `card.question` = vraagtekst ("Welke provincie?"), `card.answer` = naam,
  `card.check.accepted` = alternatieve namen, `card.geo` = vorm (zie 4).
- Blokken (038) per objectsoort ("Provincies", "Hoofdsteden", …), volgorde
  binnen een blok op grootte/inwoners (`sort_key`, 045) zodat de grote
  dingen eerst komen.
- `decks.language` = gekozen taal.

### Cache in Hive

Box `topo_cache`: sleutel `gebied|soort|filter`, waarde = **verwerkte**
(vereenvoudigde) objecten, houdbaarheid 30 dagen. Ruwe Overpass-uitvoer
niet bewaren (provinciegrenzen ruw = MB's). Een tweede deck van hetzelfde
gebied, of een soort erbij aanvinken, vraagt dan niets opnieuw op. Na het
aanmaken staat alles sowieso in de kaarten zelf; reviewen gebruikt Overpass
nooit.

## 4. Datamodel

### Backend (migratie, eerstvolgende vrije nummer)

```sql
ALTER TABLE cards ADD COLUMN IF NOT EXISTS geo jsonb;
-- {"type":"Point"|"LineString"|"MultiLineString"|"Polygon"|"MultiPolygon",
--  "coordinates":[…],            -- GeoJSON-geometrie, lon/lat, 5 decimalen
--  "mode":"name"|"locate",       -- benoemen of aanwijzen
--  "osm":"r47554", "wd":"Q775"}  -- herkomst (optioneel)
ALTER TABLE decks ADD COLUMN IF NOT EXISTS map jsonb;
-- {"bbox":[w,s,e,n], "outline":<vereenvoudigde geometrie>,
--  "base":{"admin4":true,"roads":false,…}, "osm":"r47826"}
```

- Beide reizen mee in de sync (`c.*` / decks), zoals `speech`.
- Validatie in `src/utils/geo.js`: geldig GeoJSON-type, coördinaten binnen
  [-180,180]×[-90,90], **`cards.geo` ≤ 20 kB, `decks.map` ≤ 50 kB**.
- Geen nieuwe endpoints. `BACKEND_API.md` bijwerken.

Dit zijn gewone kaartgegevens, geen opgeslagen mediabestanden — past dus
ook in de gratis versie.

### App

- `FlashCard`: `@HiveField(19) Map<String,dynamic>? geoJson`;
  `Deck`: eigen volgend HiveField `mapJson`; `*.g.dart` regenereren.
  (Het Wikidata-plan claimde ook HiveField 19 voor media — wie het eerst
  bouwt krijgt 19.)
- Reviewscherm: kaart met `geo` → `TopoCardView` in plaats van tekst op de
  vraagkant.
- Deck-editor: kaart met `geo` toont een kleine kaart, vorm read-only;
  naam/alternatieven/blok gewoon bewerkbaar.

## 5. Offline

- De **vorm** staat in de kaart (Hive) → altijd beschikbaar.
- De **achtergrondtegels**: web via de HTTP-cache; Android/iOS via de
  tegelcache van MapLibre (bekeken gebieden blijven bewaard).
- **Geen tegels** (offline, nooit bekeken): teken alleen `decks.map.outline`
  (het gebiedscontour) + het object op een effen achtergrond. Kaart blijft
  bruikbaar, alleen kaler. Melding "achtergrondkaart offline niet
  beschikbaar".
- Later (Pro?): "gebied offline downloaden" = tegels van het deckgebied
  vooraf ophalen.

## 6. Technische keuzes app

- **Kaartpakket** — twee kandidaten, beslissen in de spike:
  - `maplibre_gl` (MapLibre Native / GL JS): snelst, leest onze stijl-JSON
    direct, tegelcache ingebouwd. Op web via `maplibre-gl.js` — dat
    **zelf hosten** in `/app/` (CSP `script-src 'self'`).
  - `flutter_map` + `vector_map_tiles`: puur Dart, eigen lagen (polygon,
    polyline, marker, tikken) heel makkelijk; vectortegels op web
    trager.
  Advies vooraf: `maplibre_gl`, tenzij de spike problemen op web toont.
- **CSP** (`backend/nginx/goldfish-app-csp.conf` + meta in
  `/app/index.html`): `connect-src` uitbreiden met
  `https://tiles.openfreemap.org https://overpass-api.de
  https://nominatim.openstreetmap.org https://www.wikidata.org`;
  `img-src` met `https://tiles.openfreemap.org` (Natural Earth-raster bij
  lage zoom — of die bron weglaten uit onze stijl, dan hoeft het niet).
  `worker-src blob:` staat er al (MapLibre gebruikt workers).
- **Overpass vanaf het toestel**: `[out:json][timeout:60]`, één verzoek
  tegelijk; bij 429/504 → "Overpass is druk, probeer het zo opnieuw" +
  automatische tweede poging na 30 s; grote gebieden opknippen. Fallback-
  server (bv. `overpass.kumi.systems`) instelbaar.
- **Nominatim**: alleen op zoekknop, max. 1/s, resultaten in Hive cachen.

## 7. Licentie (ODbL) — uitgezocht 2026-12-04

Bronnen: OSMF *Substantial Guideline* (2014), *Produced Work Guideline*,
*Licence and Legal FAQ* (osmfoundation.org). Geen juridisch advies, wel de
lijn die de OSMF zelf hanteert.

- **Achtergrondkaart** (tegels die we alleen tonen) = *Produced Work*:
  alleen naamsvermelding nodig → "© OpenStreetMap" in de ⓘ-knop. Geregeld.
- **Een topodeck met OSM-vormen = een (afgeleide) database**: de vormen
  zitten er letterlijk in en zijn eruit te halen. Dan geldt:
  - **Privé of binnen een groep** gebruiken: geen "openbaar gebruik" →
    alleen naamsvermelding, geen verdere plichten.
  - **< 100 objecten** (eenmalige extractie) telt volgens de OSMF als *niet
    substantieel* → geen share-alike-plicht. De meeste decks (12
    provincies, 25 steden) vallen hieronder. Let op: wie systematisch veel
    kleine decks maakt van hetzelfde gebied telt wél op; dat is een
    randgeval dat we niet gaan bewaken.
  - **Openbaar gedeeld deck met ≥ 100 objecten**: de vormen moeten onder
    **ODbL** beschikbaar zijn (of op verzoek geleverd worden).
- **Praktische invulling (mag meteen):**
  1. Elke topokaart en de publieke deckpagina tonen "Kaartdata ©
     OpenStreetMap-bijdragers, ODbL".
  2. Een openbaar topodeck krijgt op de publieke deckpagina een knop
     **"Kaartdata downloaden (GeoJSON, ODbL)"** met alle `geo` van het
     deck. Daarmee is aan share-alike voldaan, ongeacht het aantal
     objecten — dus geen telling of grens nodig.
  3. In de gebruiksvoorwaarden één zin: het `geo`-deel van topodecks valt
     onder ODbL, de rest (vragen, notities) onder de gewone voorwaarden.
- Openbaar delen kan dus **gewoon toegestaan** worden zodra 1–3 er zijn
  (fase 4); tot die tijd decks met `geo` niet openbaar laten maken.

## Fasering

| Fase | Wat | Zichtbaar |
|---|---|---|
| **0. Spike** ✅ | Kaartwidget met `examen.json`, zoom/⟲/maxBounds, deck "Provincies + steden NL" via Overpass, benoemen + aanwijzen, web + Android-build, symbol-test | nee |
| **1. Topo-kaarten reviewen** 🧪 | Migratie `cards.geo`/`decks.map`, sync, Hive-velden, `TopoCardView` met **benoemen én aanwijzen**, CSP, MapLibre-bestanden zelf hosten | ja (via geïmporteerd testdeck) |
| **2. Deckbouwer** 🧪 | Gebied zoeken (tikken/tekenen nog niet), soorten, Overpass (met wachtrij/backoff), vormen bouwen, vereenvoudigen, namen, Hive-cache, aanmaken | ja |
| **3. Delen & talen** | Wikidata-namen, ODbL-afhandeling (§7), openbaar delen | ja |
| **5. Later** | Offline gebied downloaden, eigen tegels (Protomaps-bestand naast goldfishstudy.app) als OpenFreeMap ooit wegvalt | — |

## Besluiten (Niels, 2026-12-04)

1. Kaartpakket: proef gedaan → **`maplibre_gl`** (zie uitkomst).
2. **Gratis** voor iedereen — kost de server vrijwel niets.
3. **Aanwijzen zit er meteen in** (fase 1), naast benoemen.
4. Licentie uitgezocht → §7; openbaar delen mag met de drie maatregelen.
5. **Geen kant-en-klare topodecks** van `goldfish`.

## Fase 0 — uitkomst (2026-12-04)

Proef-app: `/home/claude/goldfish-topo-spike/` (los van de echte frontend).
`data/build_deck.py` haalt/verwerkt de data, `app/` is de Flutter-proef
(`lib/main.dart`, `lib/geo.dart`, `assets/examen.json`,
`test/style_test.dart`). APK: `frontend/android-dist/topo-spike.apk`.

**Werkt:**
- `maplibre_gl` 0.28.1 op web (MapLibre GL JS 6.16) met onze stijl als
  JSON-string; **geen tekst op welk zoomniveau dan ook** (gecontroleerd
  op schermafbeeldingen, startbeeld en ingezoomd).
- Zoomen/schuiven, ⟲ terug naar startbeeld, draaien/kantelen uit,
  `cameraTargetBounds` houdt je bij het gebied.
- Benoemen (typen, alternatieve namen) en aanwijzen (echte tik →
  afstand in km, goed/fout).
- Vormen: 12 provincies + 24 steden ≥ 100k → 72 kaarten (benoemen +
  aanwijzen), deck 141 kB, grootste kaart 8,3 kB (Gelderland) — ruim onder
  20 kB met tolerantie 1/2000 van de gebiedsbreedte.
- Android: `flutter build apk` slaagt (arm64). Nog niet op een toestel
  getest (emulator draait hier geen Flutter).
- Stijltest (geen `symbol`/`text-field`/`icon-image`/`glyphs`) +
  afstandstests groen.

**Geleerd / meenemen naar fase 1–2:**
- **MapLibre GL JS 6 bestaat uit 3 bestanden**: `maplibre-gl.mjs`,
  `maplibre-gl-worker.mjs`, `maplibre-gl-shared.mjs` (+ css). Alle drie
  zelf hosten onder `/app/maplibre/`, en via
  `MapLibreMap.webLibrarySource = MapLibreJsSource.urls(...)` laden. Zonder
  de worker blijft de kaart leeg zónder duidelijke fout. nginx moet `.mjs`
  als `text/javascript` serveren.
- **Bestuurlijke grenzen lopen in OSM door over zee en meren**
  (Noord-Holland kleurde het IJsselmeer mee). Oplossing zonder extra data:
  het doelvlak **onder de `water`-laag** tekenen (`belowLayerId: 'water'`).
  Werkt goed. Voor water-objecten (meren) het doel juist erboven.
- **Overpass is vaak vol**: `overpass-api.de` gaf 2× "502 — at capacity"
  voordat het lukte (provincies NL: 43 s, 9,3 MB ruw); de mirrors
  `overpass.kumi.systems` en `overpass.private.coffee` gaven foutpagina's.
  De bouwer móét dus: automatisch opnieuw proberen met oplopende wachttijd
  (10 s → 20 s → 40 s → 80 s), duidelijke voortgang tonen ("Overpass is
  druk, nieuwe poging over 20 s…"), en gebieden zo klein mogelijk
  opvragen. Mocht het in de praktijk te vaak mislukken: plan B is een
  kleine cache op onze backend (zelfde vraag = één keer Overpass).
- Overpass-gebied `area["ISO3166-1"="NL"]` bevat ook Caribisch Nederland
  en buurgebieden die de grens raken (Niedersachsen kwam mee): altijd
  nafilteren op bbox / `ISO3166-2`-prefix.
- **APK-grootte**: `libmaplibre.so` is ±11 MB per ABI. Met `abiFilters`
  op arm64 groeit de Goldfish-APK met grofweg 5–11 MB.
- Ringen knopen en vereenvoudigen is ±150 regels (Python in de proef,
  `build_deck.py`); in fase 2 naar Dart overzetten, met dezelfde
  testgevallen.

## Fase 1 — gebouwd, in test (2026-12-04)

Gebouwd in een **losse kopie** `~/projects/goldfish-topo/` (backend + frontend,
branch `topografie`; eerste commit = de werkstand van main, tweede = fase 1),
zodat main en de niet-gecommitte wijzigingen daar onaangeroerd blijven.
Testen via de testomgeving (`dev.sh --test --db copy` vanuit de kopie).

- Backend: migratie 046 (+ `_down`), `c.geo`/`d.map` in `review.js`
  (sync gebruikt `c.*`/`d.*`), `scripts/create_topo_test_deck.js`
  (`--replace`, `--remove`, `--check`) met `scripts/data/topo_nl_test.json`.
  537/537 tests groen.
- App: `FlashCard.geoJson` (HiveField 19), `Deck.mapJson` (HiveField 12),
  `TopoMapPanel` (vaste strook kaart tussen gesprek en paneel, 45% van de
  hoogte), aanwijzen via `ReviewController.submitLocate` (geen AI-controle
  op een tik), MapLibre JS zelf gehost in `web/maplibre/`, teksten in alle
  talen. 1094/1094 tests groen; met de hand doorgeklikt in een lokale build
  (benoemen, aanwijzen, juiste antwoord + tik + doel op de kaart).
- Nog niet: de deckbouwer (fase 2), productie-CSP (`connect-src`/`img-src`
  voor `tiles.openfreemap.org` in `nginx/goldfish-app-csp.conf`),
  `.mjs`-MIME in nginx, Android op een echt toestel.

## Fase 2 — topo-editor, gebouwd, in test (2026-12-04)

In dezelfde kopie `~/projects/goldfish-topo` (branch `topografie`).

**Gebruik.** Plusknop → "Topografie", of in een topodeck het menu →
"Topografie bewerken". Eerst een gebied: zoeken (Nominatim, op de knop) of
Wereld/werelddeel. Dan per soort een uitklaplijst (laadt bij openen): landen,
hoofdsteden, provincies, steden, meren, rivieren, bergen, eilanden. Achter elk
object twee vinkjes: **Naam** (kaart toont het, jij noemt het) en
**Aanwijzen** (je krijgt de naam, jij tikt het aan), plus "alles" per kolom.
Tik op een naam: de kaart vliegt erheen en toont het object fel met zijn
klikgebied. Gekozen objecten staan licht op de kaart. "In dit deck" onderaan.

**Klikgebied.** Vlak (provincie, land, meer, eiland) = het vlak zelf. Punt
(stad, hoofdstad, berg) = cirkel van `hit_km`; lijn (rivier) = strook van
`hit_km`. Standaard naar de breedte van het gebied (stad 1,5 %), per soort
instelbaar met een schuif. Opgeslagen in `cards.geo.hit_km`; de overhoring
gebruikt het (oude kaarten zonder: 3 %-regel) en toont na de tik de cirkel.

**Bronnen.** Landen en hoofdsteden: Natural Earth 50m, meegeleverd
(`assets/topo/ne_world.json`, 1,5 MB, gebouwd met `tool/build_ne_world.py`;
namen nl/en/de/fr/es, andere talen als ook goed). De rest: Overpass vanaf het
toestel, alleen binnen een OSM-gebied (niet bij wereld/werelddeel), met
wachten bij "druk" (10/20/40 s) en Hive-cache `topo_cache` (30 dagen).
Nominatim-gebieden: kader van het hoofddeel van de omtrek (Koninkrijk der
Nederlanden zonder Caribisch deel); objecten moeten met hun midden in dat kader
liggen. Vormen vereenvoudigd naar de gebiedsgrootte, max ±18 kB per vorm.

**Server.** `POST /v2/topo/decks` (nieuw deck) en `PUT /v2/topo/decks/:id`
(`src/routes/topo.js`, validatie `src/utils/geo.js`, body tot 8 MB): één kaart
per object per vraagvorm, herkend aan (geo.key, geo.mode). Bestaande kaarten
houden id en voortgang, nieuwe erbij, weggevinkte soft-deleted (met
voortgang en afhankelijkheden). Gewone kaarten in het deck blijven staan.
Geen nieuwe migratie (046 volstaat).

**Onderweg gevonden en opgelost.** MapLibre-bestanden werden gezocht vanaf de
pagina-URL i.p.v. de `<base href>`: na herladen op een diepe link (bv.
`/app/decks/…`) geen kaart. Nu via `document.baseURI` (gold ook voor fase 1).
Wereld-decks: kleinere minimale zoom, camerakader binnen ±180°/±85°. Meren en
rivieren als doel boven de waterlaag (anders onzichtbaar).

**Getest.** Backend 544/544 (7 nieuw), frontend 1109/1109 (15 nieuw). Met de
hand (headless Chromium, lokale backend op de test-DB): Nederland zoeken →
12 provincies via Overpass → alles op Naam + 1 Aanwijzen → opslaan = deck met
13 kaarten; opnieuw openen toont ze; Drenthe aantikken → kaart zoomt in, fel
blauw; steden (vanaf 50.000) met cirkel van 4 km rond Amsterdam; overhoring
werkt nog.

**Open.** Gemeenten nog niet (te zwaar voor Overpass vanaf het toestel).
Overpass is vaak druk: eerste keer laden kan een minuut duren. Strook rond een
rivier wordt nog niet getekend (alleen de lijn). Los hiervan gezien (ook in
`main`): na een verse login op web toont het dashboard 0 kaarten totdat je een
deck opent.

## Fase 2b — editor = deckpagina (2026-12-04, na feedback Niels)

- Een topografie-deck openen (`/decks/:id` met `map`) toont direct de kaart + editor; de gewone
  kaartenlijst zit achter de knop "Kaarten" (`/decks/:id/cards`). Meedelers zonder bewerkrecht
  zien de kaart alleen-lezen.
- Steden krijgen een omtrek: de gemeente/woonplaats-relatie van de OSM-node (`label`, of
  `admin_centre` op admin_level 7–10 met dezelfde naam). Opgehaald bij focus en vóór opslaan,
  per 60 tegelijk, 30 dagen in de Hive-cache. Geen omtrek gevonden → blijft een punt met cirkel.
- Alle soorten altijd beschikbaar: landen/hoofdsteden/steden/meren/rivieren/bergen uit Natural
  Earth voor werelddelen, Overpass per gebied (relatie) of per kader (eigen gebied, ≤ 1500 km).
  Nieuw: snelwegen (`highway=motorway` met `ref`, per nummer samengevoegd, key `osm:road.<ref>`).
- Scores: knop "Voortgang" op de kaart kleurt elk object rood → oranje → groen (stable score),
  grijs = nieuw; de lijst toont een bolletje en "x% gekend". Tik op de kaart = object kiezen,
  kaartje onderaan met Naam/Aanwijzen per vraagvorm.
- Kaarten uit fase 1 (geo zonder `key`, met `osm: "r…"`) worden herkend; voortgang blijft.
- Web: lagen met `enableInteraction: false`; tikken op knoppen boven de kaart worden genegeerd
  door de kaart (platform view krijgt de klik anders ook). Lijnen en vlakken in aparte bronnen.

## Fase 2c — na de test van Niels (2026-12-04)

- Opslaan faalde (400, de app zei "ben je online?"): riviersleutels met niet-ASCII-tekens en
  stad/hoofdstad met dezelfde Wikidata-sleutel. Nu: steden `ne:city.Q…`, rivieren ASCII + uniek
  (test controleert alle asset-sleutels tegen KEY_RE); de app toont de reden van de server.
- Natural Earth 10m-meren + `lakes_europe` en 10m-rivieren + `rivers_europe` (asset ~4 MB); elk
  object weet zijn land(en) (`in`). Werelddeel-filter via het land, niet het kader. Kleine objecten
  vallen niet meer weg bij het vereenvoudigen.
- Omtrek ook voor Natural Earth-steden en -hoofdsteden (via Wikidata-id → bestuursgrens). Klikgebied
  blijft als de stad op de deckkaart te klein is (< 4% van de breedte): goed = in de stad of binnen
  hit_km. Opslaan wacht op lopend ophalen van omtrekken.
- Lange lijsten (> 30) uitklapbaar per groep: Wereld → werelddeel, werelddeel → land, land/regio →
  provincie (provincies uit het deck, anders Overpass). Zoeken geeft een platte lijst.
- Wereld: camera zelf ingepast (MapLibre centreerde -180..180 op de datumgrens) en geen kamerakader
  bij gebieden ≥ 120° breed, zodat schuiven werkt.

## Fase 3 — topografie als eigen onderdeel (2026-12-04)

Wens van Niels: geen topodecks tussen de gewone decks, maar één verzameling
waar je vragen aan toevoegt; in de directory onder Actieve decks een map
**Topografie** met werelddelen → landen → provincies → steden, en elk gebied
óók als deck in de lijst. Een dorp zit zo in zijn provincie-, land-,
werelddeel- en werelddeck. Besluiten: alleen gebieden tonen waar iets in zit;
de boom gaat tot stad; niet delen; straten zijn een nieuwe soort.

**Backend**
- Eén verborgen verzameldeck per gebruiker: `decks.map = {collection: true,
  bbox: wereld}`, titel "Topografie". `GET /v2/topo/collection` maakt hem zo
  nodig aan (advisory lock); `POST /v2/topo/collection {upsert, remove}` past
  alleen de genoemde objecten aan (POST: CORS kent geen PATCH).
- `cards.geo.where` = plek(ken) van het object: `{continent, country (NE
  ADM0_A3), country_rel, province ("r…"), province_name, city, city_name}`;
  `cards.geo.frame` = kaartkader bij het oefenen. Beide gevalideerd (geo.js).
- Delen en groepen weigeren de verzameling (`notTopoCollectionSql`).

**App**
- `DeckProvider.decks` laat de verzameling weg (`topoCollection` apart;
  `getDeck` vindt hem wel); de router opent hem nooit als gewoon deck.
- Plek bepalen (`topo_place.dart`): werelddeel/land uit Natural Earth (punt
  in vlak, 25 km marge); provincie (admin_level 4→3→5) en stad (8→7→9→10) via
  Overpass `is_in` met `make sep` tussen de punten, ~100 punten per vraag,
  gecachet per object. Diepte per soort: land 1; stad/hoofdstad/straat 3;
  de rest 2 (een meer hoort niet bij een gemeente). Lukt Overpass niet: alleen
  land (niet gecachet; bij de volgende opslag opnieuw).
- Boom (`topo_tree.dart`) uit `geo.where`; paden `Europe/c:NLD/p:r47667/m:r…`.
  Directory: tak `topo` onder Actieve decks, klapt uit langs het gekozen pad.
  Decklijst (`topo_deck_list.dart`): "Heel <gebied>" + één deck per deelgebied,
  met tellingen, scorebalk, oefenen (zelfde startscherm als een examen) en
  "toevoegen op de kaart".
- Editor zonder deck-id = verzameling, `/decks/topo?at=<pad>&rel=<land>`: het
  gebied uit het pad (werelddeel = preset; land = NE-vorm of OSM-relatie;
  provincie/stad = Nominatim lookup, 30 d cache). Geen titel; "In je
  topografie" toont wat in dat gebied ligt; opslaan stuurt alleen wat
  veranderde, met plekken en kader.
- Kader bij oefenen: land → zijn werelddeel; straat → de buurt (niet
  gecentreerd, anders verraadt het kader het antwoord); de rest → het land.
- Straten: Overpass `way[highway][name]` per naam samengevoegd, sleutel het
  kleinste weg-id; alleen in gebieden ≤ 60 km; klikgebied in tientallen meters.
- Overpass: overpass-api.de weigert/geeft 502 geregeld; de app gaat nu in
  rondes langs drie servers (+ maps.mail.ru, overpass.private.coffee) en
  onthoudt welke werkte. Een XML-foutpagina met 200 telt als mislukt.
- Fix: landen in een werelddeel werden per land gegroepeerd (groepjes van 1).

**Getest** (browser, testbackend): landen toevoegen → map Topografie →
Europa → Duitsland/Spanje; Utrecht (stad) → Nederland → Utrecht (prov.) →
Utrecht (stad); straat Oudegracht in het stadsdeck; oefenen per gebied met
het juiste kader. Tests: frontend 1132, backend 551.

**Nog niet / bekend**
- Het statistiekpaneel rechts telt de topografie niet mee (toont 0 in de tak).
- Oude topodecks uit fase 1–2 blijven gewone decks (testdata; weggooien).
- Overpass blijft de zwakke schakel: soms minuten wachten op lijsten.

### Fase 3b — toevoegen begint bij de wereld (2026-12-04)

Niels: "bij toevoegen mag je ook gelijk bij de wereld beginnen, wel met een
grote directory structuur". De verzamel-editor opent zonder gebied op de
wereld; bovenaan een pad (Wereld › Europa › Nederland › Utrecht) en de mappen
eronder: werelddelen → landen (Natural Earth, meteen) → provincies →
gemeenten (Overpass `out tags bb`, alleen naam en kader, 30 d cache; buren
vallen af doordat het midden binnen de omtrek moet liggen; niveaus 4/3/5 en
8/7/9/10, het eerste met ≥ 2 gebieden). Een map aantikken zet kaart en
lijsten op dat gebied (omtrek via Nominatim, anders het kader). Een land
krijgt nu zijn OSM-relatie (`countryRelation`, gecachet), zodat Overpass
binnen het land zoekt en niet in een kader met de buren. Vrij zoeken blijft
via het vergrootglas.
