# Gesteenten herkennen — globaal deck met foto's

Status: **gebouwd** (2026-12-13), **heringedeeld** op soort en familie (2026-12-17, zie hieronder): `scripts/decks/rocks.json` (55 gesteenten,
165 gekozen foto's), `rocks.mjs` → `out/rocks-nl.json` (165 kaarten, 3 blokken,
20 MB media). Publiceren doet Niels (`with-dev-db.sh` kan als claude niet bij
de backend van dev.sh).

**Besluiten Niels (2026-12-13):** 55 gesteenten × 3 foto's; de kenmerken
horen bij het antwoord; eerst dit algemene deck; als globaal deck van
`goldfish`, maar tot Niels het getest heeft alleen voor Niels (niet
publiek, gedeeld als `subscribed`). Foto's van rotswanden en losse stenen
mogen, van gebouwen en slijpplaatjes niet.

Uitwerking: antwoord = naam + nieuwe regel + groep en kenmerken.
`answer_check.accepted` = de naam en synoniemen (nl + Engels), `notes`:
alleen de naam telt, kenmerken hoeven niet genoemd. Engelse kenmerken
niet apart geschreven: Engels komt via de gewone vertaalroute. Bouwt voort op de vogeldecks
(WIKIDATA_DECKS_PLAN.md, `scripts/decks/`): zelfde media-opslag (053),
zelfde publish-stap, eigenaar `goldfish`, eerst alleen gedeeld met Niels.

## Indeling op soort en familie (2026-12-17)

Op verzoek van Niels vervangt dit de blokken op moeilijkheid (basis /
gevorderd / expert). Eerst de soort, dan de familie, dan het gesteente:

```
1. Welke soort is het?          29 kaarten
2. Stollingsgesteente           ┐ wachten op 1, tegelijk open
   a. Welke familie?            │   familiekaarten + valkuilen
   b. Granitoïden               │   graniet, granodioriet, syeniet, dioriet, pegmatiet
   c. Gabbro's en ultramafisch  │   gabbro, diabaas, anorthosiet, peridotiet, kimberliet
   d. Vulkanieten               │   basalt, andesiet, daciet, ryoliet, trachiet, fonoliet, porfier
   e. Vulkanisch glas en as     │   obsidiaan, puimsteen, scoria, tufsteen, ignimbriet
   f. Families door elkaar      │   paren tussen families
3. Sedimentgesteente            │   zandstenen en conglomeraten / kleigesteenten / kalkgesteenten / chemische en organische gesteenten
4. Metamorf gesteente           ┘   leisteen-gneisreeks / omgezet basalt / serpentijn- en talkgesteenten / massieve metamorfe gesteenten
5. Soorten door elkaar          paren tussen soorten (kalksteen–marmer, …); wacht op 2–4
```

Familieblokken gaan na elkaar open (b wacht op a, c op b, …), "door elkaar"
wacht op alle families. Binnen een familie eerst de fotokaarten
(makkelijkste gesteente eerst, `level` = het oude blok), dan de
verschilkaarten en "lijkt op"-kaarten.

- **Soortkaarten** (`kindCards`): 2–3 foto's van verschillende gesteenten met
  hetzelfde kenmerk, "welke soort en waarom?". Plus uitleg (drie soorten, hoe
  ontstaat elke soort) en valkuilen (`kindTraps`: twee foto's, twee soorten).
- **Familiekaarten** (`familyCards`, `familyTraps`): idem per soort.
- Nakijken: alleen `notes` (geen `accepted`, want dat telt zonder AI goed):
  soort/familie én een kenmerk; de naam van het gesteente hoeft niet.
- Foto's hergebruikt (`"graniet:1"` = eerste foto van graniet), dus geen
  nieuwe media. Met de hand gekozen op de contactvellen: kenmerk zichtbaar.
- "Lijkt op" noemt alleen gesteenten van dezelfde soort (de rest staat in
  blok 5); vuursteen en steenzout hebben alleen paren met andere soorten en
  staan daarom in blok 5.
- Kaart-ids ongewijzigd: de voortgang blijft. 340 kaarten (was 283).
- App (`card_media_view.dart`): meerdere foto's bij een vraag als stapel
  (eerste bovenop, aantal linksonder); tik = fotoviewer met alle foto's
  (vegen ook met de muis, pijltjes, ←/→, teller, zoomen, ⓘ per foto). Eén
  foto: tik = groot. In de kaartenlijst een gestapelde miniatuur; zonder
  schrijfrechten opent de regel "3 foto's" de viewer.
- Gecontroleerd: `parseBlocks` ok, alle kaartranden binnen hun blok, geen
  cyclus, publish `--dry-run` op de testdatabase over het oude deck heen ok.

## Lijkende gesteenten + kennistekst (2026-12-14)

Op verzoek van Niels: vragen over welke gesteenten op elkaar lijken en waar
het verschil zit, en een kennistekst die goede meerkeuzevragen oplevert.

- `rocks.json` `confusions`: 63 paren `{a, b, key, text}` — `key` = het
  beslissende verschil (daar let het nakijken op), `text` = het antwoord.
  Elk gesteente zit in minstens één paar.
- Per paar een kaart "Graniet en dioriet lijken op elkaar. Waar zit het
  verschil?"; per gesteente "Met welke gesteenten kun je X verwarren?"
  (goed bij minstens twee genoemd, of de enige). Tekstkaarten zonder foto,
  118 stuks (deck nu 283 kaarten). Blok = dat van het moeilijkste gesteente;
  ze hangen af van de fotokaarten van beide gesteenten (een "lijkt op"-kaart
  van zijn verschilkaarten), maar alleen binnen het blok: de database
  weigert afhankelijkheden tussen blokken, en een eerder blok is toch al af.
- `rocks.json` `minerals` per gesteente en `knowledge` (groepen, mineralen,
  regels, uitzonderingen, vraagrichtingen, `instructions`). `rocks.mjs` maakt
  er de kennistekst van met de vaste koppen (KNOWLEDGE_HEADINGS); de paren
  staan onder "Veelgemaakte fouten" als `A ↔ B: verschil`. `instructions`
  wordt `insight_instructions`: afleiders uit dezelfde verwarringsgroep,
  koppelvragen mineraal ↔ gesteente, grof ↔ fijn, uitgangsgesteente ↔
  metamorf, meervoudige vragen (bruist, kwarts, krast glas), geen foto's.
  Ter controle: `out/rocks-knowledge.md`.
- `publish.mjs` zet `knowledge` uit de bundel in `deck_knowledge`
  (`edited_by_user = true`: een AI-run in de app wordt een voorstel;
  `based_on_cards_at` = laatste kaartwijziging, dus niet verouderd).
  Getest op de testdatabase: tweede run verandert niets.

## Wat anders is dan bij vogels

| | Vogels | Gesteenten |
|---|---|---|
| Welke soorten | iNaturalist (wat is algemeen) | iNaturalist kent geen stenen → **zelf samengestelde lijst** |
| Foto per soort | P18 is bijna altijd een goede herkenningsfoto | P18 is vaak een gebouw, rotswand, slijpplaatje of kaart → **foto's zelf kiezen** |
| Variatie | één vogel ziet er ongeveer altijd hetzelfde uit | graniet kan roze, grijs, wit zijn → **meerdere foto's per gesteente** nodig |
| Antwoord | naam | naam + **kenmerken** (waarom is dit graniet?) — anders leer je plaatjes uit je hoofd, niet herkennen |
| Valkuil | — | museumfoto's met etiket of bestandsnaam in beeld verraden het antwoord |

## Gemeten op 2026-12-13

- Wikidata: onder stollings- (Q42045), sediment- (Q82480) en metamorf
  gesteente (Q47069) honderden subklassen; van de top-70 op sitelinks
  hebben ze **allemaal** een Nederlandse naam, een P18 én een
  Commons-categorie (P373).
- Commons-categorieën zijn groot (Granite 498 bestanden, Limestone 462,
  Sandstone 427, Basalt 248, Gneiss 139) en hebben vaak een subcategorie
  **"<Gesteente> samples"** met handstukken — precies wat we willen.
- **James St. John** (geoloog, Ohio State) heeft duizenden handstukfoto's
  onder CC BY 2.0 op Commons gezet (zoekopdracht "granite" + zijn naam:
  ~2.600 treffers), met gesteentenaam en vindplaats in de beschrijving.
  Betrouwbare determinatie, egale achtergrond, geen etiket in beeld. Dat
  wordt de hoofdbron; museumcollecties de tweede.
- Media: ~60 gesteenten × 3 foto's × ~60 KB ≈ **11 MB** (vogels: 38 MB).

## Het deck

**"Gesteenten herkennen"** (decktaal nl; Engels als vertaling, zie
goldfish-vertalingen). Eén deck, foto → naam.

### Kaarten: één kaart per foto, drie foto's per gesteente

Zo zie je graniet in drie gedaanten en moet je echt op de kenmerken letten.
Elke kaart heeft een eigen id (`card:rocks:<QID>:<n>`), dus voortgang per
foto. Alternatief (één kaart per gesteente, app kiest elke keer een
willekeurige foto) is mooier, maar vraagt een app-wijziging en geeft één
voortgang voor drie verschillende plaatjes — eerst de simpele variant.

- **Vraag**: "Welk gesteente is dit?" + foto.
- **Antwoord**: naam; `answer_check.accepted` = Wikidata-altLabels +
  Engelse naam (bv. "vuursteen" / "silex" / "flint").
- **Antwoordkant, tweede regel**: groep + 2–3 herkenningskenmerken, bv.
  *Graniet — stollingsgesteente (dieptegesteente). Grove korrels van grijs
  glasachtig kwarts, roze/witte veldspaat en zwarte glimmer.*
  Deze teksten bestaan niet als data: ik schrijf ze in een vast bestand
  (`scripts/decks/rocks.json`, per gesteente nl + en), Niels keurt ze op de
  reviewpagina. Geen AI tijdens het genereren.
- `speech: { unsuitable: true }` zoals bij de vogelfoto's.

### Blokken op moeilijkheid (zelf bepaald, niet op sitelinks)

Sitelinks zetten steenkool, bauxiet, lapis lazuli en jade bovenaan — bekend,
maar geen logische leervolgorde. Daarom handmatig:

1. **De basis (±15)** — graniet, basalt, zandsteen, kalksteen, krijt,
   vuursteen, marmer, leisteen, gneis, obsidiaan, puimsteen, conglomeraat,
   steenkool, kwartsiet, schalie.
2. **Gevorderd (±20)** — gabbro, dioriet, andesiet, ryoliet, tufsteen,
   porfier, pegmatiet, schist, fylliet, mergel, travertijn, breccie,
   siltsteen, dolomiet, serpentiniet, amfiboliet, syeniet, …
3. **Expert (±20)** — peridotiet, eclogiet, granuliet, trachiet, daciet,
   ignimbriet, myloniet, anorthosiet, hoornrots, migmatiet, arkose,
   grauwacke, …

Elk blok wacht op het vorige (zoals bij vogels). Niet opnemen: dingen die
je niet aan een handstuk herkent of geen gesteente zijn (vulkanische as,
ofioliet, kaolien, bentoniet, kussenlava, fulguriet, tektiet) en
edelstenen/mineralen (jade, lapis lazuli — dat is een ander deck).

## Foto's kiezen

Automatisch kiezen gaat hier mis (rotswanden, gebouwen, aanrechtbladen).
Daarom twee stappen:

1. **Kandidaten** — `rocks.mjs` haalt per gesteente bestanden uit de
   categorie "<X> samples" (diepte 1), de hoofdcategorie en de uploads van
   James St. John met die naam; filtert op licentie (PD/CC0/CC BY/CC BY-SA,
   met maker, bestaande `licenseOk`), minstens 800 px, geen
   slijpplaatje/kaart/diagram in de categorie- of bestandsnaam. Maximaal
   ±15 kandidaten per gesteente.
2. **Keuze vastleggen** — ik bekijk de kandidaten (thumbnails) en kies er
   per gesteente 3: handstuk, verschillende kleuren/vindplaatsen, scherp,
   **geen etiket, tekst of munt met opschrift in beeld**. De keuze komt in
   `rocks.json` (`photos: ["File:…", …]`), zodat een nieuwe run dezelfde
   foto's houdt. De reviewpagina (`out/rocks.html`) toont gekozen foto's
   groot en de overige kandidaten klein; Niels kan wisselen door de
   bestandsnaam in `rocks.json` te vervangen.

Verder hergebruik uit `lib.mjs`: `commonsInfo`, `makeImage` (800 px WebP),
`makePreview`, `stableId`, `sortKey`, cache in `.cache/`, en
`publish.mjs` ongewijzigd.

## Bestanden

- `scripts/decks/rocks.json` — de lijst: QID, blok, kenmerken (nl/en),
  gekozen foto's. Het enige handwerk; staat in git.
- `scripts/decks/rocks.mjs` — kandidaten ophalen (`--candidates`),
  deck bouwen, reviewpagina. Namen + altLabels uit Wikidata (nl/en/de/fr/es
  voor `accepted`).
- `out/rocks-nl.json`, `out/rocks.html`.

## Stappen

1. **Lijst** (`rocks.json` met ±55 QID's en blokken) → Niels kijkt de
   lijst en de indeling na. *Klein, eerst doen.*
2. **Kandidaten ophalen** + licentiestatistiek; als een gesteente minder
   dan 3 bruikbare foto's heeft: minder kaarten of eruit.
3. **Foto's kiezen + kenmerkteksten schrijven** in `rocks.json`.
4. **Deck bouwen** + reviewpagina → Niels keurt.
5. **Publiceren**: `./scripts/with-dev-db.sh node scripts/decks/publish.mjs
   --share-with niels scripts/decks/out/rocks-nl.json`; Niels zet de media
   later zelf op de server met `deploy-media.sh`.
6. **Vertaling** naar het Engels via de gewone vertaalroute (kenmerken
   staan al in het Engels in `rocks.json`, dus liever die gebruiken dan AI).

Geen migratie, geen backend- of appwijziging nodig.

## Later (niet in deze versie)

- **"Welke groep?"** — zelfde foto's, antwoord stollings/sediment/metamorf.
  Goed instapdeck; kan als tweede deck uit dezelfde `rocks.json`.
- **Zwerfstenen van Nederland** — gidsgesteenten uit Scandinavië
  (rapakivigraniet, Ålandporfier, Smålandgraniet, Hälleflinta, …) — echt
  Nederlands, maar weinig vrije foto's: eerst meten.
- **Bouwstenen in de stad** — Belgisch hardsteen, Bentheimer zandsteen,
  Naamse steen, Ledesteen, tufsteen, travertijn.
- Willekeurige foto per kaart (app) als drie kaarten per gesteente te veel
  blijkt.
- Mineralen (kwarts, veldspaat, glimmer, calciet, pyriet, …) als apart deck.

## Open keuzes voor Niels

1. Eén kaart per foto (3 per gesteente) — of liever één foto per gesteente
   om te beginnen?
2. ±55 gesteenten in 3 blokken — te veel/te weinig?
3. Kenmerkteksten op de antwoordkant: ja (mijn voorstel) of alleen de naam
   zoals bij vogels?
4. Beginnen met dit algemene deck, of juist met zwerfstenen/Nederland?
