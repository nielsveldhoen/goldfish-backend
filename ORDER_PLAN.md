# Eigen volgorde, slepen en geneste blokken

Status: **gebouwd 2026-11-30 (fase 0, A, B en C), nog niet gedeployed.** Bouwt
voort op AI_PLAN.md §1 (kaartafhankelijkheden) en §1b (blokken, migratie
038/039). Zie §10 voor wat er anders is gebouwd dan hieronder beschreven.

**Herziening 2026-11-30 (Niels):**
- Kaarten en subblokken in hetzelfde blok **wisselen elkaar af**. Ze staan in
  één volgorde.
- Afhankelijkheden kunnen nu ook tussen **kaart en blok** lopen (beide
  kanten op), zolang beide direct in **hetzelfde blok** zitten.

## Doel

1. Alles in een blok (kaarten en subblokken) krijgt een **eigen volgorde**
   die je met slepen instelt.
2. Elke kaart en elk blok krijgt een **sleepgreep**. Slepen moet er goed
   uitzien, en als er meerdere kaarten geselecteerd zijn, sleep je ze
   allemaal tegelijk.
3. Een blok kan in een ander blok staan, **tot 3 lagen diep**.
4. Afhankelijkheden lopen tussen **broers en zussen**: kaart→kaart,
   blok→blok, kaart→blok en blok→kaart.
5. Komt iets in een ander blok terecht en verliest het daardoor
   afhankelijkheden, dan verschijnt eerst een **waarschuwing**.
6. Het mag **direct geen extra ruimte** in de database kosten. Ruimte komt er
   pas bij als je echt iets herschikt, nest of een nieuw soort afhankelijkheid
   legt.

## Begrippen

- **Item:** een kaart of een blok.
- **Plek** van een item: het blok waar het direct in zit. Voor een kaart is
  dat `block_id`, voor een blok `parent_id`. Zit het item nergens in, dan is
  de plek het **deck zelf** (de wortel).
- **Broers en zussen:** items met dezelfde plek.
- **Inhoud** van een blok: zijn kaarten en subblokken in één volgorde.

## Wat er nu al is

- `cards.block_id` en `decks.blocks` (jsonb, in weergavevolgorde, wordt
  altijd als geheel vervangen via `PUT /decks/:id/blocks`).
- In de deckeditor kun je kaarten naar een blok slepen (`_dragHandle`,
  `_BlockDropTarget`, `_dropOnBlock` in `deck_editor_screen.dart`). Een
  aangevinkte kaart neemt de hele selectie mee, en de lijst scrollt mee langs
  de rand (`_edgeScrollAt`). De selectiebaan dient nu als sleepgreep (met een
  vinger: lang drukken).
- `card_dependencies` (027) tussen kaarten, alleen binnen één blok (039,
  `removeCrossBlockEdges`). Deze afhankelijkheden bepalen **alleen de
  volgorde** binnen een sessie. Een losse kaart heeft er geen.
- `blocks[].depends_on` tussen blokken. Dit is de **poort**: de nieuwe
  kaarten van een blok wachten tot de voorwaarden gekend zijn.
- De standaardsortering is "aanmaakdatum oplopend". Losse kaarten staan als
  laatste groep onder de blokken.

---

## 1. Opslag

### 1.1 Volgorde van kaarten: `cards.sort_key`

```sql
ALTER TABLE cards ADD COLUMN IF NOT EXISTS sort_key text COLLATE "C";
ALTER TABLE cards ADD CONSTRAINT cards_sort_key_format
  CHECK (sort_key IS NULL OR sort_key ~ '^[0-9A-Za-z]{0,63}[1-9A-Za-z]$');
```

- Er is geen DEFAULT. Postgres herschrijft dan niets en NULL kost 0 bytes.
- `COLLATE "C"` geeft byte-volgorde, net als `String.compareTo` in Dart.
- Er komt geen index. Een deck is klein en de client sorteert lokaal.
- Het alfabet is `0-9A-Za-z`, en een sleutel eindigt nooit op `0`.

### 1.2 Blokken: `parent_id` en `sort_key` in de JSON

```json
[{ "id": "A", "name": "Fanerozoïcum", "depends_on": [] },
 { "id": "B", "name": "Cenozoïcum", "parent_id": "A", "sort_key": "V",
   "depends_on": [], "depends_on_cards": ["<kaart in A>"] }]
```

- `parent_id` ontbreekt of is null: het blok staat in de wortel.
- `sort_key` is dezelfde soort sleutel als bij kaarten, en staat in **dezelfde
  sleutelruimte als de kaarten met dezelfde plek**. Daardoor kunnen kaarten
  en subblokken elkaar afwisselen. De sleutel ontbreekt (= NULL) totdat het
  blok tussen kaarten moet staan.
- `depends_on_cards`: de kaarten waar dit blok van afhangt. Zie §1.4.
- De server laat lege of null-velden weg. Zo groeien bestaande decks met geen
  byte, en blijft de blokkenlijst (maximaal 200) klein.
- De server normaliseert de array naar **pre-order** (ouder, dan zijn inhoud).
  De onderlinge plek in de array blijft de volgorde van blokken zonder sleutel.

### 1.3 Volgorde van de inhoud van een plek

Alle broers en zussen samen, kaarten en blokken door elkaar:

```
1. kop:    items met sort_key, op sort_key        (kaarten en blokken door elkaar)
2. staart: blokken zonder sort_key, op hun plek in de array
3. staart: kaarten zonder sort_key, op created_at, id
```

Op de wortel staan dus eerst de blokken en dan de losse kaarten. **Precies wat
je nu ziet.** Voor bestaande decks verandert er niets.

Een item krijgt pas een sleutel als de staart het anders op de verkeerde plek
zou zetten (§3.2).

### 1.4 Afhankelijkheden: één regel voor alle soorten

**Een afhankelijkheid ligt altijd tussen broers en zussen.** Waar de vier
soorten worden opgeslagen:

| soort | opslag | nieuw? | ruimte zolang ongebruikt |
|---|---|---|---|
| kaart → kaart | `card_dependencies` | bestaat | — |
| blok → blok | `blocks[].depends_on` | bestaat | — |
| kaart → blok | nieuwe tabel `card_block_dependencies` | ja | 0 (lege tabel) |
| blok → kaart | `blocks[].depends_on_cards` | ja | 0 (veld weggelaten) |

```sql
CREATE TABLE IF NOT EXISTS card_block_dependencies (
  card_id             uuid        NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
  depends_on_block_id uuid        NOT NULL,   -- geen FK: het blok leeft in de JSON
  created_at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (card_id, depends_on_block_id)
);
```

- Op de kaartrij reist mee: `depends_on_blocks` (uuid[]), naast het
  bestaande `depends_on`. Dat gaat via een helper zoals `dependsOnSql` in
  `utils/cardDeps.js`.
- **Geen cycli**, en dat over het gemengde graaf per plek: een cyclus als
  kaart A → blok B → kaart A wordt geweigerd. De bestaande advisory lock
  (`lockDependencyGraph`) dekt alle vier soorten. Er komt één controle
  `wouldCreateCycle(plek, …)` over de vier bronnen.
- De trigger uit 039 (kaart→kaart binnen hetzelfde blok) blijft. Voor
  `card_block_dependencies` komt er geen trigger, want het blok staat in de
  JSON. De routes controleren dat de plek klopt.

### 1.5 Regels voor nesten

| regel | waarom |
|---|---|
| Maximaal 3 lagen (wortelblok = laag 1) | eis |
| `parent_id` is een blok uit hetzelfde deck, zonder cyclus in de ouderketen | boom |
| Afhankelijkheden alleen tussen broers en zussen (§1.4) | één regel. Een verplaatsing naar een andere plek kost precies de randen van dat item |
| Een blok verwijderen verwijdert ook zijn subblokken. Alle kaarten daarin worden los (naar de wortel) | het huidige gedrag. De dialoog noemt het aantal subblokken |

### 1.6 Ruimte

| situatie | extra opslag |
|---|---|
| Na de migratie | 0 bytes (een kolom zonder default, en een lege tabel) |
| Deck zonder herschikking, nesting of gemengde afhankelijkheden | 0 bytes |
| Eerste keer herschikken op een plek | alleen de kop tot de plek waar je loslaat, ~2–4 bytes per kaart en ~15 per blok |
| Elke volgende verplaatsing binnen de kop | 1 item |
| Blok nesten | ~50 bytes per genest blok |
| Afhankelijkheid kaart → blok | één rij (~60 bytes, zoals een `card_dependencies`-rij) |
| Afhankelijkheid blok → kaart | ~40 bytes in de JSON |

---

## 2. Betekenis van een afhankelijkheid (besluit Niels 2026-11-30)

**Elke afhankelijkheid is een poort**, welke soort het ook is. Een kaart die
afhangt van kaart K wacht tot K gekend is; zo werkte het vóór 2026-11-18, en
dat besluit (alleen volgorde) is hiermee teruggedraaid. Hangt X af van blok B,
dan wacht X tot B gekend is. Is X een blok, dan wacht zijn hele inhoud.

**Gekend:** een kaart is gekend als hij geoefend is en `recentScore ≥ 30`
(zoals nu). Een blok is gekend als zijn hele inhoud gekend is (recursief). Een
leeg blok is gekend.

**Poort** (`BlockGate` in `session_cards.dart`, wordt een algemene
`DependencyGate`): een nieuwe kaart wacht als hij zelf, **of een van de blokken
waar hij in zit (de hele ouderketen)**, een voorwaarde heeft die nog niet
gekend is. Een geoefende kaart wordt nooit tegengehouden (zoals nu).

**De wortel is ook een plek** (besluit 2026-11-30): losse kaarten mogen van
elkaar en van wortelblokken afhangen, en omgekeerd. Het besluit "een losse
kaart heeft er geen" vervalt, net als de trigger-eis uit 039 dat beide kaarten
een blok hebben (wel: hetzelfde `block_id`, NULL = NULL).

**Volgorde in de training:**
- Wachtende kaarten gaan mee de sessie in en komen vrij zodra hun voorwaarden
  gekend raken (automatisch doorgaan, zoals bij blokken nu).
- Binnen een batch blijft `orderByDependencies` de voorwaarden vóór de
  afhankelijke kaart zetten.
- De regel "een batch mengt geen blokken" geldt per `block_id`.
- **Forceren:** de kandidaten zijn nu alle open items (kaarten en blokken) die
  een wachtende kaart tegenhouden, ook in de ouderketen. Keuze zoals nu: het
  hoogste niveau, dan de beste (gemiddelde) score; wie niets vrijmaakt valt af.

---

## 3. Volgorde berekenen (client)

### 3.1 `lib/utils/sort_keys.dart` (nieuw, ~80 regels, puur Dart)

- `keyBetween(a, b)` en `keysBetween(a, b, n)`: het midden in base 62, teken
  voor teken. Null betekent dat er aan die kant geen grens is.
- **Jitter:** in de interactieve UI komt er een willekeurig teken achter de
  sleutel, zodat twee apparaten die tegelijk op dezelfde plek invoegen bijna
  nooit dezelfde sleutel kiezen. Een gelijkspel wordt beslist door: kaart vóór
  blok, dan `created_at`, `id` of de plek in de array.
- **Opnieuw uitspreiden** van een kop als een sleutel langer wordt dan 32
  tekens. Dat gebeurt zelden.
- Unit-tests: willekeurige invoegingen houden de volgorde, en het patroon
  klopt met de server-CHECK.

### 3.2 `planMove`: wie krijgt welke sleutel

Dit werkt voor kaarten en blokken tegelijk.

Invoer:
- de huidige inhoud van de doelplek, in volgorde (§1.3)
- de items die verplaatst worden
- de plek waar ze terechtkomen

Uitvoer: `{item: sortKey | null}`, alleen voor de items die echt veranderen.

1. Voeg de items in op de nieuwe plek. Dat is de **gewenste volgorde**.
2. Zoek de langste staart die vanzelf klopt: eerst blokken zonder sleutel in
   arrayvolgorde, dan kaarten zonder sleutel op `(created_at, id)`. Items
   daarin worden of blijven NULL. Een verplaatst blok kan in de staart ook
   een andere plek in de array krijgen in plaats van een sleutel. Dat kost
   niets, want de lijst wordt toch als geheel vervangen.
3. De rest is de kop. Bestaande sleutels die al in volgorde staan, blijven
   staan (een longest-increasing-subsequence). Alleen de items die tussen
   hun buren niet meer passen, krijgen een nieuwe sleutel.

| handeling | wat er geschreven wordt |
|---|---|
| Kaart binnen de kop verplaatsen | 1 kaartrij |
| Blok tussen twee kaarten zetten | de kaarten tot daar + de blokkenlijst |
| Blok herschikken tussen andere blokken (zonder kaarten ertussen) | alleen de blokkenlijst, zonder sleutel |
| 3 geselecteerde kaarten naar de top van een frisse plek | 3 kaartrijen |
| Oudste kaart naar het einde van een frisse plek | alle andere kaarten van die plek; de kaart zelf blijft zonder sleutel |
| "Naar blok" via het menu, zonder positie | 1 per kaart, `sort_key = NULL` |

Gaan er kaarten **en** blokken tegelijk mee, dan zijn dat twee schrijfacties
(kaartrijen en de blokkenlijst), elk optimistisch. Zie §5.2 voor het
combineren in één transactie.

---

## 4. Waarschuwing: afhankelijkheden vervallen

De client berekent vooraf welke randen er na de verplaatsing niet meer tussen
broers en zussen liggen, voor alle vier soorten:

- Verplaatste items die van plek wisselen, verliezen **al hun randen** naar
  hun oude broers en zussen, en die broers en zussen hun randen naar hen.
- Randen **binnen** een verplaatst blok blijven staan, want die liggen in zijn
  eigen inhoud.
- Twee geselecteerde items die samen naar dezelfde nieuwe plek gaan, houden
  hun onderlinge rand.

Dialoog (strings in alle 6 taalbestanden):

> **Afhankelijkheden vervallen**
> 3 kaarten verhuizen naar *Trias*. Daardoor vervallen 5 afhankelijkheden.
> Een afhankelijkheid kan alleen bestaan binnen één blok.
> [Annuleren] [Toch verplaatsen]

Bij maximaal 3 randen staan ook de namen erbij ("Cenozoïcum hangt af van
Paleozoïcum", "Kaart 'Krijt' hangt af van Jura"). Annuleren zet alles terug,
want er is nog niets geschreven. Ook de bestaande paden ("Naar blok", en
slepen op een blokkop) krijgen deze waarschuwing.

---

## 5. Backend

### 5.1 Migratie `045_order_and_mixed_deps.sql` (+ `_down`)
- `cards.sort_key` met CHECK (§1.1).
- `card_block_dependencies` met grants (§1.4).
- Idempotent, uitvoeren als `postgres`. Er is geen datamigratie.

### 5.2 `POST /decks/:id/move` (nieuw, één transactie)
```json
{ "target": "<blok-id>|null",          // de nieuwe plek; null = wortel; weglaten = niet wisselen
  "cards":  [{ "id": "…", "sort_key": "a0V" | null }],
  "blocks": [{ "id": "…", "sort_key": "V" | null, "index": 3 }] }
```
- Recht: `canEditDeckSql`. De items moeten van dit deck zijn.
- Het doel moet bestaan. Voor blokken geldt: niet in de eigen subboom, en
  diepte ≤ 3.
- In één transactie:
  1. de kaarten zetten (`block_id`, `sort_key`) en de blokken zetten
     (`parent_id`, `sort_key`, de plek in de array)
  2. alle vier soorten randen opruimen die niet meer tussen broers en zussen
     liggen
  3. `touchCards` uitvoeren, en een broadcast van `card_updated` en
     `deck_updated`
- De response bevat de gewijzigde kaartrijen en de deckrij.
- Deze route vervangt intern het werk van `set-block`. Die route blijft
  bestaan voor "Naar blok" (zonder positie) en zet daar `sort_key = NULL`.

### 5.3 Overige routes
- `PUT /decks/:id/blocks` en `parseBlocks`:
  - controleren van `parent_id` (bestaat, geen cyclus, diepte ≤ 3)
  - controleren van `sort_key`
  - `depends_on` en `depends_on_cards` alleen naar broers en zussen
    (`dependency_not_sibling`)
  - geen cyclus in de gemengde graaf per plek
  - normaliseren naar pre-order, lege velden weglaten
  - kaarten van verdwenen blokken naar de wortel, en hun randen opruimen
    (zoals nu)
- **Kaartafhankelijkheden zetten** (de bestaande route voor `depends_on`): ook
  `depends_on_blocks` accepteren, met dezelfde controle op de plek en op
  cycli.
- Een kaart verwijderen: `card_block_dependencies` verdwijnt via
  `ON DELETE CASCADE`. De kaart verdwijnt ook uit elk
  `blocks[].depends_on_cards`. Daarvoor komt er een helper die de deck-JSON
  bijwerkt, en die ook gebruikt wordt bij bulk-verwijderen en het opruimen
  van tombstones.
- Een blok verwijderen: zijn rijen in `card_block_dependencies` gaan weg.
- `POST /cards` en de bulk-aanmaak: een optionele `sort_key`. Import en AI
  laten hem NULL.
- Splitsen en samenvoegen (`ai/proposals.js`): de nieuwe kaart erft de plek,
  en krijgt NULL als sleutel, of een sleutel direct na de bron als die er een
  had.
- **`min_client_build` omhoog** bij de release van nesting en gemengde
  afhankelijkheden. Daarvoor komen eerst de herlaadknop en de banner. Er
  komt geen compatibiliteitsregel voor oude clients.

### 5.4 Overig
- Het kopiëren van een publiek of gedeeld deck neemt `sort_key`,
  `parent_id`, `depends_on_cards` en `card_block_dependencies` mee, als zo'n
  route bestaat. Dat moet ik bij de bouw nagaan.
- Bij AI-blokvoorstellen blijven voorgestelde blokken in de wortel. Nesten en
  gemengde randen via AI komen later.

### 5.5 Tests (`backend/test`)
- `deck-move.test.js`: binnen een plek, naar een andere plek (alle vier
  soorten randen weg, behalve die binnen de subboom), een blok tussen
  kaarten, diepte 4 geweigerd, blok in de eigen subboom geweigerd, een
  ongeldige sleutel, zonder schrijfrecht.
- `deck-blocks.test.js`: de nestregels, `dependency_not_sibling`, een
  gemengde cyclus (kaart → blok → kaart) geweigerd, pre-order.
- `card-dependencies.test.js`: `depends_on_blocks` zetten en lezen, een
  verwijderde kaart verdwijnt uit `depends_on_cards`.
- Vergelijk eerst de migratiestand van de testcontainer (:5432) met
  productie.

---

## 6. Frontend

### 6.1 Model en sync
- `FlashCard.sortKey` en `FlashCard.dependsOnBlocks` (nieuwe HiveFields).
  Ontbreekt een veld in de JSON, dan houd je wat je hebt.
- `DeckBlock.parentId`, `sortKey` en `dependsOnCards`.
- Een write-queue-op `move_items` (naar het voorbeeld van `set_card_block`),
  optimistisch, die de lokale stand vasthoudt tot de flush.
- Een helper `DeckTree` (puur Dart, getest): bouwt uit de blokken en kaarten
  per plek de inhoud in volgorde (§1.3). Daarnaast diepte, voorouders,
  broers en zussen, en de gemengde graaf per plek. De editor, de poort, de
  waarschuwing en `planMove` gebruiken allemaal deze helper.

### 6.2 Sortering in de editor
- `_CardSortField.manual` ("Eigen volgorde") wordt de standaard en is voor
  bestaande decks identiek aan wat je nu ziet. "Aanmaakdatum" blijft
  beschikbaar.
- Bij "Eigen volgorde" toont de lijst de boom: per plek de inhoud in volgorde,
  met kaarten en subblokken door elkaar.
- Slepen naar een plek werkt alleen bij "Eigen volgorde", oplopend. Bij een
  andere sortering werkt de greep zoals nu: in een blok loslaten, zonder
  invoeglijn.
- Met een zoekfilter of "alleen kern" kom je direct na het zichtbare item
  erboven terecht.

### 6.3 Sleepgreep en visueel
- **Greep:** een `drag_indicator` (⋮⋮) links in elke kaart en elke blokkop,
  alleen met schrijfrecht. Met een vinger sleep je **direct** (de greep is
  geen scrollvlak). De selectiebaan is weer alleen voor selecteren. Met de
  muis verschijnt de greep bij hover. Raakvlak ≥ 40×40.
- **Tijdens het slepen:**
  - De bron wordt gedimd (0.35).
  - De feedback is een compacte kaart. Bij meerdere kaarten is het een stapel
    met een telbadge. Een blok toont naam, kleur en "12 kaarten · 2 blokken".
  - De invoeglijn heeft de kleur van de doelplek en springt in tot die
    diepte. Er komt geen opengaand gat.
  - Op een kaart betekent de bovenste helft ervoor en de onderste helft erna.
  - Op een blokkop: de bovenste 25% is ervoor, het midden is **erin**
    (bovenaan de inhoud), en de onderste 25% is erna.
  - Een ingeklapt blok accepteert alleen "erin", achteraan.
  - **Ongeldig** (dieper dan 3 lagen, of een blok in zijn eigen subboom): geen
    lijn, een "niet toegestaan"-cursor, en loslaten doet niets.
  - Een gesleept blok klapt tijdens het slepen in. Langs de rand scrollen
    bestaat al.
- **Selectie:** een aangevinkte kaart neemt de hele selectie mee, in
  lijstvolgorde, en de kaarten komen aaneengesloten op de nieuwe plek.
  Blokken zijn (nog) niet selecteerbaar. Je sleept één blok tegelijk.
- **Loslaten:** eerst de waarschuwing indien nodig, dan `planMove`, dan
  optimistisch toepassen. Daarna komt een snackbar "Ongedaan maken". Na een
  waarschuwing staat die er niet, want vervallen randen komen niet terug.
- **Toegankelijkheid:** in het menu van een kaart of blok komen "Omhoog",
  "Omlaag" en "Verplaatsen naar…", plus `Semantics`-acties.

### 6.4 Geneste blokken en gemengde afhankelijkheden in de UI
- Een subblok is een paneel in het paneel, tussen de kaarten. Het springt in
  met 12 px per laag (maximaal 24 px op telefoonbreedte) en heeft een eigen
  kleurvariant.
- Inklappen werkt per blok. Een ingeklapte ouder verbergt zijn hele inhoud.
- De kop toont "kaarten/gekend" over de hele subboom.
- **De afhankelijkhedenkiezer** (`dependency_dialog.dart`) toont voor een
  kaart **alle broers en zussen**: kaarten en blokken van dezelfde plek, met
  een blokicoon bij blokken. Het blokkendialoog gebruikt dezelfde kiezer
  voor de voorwaarden van een blok. Items die een cyclus zouden maken, zijn
  uitgeschakeld.
- `dependency_tree_sheet.dart` toont gemengde randen.
- "Wacht op …" op een kaart en een blokkop noemt ook de blokken uit de
  ouderketen.
- `deck_overview.dart` toont alleen de wortelblokken, met de totalen van hun
  subboom.

### 6.5 Tests (`frontend/test`)
- `sort_keys_test.dart`, `deck_tree_test.dart` (de volgorde per plek, kaarten
  en blokken door elkaar, de staart in de huidige weergave),
  `plan_move_test.dart` (minimaal aantal schrijfacties).
- `block_gate_test.dart`: een poort via een voorouder, kaart → blok, blok →
  kaart als volgorde, gekend recursief.
- `dependency_loss_test.dart`: alle vier soorten, en randen binnen de
  subboom blijven.
- Een widget-test voor de editor: greep, invoeglijn, ongeldige diepte, een
  subblok tussen kaarten.
- Geen `dart format`. Let op CRLF-bestanden.

---

## 7. Fasering

| fase | inhoud |
|---|---|
| **0** | Herlaadknop in het update-scherm en de banner "nieuwe versie" (web) |
| **A** | Migratie 045, `sort_keys`, `DeckTree`, `planMove`, `POST /decks/:id/move`, "Eigen volgorde", greep, invoeglijn, slepen met meerdere kaarten, de waarschuwing (ook op de bestaande paden). Alleen kaarten herschikken; blokken nog in de wortel |
| **B** | Blokken slepen: herschikken, tussen kaarten zetten, nesten tot 3 lagen, panelen in panelen |
| **C** | Gemengde afhankelijkheden: `card_block_dependencies`, `depends_on_cards`, de kiezer, de poort en volgorde (§2), `min_client_build` omhoog |
| **D** | Eventueel: de eigen volgorde als invoervolgorde van nieuwe kaarten in de sessie, AI met nesting |

Na elke fase: `dev.sh --db remote` voor de lokale testronde, en een
handmatige testlijst (§8).

## 8. Handmatige testlijst (in hoofdlijnen)

- Telefoon (Samsung Internet) en laptop op hetzelfde deck: allebei
  tegelijk iets verplaatsen. Gaat het om verschillende items, dan blijft
  alles bewaard. Gaat het om hetzelfde item, dan wint de laatste.
- Offline herschikken, dan online: de volgorde komt door, ook via WS.
- Een subblok tussen twee kaarten slepen: op beide apparaten staat het daar.
- Een kaart met afhankelijkheden (naar een kaart en naar een blok) naar een
  ander blok slepen: de waarschuwing noemt beide. Bij annuleren blijft alles
  staan, en bij bevestigen zijn ze overal weg.
- Een blok met interne randen naar een ander blok slepen: de interne randen
  blijven, de randen naar de oude broers en zussen vervallen.
- Kaart → blok: de kaart komt pas in de training als dat blok gekend is.
  Blok → kaart: de inhoud komt na die kaart.
- Een gemengde cyclus in de kiezer is niet te maken.
- Blok naar laag 4 slepen gaat niet. Een blok in zijn eigen kind ook niet.
- Een fris deck na de migratie: de volgorde is onveranderd en alle sleutels
  zijn NULL.
- Na het ophogen van `min_client_build`: een oude geïnstalleerde webapp toont
  het update-scherm, en één tik op "Opnieuw laden" zet hem op de nieuwe build.

## 9. Besluiten (2026-11-30)

1. Elke afhankelijkheid is een poort (§2).
2. De wortel is ook een plek: losse kaarten mogen afhankelijkheden hebben.
3. Eén blok tegelijk slepen; blokken zijn niet selecteerbaar.
4. Naar achteren slepen mag eenmalig de hele plek een sleutel geven.
5. Eerst de eigen volgorde alleen in de editor; de sessievolgorde volgt in fase D.

## 10. Bouwstand (2026-11-30)

Gebouwd: migratie 045, `POST /decks/:id/arrange`, de nestregels en de
gemengde afhankelijkheden in de backend (`utils/deckBlocks.js`: `parseBlocks`,
`pruneDeck`, `deckGraphHasCycle`); in de client `utils/sort_keys.dart`,
`models/deck_tree.dart`, `models/deck_arranger.dart` (`DeckArranger`,
`pruneTree`), de algemene poort (`BlockGate` in `session_cards.dart`), de
write-queue-op `arrange_deck`, en in de editor de grepen, de invoeglijn, slepen
met meerdere kaarten, blokken slepen en nesten, panelen in panelen en de
waarschuwing (`deck_editor_order.dart`). Daarnaast fase 0: herladen in het
update-scherm en de banner "nieuwe versie" (`services/app_update_service.dart`).

Anders dan hierboven:
- **Zones op een blokkop:** de bovenste 15% is "ervoor", de rest "erin". "Na
  een blok" is de onderste 20% van de laatste kaart in dat blok.
- **Naar achteren slepen** kost minder dan gedacht: de kaart zelf blijft
  zonder sleutel, alleen de kaarten ervoor krijgen er een.
- **Geen jitter:** bij een gelijke sleutel beslist de vaste volgorde (kaart
  vóór blok, dan datum of plek in de lijst, dan id).
- **Nog niet gebouwd:** "Omhoog/Omlaag/Verplaatsen naar…" in de menu's en
  `Semantics`-acties (§6.3), "Verplaatsen naar…" in het blokkendialoog
  (nesten gaat via slepen), een sleutel bij aanmaken of splitsen (nieuwe
  kaarten komen in de staart), en fase D (de eigen volgorde in de sessie).
- Slepen naar een plek werkt alleen bij "Eigen volgorde" oplopend, zonder
  zoeken of het kernfilter. Anders zet de greep kaarten alleen in een blok,
  zoals vroeger.
- **Release:** frontend `0.2.5+9`. Eerst migratie 045 op productie (additief:
  de huidige productiebackend negeert het), dan backend en web deployen, dan
  `min_client_build` op 9.
