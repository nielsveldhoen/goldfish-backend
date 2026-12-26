# Dagdoel voor examens

> **Status 2026-12-26: gebouwd in de app, nog niet gecommit.** Alles volgt uit de
> logs die de app al synchroniseert; alleen de schatting van het aantal kaarten
> staat op de server (migratie 073).
> Staat los van de planning per kaart (HOURLY_SRS_V5_PLAN.md, "Te laat
> beantwoord, bewijs en examenlaag"): die bepaalt *wanneer* een kaart terugkomt,
> dit plan *hoeveel* je per dag doet.

## Het doel
- **Vandaag = herhalingen die vandaag vervallen + een portie nieuwe kaarten.**
- Herhalingen: ook wat later vandaag pas vervalt. In de simulatie scheelt dat
  veel voor wie 's avonds oefent (examen over 14 dagen: 84% → 90% klaar).
- Gedaan zodra de kaart vandaag beantwoord is, ook fout. De portie staat de hele
  dag vast.
- Een deck in meer examens telt bij het vroegste. Uitgezette kaarten en decks
  tellen niet mee. Groepsexamen: ieder zijn eigen doel.
- Alleen aantallen, geen minuten. Geen eindsprint, geen rustdagen.

## Portie nieuwe kaarten
- Ongeziene kaarten ÷ dagen tot de instroomdatum, naar boven. De instroomdatum
  ligt een derde van de looptijd van het examen vóór het examen, minstens 3 en
  hooguit 14 dagen. 200 kaarten: 60 dagen → 5 per dag, 30 → 10, 14 → 22.
- Kaarten van na die datum (of die toen nog ongezien waren): verdeeld over
  hooguit 3 dagen, uiterlijk de dag vóór het examen. Een paar kaarten kunnen
  dezelfde dag nog. Op de examendag zelf geen nieuwe kaarten.

## Schatting van het aantal kaarten
Wie zijn decks nog aan het maken is, vult bij het examen in op hoeveel kaarten het
ongeveer uitkomt (`exams.expected_cards`, optioneel). Zonder schatting is de portie
gebaseerd op wat er nu is, en dat is te weinig als er later nog veel bij komt.
- Wat er nog gemaakt moet worden telt mee in de portie, alsof het er al ligt. 100 van
  de 300 kaarten, examen over 60 dagen: 7 per dag in plaats van 3.
- Nooit meer nieuwe kaarten dan er werkelijk zijn. Daarom staat er ook bij hoeveel
  kaarten je per dag nog moet maken om op tijd te zijn.
- Meer kaarten dan geschat: dan telt het echte aantal.
- Het overzicht "Hoe sta je ervoor" vraagt of dit het definitieve aantal is. Zo ja,
  dan wordt de schatting 1 (`Exam.noMoreCards`): het echte aantal telt dan altijd,
  ook als er later kaarten of decks af gaan. Zo nee, dan vul je daar de schatting in.
- In de grafiek staan de kaarten die nog komen op 0, en ze tellen mee in het
  percentage klaar. Per deck niet: de schatting geldt voor het hele examen.
- Doet maar een deel mee (kernkaarten), dan geldt dat deel ook voor wat nog komt.

## Op schema
Gisteren gehaald, of de achterstand (gemiste herhalingen plus de groei van de
portie) is hooguit de helft van de eerste portie. De eerste dag altijd.

## De examentraining
- Bevat alleen het dagdoel. Daarna: "meer oefenen?", een portie tegelijk (minstens
  5). Was het doel al gehaald, dan begint de training met zo'n extra portie.
- De pauzevraag na 5 fouten vertelt hoeveel er voor vandaag nog openstaat.
- De gewone training verandert niet, maar telt wel mee.

## De poort geeft mee
- Alleen in de examentraining, en alleen als de open nieuwe kaarten de portie niet
  vullen. Een voorwaarde is dan vervuld na één keer gezien. Precies genoeg kaarten
  komen vrij; de rest van het blok blijft dicht. Na het dagdoel geldt de gewone
  poort weer.
- Getoetst met decks waarvan elk blok op het vorige wacht (1× per dag, dagdoel
  gehaald, vereenvoudigd geheugenmodel):

  | Deck | Examen over | Klaar, gewone poort | Klaar, soepele poort | Zonder blokken |
  |---|---|---|---|---|
  | 20 blokken van 10 | 60 dagen | 97% | 100% | 100% |
  | 20 blokken van 10 | 30 dagen | 59% (80 nooit gezien) | 99% | 99% |
  | 4 blokken van 50 | 30 dagen | 74% (50 nooit gezien) | 99% | 99% |
  | 20 blokken van 10 | 14 dagen | 25% (140 nooit gezien) | 100% | 100% |

  De percentages zelf zijn te rooskleurig (het geheugenmodel is simpel); het gaat
  om het verschil tussen de kolommen.

## Te veel werk
Meer dan 2× je gemiddelde van de laatste 14 dagen: een waarschuwing met twee
manieren om het kleiner te maken: alleen kernkaarten oefenen, of kiezen welke kaarten
niet meedoen. Wie niets doet houdt gewoon dit dagdoel; de planning staat altijd aan. Meerdere examens tellen op; de
waarschuwing staat bij het examen met het meeste werk. Met minder dan 3 oefendagen
is er geen geschiedenis en dus geen waarschuwing.

## Waar in de code (app)
- `services/exam/exam_daily_goal.dart`: doel, portie, op schema.
- `services/exam/exam_goals.dart`: welke decks bij welk examen, en te veel werk.
- `services/session/exam_session_picker.dart`: de kaarten van de training.
- `services/session/session_cards.dart`: `BlockGate.seenSuffices`.
- `review_modes/training_mode.dart`: dagdoel, "meer oefenen".
- `widgets/exam_goal_view.dart`, `screens/exams/exam_goal_block.dart`.

## Later
Een herinnering op Android, niet vóór 07:00.
