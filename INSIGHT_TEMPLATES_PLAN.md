# Vraagsjablonen voor inzicht, en meerkeuze

Stand 2026-12-11: **plan, nog niets gebouwd.** Uitgewerkt met Niels op 11-12.

Besluiten Niels (11-12):

- **Eerst de sjablonen, dan meerkeuze.** Sjablonen maakt de AI; dat kan alleen iemand met
  bewerkrecht. Daarna is meerkeuze uit die sjablonen voor **iedereen** met leestoegang beschikbaar
  (ook volgers van een publiek of gedeeld deck).
- **Checkbox Sonnet/Haiku** bij het maken van sjablonen, zodat Niels het verschil kan zien.
- **Meerkeuze telt (nog) niet mee** in de score: geen SRS-wijziging, geen inzichtscore. Puur oefenen.

Twee delen, in deze volgorde:

- **Deel 1 — Vraagsjablonen** die de AI maakt tegelijk met de kennistekst/combitext. Daaruit
  komen inzichtvragen zonder AI-call per sessie.
- **Deel 2 — Meerkeuze uit de sjablonen**, voor iedereen die het deck kan lezen.

---

## Hoe het nu werkt (ter vergelijking)

- Inzichtsessie: per sessie één AI-call om vragen te maken (`insight_generate`), per antwoord
  één om na te kijken (`insight_grade`). Bij meerdere decks kiest de server per vraag een regel
  uit "Verbindingen" van de combitext (`connectionPlan` in routes/insight.js).
- Meerkeuze bestaat al als oefening: `POST /insight/quiz` laat de AI meerkeuzevragen uit de
  kennisteksten maken (`QUIZ_GENERATE`); er wordt niets bewaard.
- Niets wordt hergebruikt: elke sessie en elke volger van een publiek deck betaalt zijn eigen calls.
- Een kennistekst kan alleen maken wie het deck mag bewerken. Daarom hebben de vogeldecks (alleen
  lezen voor niels) geen kennistekst en geen inzichtscore.

---

## Deel 1 — Vraagsjablonen

### Gemaakt door de AI, samen met de tekst

- De **kennistekst-job** levert naast `content` ook `templates`. De **combitext-job**
  (`insight_combine`) maakt op dezelfde manier sjablonen over meerdere decks.
- De AI kiest zelf de soort en geeft een **lege lijst** als niets goed past ("liever geen
  sjabloon dan een geforceerd sjabloon"). Dan blijft alles werken zoals nu.
- Regels in de prompt (geen harde servercontrole, besluit Niels):
  - alleen waarden die het deck aanleert;
  - geen combinatie die al letterlijk op een kaart staat (dat is terugroepen, geen inzicht);
  - wat grammaticaal samenhangt in één slot;
  - alle goede varianten erbij;
  - per slot ook de **typische fouten** (voor meerkeuze, zie onder);
  - bij een combitext: "Produceren en herkennen" is bindend voor de richting — een vorm die
    geen deck aanleert, alleen in de richting herkennen.
- Groot deck: de sjablonen lopen mee in de stukken-jobs en worden bij het samenvoegen
  gecombineerd; een update werkt ze bij zoals de tekst (bestaande slots blijven, nieuwe waarden erbij).
- Verouderen via hetzelfde hash-mechanisme als de combitext (`based_on`).

### Soorten

**A. Zinsbouw (talen).** Per taal een eigen patroon (woordvolgorde verschilt), slots met
benoemde delen voor wat samenhangt, en lijsten waar meer vormen goed zijn:

```json
{ "kind": "pattern",
  "source": "Gisteren was ik in de klimhal",
  "nl": "$TIJD $WIE $WAAR",
  "sr": "$TIJD $WIE.aux $WIE.part $WAAR",
  "slots": {
    "TIJD": [{ "nl": "gisteren", "sr": "juče" }, { "nl": "vorige week", "sr": "prošle nedelje" }],
    "WIE":  [{ "nl": "was ik",  "sr": { "aux": "sam", "part": ["bio", "bila"] } },
             { "nl": "was jij", "sr": { "aux": "si",  "part": ["bio", "bila"] } }],
    "WAAR": [{ "nl": "in de klimhal", "sr": "u teretani", "wrong": ["u teretana"] }]
  } }
```

**B. Feitentabel (geschiedenis, jaartallen).** Rijen met gebeurtenis, jaar/periode en
eigenschappen; vragen als "wat gebeurde eerder", "in welk jaar", "welke hoort niet in deze periode".

**C. Eigenschappen.** Items met dezelfde soort kenmerken (vogel → leefgebied, roep; land →
hoofdstad), vragen over vergelijken en onderscheiden.

**D. Vragenbank.** Wat in geen patroon past: losse, vaste inzichtvragen met modelantwoord.

### Opslag en taakverdeling (besluit Niels: zoveel mogelijk in de app)

- **Server:** bewaart de sjablonen als één JSON-blob naast de kennistekst (`deck_knowledge`) en
  naast de combitext (`insight_combinations`). Kijkt er niet in: alleen ingelogd, bewerkrecht,
  maximale grootte. Geeft de AI-opdracht door (sleutels en dagcaps staan op de server).
  Bewaart de scores per vraag (inzichtscore en historie op alle apparaten).
- **App:** kiest sjablonen, vult de slots, mengt sjabloonvragen met vrije AI-vragen, kijkt eerst
  lokaal na (`CardCheck.matches` tegen de goede varianten; volgorde of getal met marge rekent de
  app zelf) en valt alleen bij twijfel terug op de goedkope `answer_check`. Werkt offline.
- **Leren van gebruik:**
  - "Deze zin klopt niet" zet die combinatie uit (twee à drie keer bij hetzelfde sjabloon → het hele sjabloon uit).
  - Een goed antwoord dat lokaal fout telde maar `answer_check` goed vond, komt bij de varianten.
  - De app werkt het blob bij en zet het terug.

---

## Deel 2 — Meerkeuze uit de sjablonen

Beschikbaar voor iedereen met leestoegang zodra het deck (of de combinatie) sjablonen heeft;
alles in de app, ook offline. In de reviewchat/oefening vier knoppen onder de vraag (met foto/geluid
zoals nu); na de keuze meteen goed/fout, zonder AI-controle.

**Telt niet mee** (besluit Niels 11-12): een meerkeuze-antwoord verandert niets aan de SRS of de
inzichtscore. Later eventueel lichter dan een getypt antwoord.


De afleiders zitten al in het sjabloon, en zijn beter dan willekeurige:

- **Zinsbouw:** dezelfde zin met één slot fout ingevuld — de verkeerde persoon ("juče **si** bio"),
  het verkeerde geslacht, of een vorm uit `wrong` ("u teretana"). Precies de fouten die een leerling
  maakt, dus meerkeuze toetst hier echt inzicht.
- **Feitentabel:** jaartallen van andere gebeurtenissen uit dezelfde tabel (dezelfde periode).
- **Eigenschappen:** waarden die bij een ander item uit dezelfde reeks horen.
- **Nooit een goed antwoord als afleider:** alles wat volgens de goede varianten of `CardCheck.matches`
  ook goed is, valt af.
- Vervangt voor decks met sjablonen de AI-call van `POST /insight/quiz`: meerkeuze wordt gratis en offline.
- Decks zonder sjablonen: geen meerkeuze (of de bestaande AI-oefening). Later eventueel afleiders uit
  antwoorden van andere kaarten in hetzelfde blok, zonder AI.
- Vogeldecks: de eigenaar is de systeemgebruiker `goldfish`, dus sjablonen (soort C, "verwar je niet
  met …", en afleiders uit hetzelfde blok) maakt de generator (scripts/decks), niet de app.

### Model: checkbox Sonnet/Haiku (besluit Niels 11-12)

Bij "Kennistekst + sjablonen maken" (en "opnieuw maken") een **checkbox "Met Sonnet"**, zodat Niels
het verschil tussen Sonnet en Haiku kan zien. Voorlopig alleen voor admins (`requireAdmin`,
ADMIN_USERS); voor de rest blijft het Haiku (besluit 20-11). Standaard uit.

- De job krijgt een `model`-keuze mee; de server accepteert Sonnet alleen van een admin en logt het
  model in `ai_usage` zoals nu, zodat de kosten per model te vergelijken zijn.
- Bij de opgeslagen sjablonen staat met welk model ze gemaakt zijn (`made_with`), zichtbaar in de
  app, zodat je twee versies naast elkaar kunt leggen.
- Gewone updates en alle dagelijkse calls blijven Haiku.
- Waarom Sonnet kan lonen: een fout in een slotwaarde herhaalt zich in tientallen zinnen, en het is
  eenmalig per deckversie (volgers delen het). Na de vergelijking beslist Niels of Sonnet de standaard
  voor deze job wordt.

Schatting (Sonnet 5.5 $2/$10, Haiku 5.5 $0,10/$0,50 per miljoen tokens in/uit):

| Call | Haiku | Sonnet |
|---|---|---|
| Kennistekst + sjablonen, deck ~200 kaarten | ~$0,005 | ~$0,09 |
| Groot deck ~1000 kaarten (stukken + samenvoegen) | ~$0,025 | ~$0,45 |
| Combitext + sjablonen, 3 decks | ~$0,005 | ~$0,10 |
| Ter vergelijking: huidige inzichtsessie (maken + 5× nakijken) | ~$0,007 | |

Echte tokenaantallen: `SELECT purpose, model, count(*), round(avg(input_tokens)), round(avg(output_tokens)),
round(avg(shadow_cost_usd),4) FROM ai_usage WHERE created_at > now() - interval '30 days' GROUP BY 1,2;`

### Overige open punten

- Een volger van een publiek deck mag het gedeelde blob niet bewerken: zijn "klopt niet" blijft
  lokaal, tenzij volgers zulke meldingen naar de editor mogen sturen.

---

## Volgorde

1. Deel 1: prompt + opslag van `templates` in de kennistekst-job, met de checkbox Sonnet/Haiku.
   Eerst soort B (feitentabel) en D (vragenbank) — het makkelijkst te beoordelen.
2. Deel 2: meerkeuze uit die sjablonen voor iedereen met leestoegang (telt niet mee).
3. Sessie met sjabloonvragen (inzicht) en lokaal nakijken.
4. Soort A (zinsbouw), typische fouten per slot, en de combitext-sjablonen.
5. "Klopt niet" en het bijleren van varianten.
6. Vogeldecks: sjablonen uit de generator.
