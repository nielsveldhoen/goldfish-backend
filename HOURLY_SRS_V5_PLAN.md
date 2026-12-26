# Plan: SRS v5 — FSRS-6 in uren, 7 niveaus

Status: ONTWERP, stap 2 (toetsen) bezig. Besluiten van Niels tot en met 2026-12-05; nog niets gebouwd.
Voorganger: `HOURLY_SRS_V4_PLAN.md` (actief in de app als `RepetitionServiceV4`).

## Aanleiding

Klachten over v4 (Niels, 2026-11-30):

1. Het doel is de vervaldatum waarop je net een **score 2** haalt. Vooral in
   het begin is v4 te streng: één keer goed geeft nog maar ~2 uur.
2. Makkelijke kaarten komen in het begin te vaak terug. Later komen
   waarschijnlijk alle kaarten te weinig terug. Gewenst: een curve. Eerst een
   factor rond 3 (lager bij moeilijke kaarten), op den duur richting 1,1–1,3.
   Geen maximum van een jaar.
3. Een 3 wordt te zwaar gestraft. Bij een 4 of 5 misschien ook: moeizaam
   ophalen is ook consolidatie.
4. De zwaarte van een fout moet meetellen.
5. Liefst één formule op kenmerken uit het log, met zo min mogelijk als-dan.

## Onderzoek (2026-11-30, productiekopie van 2026-11-30 11:35)

Gegevens: 736 kaarten met een genormaliseerd log; ~92% van één gebruiker.
Er zijn geen intervallen boven ~2 maanden.

### Wat de data zegt
- Makkelijke kaarten verdragen in het begin een factor 3–5. Moeilijke kaarten
  niet: bij die factor is maar ~78% een 1 of 2.
- Na een 3 op een rijpe kaart is het volgende antwoord in ~90%+ van de gevallen een 1 of 2.
- Het volgende antwoord na elke score, als dat minstens 12 uur later kwam:

  | Score | Hoe vaak gegeven | Daarna score ≤ 2 | Daarna fout |
  |---|---|---|---|
  | 1 | 2916 | 95% | 2% |
  | 2 | 1986 | 81% | 8% |
  | 3 | 947 | 56% | 12% |
  | 4 | 189 | 45% | 13% |
  | 5 | 140 | 42% | 16% |
  | 6 | 292 | 60% | 18% |
  | 7 | 83 | 49% | 34% |
  | 8 | 540 | 21% | 40% |
  | 9 | 97 | 12% | 52% |
  | 10 | 402 | 16% | 69% |

  4 en 5 gedragen zich bijna gelijk. 7 en 9 worden zelden gegeven.
  De zwaarte van een fout voorspelt veel.

### Modelvergelijking
Methode: 5-voudige kruisvalidatie op kaarten, gemeten in log-loss (lager is
beter). FSRS-6 is gefit met `fsrs-optimizer` 6.5.0.

| Model | Doel: score ≤ 2 | Doel: niet fout |
|---|---|---|
| v5-formule, gefit | **0,419** | 0,328 |
| FSRS-6 in uren, gefit | 0,427 | **0,302** |
| v5-formule, handmatig | 0,505 | 0,345 |
| FSRS-6, standaardparameters | 0,587 | 0,351 |
| v4 (huidig) | 0,554 | 0,360 |
| constant | 0,618 | 0,394 |

- FSRS-6 in **dagen** faalt op herhalingen binnen dezelfde dag (1,256). In
  **uren** werkt het goed.
- De gefitte v5-formule voorspelt goed, maar de parameters zijn uit de hand
  gelopen: als planner plant hij steeds 1 uur. Onbruikbaar.
- FSRS-6 in uren (gefit) is het beste of gelijk. Het is het enige model dat
  een bruikbaar schema geeft, en dat schema heeft vanzelf de gewenste curve.
- Licenties: fsrs-rs en fsrs-optimizer BSD-3; py-fsrs, ts-fsrs en dart `fsrs`
  (2.0.1, FSRS-6) MIT. Commercieel bruikbaar.

### Waarom een eerste g2 bij FSRS 1 uur gaf
De gefitte beginstabiliteit voor Good was 0,051 dag (~1,2 u). Oorzaken:
- weinig data: 53 kaarten begonnen met een 2; 73% van de kaarten begint met een fout;
- toevallige fouten in kleine groepen (6–23 u: 20 kaarten, 70% niet-fout);
- de eerste herhalingen zijn door v4 gepland, met korte intervallen en
  herhalingen binnen de sessie;
- de beginwaarden voor Hard en Good kwamen precies gelijk uit. De optimizer
  liep dus tegen zijn eigen regel aan dat Hard nooit langer duurt dan Good.

Dit was de aanleiding voor B3. De toets van 2026-12-05 liet zien dat een kort
eerste interval wel klopt met de data; B3 is nu een ondergrens in de planner.

## Besluiten (Niels)

**B1. FSRS-6 in uren als rekenkern** (2026-11-30/12-04), met eigen
toevoegingen (zie §Model) en de examenlaag van v4 eromheen.

**B2. Zeven niveaus in plaats van tien** (2026-12-04). De statistiek blijft
1–5 goed, 6–10 fout.

| Knop | Betekenis | Letter in het log | FSRS-cijfer |
|---|---|---|---|
| goed 1 | zonder moeite | A | Easy (4) |
| goed 2 | even nadenken | B | Good (3) |
| goed 3 | moeizaam | C | Hard (2) |
| goed 4 | heel moeizaam | D | Hard (2) + eigen factor |
| fout licht | bijna goed | F | Again (1) + zwaarte |
| fout middel | | H | Again (1) + zwaarte |
| fout zwaar | geen idee | J | Again (1) + zwaarte |

Er is geen logmigratie. De oude letters worden zo gelezen: E = D, G = F, I = J.

**B3. Eerste goede antwoord: ondergrens van 12 uur in de planner** (Niels
2026-12-05, eerst 24 u, daarna 12 u; vervangt het eerdere B3 "aanmaakmoment telt als eerste herhaling").
- Na een eerste antwoord **g1 of g2** plant v5 de kaart nooit binnen 12 uur.
  Dat is een regel van de planner, geen deel van het model: S en D blijven
  zoals de fit ze geeft (`w2`/`w3` als beginstabiliteit), dus het volgende
  antwoord wordt gewoon met de werkelijke tussentijd verwerkt.
- Een eerste g3/g4 of fout valt er niet onder (B4: dat is "niet gehaald").
- Het aanmaakmoment (`created_at`) speelt geen rol meer; de oude
  open punten O4 en O5 vervallen daarmee.

Waarom het oude B3 is afgewezen (toets 2026-12-05, kopie van 14:13; zie
§Toets B3):
- het voorspelt slechter: CV 0,4323 tegen 0,4262 zonder B3 (met vaste 24 u
  als virtuele tussentijd 0,4278);
- het verschil zit helemaal in de 136 tweede antwoorden na een goed eerste
  antwoord: daarvan is maar 74% g1/g2, B3 verwachtte 87%. Een kaart die je
  lang na het aanmaken meteen weet, ging daarna niet vaker goed (eerder
  minder);
- de fit zet `S_aanmaak` op de ondergrens, en via het bewezen interval gaf
  een kaart van ≥ 30 d oud na een eerste g2 ineens 35 d.

**B4. Het principe: kies het interval waarop de kans nog 90% is dat de
score 1 of 2 is** (2026-12-04). Het model voorspelt daarom P(score ≤ 2), niet
P(niet fout). Wat het model **voorspelt** staat los van hoe een antwoord de
kaart **bijwerkt**:
- g1/g2: groei zoals in FSRS;
- g3/g4: een eigen, gefitte factor (kan onder 1 uitkomen, maar is geen volledige terugval);
- fouten: terugval, met de zwaarte.

Een kaart die steeds hard blijft, krimpt zo vanzelf tot het interval waarop
weer een 2 komt; daar is geen extra regel voor nodig. Standaard-FSRS kan dit
niet: met 3 = goed mikt het op niet-fout (hard blijvende kaarten groeien door),
met 3 = Again straft het een 3 als vergeten. Daarom is een eigen fit nodig
(`fsrs-optimizer` ondersteunt dit niet).

**B5. Wat elk niveau betekent** (2026-12-05). g2 is precies goed: dat is het
doel. g1 krijgt een bonus. Alles onder g2 telt in de voorspelling als "niet
gehaald", maar wordt verschillend bijgewerkt:

| Niveau | Bijwerken van S | D |
|---|---|---|
| g1 | FSRS-groei × bonus; de bonus neemt af na een gap van 30 d | Easy |
| g2 | FSRS-groei | Good |
| g3 | krimp `S · h3 · e^(k(1−R))`, sterkte gefit per gebruiker | Hard |
| g4 | krimp `S · h4 · e^(k(1−R))`, geen terugval | Hard |
| fout licht / middel / zwaar | FSRS-terugval × `m_licht` / 1 / `m_zwaar` | Again |

- **g4 is geen fout.** Getoetst: g4 via de terugvalformule is duidelijk slechter
  (CV 0,4225 tegen 0,4174). Na een g4 onthoud je de kaart beter dan na een fout.
- **Hoe zwaar g3 telt, bepaalt de fit.** Niels wilde een kleine straf. De vrije
  fit geeft bij een antwoord op tijd ×0,33 (bij R = 0,7 ×0,75, bij R = 0,6
  ×1,1). Een kleine straf afdwingen kost nauwkeurigheid: h3 ≥ 0,5 → ×0,67,
  CV 0,4184; h3 ≥ 0,7 → ×0,89, CV 0,4194. Daarom geldt alleen de grens
  `h3 ≥ 0,2`, plus de volgorde `h3 ≥ h4` (g3 straft nooit zwaarder dan g4).
- **Een vaste extra beloning voor g2 heeft geen zin**: die valt samen met w8.
  Een bonus die groeit met het aantal g1/g2 op rij is getoetst. De fit kiest
  ~0 (CV 0,4176) en de voorspelling klopt per reekslengte tot op de procent.
  Als optie blijft hij in het model (zie O11).

**B6. De fit draait in de frontend** (2026-12-05; was O1). Zie §Fitten per
gebruiker. De server rekent niets. Hij bewaart alleen het parameterblok van
de gebruiker en synct het.

**B7. Bijsturen per moeilijkheidsgroep: de trapmethode** (Niels 2026-12-05).
Het model weet niet hoe ver een gebruiker voorbij de bekende intervallen kan.
In plaats van dat te simuleren, meet de app het per gebruiker:

```
groep van een kaart: vastgesteld bij de eerste 2× g1/g2 op rij, daarna nooit meer anders
    makkelijk = 0 missers (onder g2) vooraf · gemiddeld = 1–2 · moeilijk = 3+
per gebruiker drie factoren: F_makkelijk, F_gemiddeld, F_moeilijk   (start 1,00)

na een g1/g2, als de kaart ≥ 2× g1/g2 op rij heeft:
    interval = model-interval × F_groep
elk volgend antwoord (op tijd of niet) stuurt de F van die groep bij:
    ln F += 0,1 × (uitkomst − R)      uitkomst 1 bij g1/g2, 0 anders;
                                     R = kans die de planner verwachtte (met F)
    op tijd (R = 0,9): g1/g2 → F × 1,01, g3–fout → F / 1,094
grenzen 0,7 ≤ F ≤ 2,0
```

- **Evenwicht waar de verwachting klopt.** F stabiliseert waar het aandeel
  g1/g2 gelijk is aan de verwachte kans; bij herhalingen op tijd is dat 90%,
  precies B4. Eerst waren het vaste stappen (×1,01 / ÷1,095, evenwicht op
  90%); die gingen ervan uit dat je op tijd herhaalt. **Besluit Niels
  2026-12-06:** niet-vervallen kaarten oefenen mag, dus de stap hangt af van
  R: vroeg goed (R ≈ 0,99) verhoogt F bijna niet, een vroege misser telt
  zwaar. Een vroege g3 krimpt S gewoon (geen uitzondering; daar is g3 voor). F is dus per groep de correctie op het model: > 1 betekent dat
  de gebruiker langer kan dan het model denkt, < 1 dat het korter moet.
- **Een kaart blijft in zijn groep.** Het idee (Niels): kaarten die moeizaam
  begonnen, verdragen waarschijnlijk kortere gaps dan kaarten die vanaf het
  begin makkelijk waren. Elke groep leert zijn eigen F. Verdeling in de logs
  van 2026-11-30: 81 / 219 / 308 kaarten (makkelijk / gemiddeld / moeilijk).
- **Kleine stappen, vaak.** Elke planning na een goed antwoord (vanaf 2 op
  rij) telt mee, met +1% per goed antwoord. Er zijn dus geen sprongen, en F
  leert toch snel.
- **Leerfase en herstel blijven ongemoeid.** Na een misser gebeurt er niets
  tot er weer 2× g1/g2 op rij is.
- **Samen met de nachtelijke fit:** F reageert snel, de fit langzaam. Haalt
  de fit de werkelijkheid in, dan gaat F vanzelf terug naar ~1. Beide mikken
  op 90%.
- **Deterministisch**: F volgt uit alle logs van de gebruiker in
  tijdsvolgorde, dus elk apparaat rekent hetzelfde uit. De drie F's gaan mee
  in het parameterblok (B6) en zijn zichtbaar in de debugbubbel, met het
  aantal metingen erachter.
- **Niet vlak voor een examen**: binnen 2× het interval tot het examen geldt F = 1.
- Met F > 1 valt een geslaagd antwoord met een gap ≥ 14 d onder het
  bewezen interval (§Model). De kaart groeit dan vanaf de werkelijk
  overbrugde afstand.

Eerdere varianten, vervallen: verkennen bij 1 op de 4 herhalingen op doel
0,85 (×1,78), daarna bij reeks 5, 7, 9 op 0,88 (×1,28). De eerste was
onvoorspelbaar (kaarten met een goede reeks werden soms nooit verkend) en te
ver (+50 d op 3,7 mnd). De sterkte was in beide gevallen een gok. De
simulaties daarvan (`sim_verken.py`) gebruiken het model zelf als "echte
gebruiker", en kunnen daarom alleen laten zien dat de mechaniek werkt. Of
een gebruiker langer kan, laat alleen echte data zien, en dat meet de
trapmethode.

**Overgang: startwaarden uit de bestaande logs** (Niels 2026-12-05). F begint
niet op 1,00. Bij de overstap naar v5 worden de startwaarden eenmalig uit de
historie berekend. Neem alle antwoorden waarbij de kaart al ≥ 2× g1/g2 op
rij had, met de groep uit de eigen historie van de kaart. Kies per groep de
F die de likelihood maximaliseert van R = curve(gap / F, S_model).
Uitkomst op de logs van 2026-11-30 (`hist_F.py`, planner v5 met fit
`theta_M0_ebt`):

| groep | metingen | werkelijk goed | model verwachtte | F | 95%-marge |
|---|---|---|---|---|---|
| makkelijk | 385 | 96,1% | 95,8% | 1,06 | 0,61–1,97 |
| gemiddeld | 861 | 95,4% | 95,0% | 1,11 | 0,78–1,62 |
| moeilijk | 2058 | 90,4% | 92,1% | **0,72** | **0,60–0,87** |

Kaarten die moeizaam begonnen, verdragen dus significant kortere intervallen
dan het model denkt, ook met D erin. Bij makkelijk en gemiddeld is de marge
breed, omdat v4 die kaarten zelden tot hun grens bracht (~95% goed).
Kanttekening: de fit is zonder D-variant A en zonder het bewezen interval
gemaakt, en de planner gebruikt die wel.

**Opnieuw berekend 2026-12-05** (kopie van 14:13, fit `v5_common.json`,
`hist_F5.py`; alleen antwoorden vanaf v3):

| groep | metingen | werkelijk goed | model verwachtte | F | 95%-marge |
|---|---|---|---|---|---|
| makkelijk | 382 | 95,3% | 94,4% | 1,18 | 0,70–2,08 |
| gemiddeld | 767 | 93,7% | 92,8% | 1,23 | 0,87–1,76 |
| moeilijk | 1795 | 89,4% | 89,1% | 1,02 | 0,83–1,25 |

Met D-variant A en de nieuwe data schat het model moeilijke kaarten zelf
goed in; de 0,72 van eerder is verdwenen. Alle marges bevatten 1.

Werkwijze:
1. de fit (B6) gebruikt de hele historie;
2. elke bestaande kaart krijgt zijn groep uit zijn eigen log;
3. de startwaarden van F en de overstapdatum gaan in het parameterblok;
4. de trapmethode loopt vanaf de overstapdatum, alleen op v5-intervallen.
   Zo is het resultaat op elk apparaat gelijk;
5. bij elke herfit wordt dezelfde berekening als controle gedaan. Ligt de F
   van de trapmethode buiten de marge van de logs, dan toont de debugbubbel
   een waarschuwing.

## Model

FSRS-6 zoals in `fsrs-optimizer` 6.5.0 (21 parameters `w0…w20`), met de tijd
als kommagetal in dagen (uren / 24). R is de kans op een score van 1 of 2
(B4). Het interval is het moment waarop R = 90%; in FSRS is dat precies S
dagen. Bijwerken per niveau:

```
g1/g2 : S' = S · (1 + e^w8 · (11−D) · S^−w9 · (e^((1−R)·w10) − 1) · bonus)
        bonus = 1 bij g2;  bij g1: 1 + (w16 − 1) · min(1, 30 d / gap)
        herstel (O8): groei × max(1, S_max/S)^q, S_max = hoogste S tot nu toe
        afvlakking: S^−w9 tot S = 60 d; daarboven 60^−w9 · (S/60)^−0,1666 (w9 van FSRS-6)
        bewezen interval: als gap ≥ 14 d en gap > S:
        S' = max(S', dezelfde groei alsof S = gap)
g3    : S' = S · h3 · e^(k·(1−R))
g4    : S' = S · h4 · e^(k·(1−R))
fout  : S' = min(w11 · D^−w12 · ((S+1)^w13 − 1) · e^((1−R)·w14), S / e^(w17·w18)) · m
        m = m_licht (fL), 1 (fM), m_zwaar (fZ)
eerste antwoord fout: S0 = w0 · m   (dezelfde zwaartefactoren; geen eigen S0 per fout)
D     : FSRS-6-stappen (g1 = Easy, g2 = Good, g3/g4 = Hard, fout = Again),
        demping richting 10 bij een stap omhoog, richting 1 bij een stap omlaag:
        D' = D + ΔD · (10 − D)/9  als ΔD > 0
        D' = D + ΔD · (D − 1)/9   als ΔD < 0
```

- **Het bewezen interval telt vanaf 14 dagen** (Niels 2026-12-05). In FSRS
  telt een goed antwoord na een lange gap alleen via R mee (w10 = 0,70), en
  door de lange staart van de curve zakt R langzaam. Een kaart met S = 35 d
  die je na een jaar nog weet (g2, R = 0,65), kwam zo maar op 3,2 mnd uit.
  Na een geslaagde verkenning kwam er een even lang interval terug (59 d →
  59 d). Met de regel wordt dat 1,2 j en 2,7 mnd. Getoetst:
  - de regel voor alle goede antwoorden ("volgend ≥ gap") kost veel: CV 0,4302,
    ≥ halve gap 0,4228. In de leerfase is een goed antwoord na een te lange
    tijd vaak geluk. Na een goed antwoord waarbij het model een S < gap gaf,
    ging het daarna bij minstens dezelfde gap in 75% goed (723 gevallen,
    voorspeld 75%), niet in 90%;
  - alleen na ≥ 5 goed op rij: CV 0,4184–0,4190 (58 gevallen: 83% goed,
    voorspeld 84%);
  - een extra groeiterm (gap/S)^q: de fit kiest q ≈ 0,03;
  - **gap ≥ 14 d: CV 0,4174 tegen 0,4173, dus geen verschil.** Gap ≥ 30 d
    gaf 0,4190. Dat is vreemd, want die regel raakt minder gevallen; het is
    waarschijnlijk een optimizer-uitschieter, maar het is niet uitgezocht.
  Lange gaps komen in de oude logs weinig voor. De proefperiode moet laten
  zien of kaarten na zo'n sprong nog ~90% halen. Zo niet, dan gaat de grens
  omhoog of komt er een factor < 1 op de gap.
- **Te late antwoorden** krijgen verder geen aparte regel: alles loopt via R.
  Te laat goed geeft meer groei, te laat fout een minder diepe val
  (e^(w14(1−R))), en een te late g3 een mildere straf (e^(k(1−R))). (v4 telde
  te laat maar tot 12 u na de vervaldatum mee.)
- **Afnemende g1-bonus** (Niels 2026-12-05). Een constante Easy-bonus laat
  reeksen g1 exploderen (8× g1 → 15 j, ook in v5). Varianten: constant CV
  0,4174; afnemend vanaf het begin, (1 + gap)^−0,5, CV 0,4187 (en de fit
  compenseert met te snelle g2-groei); **afnemend pas na 30 d: CV 0,4173**.
  Maar 274 van de 2853 g1-antwoorden hebben een gap > 30 d, dus de drempel
  T = 30 d is een ontwerpkeuze (60 d geeft ook 0,4174).
- **Demping richting 1 bij een stap omlaag** (variant A). FSRS dempt ook een
  stap omlaag richting 10. Bij D = 9,5 haalt een g1 er dan maar 0,15 af, en
  een kaart met een moeizaam begin komt nooit meer los. Met A wordt dat 2,5.
  Er is geen extra parameter voor nodig. CV 0,4198 tegen 0,4202, dus de data
  heeft geen bezwaar.
- **D zakt bij g1/g2 met c·(1−R)** (variant B) is getoetst met een vrije c:
  de fit kiest c = 0 (CV 0,4175). Als optie blijft hij in het model (O11).
- **Geen eigen S0 per niveau.** Getoetst met S0 apart voor g4, fout licht en
  fout zwaar: CV 0,4205 tegen 0,4202. Alles onder g2 valt binnen minuten en
  komt toch in de volgende sessie. Een goed eerste antwoord krijgt `w1`–`w3`
  (Hard/Good/Easy) als beginstabiliteit, zoals in FSRS.

Daarbovenop komen:

1. **Ondergrens na een goed eerste antwoord** (B3): na een eerste g1/g2
   plant de planner minstens 12 uur. Alleen in de planner, niet in de fit.
2. **Zwaarte van de fout**: `m_licht ≥ 1 ≥ m_zwaar`, middel = 1. Met een
   anker (start m_licht 1,5, m_zwaar 0,5, sterke L2-term), want de oude
   scores 6–10 zijn nooit als zwaarte bedoeld. Vrij gefit komt m_licht op
   0,16 uit. Dat is onzin: de fouten komen in de oude logs in verschillende
   situaties voor (middel vooral bij het 2e antwoord met een lange gap erna,
   licht later met een korte gap). Ruw gaat het na licht wel het vaakst goed
   (46%, tegen middel 24% en zwaar 12%). Pas met data van de nieuwe knoppen
   mag de fit hiervan afwijken.
3. **Doel**: 90% kans op score ≤ 2 (B4).
4. **Examenlaag**: zie §Examenlaag (besluiten 2026-12-06). Vervangt de
   ready/bodem-regels van v4.
5. Afkijken (X) blijft buiten de fit. Een X zet de vervaldatum zoals in v4
   (1× de bewezen afstand) en verandert S en D niet.

Interval: `I = S` dagen (R = 90%), minimaal 1 uur.

### Eerste fit (2026-12-04, logs van 2026-11-30, alle gebruikers samen)

Eigen fit met scipy L-BFGS-B, lichte trek naar de startwaarden
(`/home/claude/srs-analyse/fit_v5f.py`, uitkomst `v5f_full.json`). Het
aanmaakmoment (B3) zit er nog niet in: `logs.tsv` heeft geen `created_at`.

| Model | Log-loss, doel score ≤ 2 (5-voudige kruisvalidatie) |
|---|---|
| **v5-FSRS (B4)** | **0,418** |
| v5-formule, gefit (onbruikbaar als planner) | 0,419 |
| FSRS-6 in uren, 3 = Again | 0,427 |
| v4 | 0,554 |

Het beste model van alle tot nu toe, en bruikbaar als planner. De meting
wijkt licht af van `compare.py`: daar telde de afstand over een X anders.

Gefitte toevoegingen:

| Parameter | Waarde | Betekenis |
|---|---|---|
| `h3` · e^(k·0,1) | 0,64 · 1,25 = **0,80** | een g3 op het geplande moment: S × 0,80 |
| `h4` · e^(k·0,1) | 0,67 · 1,25 = **0,83** | een g4 bijna hetzelfde als g3 (klopt met de data: 4 ≈ 5 ≈ 3) |
| `k` | 2,26 | hoe later de g3/g4, hoe milder |
| `m_licht` | **1,43** | |
| `m_zwaar` | **0,57** | |
| `w3` / `w2` | 0,95 d / 0,03 d | beginwaarden g1 / g2 zonder B3 |

### Fit met exacte afgeleiden (2026-12-05)

`/home/claude/srs-analyse/theta.py` (torch, exacte gradiënt, ~1000× sneller
dan scipy met numerieke afgeleiden) vindt een beter punt voor hetzelfde
model: **CV 0,4174** (de oude fit gaf 0,4202). Met de afnemende g1-bonus is
het 0,4173 (`theta_M0_ebt.json`). De belangrijkste waarden:

| | FSRS-6 default | fit |
|---|---|---|
| w8 (groei) | 1,87 | 1,40 |
| w9 (verzadiging) | 0,17 | **0,36**: de groei vlakt bij Niels veel sneller af |
| w16 (Easy-bonus) | 1,87 | **4,47** |
| w20 (curve) | 0,154 | 0,217 |
| h3 / h4 / k | — | 0,23 / 0,16 / 4,0 (g3 op tijd ×0,33, g4 ×0,24) |
| m_licht / m_zwaar | — | 1,0 (op de grens) / 0,10 |

Ter vergelijking FSRS-6 met de standaardwaarden, in hele dagen
(`fsrs_default.py`): op zijn eigen doel (goed = g1–g4) haalt hij een
log-loss van 0,285, maar hij voorspelt ~87% g1/g2 waar het 75% is. Hij groeit
×2–3 per stap zonder rem (12× g2 → 276 j), en g3 laat een kaart groeien in
plaats van krimpen. Het verschil met v5 zit vooral in het doel (B4) en het
tempo (w9), niet in de formules.

Kalibratie per reekslengte (aantal g1/g2 op rij → voorspeld / werkelijk):
0 → 0,41/0,38 · 1 → 0,76/0,80 · 2 → 0,88/0,90 · 3–4 → 0,92/0,92 ·
5–7 → 0,94/0,94 · 8–11 → 0,945/0,949. Reeksen van 12+ komen vrijwel niet voor.

## Fitten per gebruiker

1. **Krimpen naar gemeenschappelijke waarden.** Iedere fit bevat een
   strafterm die de parameters naar een gemeenschappelijke set trekt. Die
   trek wordt zwakker naarmate de gebruiker meer herhalingen heeft. De
   gemeenschappelijke set is een fit op alle gebruikers, gemengd met de
   standaardparameters van FSRS-6. Dat is nodig omdat de data nu vooral van
   Niels komt.
2. **Alleen vervangen als het beter is.** De nieuwe parameters worden
   getoetst op de laatste 20% van de herhalingen van die gebruiker (in
   tijdsvolgorde) en alleen gebruikt als hun log-loss lager is dan die van de
   huidige parameters.
3. **Grenzen**: de parametergrenzen van FSRS zelf, plus de ordeningen uit §Model.
   **Anker voor wat de data niet bepaalt**: parameters waar de data niets over
   zegt, trekt de fit naar de FSRS-6-standaardwaarden (sterke L2-term), niet naar
   een toevallige uitkomst. Voorbeeld: w11–w14 (herstel na een fout). 86% van de
   fouten valt bij S < 1 dag. Met w13 vast op 0,03, 0,2, 0,5 of 0,8 komt de
   log-loss steeds op ≈0,413–0,418 uit, want w11 compenseert. Met het anker
   (w11 1,48 · w12 0,061 · w13 0,263 · w14 1,65; `fit_v5p.py`) is de CV 0,4202 in
   plaats van 0,4176. Daarvoor komt een rijpe kaart na een fout 3 d terug in
   plaats van 13 u.
4. **Vastleggen** per fit: parameterversie, aantal herhalingen, log-loss voor
   en na, datum. De debugbubbel toont met welke parameterversie een interval
   is berekend.
5. **In de frontend, in Dart** (B6). De logs staan per kaart al lokaal in Hive
   (`FlashCard.repetitions` + `createdAt`).
   - **Snelheid**, gemeten met een Dart-kopie van de verliesfunctie op 7530
     herhalingen (`/home/claude/srs-analyse/dartfit/`). Het verlies is
     0,41514, identiek aan Python. Eén evaluatie kost 0,6 ms native en 4 ms
     als JS; een volledige numerieke gradiënt (54 evaluaties) 15 ms native en
     45 ms JS. Een volledige fit duurt dus ~2–5 s (Android) of ~10–15 s (web).
     Verder gaan vanaf de vorige parameters is een paar seconden.
   - **Wanneer**: bij het openen van de app of na een sessie, als er ≥ 24 u
     en genoeg nieuwe antwoorden zijn sinds de vorige fit. Op Android in een
     isolate, op web in stukjes, zodat de UI niet hapert.
   - **Eén waarheid over apparaten heen**: het parameterblok (versie, aantal
     herhalingen, log-loss voor/na, datum) gaat mee met de sync van de
     gebruikersinstellingen. Eén apparaat fit, de andere nemen het over. De
     server bewaart alleen.
   - **Gemeenschappelijke set** (punt 1): af en toe offline berekend met de
     Python-scripts, en als vast JSON-bestand met de app meegeleverd. Alleen
     parameters, nooit logs van anderen.
   - **Controles**:
     - met h3/h4/m uitgeschakeld en 3 = Hard geeft de kern dezelfde voorspellingen als py-fsrs;
     - dezelfde parameters geven hetzelfde verlies als `theta.py` (zoals de 0,41514);
     - een fit op de logs van 2026-11-30 haalt ongeveer 0,417 (kruisvalidatie);
     - de planner en de fitcode geven dezelfde intervallen op vaste testgevallen.

## Toets en fit op de kopie van 2026-12-05 (stap 2)

Kopie van 2026-12-05 14:13, nu met `cards.created_at` (`logs2.tsv`, 788
kaarten, 663 met ≥ 2 antwoorden). Referentiemodel: `fit_v5.py`, precies
§Model; dat is ook de referentie voor de Dart-versie. Kruisvalidatie
(5-voudig op kaarten), gemeten op de antwoorden vanaf v3.

**Oude logs.** Tot 2026-07-16 (v3, commit `0f85aef`) logde de app alleen de
dag. Bij de omzetting kreeg elk oud antwoord uur 00 UTC: 1593 van de 8100
antwoorden, en 194 kaarten met hun eerste antwoord daarvoor. Daardoor leek
bij 78 kaarten het eerste antwoord vóór `created_at` te liggen. Die
antwoorden werken nu alleen de toestand bij en tellen niet mee in het
verlies (0,4279 → 0,4262).

### Toets B3

| Variant | CV |
|---|---|
| zonder B3 | **0,4262** |
| B3 met vaste 24 u als virtuele tussentijd | 0,4278 |
| B3 volgens het oude plan | 0,4323 |

Het verschil zit helemaal in de 136 tweede antwoorden na een goed eerste
antwoord: 74% g1/g2, B3 verwachtte 87%. Besluit: zie B3.

### O2 (korte herhalingen niet meetellen)

| O2 | < 3 u | 3–12 u | 12 u–3 d | ≥ 3 d | totaal |
|---|---|---|---|---|---|
| alles mee | 0,570 | **0,525** | 0,476 | 0,325 | **0,426** |
| vanaf 3 u | 0,613 | 0,555 | 0,470 | 0,324 | 0,431 |
| vanaf 12 u | 0,736 | 0,637 | 0,467 | 0,324 | 0,451 |

Winst bij 12 u–3 d, groter verlies bij 3–12 u (de intervallen na een
fout). Ook vanaf 3 u gewogen is "alles mee" beter. **O2 vervalt.**

### O8 en O11

| Toevoeging | CV | Gefit |
|---|---|---|
| geen | 0,4262 | |
| `q`: herstel naar het eerdere maximum, groei × (S_max/S)^q | **0,4256** | q = 0,17 |
| `cs`: reeksbonus | 0,4262 | |
| `q` + `cs` | 0,4253 | |
| `cb`: D-variant B | | 0 |

`q` gaat in het model (§Model, met S_max = hoogste S van de kaart tot nu
toe). `cs` en `cb` blijven als opties met startwaarde 0 (O11).

### Kalibratie (fit op alles, `v5_common.json`)

Per reekslengte (g1/g2 op rij → voorspeld/werkelijk): 0 → 0,42/0,38 ·
1 → 0,76/0,79 · 2 → 0,87/0,89 · 3–4 → 0,91/0,90 · 5–7 → 0,93/0,93 ·
8–11 → 0,94/0,95.

**Op het geplande moment** (antwoorden op 0,7–1,4 × S): S < 12 u 64%
(n 44) · 12 u–3 d 91% (n 162) · 3–14 d 89% (n 228) · ≥ 14 d 89% (n 314).
Het doel van B4 (90%) wordt dus gehaald, behalve in de leerfase met uren
(O14).

Per gap klopt de curve minder: < 3 u voorspeld 0,68 / werkelijk 0,51;
3–12 u 0,48 / 0,35; 1–3 d 0,69 / 0,76. Vanaf 3 d klopt het.

### Standaardwaarden van FSRS-6 waar de eigen data niets zegt (2026-12-05)

Bron: de standaardparameters van FSRS-6 (code van `fsrs-optimizer`, BSD-3),
de mediaan van fits op ~10k Anki-collecties. De dataset zelf
(`open-spaced-repetition/anki-revlogs-10k`) is **niet** gebruikt: de licentie
staat alleen geheugenonderzoek binnen FSRS en eigen onderzoek toe, geen
herverspreiding, en ander gebruik alleen met toestemming van Anki
(anki.tenderapp.com). Goldfish is een product, dus zonder die toestemming
blijft het bij de openbare standaardwaarden.

| Wat | Standaardwaarde | Toets (CV) | Besluit |
|---|---|---|---|
| w17–w19 ankeren | 0,5425 · 0,0912 · 0,0658 | 0,4256 (gelijk) | **ja** |
| groei boven 60 d met de w9 van FSRS-6 (0,1666 in plaats van ~0,41) | 0,1666 | 0,4255 (gelijk) | **ja**: 12× g1 → 2,0 j in plaats van 1,4 j; tot 2 mnd geen verschil |
| korte-termijnformule van FSRS-6 (gap < 1 d), standaardwaarden | w17–w19 | 0,4449 (alleen g1/g2) / 0,4538 (alle niveaus) | nee |
| idem, w17–w19 vrij | | 0,4270 | nee; O14 blijft open |
| w7 (D zakt terug naar het midden) | 0,001 | — | al gelijk aan de fit: ook in de grote data zakt D niet terug, en een Good is neutraal voor D |

Geen standaardwaarde beschikbaar (ander doel of bestaat niet in FSRS): g3 op
rijpe kaarten (FSRS laat Hard groeien, ×0,60, maar mikt op niet-vergeten),
h4, de zwaarte van fouten, D-herstel met g2 (variant B).

Na de nieuwe fit: kalibratie op het geplande moment ongewijzigd (64% / 91% /
89% / 89%); F-startwaarden 1,19 / 1,22 / 1,01.

### Parameters (`v5_common.json`)

| | waarde | betekenis |
|---|---|---|
| w2 / w3 / w1 | 0,7 u / 17 u / 0,5 u | beginstabiliteit na een eerste g2 / g1 / g3–g4 (vóór de ondergrens van B3) |
| w8 / w9 | 1,15 / 0,41 | groei / verzadiging |
| w16 | 4,5 | g1-bonus |
| w20 | 0,20 | curve |
| h3 / h4 / k | 0,25 / 0,10 (grens) / 3,6 | g3 op tijd × 0,36, g4 op tijd × 0,14 |
| mL / mZ | 1,43 / 0,48 | (anker 1,5 / 0,5) |
| q | 0,17 | O8 |

## Voorbeelden

### Kopie 2026-12-05 (`voorbeeld_v5c.py`, fit `v5_common.json`)

Antwoord steeds precies op het geplande moment; ondergrens 12 u na een
eerste g1/g2 (B3). Achter elk antwoord staat de wachttijd tot de volgende
keer. Deze fit is voorzichtiger dan die van 30 november, maar haalt op de
echte data ~90% op het geplande moment (zie Kalibratie).

| Kaart | Verloop |
|---|---|
| alleen g2 | 12u · 14u · 1d · 2d · 4d · 7d · 10d · 14d · 18d · 24d · 31d · 38d |
| steeds g1 | 17u · 5d · 20d · 55d · 3,2m · 4,7m · 6,3m · 8,0m · 9,8m |
| wisselend g1/g2 | 12u · 2d · 4d · 16d · 23d · 57d · 2,3m · 3,6m · 4,3m · 5,7m |
| 8× g2, fout middel, dan g2 | …14d · **13u** · 1d · 3d · 5d · 7d · 10d · 13d · 16d · 20d |
| 8× g2, fout zwaar, dan g2 | …14d · **6u** · 22u · 2d · 4d · 6d · 8d · 11d · 14d · 18d |
| 8× g2, g3, dan g2 | …14d · **5d** · 8d · 11d · 15d · 20d · 25d |
| eerst fout zwaar, dan g2 | 1u · 1u · 5u · 13u · 1d · 2d · 3d · 5d · 7d · 9d |
| moeizaam begin (fZ fM g3 g2 g2 g3 g2 g1 g2 g2 g1 g2) | 1u · 1u · 1u · 1u · 3u · 1u · 3u · 19u · 1d · 2d · 7d · 10d |
| 8× g2, dan steeds g3 | …14d · 5d · 2d · 16u · 6u · 2u |
| 8× g2, dan steeds g4 | …14d · 2d · 7u · 1u |
| steeds g3 | 1u · 1u · 1u … (O9) |

De rijp-voorbeelden beginnen met 12u · 14u · 1d · 2d · 4d · 7d · 10d · 14d.
Met een ondergrens van 24 u gaf "alleen g2" 1d · 16u · 1d: het model zelf
geeft ~1 u na een eerste g2, dus na de tweede g2 kwam er een korter interval
uit. Met 12 u loopt het op (Niels 2026-12-05).


### Volgens B5 (2026-12-05, `voorbeeld_v5b.py`)

Fit `theta_M0_ebt.json`, met sessies om 08:00 en 19:00. Achter elk antwoord
staat de wachttijd tot de volgende keer. B3 zit er nog niet in, dus het
eerste interval is steeds 11 u (met B3 wordt dat bij een goed eerste
antwoord enkele dagen).

| Kaart | Verloop |
|---|---|
| alleen g2 | 11u · 1d · 3d · 5d · 10d · 17d · 25d · 38d · 53d · 2,4m · 3,2m · 4,1m |
| g2, dan steeds g1 | 11u · 4d · 21d · 2,9m · 6,0m · 10,3m · 1,3j · 1,8j · 2,4j |
| wisselend g1/g2 | 11u · 4d · 7d · 37d · 57d · 2,8m · 5,4m · 7,6m · 11,4m · 1,3j · 1,7j · 2,3j |
| g3 bij herhaling 4, dan g2 | …5d · **g3 → 2d** · 4d · 7d · 12d · 17d · 26d · 35d · 48d |
| g4 bij herhaling 4, dan g2 | …5d · **g4 → 2d** · 3d · 6d · 10d · 15d · 22d · 32d · 43d |
| fout licht/middel bij 4, dan g2 | …5d · **13u** · 1d · 3d · 4d · 7d · 11d · 15d · 21d |
| fout zwaar bij 4, dan g2 | …5d · **13u** · 1d · 2d · 3d · 6d · 9d · 13d · 18d |
| 10× g2, 3× g3, dan g2 | …2,4m · **25d · 9d · 3d** · 5d · 7d · 11d · 15d · 20d · 26d · 34d · 43d |
| moeizaam begin (fZ fM g3 g2 g2 g3 g2 g1 g2 g2 g1 g2) | 11u · 13u · 11u · 13u · 1d · 11u · 1d · 5d · 6d · 9d · 24d · 32d |
| steeds g3 | blijft op 11–13 u (de sessiegrens; het model zelf wil uren, zie O9) |

Elke g3 deelt het interval door ~3. Drie g3's op een rijpe kaart wegen
ongeveer even zwaar als één fout. Het herstel daarna is traag, omdat D blijft
hangen (O8/O11).

### Eerste fit (2026-12-04)

Eerste fit van §Model (B4: 90% kans op score ≤ 2), met B3 en een aangenomen
`S_aanmaak` van 1 dag. Achter elk antwoord staat wanneer de kaart terugkomt.
Rijp = vijf keer g2 vanaf het aanmaken (4d · 9d · 19d · 34d · 55d).

| Kaart | Verloop |
|---|---|
| steeds g2, direct na aanmaken | 4d · 9d · 19d · 34d · 55d · 2,7 mnd · 3,8 mnd · 5,2 mnd · 6,8 mnd |
| steeds g1, direct na aanmaken | 10d · 51d · 5,7 mnd · 1,1 j · 2,2 j · 3,9 j · 6,1 j · 8,9 j |
| g2, kaart al 2 weken oud | 12d · 23d · 40d · 2,1 mnd · 3,0 mnd · 4,2 mnd · 5,7 mnd |
| eerst fout zwaar, dan g2 | 1u · 5u · 23u · 3d · 6d · 11d · 19d · 29d · 41d |
| moeilijk (fZ fL g3 g2 g3 g2 g2 g2 g2) | 1u · 1u · 1u · 1u · 1u · 4u · 10u · 21u · 38u |
| blijft hard vanaf het begin (steeds g3) | 19u · 15u · 12u · 10u · 8u · 6u · 5u · 4u |
| rijp, dan steeds g3 | …55d · 44d · 35d · 28d · 22d · 18d · 14d |
| rijp, 2× g3, dan g2 | …55d · 44d · 35d · 47d · 2,0 mnd · 2,5 mnd · 3,2 mnd |
| rijp, g4, dan g2 | …55d · 46d · 2,1 mnd · 2,8 mnd · 3,7 mnd |
| rijp, fout licht, dan g2 | …55d · 7u · 23u · 2d · 4d · 8d · 12d |
| rijp, fout middel, dan g2 | …55d · 5u · 18u · 45u · 4d · 7d · 11d |
| rijp, fout zwaar, dan g2 | …55d · 3u · 13u · 35u · 3d · 6d · 10d |

Aandachtspunten (zie O8–O10):
- een fout op een rijpe kaart valt diep terug (55d → uren) en herstelt traag;
- steeds g1 loopt op tot jaren; dat is extrapolatie;
- een kaart die vanaf het begin hard blijft, krimpt tot uren.

## Open punten

- **O14. De curve op korte termijn.** Bij gaps onder 12 u voorspelt het
  model te hoog (zie Kalibratie), bij 1–3 d te laag. Op het geplande moment
  met S < 12 u haalt v5 maar ~64%. Dit raakt alleen de leerfase na een
  fout. Mogelijke oplossing: de korte-termijnterm van FSRS-6 (w17–w19) of
  een aparte curve onder 1 d. Pas na de proefperiode.

- ~~O1. Waar wordt er gefit?~~ → B6: in de frontend. Het parameterblok
  wordt gesynct, zodat de apparaten niet uiteenlopen.
- ~~O2. Herhalingen binnen dezelfde sessie niet meetellen~~ → getoetst 2026-12-05: slechter, vervalt.
- **O3. Gokken.** Bij meerkeuze, ja/nee en topografie met weinig keuzes zegt
  een goed eerste antwoord minder. Mogelijk een lagere beloning per
  vraagtype.
- ~~O4. Gewijzigd antwoord~~ en ~~O5. Gekopieerde decks~~: vervallen met het
  nieuwe B3 (het aanmaakmoment telt niet meer).
- ~~O6. Doelpercentage~~ → opgelost door B4 (90% kans op score ≤ 2).
- **O7. Lange intervallen.** Er is geen data boven ~2 maanden. Na een paar
  maanden v5 opnieuw bekijken.

- **O8. Herstel na een fout op een rijpe kaart.** Deels opgelost (2026-12-05):
  term `q` (groei × (S_max/S)^q, gefit 0,17) maakt het herstel sneller.
  Oorspronkelijke beschrijving: Volgens de fit (een rijpe
  kaart na fout middel: 55d → 5u → 18u → 45u → 4d → 7d → 11d) komt een
  rijpe kaart na een fout langzaam terug. v4 had daarvoor R2: snel terug
  naar het vorige niveau. FSRS onthoudt het vorige niveau alleen via D.
  Mogelijke toevoeging: de langste bewezen stabiliteit als extra kenmerk.
  Met het anker op w13 (zie Fitten §3) is de eerste stap na de fout beter
  (3 d), maar het herstel blijft traag: na 10× goed ≈2,6 mnd, terwijl het
  vóór de fout ≈10 mnd was. De oorzaak is D: één fout duwt D omhoog en w7 ≈ 0,
  dus D zakt daarna niet meer terug.
  Pas toetsen op de nieuwe kopie; de data is hier dun (weinig rijpe kaarten).
- ~~O9. Ondergrens voor kaarten die hard blijven~~ → besluit Niels
  2026-12-05: **geen ondergrens voor g3/g4.** Met een opgebouwd interval valt
  één g3 niet terug naar uren (14 d → 5 d). Kanttekening: elke volgende g3
  deelt opnieuw door ~3, dus na 3–4 g3's op rij zit ook een rijpe kaart op
  uren (14d · 5d · 2d · 16u · 6u · 2u). Dat volgt uit B4.
- **O10. Lastige kaarten signaleren.** Bijvoorbeeld 5× g3/g4 op rij of
  D > 8: aanbieden om de kaart met AI te verbeteren of te splitsen (sluit
  aan op wens #128).
- **O11. Opties die de fit nu op 0 zet.** Een reeksbonus
  (groei × e^(c·n), n = g1/g2 op rij) en variant B (D zakt bij g1/g2 met
  c·(1−R)). Beide staan in het model met start 0, zodat de fit per gebruiker
  ze oppakt zodra er data met lange reeksen is. Zonder B onthoudt het model
  een moeizame periode (g3's of een fout) voor altijd via D.
- **O12. Lager doel in de opbouwfase naar een examen.** In de simulatie
  (`explore_sim.py`, examen na 60 d) gaf startdoel 0,85 met de examenlaag
  17% minder herhalingen, minder missers en dezelfde kans op de examendag
  (0,976 tegen 0,972). Nog uitzoeken.
- **O13. Meer dan 3 F's (B7)?** We beginnen met 3 groepen (makkelijk 81,
  gemiddeld 219, moeilijk 308 kaarten in de logs van 2026-11-30). Elke extra
  groep krijgt minder metingen, en met 3 groepen schommelt F al ±20%. Twee
  kandidaten:
  - **De moeilijke groep splitsen** in 3–5 en 6+ missers vooraf
    (~170 / ~140 kaarten). Zinvol als F_moeilijk in de proefperiode ver van
    F_gemiddeld ligt.
  - **Een tweede indeling op intervallengte** (korter dan 1 maand / 1 maand
    of langer), dus 6 F's. Het model is het onzekerst bij lange
    intervallen, maar daar zijn de minste metingen, dus die F's leren
    langzaam.

  Aanpak: in de proefperiode per F-meting de groep, de intervallengte, het
  aantal missers vooraf en het resultaat analyseren (alles volgt uit de
  logs, niets extra opslaan). Achteraf toetsen of een splitsing een
  wezenlijk andere F oplevert. Ook nog te kiezen: de stapgrootte
  (×1,01 / ÷1,095, of rustiger ×1,005 / ÷1,048, die half zo snel leert).

- **O16 — herhaling na een fout in dezelfde sessie (besluit niels 2026-12-10,
  gebouwd).** Telt in het uur van die fout, ook als de klok intussen een nieuw
  uur in liep: goed = log ongewijzigd, fout = één fout erbij
  (`sessionRepeatFoldImpl`, `processAnswer` met `hadWrongThisSession`; due
  minstens het volgende hele uur vanaf nu). Geldt voor gewoon oefenen én live
  mode. Eerder liep een herstel 4 min na een fout om xx:58 als eigen goed uur
  het log in. In de kopie van 2026-12-05 staan 155 paren "fout → goed ≤ 1 u"
  en 68 "fout → fout ≤ 1 u" (van 5.788, vanaf V3_START); hoeveel daarvan
  binnen één sessie vielen, is uit het log niet te zien.
  Open: na een paar weken logs met deze regel opnieuw fitten en vergelijken.
  Let op O2: korte herhalingen weglaten gaf toen een slechter verlies bij
  3–12 u; O16 laat alleen herhalingen binnen de sessie weg, maar het
  effect moet in de toets zichtbaar worden.

### Onderzocht en afgewezen (2026-12-05)

- **θ per kaart in plaats van D** (`theta.py` M1–M4): een Bayesiaanse schatting
  per kaart, met de globale fit als voorkennis. CV 0,4137–0,4143 tegen 0,4174.
  Dat is maar net significant (bootstrap 95%: [−0,0002 ; 0,0076]). Het
  gedrag in de voorbeelden is extremer dan bij v5, en g3 leert θ niets.
- **De 7 niveaus als ordinale curve** (M2/M3): slechter (0,438 / 0,417). Een
  g2 wordt dan "slechter dan verwacht" (bij Niels is 41% van de antwoorden
  g1), en 20× g2 komt op 2,4 mnd in plaats van 1,6 j. Dat strijdt met B5:
  g2 is goed genoeg.
- **Exploratie per kaart** (lager doel zolang θ onzeker is, vanaf het eerste
  antwoord): de schatting wordt er niet sneller door (fout na 5 antwoorden
  steeds ~0,7σ). Het komt neer op een blijvend lager doel. B7 doet wel iets
  anders: die leert iets voor iedereen, niet per kaart.
- **g4 als fout**, **een kleine straf voor g3 afdwingen**, **een g1-bonus
  die vanaf het begin afneemt**: zie B5 en §Model.

## Te laat beantwoord, bewijs en examenlaag (besluiten Niels, 2026-12-26)

Geldt sinds de gemeenschappelijke set `common-2026-12-26`. Vervangt §Examenlaag
van 2026-12-06 hieronder, en het oude bewijs (langste gap sinds de laatste g3).

**Meegetelde tijd** (`v5CreditedDays`, in `fit_v5.py`: `credited`, `LATE=3`).
t = echte tijd, S = gepland interval (de gewone SRS, niet de datum die een
examen naar voren haalde):
- t ≤ S + 3 dagen: t telt volledig;
- daarna: min(t, max(S + 3 dagen, √(S·t))).

In de SRS alleen bij g1/g2: groei en bewezen interval rekenen met de meegetelde
tijd. De voorspelde kans R (en dus het verlies van de fit), g3/g4 en fout
houden de echte tijd. CV-verlies gelijk aan zonder de regel: 0,4255.

**Bewijs** (`v5Replay().provenHours`): na elk antwoord
max(vorig bewijs, meegetelde tijd) × factor; g1/g2 = 1, g3 = ½, g4 = ¼, fout = 0.
Afkijken telt niet. Gaat ook als `longest_in_streak_hours` naar de server.

**Klaar** ⇔ bewijs ≥ H, met H = uren van het laatste antwoord tot het examen.
Planner, grafiek en tellers gebruiken alle drie dit getal.

**Planning in een examen**
1. Niet klaar: de gewone SRS-datum, maar uiterlijk op 85% van H; is H ≤ 168 u
   dan 2/3 van H (naar boven afgerond, zodat goed op dat moment genoeg bewijst).
2. Eindronde: 20% van (examen − eerste antwoord), minimaal 3 en maximaal 14
   dagen, tot 24 uur vooraf. Klaar vóór de eindronde: nog één keer terug op een
   plek in dat venster (wakkere uren, sterkte + hash zoals voorheen).
3. Klaar in de eindronde: de gewone SRS-datum.
4. Nooit later dan de gewone SRS-datum. Vervallen mag 's nachts.

**Deck in of uit een examen** (`ExamScheduling`, alleen in de app; de server
raakt due-datums niet meer aan): opnieuw rekenen uit het log alsof het examen er
bij het laatste antwoord al was. Erbij: hooguit naar voren. Datum verschoven of
eruit: de nieuwe datum, ook als die later is.

**Parameterblok:** een blok met een andere `common` dan die van de app hoort bij
andere formules. De planner neemt dan de gemeenschappelijke set, en de eerste
fit begint daar opnieuw (overstap en trapmethode blijven staan).

## Oude examenlaag (2026-12-06 tot 2026-12-26, vervangen)

E = examenmoment (`exam_date` heeft een tijd; standaard 09:00 lokaal),
H = uren tot E. Wakkere uren (7:00–23:00) gelden alleen voor de plek van de
eindronde (regel 3). Verder plant v5 gewoon door de nacht heen: een kaart
die om 3:00 vervalt, staat 's ochtends klaar.

1. **Klaar** ⇔ S > 2H én de bewezen afstand van de lopende reeks g ≥ H.
   S = 2H betekent ~94% kans op het examen; dezelfde grens geldt in regel 4.
2. **Niet klaar**: het gewone interval, maximaal H/2 (min. 1 u). Alleen deze
   kaarten mogen in de laatste 24 uur (en dus op de examendag zelf)
   terugkomen.
3. **Eindronde**: elke klare kaart komt nog één keer terug in het venster
   van 72 tot 24 uur vóór het examen (wakkere uren; bij 09:00 dus van drie
   dagen ervoor 09:00 tot de dag ervoor 09:00). Plek:
   - sterkte op een log-schaal van S/H (op het moment van plannen):
     S = 2H (net klaar) → laatste plek, S ≥ 32H → eerste plek;
   - plus een vaste verschuiving uit het kaart-id (hash → [−1, 1]) × 8
     wakkere uren, begrensd op het venster, zodat even sterke kaarten niet in
     hetzelfde uur vallen; deterministisch, dus elk apparaat rekent hetzelfde;
   - een klare kaart met S ≤ 4H krijgt eerst nog een beurt op H/2 als die
     vóór zijn plek valt.
   Een klare kaart die in of na het begin van het venster wordt beantwoord,
   is klaar: gewone planning (na het examen). Gaat hij fout, dan geldt regel 2.
   Ligt het venster al (deels) achter je, dan het eerste nog open uur; is er
   geen meer, dan de gewone planning.
4. **Deck komt in een examen**: alleen kaarten met R_E < R(H, 2H) ≈ 94%
   (R_E = kans op het examen zonder verdere herhaling) worden direct
   klaargezet; de rest houdt zijn due en volgt regel 3 bij het volgende
   antwoord. Een examen over 1 uur geeft zo alleen de zwakke kaarten. Dit
   rekent de app uit het log, net als bij het verlaten van een examen. Alleen
   in v5; v4 blijft alles direct klaarzetten (besluit Niels).
5. Trapmethode: F = 1 binnen 2× het interval tot het examen (B7).

Simulatie (`sim_exam2.py`, 10 nieuwe kaarten, leerling met verborgen
moeilijkheid ×0,16–3,2): in de laatste 24 uur alleen niet-klare kaarten
(in deze runs: geen enkele op de examendag); eindrondes verspreid over het
venster van 72 tot 24 uur; kans op het examen volgens het model
96–100%, echt 91–100% (de laagste: een moeilijke kaart die toevallig steeds
goed ging, daar valt niets aan te zien). Examen 1 uur na plannen: 5 van de 10
kaarten (R_E 90–94%) direct, de rest blijft staan.

## Volgorde

1. ✅ **Verse productiekopie** (Niels: `./scripts/dev.sh --test --db copy --fresh`;
   goldfish-test draait dan op de kopie, terug met `./scripts/dev.sh --test`).
2. ✅ **Toetsen** (2026-12-05, zie §Toets en fit): B3-varianten (de variant met aparte
   beginwaarden voor kaarten van anderen viel af: maar 20 kaarten), plus O2.
   `h3`/`h4`/`k` en de zwaartefactoren opnieuw fitten; O8 toetsen. Voorbeelden opnieuw doorrekenen.
   Startwaarden van F per groep opnieuw berekenen (`hist_F.py`, B7).
3. ✅ **Fitcode in Dart (frontend)** plus de controles tegen Python (B6), inclusief
   de startwaarden van F en de trapmethode (B7). Zie §Stap 3.
4. ✅ **Sync van het parameterblok** en het moment van fitten. Zie §Stap 4.
5. ✅ **`RepetitionServiceV5` in Dart**, met de examenlaag en de debugbubbel. Zie §Stap 5.
6. ✅ **Scoreknoppen naar 7 niveaus** (B2), 2026-12-06. Pizza met 4 punten
   voor goed (A–D) en 3 voor fout (F/H/J), tekst langs elk punt
   (`gradeLabels`); typvermoeden, toetsen en spraak naar het
   dichtstbijzijnde punt (`srs_v5_scale.dart`). Alleen in een build met
   v5 aan (standaard sinds 2026-12-06, ook in de gewone build; terug naar v4
   met `--dart-define=SRS_V5=false`). Eerst alleen de testversie, dezelfde
   dag ook de gewone app (besluit Niels). Daar plant v5 meteen
   (geen proefperiode); de debugbubbel toont v4 ter vergelijking. De
   trapmethode start bij de eerste refresh (switchedAt + F-start uit de
   historie).
7. **Proefperiode op goldfish-test**: v4 plant, v5 rekent mee en verschijnt
   in de debugbubbel. Daarna omschakelen. **Geleidelijk** (besluit Niels
   2026-12-06): bij de overstap worden geen vervaldatums herberekend; elke
   kaart krijgt zijn v5-datum bij zijn volgende antwoord. Hetzelfde na een
   nieuwe fit.

## Stap 3: fitcode in Dart (2026-12-05)

Bestanden in `frontend/lib/services/srs/v5/` (pure Dart behalve `_log`):
- `srs_v5_model.dart`: de rekenkern (§Model), formule voor formule gelijk aan `fit_v5.py`;
- `srs_v5_fit.dart`: dataset en verlies, de fit, de fit per gebruiker
  (80/20), het parameterblok, de trapmethode (groepen, startwaarden,
  doorrekenen);
- `srs_v5_common.dart`: de gemeenschappelijke set (gegenereerd uit `v5_common.json`);
- `srs_v5_log.dart`: opgeslagen log → antwoorden (via de v3-parser;
  `RepetitionServiceV3.answersForV5` en `RepetitionServiceBase.currentBody` zijn daarvoor nieuw).

Keuzes:
- **Optimizer**: L-BFGS binnen de grenzen (geprojecteerd, actieve grenzen
  liggen vast, geheugen opnieuw bij een wissel), in de ruwe waarden, met
  een centrale numerieke gradiënt. Eerst geprobeerd op [0,1]-geschaalde
  waarden: haalde het punt van Python niet (w0–w3 hebben grenzen tot 100).
- **Vrije parameters**: alles behalve w15 en w19 (ongebruikt), dus ook de
  opties `q`, `cs`, `cb`.
- **Strafterm per gebruiker**: naar de gemeenschappelijke set, gewicht
  0,002 + 0,1·300/(300 + herhalingen) per parameter (genormaliseerd op de
  breedte van de grenzen); geankerd (w11–w14, w17–w19, mL, mZ) 0,2.
- **Wanneer**: vanaf 200 herhalingen; opnieuw als de vorige fit ≥ 24 u oud
  is en er ≥ 50 nieuwe herhalingen zijn.
- **Parameterblok** (JSON): versie (+1 per aangenomen fit), versie van de
  gemeenschappelijke set, parameters, datum en aantal herhalingen van de
  laatste fit, verlies op de laatste 20% (huidig/nieuw), overstapdatum,
  startwaarden van F, controle van F uit de historie (met marge).

Controles (`test/srs_v5_test.dart` in de repo; de vergelijking op echte logs
in de scratchpad, niet in de repo):
- verlies op de echte logs (5982 antwoorden) gelijk aan Python tot op 1e-10,
  toestanden per stap exact gelijk;
- de fit haalt een iets betere doelfunctie dan Python (0,428026 tegen
  0,428242), in 6 s op fedora (258 iteraties, ~14.000 evaluaties). Op web
  naar schatting ~40 s, in stukjes;
- startwaarden van F exact gelijk aan `hist_F5.py`;
- op door het model zelf gesimuleerde data komt F gemiddeld op 1 uit.

**Bevinding: herstel na een fout is beter geworden** (nagerekend na een
vraag van Niels). Vanaf 2026-11-11 (de laatste 20%) is 84% van de antwoorden
g1/g2, daarvoor 67%. Het grootste deel daarvan verklaart het model zelf: een
fit op de periode tot 11-11 verwacht daarna 81% (rijpere kaarten). Het
verschil zit in het antwoord direct na een misser: verwacht 49%, werkelijk
72%. Per twee weken stijgt g1/g2 na een fout geleidelijk: juli 6%, augustus
8–12%, september–oktober 30–76%, november 62–81%. In de zomer waren de meeste
fouten zwaar en vielen ze op nieuwe kaarten; nu vallen ze vooral op bekende
stof. Ook bij kaarten die nog nooit goed waren ging het van 13% naar 57%.

Gevolgen:
- de fit (4800 antwoorden tot 11-11, 1200 daarna) schat het herstel na een
  fout te somber in voor de huidige fase (zie ook O8);
- de 80/20-toets vergelijkt met parameters die de laatste 20% al gezien
  hebben (voor Niels: de gemeenschappelijke set is grotendeels zijn eigen
  data). Zijn eerste fits worden dus afgewezen tot er genoeg nieuwe data na
  2026-12-05 is. Dat is veilig: hij blijft op een fit van zijn eigen data;
- **O15, opgelost**: recente herhalingen wegen zwaarder in de fit per
  gebruiker, zie hieronder.

### O15: recente herhalingen zwaarder (2026-12-05, `o15.py`)

Gewicht per antwoord e^(−leeftijd/τ), leeftijd tot het eind van de
trainingsdata. Fit op alles vóór een grens, ongewogen verlies op de drie
weken erna, voor drie grenzen:

| grens | n | τ = ∞ | 180 d | 90 d | 45 d | 30 d | 20 d | 14 d | 10 d | 7 d |
|---|---|---|---|---|---|---|---|---|---|---|
| 01-10 | 876 | 0,355 | 0,353 | 0,349 | 0,342 | 0,334 | 0,321 | 0,320 | 0,323 | 0,326 |
| 22-10 | 574 | 0,313 | 0,306 | 0,305 | 0,305 | 0,304 | 0,306 | 0,307 | 0,306 | 0,307 |
| 11-11 | 894 | 0,456 | 0,448 | 0,442 | 0,433 | 0,430 | 0,430 | 0,432 | 0,433 | 0,439 |
| gemiddeld | | 0,383 | 0,378 | 0,374 | 0,367 | **0,364** | **0,359** | 0,360 | 0,361 | 0,364 |

Besluit: **τ = 30 d** in de fit per gebruiker (`kV5RecencyDays`). 20 d is
het best, maar 14–30 d is vrijwel gelijk, en 30 d houdt meer data over bij
gebruikers met weinig herhalingen. De strafterm rekent met het effectieve
aantal (de som van de gewichten). De toets op de laatste 20% blijft
ongewogen. De gemeenschappelijke set blijft ongewogen: die is een algemeen
startpunt, niet de huidige fase van één gebruiker.

Effect in Dart (80/20 op de logs van 2026-12-05): de fit op de eerste 80%
voorspelt de laatste 20% met 0,441 in plaats van 0,484. De gemeenschappelijke
set (die die 20% al gezien heeft) haalt 0,439.

## Stap 4: sync en moment van fitten (2026-12-05)

- **Opslag:** eigen tabel `user_srs_params` (migratie 047; 046 zit op de
  topografie-tak), niet in de lokale instellingen: die zijn per apparaat.
- **Routes** (`src/routes/srs.js`, `test/srs-params.test.js`):
  `GET/PUT /srs/params` en `GET /srs/logs`. De server controleert alleen de
  vorm. Winregel: hogere `version`, of dezelfde versie met een recentere
  `checkedAt`; anders 409 met het blok van de server. Wie de overstap
  (`switchedAt`) zet, zet ook `checkedAt` op nu, anders verliest die push.
- **App** (`srs_v5_service.dart`): het blok staat lokaal per gebruiker
  (`MetaLocal`, sleutel `srs_v5_block_<username>`); zonder eigen blok geldt de
  gemeenschappelijke set uit `srs_v5_common.dart` (die zit in de code, een
  apart JSON-bestand is niet nodig). Bij het starten van een sessie: laden,
  na 30 s synchroniseren, dan zo nodig fitten (`v5ShouldRefit`: ≥ 24 u en
  ≥ 50 nieuwe herhalingen).
- **Fitten:** met alle logs van de server (ook kaarten die niet lokaal staan).
  Native in een isolate (`compute`), ~7 s op de logs van Niels. Op web
  bestaat geen isolate: dezelfde functie draait op de hoofdthread en geeft
  na elke iteratie (~25 ms native) de event loop vrij.
- **Alleen het developer-account fit**, tot de proefperiode voorbij is
  (`SrsV5Service.fitEnabled`). Andere gebruikers gebruiken de
  gemeenschappelijke set en kosten geen rekentijd.

## Stap 5: RepetitionServiceV5 (2026-12-06)

- **`srs_v5/srs_v5_planner.dart`** (pure Dart): de planning van één kaart.
  Model afspelen, B3 (12 u na een eerste g1/g2), F per groep (≥ 2× g1/g2,
  niet binnen 2× het interval tot het examen), §Examenlaag (H/2, klaar,
  eindronde met plek naar S/H plus hash van het kaart-id, gewone planning na
  de eindronde) en regel 4 (`v5DueOnExamEntry`). Debugtekst per antwoord.
  Hash: FNV-1a met de eindmenging van MurmurHash3, in 32 bit (ook op web
  gelijk).
- **`repetition_service_v5.dart`** (part van v3, erft van v4): zelfde log,
  merge, scores en exam-readiness-teller. Eigen planning: due = planner op
  het log mét het nieuwe antwoord; zelfde uur → nooit later dan wat er
  stond; afkijken → de afstand van het laatste echte antwoord (zonder
  examen), in een examen hooguit H/2. Parameters en F komen van
  `SrsV5Service` (`paramsSource`, `trapSource`); F = 1 tot de overstap.
- **Debugbubbel (proefperiode)**: zolang v4 plant, rekent v5 bij elk
  antwoord mee (alleen het developer-account met debugmeldingen aan) en
  toont zijn planning onder die van v4, met het verschil.
- Tests: `test/srs_v5_planner_test.dart` (17), plus de bestaande suite
  (1130 groen).
- **Nog bij de overstap (stap 7):** v5 als `RepetitionServiceBase.instance`;
  `switchedAt` en `trapStart` zetten en `trapSource` laten rekenen
  (`v5TrapReplay`); regel 4 in `ExamScheduling` aansluiten, en de server
  moet dan bij een deck dat in een examen komt niet meer alle kaarten
  laten vervallen (dat doet nu de transactie in `routes/exams.js`).

## Waar de analyse staat

Sinds 2026-12-05: `fit_v5.py` (referentiemodel en fit; `full`/`cv`, opties
via `EXTRA=q,cs,cb`, `B3`, `B3FIX`, `LEGLOSS`, `O2`), `logs2.tsv` (kopie
2026-12-05 met `created_at` en kaart-van-een-ander), `v5_common.json`
(huidige gemeenschappelijke set), `voorbeeld_v5c.py`, `hist_F5.py`.


`/home/claude/srs-analyse/` (buiten de repo; `logs.tsv` bevat echte
gebruikersdata van de kopie van 2026-11-30):
- `compare.py`: kruisvalidatie, replica `fsrs_pred`, aanroep van `fsrs-optimizer`;
- `cmp_fitted.json`: gefitte parameters per fold;
- `implied.py`: schema's uit de gefitte parameters;
- `parse2.py`: logparser;
- `v4dart/`: v4 in pure Dart, voor de vergelijking;
- `fit_v5f.py` / `v5f_full.json`: de fit van B4 (`full` of `cv`);
- `sim10.py`: de eerste voorbeelden (`sim7`–`sim9`: oudere varianten);
- `theta.py`: torch-fit met exacte afgeleiden, modellen M0 (v5) t/m M4 (θ),
  `full` of `cv`. Schakelaars via de omgeving: `EB`/`EBT`/`EBFIX`
  (g1-bonus), `G4F` (g4 als fout), `H3MIN`, `STREAK`, `DB`, `PG`/`PGFIX`/
  `PGR`/`PGS`/`PGT`/`PGGROW` (bewezen interval), `PQ`;
- `trap.py`: voorbeeldlogs van de trapmethode (`EXTRA`, `NC`, `SIG`, `FIX`);
- `hist_F.py`: startwaarden van F per groep uit de historie;
- `realistisch.py`: realistische logs (onregelmatige sessies, verborgen
  makkelijkheid per kaart, B5 + B7 + bewezen interval);
- `theta_M0_ebt.json`: de huidige fit (B5 + afnemende g1-bonus);
- `voorbeeld_v5b.py`, `voorbeeld_g3reeks.py`, `voorbeeld_g1.py`: de voorbeelden van B5;
- `fsrs_default.py`: de vergelijking met FSRS-6 met standaardwaarden;
- `explore_sim.py`, `sim_verken.py`: de simulaties van exploratie en B7;
- `dartfit/`: de Dart-benchmark van de verliesfunctie (native en JS).

Python-omgeving: `/home/claude/srs-analyse/.venv` (numpy, scipy, torch-cpu).
Draai zware runs na elkaar met `nice -n 19` en `OMP_NUM_THREADS=1`:
parallelle CV liet de machine op 2026-12-05 vastlopen.
