# AI-functies, afhankelijkheden en inzicht — plan

Status (2026-11-14): **backend fase A–H en de frontend zijn gebouwd en
getest; migraties 027–032 staan op productie, 033 nog niet.** Backend: migraties 027–030, `src/ai/`,
`src/routes/ai.js|knowledge.js|insight.js`, tests `test/ai-*.test.js`,
`card-dependencies`, `knowledge`, `insight`. Frontend: `dependsOn` op
kaarten met poort en volgorde in sessies, de schermen in
`lib/screens/ai/` (AI-paneel, voorstellen, kennistekst, inzicht,
verbruik), `dependency_dialog.dart`, vertalingen in vijf talen plus de
testtaal, tests `test/ai_screens_test.dart` en
`test/card_dependencies_test.dart`. `BACKEND_API.md` beschrijft de nieuwe
routes. **Gecommit op 2026-11-15 (5119d76), nog niet gedeployed** (deploy.sh /
deploy-web.sh); migratie 037 (combinatieteksten) staat sinds 2026-11-15 op productie. De `anthropic-api`- en
`openai-compatible`-drivers zijn geschreven maar niet tegen een echte
sleutel getest. Afwijkingen van het plan: drivers staan in
`src/ai/drivers/`, extra voorstel-soort `knowledge`, dagcap in USD
schaduwkosten, inzichtscore met genormaliseerde gewichten. Bouwt voort op
PRO_FEATURES_PLAN.md (entitlements, `aiProvider`, gebruiksmeting),
EDIT_RIGHTS_PLAN.md (`canEditDeckSql`) en frontend/ARCHITECTURE.md
(lagen, Hive-first, sync).

## Aanpassing (Niels, 2026-11-14)

- **Afhankelijkheden alleen binnen het eigen deck.** Een kaart kan van
  meerdere kaarten uit hetzelfde deck afhangen, die weer van andere: per
  kaart een boom. Nooit over decks heen, en twee kaarten kunnen niet (ook
  niet via andere kaarten) van elkaar afhangen. Migratie 031 verwijdert
  bestaande randen tussen decks en weigert ze voortaan met een trigger; de
  route, de AI-job (geen `source_deck_id` meer) en het accepteren
  controleren het ook. De kiezer in de app toont alleen kaarten uit het
  deck, met een tab "Boom".
- **Bij een AI-voorstel zelf kiezen.** "Aanpassen" op een
  afhankelijkheidsvoorstel opent dezelfde kiezer (bestaande set plus het
  voorstel aangevinkt); wat je opslaat wordt de hele set van de kaart.

## Toevoeging (Niels, 2026-11-14): kosten en modelkeuze

- **AI-kosten in de app bar:** een pilletje met de kosten van vandaag
  (UTC, zelfde dag als de dagcap) op elk tabblad en op de AI-schermen;
  tooltip met de laatste 30 dagen, tik opent het verbruiksoverzicht.
  Alleen met een AI-entitlement en AI op de server. Kleurt bij 80% van een
  dagcap, rood bij een bereikte cap. Ververst na een afgeronde job, een
  inzichtsessie en een beoordeeld antwoord.
- **Model kiezen:** per job en per inzichtsessie, uit een vaste lijst
  (`modelChoices` in `src/config/ai.js`, of `AI_MODELS`). "Standaard" =
  het model per doel zoals voorheen. Migratie 032 voegt `model` toe aan
  `ai_jobs` en `insight_sessions`; de sessie bewaart de keuze zodat ook
  het beoordelen met dat model gaat. De app onthoudt de laatste keuze per
  apparaat.

## Toevoeging (Niels, 2026-11-14): kennistekst en betere inzichtvragen

- **Kennistekst inzien en bewerken** kon al (kennisscherm); nu ook
  bereikbaar vanuit het inzichtscherm (knop "Tekst" per deck).
- **Niet voorzeggen:** de prompt voor inzichtvragen verbiedt het antwoord,
  de criteria, kernbegrippen of hints in de vraag, houdt de vraag kort en
  laat het model elke vraag controleren ("kan iemand zonder kennis dit uit
  de vraag halen?").
- **Instructies:** per deck vaste `insight_instructions` (bij de
  kennistekst, bewerkbaar door de bewerker) plus optioneel per sessie.
  Beide gaan als `<instruction>` mee bij het maken én beoordelen; de
  beoordelaar mag een antwoord niet afwaarderen omdat het die volgt
  (bijv. Latijns schrift). Migratie 033.
- **Na een proef met Haiku (2026-11-14):** de app stuurt zijn taal mee;
  vraag, modelantwoord en feedback staan daarin en alleen het bestudeerde
  materiaal volgt de schriftinstructie (eerder schreef Haiku hele vragen
  én de feedback in het Servisch/cyrillisch). Wat de instructie optioneel
  noemt wordt niet gevraagd en is geen criterium (wel "Extra:" in het
  modelantwoord); criteria alleen voor wat de vraag letterlijk vraagt; geen
  vragen over de decks zelf; de beoordelaar negeert criteria die niet
  gevraagd waren en rekent geen schrift/toetsenbord aan.

## Toevoeging (Niels, 2026-11-15): meerkeuzevragen om te oefenen

- **Play-knop → "Meerkeuzevragen van AI"** in het startpaneel van een
  training (met `ai_insight`; anders het PRO-pilletje en de upsell). De AI
  maakt de vragen uit de kennistekst van de decks van de play-knop.
- **Puur oefenen:** er wordt niets bewaard en geen score verandert
  (vooralsnog). `POST /insight/quiz` is daarom stateless, zonder migratie;
  doel `quiz_generate` (Haiku), onder de dagcap van `ai_insight`.
- **Alles als chatbericht:** hetzelfde gesprek als de review- en de
  inzichtsessie, maar zonder paneel onderaan. De keuzes (aantal vragen, de
  antwoordopties A–D, nog een ronde) staan als aantikbare antwoorden in het
  gesprek; toetsen 1–4/A–D en Enter werken ook. Scherm:
  `lib/screens/ai/quiz_screen.dart`, route `/decks/quiz`.
- **Soorten (Niels, 2026-11-17):** naast één goed antwoord ook vragen met
  meer goede antwoorden (alles aanvinken, dan "Controleren") en verbinden
  (rechterkaartjes naar het vak naast hun linkerpartner slepen, of tikken).
  De client vraagt ze aan met `kinds`; zonder blijft het één goed antwoord.
- Decks zonder kennistekst doen niet mee (melding in het gesprek); heeft geen
  enkel deck er een, dan legt het gesprek dat uit en kan de bewerker de tekst
  vanaf daar openen.

## Requirements (Niels, 2026-11-11)

1. Vragen kunnen afhankelijk zijn van meerdere andere vragen (zinnen
   hangen af van de losse woorden en hun vervoegingen).
2. Met AI vragenlijsten maken en aanpassen. Eerst alleen lokaal, via het
   Claude-abonnement; later als website met de Claude-API of andere
   modellen. Lokaal bijhouden wat het via de API gekost zou hebben.
3. Een prompt geven voor één vraag of voor een gefilterde lijst vragen
   ("check op grammatica", "voeg bij alle antwoorden grammaticale uitleg
   toe").
4. Vragen met AI splitsen of samenvoegen; scores kunnen meegaan naar de
   gesplitste vragen.
5. AI levert **voorstellen** per vraag; accepteren met of zonder behoud
   van scores.
6. Per vragenlijst een voor AI begrijpelijke **kennistekst**: alles wat
   een gebruiker na afloop moet weten.
7. Vragenlijsten willekeurig combineren en daar inzichtvragen over
   krijgen; uiteindelijk een aparte **inzichtscore**.

## Vastgelegde besluiten (Niels, 2026-11-11)

- **Afhankelijkheid = poort + volgorde.** Een afhankelijke vraag komt pas
  in een sessie als zijn voorwaarden een minimumniveau hebben; binnen een
  sessie komen voorwaarden eerst. Een fout op de zin raakt het log van de
  woorden niet.
- **Scores behouden geldt voor iedereen.** De bewerker kiest; de server
  past het toe op de voortgang van álle gebruikers van het deck.
- **Inzichtvragen: live gegenereerd, AI beoordeelt** het vrije antwoord.
  Online-only, kost AI-calls per sessie.
- **Kennistekst is AI-afgeleid en bewerkbaar.** Wijzigen de vragen, dan
  is de tekst "verouderd" en kan hij bijgewerkt worden.

## Kernbeslissingen (voorstel)

1. **AI doet nooit zelf een mutatie.** Elke AI-uitkomst is een rij in
   `ai_proposals`; pas `accept` voert de wijziging uit, in één
   transactie, via dezelfde kaart- en voortgangspaden als handwerk. De
   bestaande sync (delta + WS-events) ziet dus gewone kaartwijzigingen en
   hoeft AI niet te kennen.
2. **Alles AI is online-only en loopt niet via de write-queue** — zelfde
   uitzondering als shares en examens ("actie heeft een serverantwoord
   nodig"). Alleen de afhankelijkheden zelf worden gesynct, want die zijn
   offline nodig bij het kiezen van sessiekaarten.
3. **Eén provider-laag, drie drivers.** `src/utils/aiProvider.js` met één
   functie `complete({ purpose, system, input, schema })` →
   `{ json, usage, model }`. Driver via `AI_PROVIDER`:
   - `claude-cli` — start `claude -p --output-format json` (headless,
     geen tools) onder de OS-gebruiker die de backend draait; gebruikt
     diens abonnement. **Weigert te starten bij `NODE_ENV=production`**:
     het abonnement is voor eigen gebruik, niet om andere gebruikers te
     bedienen.
   - `anthropic-api` — voor de deploy.
   - later andere modellen; raakt alleen dit bestand.
   Model per `purpose` in `src/config/ai.js` (goedkoop model voor
   bulkbewerkingen, sterker voor inzicht en kennistekst).
4. **Schaduwkosten uit tokens, niet uit de driver.** Elke call schrijft
   een rij in `ai_usage` met tokens per soort (input, output,
   cache-read, cache-write). `shadow_cost_usd` = tokens × prijstabel in
   `src/config/aiPricing.js` (prijzen overnemen van de actuele prijslijst
   bij het bouwen, met datum erbij). De `total_cost_usd` die de CLI zelf
   meldt gaat als controlekolom mee. `billed = false` bij `claude-cli`.
   Dezelfde tabel is straks de dagcap uit PRO_FEATURES_PLAN
   ("Gebruiksmeting") — er komt geen aparte `feature_usage`.
5. **Kaart- en kennisinhoud is data, nooit instructie.** In elke prompt
   apart afgebakend; uitvoer altijd via een JSON-schema, en de server
   valideert dat elk `source_card_id` in het voorstel ook in de aanvraag
   zat.
6. **Poort alleen voor nieuwe kaarten.** Een vraag die je al geleerd hebt
   wordt niet opnieuw geblokkeerd als een woord later wegzakt; dan geldt
   alleen de volgorde. (Aanname — zie Open punten.)
7. **Entitlements:** `ai_authoring` (punt 2–6) en `ai_insight` (punt 7),
   in `products.js`. Afhankelijkheden met de hand leggen is gratis.

## Datamodel (migraties 027–030)

```
027  card_dependencies
       card_id uuid, depends_on_card_id uuid, created_at
       PK (card_id, depends_on_card_id), CHECK card_id <> depends_on_card_id
028  ai_usage
       id, user_id, job_id?, purpose, provider, model,
       input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
       shadow_cost_usd numeric, reported_cost_usd numeric?, billed bool,
       created_at
     ai_jobs
       id, user_id, deck_id, kind, prompt, card_ids uuid[],
       status (queued|running|done|failed), error, created_at, finished_at
     ai_proposals
       id, job_id, deck_id, kind (update|create|delete|split|merge|dependency),
       source_card_ids uuid[], source_versions timestamptz[],
       payload jsonb, status (pending|accepted|rejected|stale),
       keep_scores bool?, decided_by, decided_at
029  deck_knowledge
       deck_id PK, content text, based_on_cards_at timestamptz,
       edited_by_user bool, updated_at
030  insight_sessions   id, user_id, deck_ids uuid[], created_at
     insight_questions  id, session_id, deck_ids uuid[], question, rubric,
                        answer, score smallint (0–100), feedback, answered_at
```

Elke migratie met `_down`, zoals de rest.

## 1 — Afhankelijkheden

- **Opslag:** `card_dependencies`. Alleen binnen één deck (sinds
  2026-11-14, migratie 031 met trigger). De server weigert een cyclus bij
  het invoegen (recursieve CTE) en een voorwaarde uit een ander deck.
- **Rechten:** leggen/verwijderen = `canEditDeckSql` op het deck van de
  afhankelijke kaart.
- **Sync:** `depends_on: [card_id…]` op de kaartrij in `/sync/changes`,
  `GET /cards` en het kaart-event; een wijziging tikt `cards.updated_at`
  van de afhankelijke kaart. Frontend: `FlashCard.dependsOn`
  (HiveField 13, default leeg).
- **Routes:** `PUT /cards/:id/dependencies { depends_on: [...] }`
  (vervangt de set; via de write-queue, zoals andere kaartmutaties).
- **Alleen volgorde, alleen binnen een blok (besluit Niels 2026-11-18).**
  Kaartafhankelijkheden houden een kaart niet meer uit een sessie; dat doet
  het blok (§1b). Een afhankelijkheid ligt altijd binnen één blok; een losse
  kaart (geen blok) heeft er geen. De route weigert het anders
  (`dependency_other_block`, `dependency_no_block`), de trigger (039) ook,
  en een kaart die van blok wisselt of los komt verliest zijn randen.
  Migratie 039 heeft alle bestaande afhankelijkheden (van vóór de blokken)
  verwijderd. De oude poort per kaart is weg.
- **Volgorde:** de trainingsmodus sorteert topologisch binnen de batch;
  bij gelijke rang blijft de huidige volgorde.
- **Tallies:** ongewijzigd. Wachtende kaarten tellen mee als "nieuw".
- **Bij verwijderen van een kaart** verdwijnen zijn randen mee.
- **UI:** in de deck-editor per kaart "hangt af van" (zoeken over eigen
  decks), en bulk op een selectie.
- **AI:** job-soort `dependencies` stelt randen voor tussen een
  selectie en een bron-deck (voorstel-soort `dependency`).

## 1b — Blokken (besluit Niels 2026-11-18)

Een deck wordt opgedeeld in **blokken** die je als geheel leert voordat je
verder gaat: geologische tijd eerst de eonen, als laatste de etages. Een blok
kan van meerdere blokken uit hetzelfde deck afhangen (graaf zonder cycli),
zodat je één tak afmaakt (Cenozoïcum tot op de etages) voordat de rest komt.

- **Opslag (migratie 038):** `decks.blocks` jsonb
  `[{id, name, depends_on: [blockId…]}]` in weergavevolgorde — altijd als
  geheel vervangen, reist mee op de deckrij in de sync. `cards.block_id`
  (NULL = los), reist mee op de kaartrij. Geen eigen tabel of tombstones.
- **Routes:** `PUT /decks/:id/blocks` (vervangt de lijst; schrijfrecht op
  de kaarten volstaat, dus ook editors; kaarten in een verdwenen blok worden
  los) en `POST /cards/set-block {card_ids, block_id|null}`. Beide via de
  write-queue (`set_deck_blocks`, `set_card_block`).
- **Gekend:** elke kaart van het blok geoefend én `recentScore ≥ 30`
  (`kBlockKnownMinScore`). Een leeg blok is gekend. Telt over de kaarten
  die meetellen (deckstatus: core-only telt alleen kern).
- **Poort (client, `BlockGate` in `session_cards.dart`):** een NIEUWE kaart
  komt pas in een sessie als elk blok waar zijn blok (direct) van afhangt
  gekend is. Een geoefende kaart wordt nooit tegengehouden. Onbekend blok of
  verdwenen voorwaarde = geen poort.
- **In de sessie (training, `TrainingMode`):** de wachtende kaarten gaan mee
  de sessie in. Zodra hun blokken gekend raken (de poort leest de scores van
  deze sessie), komen ze vanzelf in de volgende batch: **automatisch
  doorgaan**. Nieuwe kaarten staan per blok bij elkaar, lagere blokken
  eerst, en een batch nieuwe kaarten mengt geen blokken.
- **Forceren:** is alles op en wachten er nog kaarten, dan vraagt de app
  "toch doorgaan?". Bij ja wordt één blok voor deze sessie als gekend
  behandeld: van de blokken die een wachtende kaart tegenhouden en zelf open
  zijn, het **hoogste niveau** (langste keten voorwaarden), daarbinnen de
  **beste gemiddelde score**; een kandidaat die niets vrijmaakt wordt
  overgeslagen. De kaarten die vrijkomen worden geoefend, daarna volgt de
  vraag opnieuw. Niet na de foutengrens (dan is het pauze). Wordt niet
  opgeslagen: de volgende sessie zijn die kaarten geoefend en dus vrij.
- **UI:** de deckeditor groepeert de kaarten per blok, in de volgorde van
  het deck: een gekleurde kop per blok (naam, kaarten/gekend, "wacht op …",
  voorwaarden, + om er een kaart in te zetten), elke kaart met een streep in
  de blokkleur, losse kaarten als laatste groep. Boven de lege kaart staat
  in welk blok de nieuwe kaart komt (`POST /cards` met `block_id`). Menu
  "Blokken" voor beheer (toevoegen, hernoemen, volgorde, voorwaarden,
  verwijderen); in de selectiebalk "Naar blok". De kiezer voor
  kaartafhankelijkheden toont alleen kaarten uit hetzelfde blok.
- **Tellers:** wachtende kaarten tellen gewoon als nieuw (dashboard,
  startpaneel); de poort verandert geen tallies.
- **AI (migratie 039):** job-soort `blocks` stelt over de gekozen kaarten één
  complete indeling voor (voorstel `blocks`): blokken met naam, voorwaarden
  en kaarten; een bestaand blok dat het model aanhoudt behoudt zijn id, een
  rand die een cirkel zou sluiten valt weg. Accepteren zet de voorgestelde
  blokken vooraan in `decks.blocks` (bestaande die niet genoemd zijn
  blijven erachter) en verhuist de kaarten; aanpassen = hernoemen of blokken
  weglaten. Splitsen/samenvoegen erven het blok van de (eerste) bron;
  voorgestelde kaartafhankelijkheden buiten het eigen blok vallen weg.

## 2 — AI-fundament

- `aiProvider.js` + drivers, `config/ai.js`, `config/aiPricing.js`,
  `ai_usage`, entitlements.
- `GET /ai/usage?since=` → totalen per dag, per `purpose` en per model:
  tokens, schaduwkosten, werkelijk betaald. Scherm in de app onder
  instellingen ("AI-verbruik").
- Dagcap per entitlement (in `products.js`) → `429` met eigen `code`.
  Lokaal ruim, maar het pad bestaat dan al.
- Let op bij lokaal draaien: de `claude`-CLI moet geïnstalleerd en
  ingelogd zijn voor de gebruiker die de backend start.

## 3 — Prompts, jobs en voorstellen (punt 2, 3, 5)

```
POST /ai/jobs { deck_id, kind, prompt, card_ids? }      → 202 { job }
     kind: edit | generate | split | merge | dependencies | knowledge
GET  /ai/jobs/:id                                       → status + tellers
GET  /ai/jobs/:id/proposals
POST /ai/proposals/:id/accept { keep_scores, payload? } → toegepaste kaarten
POST /ai/proposals/:id/reject
POST /ai/jobs/:id/accept-all { keep_scores }            (en reject-all)
WS   ai_job_updated
```

- **Gefilterde lijst = `card_ids`.** Het filter (zoektekst, selectie,
  kern, score) bestaat al client-side in de deck-editor; de server krijgt
  de uitkomst. Eén vraag is een lijst van één. Maximum per job (bijv.
  500), verwerkt in brokken van ~30 kaarten per call.
- **Context per call:** decktitel, de kennistekst als die er is, en de
  kaarten van het brok. Zo weet "check op grammatica" om welke taal het
  gaat.
- **Job draait in het proces** (geen aparte worker in v1); status in de
  tabel, voortgang via WS. Bij een herstart worden `running`-jobs
  `failed`.
- **`generate`** maakt `create`-voorstellen uit een beschrijving of
  geplakte tekst. De bestaande klembord-dialoog (`ai_prompt_dialog.dart`)
  blijft als gratis route voor wie geen `ai_authoring` heeft.
- **Verouderd:** `source_versions` bewaart `cards.updated_at` van elke
  bronkaart. Is een bronkaart sindsdien gewijzigd of verwijderd, dan
  wordt het voorstel bij `accept` `stale` (409) in plaats van toegepast.
- **Voorstel aanpassen vóór accepteren:** `accept` neemt optioneel een
  bijgewerkte `payload` mee (je corrigeert de AI-tekst en accepteert).
- **Geen wijziging nodig = geen voorstel.** De job meldt alleen hoeveel
  kaarten ongemoeid bleven.
- **Review-scherm (frontend):** lijst voorstellen per job, oud naast
  nieuw met verschil gemarkeerd, per stuk: accepteren met scores /
  zonder scores / afwijzen; bovenaan hetzelfde voor alles tegelijk.
- **Opgeslagen prompts:** recent gebruikte prompts lokaal in `meta`;
  geen servertabel in v1.

## 4 — Scores bij accepteren (punt 4, 5)

"Scores" = de rij in `user_card_progress` (log, drie scores, `due_date`,
`is_core`, `longest_in_streak_hours`) van **elke** gebruiker met
voortgang op de bronkaart.

| Voorstel | Met behoud | Zonder behoud |
|---|---|---|
| `update` (tekst wijzigt) | voortgang blijft staan (huidig gedrag van bewerken) | voortgang van iedereen gewist — het pad van `DELETE /review/progress/:card_id/all` |
| `split` 1 → N | ieders rij gekopieerd naar elk van de N nieuwe kaarten; bronkaart krijgt een tombstone | N nieuwe kaarten zonder voortgang |
| `merge` N → 1 | per gebruiker de **zwakste** bron (laagste `stable_score`, bij gelijk de vroegste `due_date`), alleen als die gebruiker op álle bronnen voortgang heeft; anders nieuw | nieuwe kaart zonder voortgang |

- Zwakste bron bij samenvoegen: je kent het geheel pas als je elk deel
  kende. Logs samenvoegen kan niet, de streak-afleiding zou onzin geven.
- **Kern-vlag** gaat mee met de kopie; bij merge: kern als één bron kern
  was.
- **Afhankelijkheden:** bij split erven alle delen de inkomende en
  uitgaande randen van de bron; bij merge de vereniging (zonder
  zelfverwijzing).
- **Examens:** een gekopieerde `due_date` blijft zoals hij is; het
  examenregime leidt zijn modus af uit het log.
- **Statistiek:** split/merge telt als kaartmutatie in `deck_stats`
  (migratie 025), net als handmatig toevoegen en verwijderen.
- **Sync:** de nieuwe kaarten en voortgangsrijen komen via de gewone
  delta. Een apparaat met een nog niet verzonden beoordeling op de
  bronkaart krijgt bij de flush een 404 en gooit die entry weg (bestaand
  gedrag bij verwijderde kaarten) — die ene beoordeling gaat verloren.
- **Per deel kiezen** (alleen deel 1 en 3 krijgen de score) kan later via
  `payload.cards[i].copy_progress`; v1 is alles-of-niets per voorstel.

## 5 — Kennistekst (punt 6)

- **Vorm:** markdown met vaste koppen, zodat een model er betrouwbaar uit
  leest: *Afbakening*, *Begrippen en feiten*, *Regels*, *Uitzonderingen*,
  *Voorbeelden*, *Veelgemaakte fouten*. Volledig, niet samenvattend: elke
  kaart moet uit de tekst te beantwoorden zijn.
- **Maken:** job-soort `knowledge`. Grote decks in twee stappen: per brok
  een deeltekst, daarna samenvoegen en ontdubbelen. Bestaat er al een
  tekst met `edited_by_user`, dan is de uitkomst een voorstel (oud/nieuw)
  en overschrijft niets.
- **Verouderd** is berekend: `max(cards.updated_at) > based_on_cards_at`.
  Bijwerken stuurt de oude tekst plus alleen de gewijzigde kaarten mee.
- **Routes:** `GET /decks/:id/knowledge` (lezen: `canReadDeckSql`),
  `PUT` (bewerken: `canEditDeckSql`). Niet in de sync; opgehaald wanneer
  het scherm opent.
- **Gebruik:** context bij elke bewerk-job (§3) en de bron voor
  inzichtvragen (§6). Ook leesbaar voor de gebruiker als samenvatting.

## 6 — Inzicht (punt 7)

```
POST /insight/sessions { deck_ids, count }     → { session, questions[] }
POST /insight/questions/:id/answer { answer }  → { score, feedback }
GET  /insight/scores                           → per deck + totaal
```

- **Voorwaarde:** elk gekozen deck heeft een kennistekst; ontbreekt hij,
  dan biedt de app aan hem eerst te maken. Een verouderde tekst geeft een
  waarschuwing, geen blokkade.
- **Genereren:** de kennisteksten van de gekozen decks + de laatste ~30
  eerder gestelde vragen voor deze combinatie ("niet herhalen"). Opdracht:
  vragen die toepassen, vergelijken of verbinden — bij meer dan één deck
  bij voorkeur over de grens heen. Elke vraag krijgt een `rubric`
  (modelantwoord + wat goed moet zijn) en de decks waar hij op leunt. De
  rubric blijft op de server tot het antwoord binnen is.
- **Beoordelen:** vraag + rubric + antwoord → `score` 0–100 en feedback
  (wat klopte, wat ontbrak, het modelantwoord). Bewust een andere schaal
  dan de 1–10 van de SRS, zodat de twee niet verward worden.
- **Inzichtscore** staat los van remote/stable/recent en raakt de SRS
  niet. Per deck: exponentieel gewogen gemiddelde over de vragen die op
  dat deck leunen (recent weegt zwaarder), met een minimum aantal vragen
  voordat er een getal verschijnt. De score van een combinatie is het
  gemiddelde van zijn decks. De formule komt in de laatste fase;
  `insight_questions` bewaart alles wat nodig is om hem achteraf te
  herrekenen.
- **Scherm:** eigen sessiescherm in chatvorm (hergebruik van
  `chat_bubble`), starten vanuit een deckselectie op het dashboard of
  vanuit een examen.

## Frontend-inpassing

- Nieuw domein `ai`: `data/remote/ai_remote.dart`, `AiRepository`,
  `AiProvider` (jobs en voorstellen, luistert op `ai_job_updated`).
  Nieuw domein `insight` op dezelfde manier. Geen Hive-box: jobs,
  voorstellen en inzichtsessies leven op de server.
- `FlashCard.dependsOn` + poort/volgorde in `session_cards.dart` en de
  trainingsmodus — het enige deel dat offline moet werken.
- Schermen: prompt-dialoog (deck-editor, op selectie of één kaart),
  voorstellen-review, kennistekst, inzichtsessie, AI-verbruik.
- Poort naar de pro-functie: het bestaande 403-contract
  (`entitlement_required`).
- Strings in alle vijf talen + `xx`.

## Volgorde van bouwen

Elke fase is los te gebruiken en te testen (`backend/test/*.test.js` met
een nep-driver `AI_PROVIDER=fake`, plus Flutter-tests).

| Fase | Inhoud | Hangt af van |
|---|---|---|
| A | Afhankelijkheden: migratie 027, route, sync-veld, poort + volgorde, editor-UI | — |
| B | AI-fundament: provider + `claude-cli`-driver, `ai_usage`, schaduwkosten, verbruiksscherm | — |
| C | Jobs en voorstellen: `edit` en `generate`, review-scherm, accepteren met/zonder scores (`update`/`create`/`delete`) | B |
| D | Splitsen en samenvoegen met scorekopie | C |
| E | Kennistekst | C |
| F | AI stelt afhankelijkheden voor | A, C |
| G | Inzichtsessies, daarna de inzichtscore | E |
| H | Deploy: `anthropic-api`-driver, dagcaps, tiers in `products.js`, `min_client_build` | alles |

A en B kunnen naast elkaar.

## Open punten

1. **Poort alleen voor nieuwe kaarten** (kernbeslissing 6) — of moet een
   geleerde zin ook wachten als een woord wegzakt? Voorstel: nee.
2. **Drempel "gekend"** — besloten (Niels, 2026-11-18): per blok, elke
   kaart geoefend en `recent_score ≥ 30` (§1b).
3. **Mag een editor van een gedeeld deck AI-jobs draaien, en op wiens
   verbruik?** Besloten (Niels, 2026-11-15): alleen wie AI in zijn eigen
   abonnement heeft, en op diens verbruik — zo werkt het al (entitlement
   `ai_authoring` van wie de job start). Op de eigen testserver (`claude-cli`)
   heeft iedereen in de tailnet Pro Max.
4. **Kennistekst van een publiek deck:** zichtbaar voor volgers?
   Voorstel: ja, alleen-lezen.
5. **Bewaartermijn** van afgehandelde voorstellen en inzichtantwoorden —
   voorstel: voorstellen 30 dagen (via `purgeTombstones`-achtige job),
   inzichtvragen blijven (ze voeden de score).
