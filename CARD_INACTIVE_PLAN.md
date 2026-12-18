# Kaarten uitzetten ("doet niet mee")

Stand: 2026-12-14. Besluiten van Niels op 14-12.

## Doel

Iemand die een deck heeft, eigen of geleend (bijvoorbeeld een globaal vogeldeck), wil een deel ervan niet
oefenen. Per gebruiker kan hij losse kaarten uitzetten. Zo'n kaart doet dan gewoon niet mee, en voor anderen
verandert het deck niet.

## Besluiten

1. **Alleen per kaart, per gebruiker.** De vlag is `user_card_progress.inactive`. `is_core` blijft bestaan:
   één veld `card_status` is afgewezen, omdat uitzetten dan de kernmarkering wist.
2. **Per blok is het een bulkactie.** Je zet alle kaarten van een blok in één keer aan of uit. Een blokvlag
   wordt niet opgeslagen. De stand van de blokschakelaar (aan, uit of gemengd) volgt uit de kaarten.
3. **Een nieuwe kaart in een blok dat helemaal uit staat, staat ook uit.** Dat geldt voor een kaart die erbij
   komt (insert) of erheen verhuist (`block_id` verandert), per gebruiker met toegang. Voorwaarde: het blok
   heeft minstens één andere levende kaart, en bij die gebruiker staan alle andere kaarten uit. Kaarten zonder
   blok ("los") vormen samen één groep. Een nieuw of leeg blok doet gewoon mee.
4. **Examens:** een uitgezette kaart telt in geen enkel examen mee, ook niet in een examen van iemand anders.
5. **Losstaand van voorkennis (060).**

## Betekenis

Een kaart die uit staat:
- komt nooit in een sessie, ook niet als hij aan de beurt is;
- telt niet mee in de tellingen (totaal, nieuw, due), de gemiddelden, de inzichtscore, de kernstatistieken,
  `deck_stats` en de dagsnapshot;
- telt niet mee als kern, ook als `is_core` aan staat (uit wint; de vlag blijft wel bewaard);
- laat geen media voorladen (`wantedMedia`);
- **houdt zijn voortgang.** Zet je hem weer aan, dan gaat hij verder waar hij was.

**Blokpoort:** een blok telt als gekend als al zijn kaarten die meedoen gekend zijn. Een blok waarin niets
meedoet is dus gekend, en de blokken die erop wachten gaan open.

## Server (migratie 062)

- `user_card_progress.inactive boolean NOT NULL DEFAULT false`, plus een partiële index op `(card_id) WHERE inactive`.
- Statement-triggers op `cards` (AFTER INSERT en AFTER UPDATE, met transitietabellen) voeren regel 3 uit.
  De rij die ontstaat heeft scores 0, lege repetitions en geen due_date. Bestaat er al een rij, dan wordt
  alleen `inactive = true` gezet. Omdat de regel in de database zit, werkt hij voor elke route die kaarten
  maakt (cards, bulk, AI, topo, `publish.mjs`).
- `POST /review/progress/inactive` `{ card_ids: [...], inactive }` (maximaal 2000 kaarten): één upsert in
  één transactie, alleen voor kaarten waar je leestoegang toe hebt. Daarna één WebSocket-bericht
  `inactive_set` met de rijen.
- Overal waar de server telt geldt `NOT inactive`: `/review/decks/summary`, de tallies in `/sync/changes`,
  `/review/core*`, `/review/due`, `/review/new`, en de examen-expire in `exams.js`.
- De rijvormen (`/review/deck/:id`, `/progress/:id`, `/core`, sync `progress` = `ucp.*`) dragen `inactive`
  mee.
- Bij splitsen met behoud van scores gaat `inactive` mee, en een rij die de trigger al heeft gemaakt wordt
  overschreven (`ON CONFLICT`).

## App

- `FlashCard.inactive` (HiveField 22). Wordt gezet uit `inactive` in een serverrij en bij `applyProgress`.
- `CardRepository.setInactive(ids, bool)`: lokaal in Hive, één wachtrij-opdracht `set_inactive`, één keer
  stats en counts opnieuw. Bij `card_created` via WebSocket en bij het verhuizen van een kaart past de app
  regel 3 zelf ook toe. Het resultaat is gelijk aan dat van de server; de server blijft de waarheid.
- Filteren in `session_cards.dart` (sessies en blokpoort), `deck_counts_local`, `stats_local`, inzicht,
  examens en `wantedMedia`.
- Deck-editor: een vinkje met drie standen op elke blokkop (alles doet mee, niets doet mee, of een
  streepje bij gemengd). Het geldt voor het blok met zijn subblokken; bij gemengd zet een tik alles aan.
  In de selectiebalk staat een knop "Doet (niet) mee", die werkt voor één kaart en voor een selectie.
  Een kaart die uit staat wordt gedimd, met erboven "Doet niet mee" en een knop "Aanzetten". Losse
  kaarten hebben in de editor geen kop, dus die zet je uit via de selectie. Dit werkt ook op een geleend
  deck, want het is je eigen voortgang.

## Stappen

1. [x] Migratie 062 met down-migratie; backend-routes en tests (`test/card-inactive.test.js`).
2. [x] App: model (HiveField 22), opslag, sync, wachtrij (`set_inactive`), filters
   (`effectiveDeckCards`, tellingen, statistieken, examens, media) en de blokregel bij aanmaken,
   verhuizen en `card_created` (`test/card_inactive_test.dart`).
3. [x] App: UI in de deck-editor en strings in alle talen (`test/deck_editor_card_inactive_test.dart`).
4. [ ] Productie: migratie 062 vóór de nieuwe backend draait (`dev.sh` gebruikt de productie-DB).

## Bekend

- Na "voortgang resetten" (`deleted_at`) negeert de server de vlag totdat de kaart weer een antwoord krijgt
  (de upsert zet `deleted_at` terug op NULL, en `inactive` staat er dan nog). De app houdt de vlag lokaal vast.
  Dit gaat net zo als `is_core`.
