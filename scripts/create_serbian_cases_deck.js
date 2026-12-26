// Vult het (lege) deck "Servische Zelstandige naamwoord vervoegingen" van niels:
// eerst grammatica, dan per type naamwoord regels + korte vertaalzinnen, elke
// naamval één keer in enkelvoud en één keer in meervoud.
//
//   ./scripts/with-dev-db.sh --test node scripts/create_serbian_cases_deck.js            # alleen controleren
//   ./scripts/with-dev-db.sh --test node scripts/create_serbian_cases_deck.js --write    # schrijven
//
// Notatie: [[grad]] = Servisch woord. In een vraag: Latijns; in een antwoord:
// Latijns + Cyrillisch. ((-om)) = uitgang, in een antwoord in beide schriften.
import { randomUUID } from "node:crypto";
import pg from "pg";
import { parseBlocks } from "../src/utils/deckBlocks.js";
import { invalidCardText } from "../src/utils/cardText.js";
import { invalidAnswerCheck, cleanAnswerCheck } from "../src/utils/answerCheck.js";
import { invalidSpeech } from "../src/utils/speech.js";
import { setStatsActor } from "../src/queries/statsActor.js";

const DECK_ID = "7650c63e-ba04-464d-a282-92faed08c665";

// ── Schrift ─────────────────────────────────────────────────────────────────
const MAP = { lj: "љ", nj: "њ", dž: "џ", a: "а", b: "б", c: "ц", č: "ч", ć: "ћ", d: "д", đ: "ђ", e: "е", f: "ф", g: "г", h: "х", i: "и", j: "ј", k: "к", l: "л", m: "м", n: "н", o: "о", p: "п", r: "р", s: "с", š: "ш", t: "т", u: "у", v: "в", z: "з", ž: "ж" };
const cyr = (s) => s.replace(/lj|nj|dž|\p{L}/giu, (m) => {
  const c = MAP[m.toLowerCase()];
  if (!c) throw new Error(`geen Cyrillisch voor "${m}" in "${s}"`);
  return m[0] === m[0].toLowerCase() ? c : c.toUpperCase();
});
const sr = (s) => `{sr:${s}}`;
const inQ = (t) => t.replace(/\[\[(.+?)\]\]/g, (_, s) => sr(s)).replace(/\(\((.+?)\)\)/g, "$1");
const inA = (t) => t.replace(/\[\[(.+?)\]\]/g, (_, s) => `${sr(s)} (${sr(cyr(s))})`)
  .replace(/\(\((.+?)\)\)/g, (_, s) => `${s} (${cyr(s)})`);

// ── Algemene grammatica: [vraag, antwoord, waar de controle op let] ─────────
const GENERAL = [
  ["1. Grammatica: de zeven naamvallen", [
    ["Wat is een naamval, en waarom heeft het Servisch die nodig?",
      "Een naamval is een vorm van het naamwoord die laat zien welke rol het woord in de zin heeft.\n\nHet Nederlands toont die rol met woordvolgorde en voorzetsels, het Servisch met de uitgang van het woord:\n[[Žena čita.]] De vrouw leest: onderwerp, uitgang ((-a)).\n[[Vidim ženu.]] Ik zie de vrouw: lijdend voorwerp, uitgang ((-u)).",
      "De uitgang/vorm laat de rol van het woord in de zin zien."],
    ["Welke zeven naamvallen heeft het Servisch?",
      "1. nominatief: [[nominativ]]\n2. genitief: [[genitiv]]\n3. datief: [[dativ]]\n4. accusatief: [[akuzativ]]\n5. vocatief: [[vokativ]]\n6. instrumentalis: [[instrumental]]\n7. locatief: [[lokativ]]\n\nDit is de vaste volgorde in Servische schoolboeken. Elk naamwoord heeft ze in enkelvoud én meervoud: 14 plekken, maar veel vormen zijn gelijk.",
      "Alle zeven namen; volgorde en taal van de namen maken niet uit."],
    ["Waarvoor gebruik je de nominatief?",
      "Voor het onderwerp: wie of wat iets doet of is. Het is ook de woordenboekvorm.\n\nVraagwoorden: [[ko?]] wie, [[šta?]] wat.\nVoorbeeld: [[Grad je velik.]] De stad is groot.\n\nOok na 'zijn' staat de nominatief: [[Ovo je grad.]] Dit is een stad.",
      "Onderwerp van de zin. Woordenboekvorm is een extra."],
    ["Waarvoor gebruik je de genitief?",
      "Voor bezit of herkomst ('van'), voor hoeveelheden en na veel voorzetsels.\n\nVraagwoorden: [[koga?]] van wie, [[čega?]] waarvan.\n- van/uit: [[Dolazim iz grada.]] Ik kom uit de stad.\n- hoeveelheid: [[mnogo gradova]] veel steden\n- afwezigheid: [[Nema konobara.]] Er is geen ober.",
      "Minstens: bezit/herkomst (van, uit) én hoeveelheid of voorzetsels zoals iz, od, bez."],
    ["Waarvoor gebruik je de datief?",
      "Voor het meewerkend voorwerp (aan of voor wie) en voor een richting met [[ka]] of [[prema]].\n\nVraagwoorden: [[kome?]] aan wie, [[čemu?]] waaraan.\n- [[Dajem novac konobaru.]] Ik geef geld aan de ober.\n- [[Idemo ka gradu.]] Wij gaan richting de stad.\n\nBij de ontvanger staat geen voorzetsel: de uitgang ((-u)) betekent al 'aan'. Sommige werkwoorden vragen altijd een datief, zoals [[pomagati]] helpen.",
      "Meewerkend voorwerp / ontvanger ('aan wie'). Richting met ka/prema is een extra."],
    ["Waarvoor gebruik je de accusatief?",
      "Voor het lijdend voorwerp, en na [[u]] of [[na]] als er een beweging ergens naartoe is.\n\nVraagwoorden: [[koga?]] wie, [[šta?]] wat.\n- [[Vidim ženu.]] Ik zie de vrouw.\n- [[Idemo u selo.]] Wij gaan naar het dorp.\n\nOok [[za]] in de betekenis 'voor (iemand)' krijgt de accusatief: [[za ženu]] voor de vrouw.",
      "Lijdend voorwerp. Beweging na u/na is een extra."],
    ["Waarvoor gebruik je de vocatief?",
      "Om iemand of iets rechtstreeks aan te spreken of te roepen.\n\nEr is geen vraagwoord; denk aan 'hé, ...!'.\n- [[Konobare!]] Ober!\n- [[Ženo, gde si?]] Vrouw, waar ben je?\n\nDe vocatief staat los van de rest van de zin, met een komma ervoor of erna. In het meervoud is hij altijd gelijk aan de nominatief.",
      "Aanspreken of roepen."],
    ["Waarvoor gebruik je de instrumentalis?",
      "Voor het middel waarmee je iets doet, voor gezelschap ('samen met') en na plaatsvoorzetsels zoals [[nad]] boven.\n\nVraagwoorden: [[kim?]] met wie, [[čime?]] waarmee.\n- middel: [[Pišem olovkom.]] Ik schrijf met een potlood.\n- gezelschap: [[Putujem sa prijateljem.]] Ik reis met een vriend.\n- plaats: [[nad gradom]] boven de stad",
      "Middel (waarmee) én gezelschap (met wie). Plaatsvoorzetsels zijn een extra."],
    ["Waarvoor gebruik je de locatief?",
      "Voor de plaats waar iets is, en voor het onderwerp waarover je praat. Hij staat altijd na een voorzetsel, vooral [[u]] in, [[na]] op en [[o]] over.\n\nVraagwoorden: [[gde?]] waar, [[o kome?]] over wie, [[o čemu?]] waarover.\n- [[Živim u gradu.]] Ik woon in de stad.\n- [[Pričamo o ženi.]] Wij praten over de vrouw.",
      "Plaats (waar) en/of 'praten over'; altijd met een voorzetsel is een extra."],
    ["Wat betekenen [[Žena vidi konobara.]] en [[Konobara vidi žena.]], en wat zegt dat over de woordvolgorde?",
      "Beide betekenen: de vrouw ziet de ober.\n[[Žena vidi konobara.]]\n[[Konobara vidi žena.]]\n\n[[žena]] is nominatief en dus het onderwerp. [[konobara]] is accusatief en dus het lijdend voorwerp. Omdat de uitgangen de rol tonen, mag de volgorde wisselen; alleen de nadruk verandert.",
      "Beide: de vrouw ziet de ober. De uitgang bepaalt de rol, niet de volgorde."],
    ["Hoe zeg je 'een stad' en 'de stad' in het Servisch?",
      "Allebei [[grad]].\n\nHet Servisch heeft geen lidwoorden. Of je 'een' of 'de' bedoelt, blijkt uit de context. Bij het verbuigen verander je dus alleen het einde van het naamwoord zelf.",
      "grad (of град): er zijn geen lidwoorden."],
  ]],
  ["2. Grammatica: geslacht, stam en typen", [
    ["Hoe zie je aan de nominatief enkelvoud meestal of een woord mannelijk, vrouwelijk of onzijdig is?",
      "- mannelijk: eindigt op een medeklinker, zoals [[grad]] stad\n- vrouwelijk: eindigt op ((-a)), zoals [[žena]] vrouw\n- onzijdig: eindigt op ((-o)) of ((-e)), zoals [[selo]] dorp en [[more]] zee\n\nHet geslacht bepaalt welke rij uitgangen je gebruikt.",
      "Medeklinker = mannelijk, -a = vrouwelijk, -o/-e = onzijdig."],
    ["Welke uitzonderingen zijn er op de regel 'medeklinker = mannelijk, -a = vrouwelijk'?",
      "- Vrouwelijk op een medeklinker: [[reč]] woord, [[noć]] nacht, [[stvar]] ding, [[ljubav]] liefde. Deze krijgen een eigen rij met veel ((-i)).\n- Mannelijk op ((-a)): [[tata]] papa, [[kolega]] collega. Die verbuig je als [[žena]], maar in het enkelvoud is het bijvoeglijk naamwoord mannelijk: [[dobar kolega]] een goede collega.\n\nLeer bij woorden op een medeklinker dus het geslacht mee.",
      "Vrouwelijke woorden op een medeklinker (reč, noć...) én mannelijke woorden op -a (tata, kolega...). Eén voorbeeld per groep is genoeg."],
    ["Hoe vind je de stam van een naamwoord waar je de uitgangen aan plakt?",
      "Neem de genitief enkelvoud en haal de uitgang eraf.\n\n- [[grada]] → stam [[grad]]\n- [[žene]] → stam [[žen]]\n- [[imena]] → stam [[imen]]\n\nDe nominatief is niet altijd betrouwbaar: bij [[ime]] naam zie je de n pas in de genitief. Daarom geven woordenboeken de genitief erbij.",
      "Genitief enkelvoud nemen en de uitgang weghalen."],
    ["Wat is het verschil tussen een harde en een zachte stam, en waar merk je dat?",
      "Een zachte stam eindigt op een zachte medeklinker: [[j, lj, nj, đ, ć, č, dž, š, ž]] (ook [[c]] gedraagt zich vaak zo). Alle andere stammen zijn hard.\n\nJe merkt het vooral bij mannelijke en onzijdige woorden in de instrumentalis enkelvoud:\n- hard: ((-om)), zoals [[gradom]]\n- zacht: ((-em)), zoals [[prijateljem]]\n\nOok de mannelijke vocatief verschilt: hard ((-e)) in [[konobare]], zacht ((-u)) in [[prijatelju]].",
      "Zacht = stam op j, lj, nj, đ, ć, č, dž, š, ž. Gevolg: instrumentalis -em in plaats van -om. Niet alle letters nodig."],
    ["Wat betekent 'bezield' en bij welke woorden is dat belangrijk?",
      "Bezield is een mens of dier, onbezield een ding of begrip.\n\nHet telt alleen bij mannelijke woorden op een medeklinker, in de accusatief enkelvoud:\n- bezield, accusatief = genitief: [[Zovem konobara.]] Ik roep de ober.\n- onbezield, accusatief = nominatief: [[Vidim grad.]] Ik zie de stad.",
      "Mens/dier tegenover ding; van belang bij mannelijke woorden in de accusatief enkelvoud."],
    ["Welke uitgang krijgt de nominatief meervoud bij mannelijk, onzijdig, vrouwelijk op -a en vrouwelijk op een medeklinker?",
      "- mannelijk ((-i)): [[konobar]] → [[konobari]]\n- onzijdig ((-a)): [[selo]] → [[sela]]\n- vrouwelijk op ((-a)) wordt ((-e)): [[žena]] → [[žene]]\n- vrouwelijk op een medeklinker ((-i)): [[reč]] → [[reči]]",
      "-i, -a, -e, -i in deze volgorde."],
    ["Welke acht typen naamwoorden oefen je in dit deck?",
      "Mannelijk:\n1. onbezield, met -ov- in het meervoud: [[grad]] stad\n2. bezield, harde stam: [[konobar]] ober\n3. bezield, zachte stam: [[prijatelj]] vriend\n\nOnzijdig:\n4. op ((-o)): [[selo]] dorp\n5. op ((-e)): [[more]] zee\n6. met extra ((-n-)): [[ime]] naam\n\nVrouwelijk:\n7. op ((-a)): [[žena]] vrouw\n8. op een medeklinker: [[reč]] woord\n\nKen je deze acht rijen, dan kun je de meeste Servische naamwoorden verbuigen.",
      "Drie mannelijke, drie onzijdige en twee vrouwelijke typen; de indeling telt, niet de precieze voorbeeldwoorden."],
  ]],
  ["3. Grammatica: patronen en voorzetsels", [
    ["Welke twee naamvallen hebben in het enkelvoud altijd dezelfde uitgang?",
      "De datief en de locatief.\n\n- [[gradu]], [[selu]]: ((-u)) bij mannelijk en onzijdig\n- [[ženi]], [[reči]]: ((-i)) bij vrouwelijk\n\nJe ziet het verschil aan het voorzetsel: na [[u, na, o]] is het de locatief; zonder voorzetsel of na [[ka, prema]] is het de datief.",
      "Datief en locatief."],
    ["Welke drie naamvallen zijn in het meervoud altijd gelijk, en welke uitgangen krijgen ze?",
      "De datief, de instrumentalis en de locatief.\n\n- ((-ima)) bij mannelijk, onzijdig en vrouwelijk op een medeklinker: [[gradovima]], [[selima]], [[rečima]]\n- ((-ama)) bij vrouwelijk op ((-a)): [[ženama]]\n\nVoor drie naamvallen hoef je dus maar één vorm te leren.",
      "Datief, instrumentalis, locatief; -ima en -ama."],
    ["Welke drie naamvallen zijn bij onzijdige woorden altijd gelijk?",
      "De nominatief, de accusatief en de vocatief.\n\n- enkelvoud: [[selo]]\n- meervoud: [[sela]]\n\nDat geldt voor elk onzijdig woord. Of het onderwerp of lijdend voorwerp is, blijkt uit de rest van de zin.",
      "Nominatief, accusatief, vocatief."],
    ["Welke uitgang heeft de genitief meervoud?",
      "Meestal ((-a)), bij vrouwelijke woorden op een medeklinker ((-i)).\n\n- [[gradova]], [[konobara]], [[sela]], [[žena]]\n- [[reči]]\n\nDe genitief meervoud lijkt vaak op een andere vorm. In uitspraak hoor je verschil: de slot-a (of -i) van de genitief meervoud is lang.",
      "Meestal -a; -i bij vrouwelijk op een medeklinker."],
    ["Wat is de 'vluchtige a'? Geef een voorbeeld.",
      "Een a die in de ene vorm tussen twee medeklinkers staat en in de andere verdwijnt.\n\n- [[pas]] hond → genitief [[psa]]: de a verdwijnt zodra er een uitgang komt.\n- [[devojka]] meisje → genitief meervoud [[devojaka]]: de a verschijnt juist.\n\nDe a breekt een lastige medeklinkergroep aan het woordeinde of in de genitief meervoud.",
      "Een a die verschijnt of verdwijnt tussen medeklinkers; één goed voorbeeld is genoeg."],
    ["Wanneer krijgt een mannelijk woord -ov- of -ev- in het meervoud?",
      "Meestal bij woorden van één lettergreep.\n\n- harde stam ((-ov-)): [[grad]] → [[gradovi]]\n- zachte stam ((-ev-)): [[muž]] echtgenoot → [[muževi]]\n\nHet tussenstuk blijft in alle naamvallen van het meervoud staan: [[gradova, gradovima, gradove]]. Er zijn uitzonderingen, zoals [[zub]] tand → [[zubi]].",
      "Eenlettergrepige woorden; -ov- na harde, -ev- na zachte stam."],
    ["Wat gebeurt er met k, g en h vóór de uitgang -i in [[ruka]] → datief en [[vojnik]] → meervoud?",
      "Ze veranderen: k → c, g → z, h → s. Dit heet sibilarisatie.\n\n- [[ruka]] hand → datief [[ruci]]\n- [[knjiga]] boek → datief [[knjizi]]\n- [[vojnik]] soldaat → meervoud [[vojnici]]\n\nDit gebeurt in de datief/locatief enkelvoud van vrouwelijke woorden en in het mannelijke meervoud op ((-i)) en ((-ima)). Namen en sommige woorden doen niet mee.",
      "k→c, g→z, h→s; dus ruci en vojnici."],
    ["Wat gebeurt er met k, g en h vóór de vocatief op -e, zoals bij [[čovek]] en [[Bog]]?",
      "Ze veranderen: k → č, g → ž, h → š. Dit heet palatalisatie.\n\n- [[čovek]] mens → [[čoveče!]]\n- [[Bog]] God → [[Bože!]]\n- [[duh]] geest → [[duše!]]\n\nVerwar dit niet met de verandering vóór ((-i)): daar wordt k een c.",
      "k→č, g→ž, h→š; čoveče en Bože."],
    ["Wat is het verschil tussen [[Idem u grad.]] en [[Živim u gradu.]]?",
      "[[Idem u grad.]] Ik ga naar de stad: beweging, dus accusatief.\n[[Živim u gradu.]] Ik woon in de stad: plaats, dus locatief.\n\nNa [[u]] en [[na]] kies je zelf de naamval:\n- waarheen? → accusatief\n- waar? → locatief",
      "Beweging = accusatief, plaats = locatief."],
    ["Noem voorzetsels waar altijd een genitief na komt.",
      "- [[iz]] uit\n- [[od]] van, vanaf\n- [[do]] tot\n- [[bez]] zonder\n- [[blizu]] dicht bij\n- [[kod]] bij\n- [[ispred]] voor (plaats)\n- [[iza]] achter\n- [[iznad]] boven\n\nVoorbeeld: [[bez žene]] zonder de vrouw. De meeste Servische voorzetsels horen bij de genitief; twijfel je, dan is dat de beste gok.",
      "Minstens drie goede: iz, od, do, bez, blizu, kod, ispred, iza, iznad, pored, oko, posle, pre..."],
    ["Wanneer gebruik je [[s/sa]] bij de instrumentalis en wanneer niet?",
      "Wel bij gezelschap: [[Putujem sa prijateljem.]] Ik reis met een vriend.\nNiet bij een middel of gereedschap: [[Pišem olovkom.]] Ik schrijf met een potlood.\n\nIn het Nederlands staat twee keer 'met'. In het Servisch drukt de uitgang het middel al uit.\n\n[[sa]] is verplicht vóór s, z, š en ž: [[sa ženom]]. In de spreektaal hoor je het bijna overal.",
      "Wel bij samen met iemand, niet bij het middel/gereedschap."],
    ["Welke vorm van het naamwoord komt na 1, na 2-4 en na 5 of meer?",
      "- 1: nominatief enkelvoud, [[jedan grad]]\n- 2, 3, 4: bij mannelijk en onzijdig een vorm gelijk aan de genitief enkelvoud, [[dva grada]]; bij vrouwelijk op ((-a)) een vorm op ((-e)), [[dve žene]]\n- 5 en meer: genitief meervoud, [[pet gradova]]\n\nHet laatste woord van het getal telt: 21 is [[dvadeset jedan grad]]. Maar 11 tot en met 14 krijgen de genitief meervoud: [[dvanaest gradova]]. De nominatief geldt hier als het geheel onderwerp is.",
      "1: enkelvoud; 2-4: vorm als genitief enkelvoud; 5+: genitief meervoud."],
    ["Welke naamval komt er na [[nema]] (er is geen) en na [[mnogo]] (veel)?",
      "Na allebei de genitief.\n\n- [[Nema konobara.]] Er is geen ober.\n- [[mnogo žena]] veel vrouwen\n\n[[nema]] geeft afwezigheid aan, [[mnogo]] een hoeveelheid 'van' iets. Na [[mnogo]] staat een telbaar woord in het meervoud, een stof in het enkelvoud: [[mnogo vode]] veel water.",
      "Genitief."],
  ]],
];

// ── Typen ───────────────────────────────────────────────────────────────────
const CASES = [
  ["N", "nominatief"], ["G", "genitief"], ["D", "datief"], ["A", "accusatief"],
  ["V", "vocatief"], ["I", "instrumentalis"], ["L", "locatief"],
];
// s = [nl, sr, waarom, …andere goede zinnen] in de volgorde van CASES.
const TYPES = [
  {
    lemma: "grad", nl: "stad", name: "Mannelijk, onbezield: grad (stad)", stem: "grad",
    sg: "grad grada gradu grad grade gradom gradu", pl: "gradovi gradova gradovima gradove gradovi gradovima gradovima",
    recognise: "[[grad]] is mannelijk, want het eindigt op een medeklinker. Het is onbezield (een ding) en heeft een harde stam.\n\nGevolgen:\n- accusatief enkelvoud = nominatief: [[grad]]\n- instrumentalis op ((-om)): [[gradom]]\n- één lettergreep, dus ((-ov-)) in het meervoud: [[gradovi]]\n\nZo gaan ook: [[most]] brug, [[voz]] trein, [[brod]] schip.",
    recNote: "Mannelijk, onbezield (harde stam). Gevolg: accusatief = nominatief; -ov- in het meervoud.",
    trap: ["Waarom is het [[Vidim grad.]] en niet [[Vidim grada.]]?", "Omdat [[grad]] onbezield is.\n\nBij mannelijke dingen is de accusatief enkelvoud gelijk aan de nominatief: [[Vidim grad.]] Alleen bij mensen en dieren neemt de accusatief de vorm van de genitief over: [[Vidim konobara.]] Ik zie de ober.", "Onbezield/ding: accusatief = nominatief."],
    sgS: [
      ["De stad is groot.", "Grad je velik.", "De stad is het onderwerp. [[velik]] is mannelijk, omdat [[grad]] mannelijk is."],
      ["Ik kom uit de stad.", "Dolazim iz grada.", "Na [[iz]] uit komt altijd de genitief.", "Ja dolazim iz grada.", "Ja sam iz grada.", "Iz grada sam."],
      ["Wij gaan richting de stad.", "Idemo ka gradu.", "Na [[ka]] richting komt de datief. [[prema gradu]] kan ook. Je komt dichterbij, maar zegt niet dat je er naar binnen gaat; dat is [[u grad]].", "Idemo prema gradu.", "Mi idemo ka gradu.", "Mi idemo prema gradu.", "Idemo k gradu."],
      ["Ik zie de stad.", "Vidim grad.", "De stad is het lijdend voorwerp. Het woord is mannelijk en onbezield, dus de accusatief is gelijk aan de nominatief.", "Ja vidim grad."],
      ["Stad, word wakker!", "Grade, probudi se!", "Je spreekt de stad aan. Mannelijk met een harde stam krijgt in de vocatief ((-e)). [[probudi se]] is de gebiedende wijs voor één persoon."],
      ["Het vliegtuig is boven de stad. (gebruik [[nad]])", "Avion je nad gradom.", "Na [[nad]] boven, bij een plaats, komt de instrumentalis. Met [[iznad]] zou het een genitief zijn: [[iznad grada]]."],
      ["Ik woon in de stad.", "Živim u gradu.", "[[u]] in, zonder beweging (waar?), dus locatief.", "Ja živim u gradu."],
    ],
    plS: [
      ["De steden zijn groot.", "Gradovi su veliki.", "De steden zijn het onderwerp. Een woord van één lettergreep krijgt ((-ov-)) vóór de meervoudsuitgang ((-i))."],
      ["Er zijn hier veel steden.", "Ovde ima mnogo gradova.", "Na [[mnogo]] veel komt de genitief meervoud. [[ima]] er zijn blijft enkelvoud.", "Ovde ima puno gradova.", "Ima mnogo gradova ovde.", "Ima puno gradova ovde."],
      ["De treinen gaan richting de steden.", "Vozovi idu ka gradovima.", "Na [[ka]] richting komt de datief. Meervoud: ((-ov-)) + ((-ima)).", "Vozovi idu prema gradovima."],
      ["Ik zie de steden.", "Vidim gradove.", "Lijdend voorwerp. In het mannelijk meervoud is de accusatief altijd ((-e)), ook bij dingen.", "Ja vidim gradove."],
      ["Steden, word wakker!", "Gradovi, probudite se!", "Aanspreken. In het meervoud is de vocatief gelijk aan de nominatief. [[probudite se]] is de gebiedende wijs voor meerdere personen."],
      ["Het vliegtuig vliegt boven de steden. (gebruik [[nad]])", "Avion leti nad gradovima.", "Na [[nad]] boven komt hier de instrumentalis. De vorm is gelijk aan de datief meervoud."],
      ["Wij wonen in de steden.", "Živimo u gradovima.", "[[u]] in, zonder beweging (waar?), dus locatief. De vorm is gelijk aan de datief en instrumentalis meervoud.", "Mi živimo u gradovima."],
    ],
  },
  {
    lemma: "konobar", nl: "ober", name: "Mannelijk, bezield: konobar (ober)", stem: "konobar",
    sg: "konobar konobara konobaru konobara konobare konobarom konobaru", pl: "konobari konobara konobarima konobare konobari konobarima konobarima",
    recognise: "[[konobar]] is mannelijk, want het eindigt op een medeklinker. Het is bezield (een persoon) en heeft een harde stam.\n\nGevolgen:\n- accusatief enkelvoud = genitief: [[konobara]]\n- vocatief op ((-e)): [[konobare]]\n- meer dan één lettergreep, dus geen ((-ov-)): [[konobari]]\n\nZo gaan ook: [[doktor]] dokter, [[profesor]] leraar.",
    recNote: "Mannelijk, bezield (harde stam). Gevolg: accusatief enkelvoud = genitief enkelvoud.",
    trap: ["De vorm [[konobara]] kan drie dingen zijn. Welke?", "- genitief enkelvoud: [[bez konobara]] zonder de ober\n- accusatief enkelvoud: [[Zovem konobara.]] Ik roep de ober.\n- genitief meervoud: [[pet konobara]] vijf obers\n\nDe accusatief leent de genitief omdat het woord bezield is. De genitief meervoud schrijf je hetzelfde, maar de slot-a is lang.", "Genitief enkelvoud, accusatief enkelvoud, genitief meervoud."],
    sgS: [
      ["De ober werkt.", "Konobar radi.", "De ober is het onderwerp."],
      ["Er is geen ober.", "Nema konobara.", "Na [[nema]] er is geen komt de genitief: iets is afwezig."],
      ["Ik geef geld aan de ober.", "Dajem novac konobaru.", "De ober ontvangt het geld: meewerkend voorwerp, dus datief. 'Aan' vertaal je niet; dat zit in ((-u)). [[novac]] geld is de accusatief.", "Dajem konobaru novac.", "Ja dajem novac konobaru.", "Dajem pare konobaru.", "Dajem konobaru pare."],
      ["Ik roep de ober.", "Zovem konobara.", "Lijdend voorwerp. Het woord is mannelijk en bezield, dus de accusatief is gelijk aan de genitief.", "Ja zovem konobara."],
      ["Ober, de rekening alstublieft!", "Konobare, račun, molim!", "Je spreekt de ober aan. Harde stam, dus ((-e)). [[račun]] rekening is onbezield en verandert niet in de accusatief.", "Konobare, račun, molim vas!", "Konobare, molim račun!", "Konobare, molim vas račun!"],
      ["Ik praat met de ober.", "Razgovaram sa konobarom.", "Samen met iemand: [[sa]] + instrumentalis. Harde stam, dus ((-om)).", "Razgovaram s konobarom.", "Pričam sa konobarom.", "Pričam s konobarom.", "Ja razgovaram sa konobarom.", "Ja pričam sa konobarom."],
      ["Wij praten over de ober.", "Pričamo o konobaru.", "[[o]] over in de betekenis 'praten over' krijgt de locatief. De vorm is gelijk aan de datief.", "Razgovaramo o konobaru.", "Govorimo o konobaru.", "Mi pričamo o konobaru."],
    ],
    plS: [
      ["De obers werken.", "Konobari rade.", "De obers zijn het onderwerp. Mannelijk meervoud op ((-i)), zonder ((-ov-)) omdat het woord meer dan één lettergreep heeft."],
      ["Hier werken vijf obers.", "Ovde radi pet konobara.", "Na 5 tot en met 20 komt de genitief meervoud. Het werkwoord staat dan in het enkelvoud: [[radi]].", "Pet konobara radi ovde.", "Pet konobara ovde radi.", "Ovde pet konobara radi."],
      ["Ik geef geld aan de obers.", "Dajem novac konobarima.", "De obers ontvangen het geld: datief. Meervoud op ((-ima)).", "Dajem konobarima novac.", "Ja dajem novac konobarima.", "Dajem pare konobarima.", "Dajem konobarima pare."],
      ["Ik roep de obers.", "Zovem konobare.", "Lijdend voorwerp. In het meervoud is de mannelijke accusatief ((-e)); bezield of onbezield maakt daar niet uit.", "Ja zovem konobare."],
      ["Obers, kom hier!", "Konobari, dođite ovamo!", "Aanspreken. In het meervoud is de vocatief gelijk aan de nominatief.", "Konobari, dođite ovde!"],
      ["Ik praat met de obers.", "Razgovaram sa konobarima.", "Samen met iemand: [[sa]] + instrumentalis. Meervoud op ((-ima)).", "Razgovaram s konobarima.", "Pričam sa konobarima.", "Pričam s konobarima.", "Ja razgovaram sa konobarima.", "Ja pričam sa konobarima."],
      ["Wij praten over de obers.", "Pričamo o konobarima.", "[[o]] over krijgt de locatief. Meervoud op ((-ima)), gelijk aan datief en instrumentalis.", "Razgovaramo o konobarima.", "Govorimo o konobarima.", "Mi pričamo o konobarima."],
    ],
  },
  {
    lemma: "prijatelj", nl: "vriend", name: "Mannelijk, zachte stam: prijatelj (vriend)", stem: "prijatelj",
    sg: "prijatelj prijatelja prijatelju prijatelja prijatelju prijateljem prijatelju", pl: "prijatelji prijatelja prijateljima prijatelje prijatelji prijateljima prijateljima",
    recognise: "[[prijatelj]] is mannelijk en bezield. De stam eindigt op [[lj]] en is dus zacht.\n\nGevolgen:\n- instrumentalis op ((-em)) in plaats van -om: [[prijateljem]]\n- vocatief op ((-u)) in plaats van -e: [[prijatelju]]\n- accusatief = genitief, want bezield: [[prijatelja]]\n\nZo gaan ook: [[učitelj]] onderwijzer, [[roditelj]] ouder.",
    recNote: "Mannelijk met zachte stam (op lj). Gevolg: instrumentalis -em en/of vocatief -u.",
    trap: ["Bij [[prijatelj]] hebben drie naamvallen in het enkelvoud de vorm [[prijatelju]]. Welke, en hoe houd je ze uit elkaar?", "- datief, zonder voorzetsel of na [[ka]]: [[Pomažem prijatelju.]] Ik help een vriend.\n- locatief, na [[o, u, na]]: [[Pričam o prijatelju.]] Ik vertel over een vriend.\n- vocatief, los in de zin: [[Zdravo, prijatelju!]] Hallo, vriend!\n\nDoor de zachte stam is de vocatief ((-u)); bij een harde stam zou die ((-e)) zijn.", "Datief, locatief, vocatief."],
    sgS: [
      ["Mijn vriend is hier.", "Moj prijatelj je ovde.", "De vriend is het onderwerp. [[moj]] mijn richt zich naar mannelijk enkelvoud.", "Ovde je moj prijatelj."],
      ["Het cadeau is van een vriend. (gekregen van)", "Poklon je od prijatelja.", "Na [[od]] van, afkomstig van, komt altijd de genitief."],
      ["Ik help een vriend.", "Pomažem prijatelju.", "[[pomagati]] helpen krijgt een datief: je geeft hulp áán iemand. In het Nederlands lijkt het een gewoon lijdend voorwerp.", "Ja pomažem prijatelju."],
      ["Ik wacht op een vriend.", "Čekam prijatelja.", "[[čekati]] wachten op krijgt een gewoon lijdend voorwerp, zonder voorzetsel. Bezield mannelijk, dus accusatief = genitief.", "Ja čekam prijatelja."],
      ["Hallo, vriend!", "Zdravo, prijatelju!", "Aanspreken. Zachte stam, dus vocatief op ((-u))."],
      ["Ik reis met een vriend.", "Putujem sa prijateljem.", "Samen met iemand: [[sa]] + instrumentalis. Zachte stam, dus ((-em)) en niet -om.", "Putujem s prijateljem.", "Ja putujem sa prijateljem."],
      ["Ik vertel over een vriend.", "Pričam o prijatelju.", "[[o]] over krijgt de locatief. De vorm is gelijk aan de datief.", "Ja pričam o prijatelju.", "Govorim o prijatelju."],
    ],
    plS: [
      ["Mijn vrienden zijn hier.", "Moji prijatelji su ovde.", "De vrienden zijn het onderwerp. [[moji]] is het mannelijk meervoud van mijn.", "Ovde su moji prijatelji."],
      ["Ik heb veel vrienden.", "Imam mnogo prijatelja.", "Na [[mnogo]] veel komt de genitief meervoud. Geschreven gelijk aan de genitief enkelvoud, uitgesproken met een lange slot-a.", "Imam puno prijatelja.", "Ja imam mnogo prijatelja."],
      ["Ik help vrienden.", "Pomažem prijateljima.", "[[pomagati]] helpen krijgt een datief. Meervoud op ((-ima)).", "Ja pomažem prijateljima."],
      ["Ik wacht op vrienden.", "Čekam prijatelje.", "[[čekati]] wachten op krijgt een lijdend voorwerp. Mannelijk meervoud in de accusatief: ((-e)).", "Ja čekam prijatelje."],
      ["Hallo, vrienden!", "Zdravo, prijatelji!", "Aanspreken. In het meervoud is de vocatief gelijk aan de nominatief."],
      ["Ik reis met vrienden.", "Putujem sa prijateljima.", "Samen met: [[sa]] + instrumentalis. In het meervoud maakt hard of zacht niet uit: altijd ((-ima)).", "Putujem s prijateljima.", "Ja putujem sa prijateljima."],
      ["Ik vertel over vrienden.", "Pričam o prijateljima.", "[[o]] over krijgt de locatief. Meervoud op ((-ima)).", "Ja pričam o prijateljima.", "Govorim o prijateljima."],
    ],
  },
  {
    lemma: "selo", nl: "dorp", name: "Onzijdig op -o: selo (dorp)", stem: "sel",
    sg: "selo sela selu selo selo selom selu", pl: "sela sela selima sela sela selima selima",
    recognise: "[[selo]] is onzijdig, want het eindigt op ((-o)). De stam is [[sel]].\n\nGevolgen:\n- nominatief, accusatief en vocatief zijn gelijk: [[selo]], meervoud [[sela]]\n- de andere naamvallen in het enkelvoud gaan als bij mannelijk: [[sela, selu, selom]]\n\nZo gaan ook: [[pivo]] bier, [[mesto]] plaats, [[vino]] wijn.",
    recNote: "Onzijdig (op -o). Gevolg: nominatief = accusatief = vocatief.",
    trap: ["Wat kan de vorm [[sela]] allemaal zijn?", "- genitief enkelvoud: [[iz sela]] uit het dorp\n- nominatief, accusatief en vocatief meervoud: [[Sela su mala.]] De dorpen zijn klein.\n- genitief meervoud: [[malo sela]] weinig dorpen\n\nHet voorzetsel, het werkwoord of een hoeveelheidswoord maakt duidelijk welke vorm het is.", "Genitief enkelvoud, het meervoud (nominatief/accusatief/vocatief) en genitief meervoud."],
    sgS: [
      ["Het dorp is klein.", "Selo je malo.", "Het dorp is het onderwerp. [[malo]] is onzijdig, omdat [[selo]] onzijdig is."],
      ["Zij komt uit het dorp.", "Ona dolazi iz sela.", "Na [[iz]] uit komt altijd de genitief.", "Dolazi iz sela.", "Ona je iz sela."],
      ["De bus rijdt richting het dorp.", "Autobus ide ka selu.", "Na [[ka]] richting komt de datief. [[prema selu]] kan ook.", "Autobus ide prema selu.", "Autobus vozi ka selu.", "Autobus vozi prema selu."],
      ["Wij gaan naar het dorp. (gebruik [[u]])", "Idemo u selo.", "[[u]] met beweging (waarheen?), dus accusatief. Onzijdig: gelijk aan de nominatief.", "Mi idemo u selo."],
      ["Mijn dorp, ik hou van je!", "Selo moje, volim te!", "Je spreekt het dorp aan. Onzijdig: de vocatief is gelijk aan de nominatief. [[moje]] achter het woord klinkt hier extra warm.", "Moje selo, volim te!"],
      ["De mist hangt boven het dorp. (gebruik [[nad]])", "Magla je nad selom.", "Na [[nad]] boven, bij een plaats, komt de instrumentalis. Harde stam, dus ((-om)). Letterlijk: de mist is boven het dorp."],
      ["Ik woon in het dorp. (gebruik [[u]])", "Živim u selu.", "[[u]] zonder beweging (waar?), dus locatief. Let op: [[na selu]] betekent op het platteland.", "Ja živim u selu."],
    ],
    plS: [
      ["De dorpen zijn klein.", "Sela su mala.", "De dorpen zijn het onderwerp. Onzijdig meervoud op ((-a)), ook bij het bijvoeglijk naamwoord: [[mala]]."],
      ["Er zijn hier weinig dorpen.", "Ovde ima malo sela.", "Na [[malo]] weinig komt de genitief meervoud. Hier is [[malo]] een hoeveelheidswoord, niet 'klein'.", "Ima malo sela ovde."],
      ["De bussen rijden richting de dorpen.", "Autobusi idu ka selima.", "Na [[ka]] richting komt de datief. Meervoud op ((-ima)).", "Autobusi idu prema selima.", "Autobusi voze ka selima.", "Autobusi voze prema selima."],
      ["Ik zie de dorpen.", "Vidim sela.", "Lijdend voorwerp. Onzijdig: accusatief = nominatief, ook in het meervoud.", "Ja vidim sela."],
      ["Mijn dorpen, ik hou van jullie!", "Sela moja, volim vas!", "Aanspreken. In het meervoud is de vocatief gelijk aan de nominatief.", "Moja sela, volim vas!"],
      ["De mist hangt boven de dorpen. (gebruik [[nad]])", "Magla je nad selima.", "Na [[nad]] boven komt hier de instrumentalis. Meervoud op ((-ima))."],
      ["Mensen wonen in dorpen. (gebruik [[u]])", "Ljudi žive u selima.", "[[u]] zonder beweging (waar?), dus locatief. Meervoud op ((-ima)). [[ljudi]] mensen is het onderwerp."],
    ],
  },
  {
    lemma: "more", nl: "zee", name: "Onzijdig op -e: more (zee)", stem: "mor",
    sg: "more mora moru more more morem moru", pl: "mora mora morima mora mora morima morima",
    recognise: "[[more]] is onzijdig, want het eindigt op ((-e)). De stam is [[mor]].\n\nHet gaat als [[selo]], met één verschil: de instrumentalis enkelvoud is ((-em)): [[morem]].\n\nZo gaan ook: [[polje]] veld en [[sunce]] zon.",
    recNote: "Onzijdig (op -e), verbuigt als selo maar instrumentalis op -em.",
    trap: ["Wat is het enige verschil in uitgangen tussen [[selo]] en [[more]], buiten de woordenboekvorm zelf?", "De instrumentalis enkelvoud: [[selom]] tegenover [[morem]].\n\nOnthoud: woorden op ((-o)) krijgen ((-om)), woorden op ((-e)) krijgen ((-em)). De klinker van de woordenboekvorm komt dus terug. Uitzondering: woorden met een extra n of t, zoals [[ime]] → [[imenom]]. Alle andere uitgangen zijn gelijk.", "Instrumentalis enkelvoud: -om tegenover -em."],
    sgS: [
      ["De zee is blauw.", "More je plavo.", "De zee is het onderwerp. [[plavo]] is onzijdig, omdat [[more]] onzijdig is."],
      ["De stad is dicht bij de zee.", "Grad je blizu mora.", "Na [[blizu]] dicht bij komt altijd de genitief."],
      ["Wij gaan richting de zee.", "Idemo ka moru.", "Na [[ka]] richting komt de datief. [[prema moru]] kan ook. 'Naar zee' als bestemming is [[na more]], met een accusatief.", "Idemo prema moru.", "Mi idemo ka moru.", "Mi idemo prema moru."],
      ["Ik hou van de zee.", "Volim more.", "[[voleti]] houden van krijgt een gewoon lijdend voorwerp, zonder voorzetsel. Onzijdig: accusatief = nominatief.", "Ja volim more."],
      ["Hallo, zee!", "Zdravo, more!", "Aanspreken. Onzijdig: vocatief = nominatief."],
      ["De zon is boven de zee. (gebruik [[nad]])", "Sunce je nad morem.", "Na [[nad]] boven, bij een plaats, komt de instrumentalis. Woorden op ((-e)) krijgen ((-em))."],
      ["Het schip is op zee.", "Brod je na moru.", "[[na]] op, zonder beweging (waar?), dus locatief."],
    ],
    plS: [
      ["De zeeën zijn diep.", "Mora su duboka.", "De zeeën zijn het onderwerp. Onzijdig meervoud op ((-a)), ook bij [[duboka]] diep."],
      ["Er zijn veel zeeën.", "Ima mnogo mora.", "Na [[mnogo]] veel komt de genitief meervoud. Die is hier gelijk geschreven aan de nominatief meervoud.", "Ima puno mora.", "Postoji mnogo mora.", "Postoji puno mora."],
      ["De rivieren stromen richting de zeeën.", "Reke teku ka morima.", "Na [[ka]] richting komt de datief. Meervoud op ((-ima)).", "Reke teku prema morima."],
      ["Ik zie de zeeën.", "Vidim mora.", "Lijdend voorwerp. Onzijdig: accusatief = nominatief.", "Ja vidim mora."],
      ["Hallo, zeeën!", "Zdravo, mora!", "Aanspreken. In het meervoud is de vocatief gelijk aan de nominatief."],
      ["De wolken zijn boven de zeeën. (gebruik [[nad]])", "Oblaci su nad morima.", "Na [[nad]] boven komt hier de instrumentalis. Meervoud op ((-ima)); het verschil met ((-em)) zie je alleen in het enkelvoud."],
      ["De schepen zijn op de zeeën.", "Brodovi su na morima.", "[[na]] op, zonder beweging (waar?), dus locatief. [[brodovi]] heeft net als [[gradovi]] het tussenstuk ((-ov-))."],
    ],
  },
  {
    lemma: "ime", nl: "naam", name: "Onzijdig met extra -n-: ime (naam)", stem: "imen",
    sg: "ime imena imenu ime ime imenom imenu", pl: "imena imena imenima imena imena imenima imenima",
    recognise: "[[ime]] is onzijdig, want het eindigt op ((-e)). Het bijzondere is dat er een ((-n-)) bij komt zodra er een uitgang volgt: stam [[imen]].\n\n- zonder n: nominatief, accusatief en vocatief enkelvoud, [[ime]]\n- met n: alle andere vormen, [[imena, imenu, imenom]]\n\nZo gaan ook: [[vreme]] tijd → [[vremena]], en [[prezime]] achternaam → [[prezimena]].",
    recNote: "Onzijdig met extra -n- (stam imen-) in alle vormen behalve nominatief/accusatief/vocatief enkelvoud.",
    trap: ["Bij [[ime]] komt er een n bij. Welke letter komt er bij [[dete]] (kind) en [[jaje]] (ei) bij?", "Een t: [[dete]] → genitief [[deteta]], en [[jaje]] → genitief [[jajeta]].\n\nHet principe is hetzelfde als bij [[ime]] → [[imena]]: de stam wordt langer zodra er een uitgang komt. Het meervoud van [[dete]] is onregelmatig: [[deca]] kinderen.", "Een t (deteta, jajeta)."],
    sgS: [
      ["Mijn naam is Ana.", "Moje ime je Ana.", "De naam is het onderwerp. [[moje]] mijn is onzijdig. De korte vorm, zonder n."],
      ["Dit is een brief zonder naam.", "Ovo je pismo bez imena.", "Na [[bez]] zonder komt altijd de genitief. Hier verschijnt de n: [[imen]] + ((-a))."],
      ["Volgens de naam is hij Serviër. (gebruik [[prema]])", "Prema imenu, on je Srbin.", "Na [[prema]] volgens komt de datief. Stam [[imen]] + ((-u)).", "Prema imenu je Srbin.", "On je prema imenu Srbin."],
      ["Ik weet jouw naam.", "Znam tvoje ime.", "Lijdend voorwerp. Onzijdig: accusatief = nominatief, dus de korte vorm zonder n.", "Ja znam tvoje ime.", "Znam ti ime.", "Znam vaše ime."],
      ["Vaarwel, naam!", "Zbogom, ime!", "Aanspreken. Onzijdig: vocatief = nominatief. Een kunstmatige zin, want een naam spreek je zelden aan; het gaat om de vorm."],
      ["Ik ben tevreden met de naam.", "Zadovoljan sam imenom.", "Na [[zadovoljan]] tevreden komt de instrumentalis zonder [[sa]]. Stam [[imen]] + ((-om)): door de n is het -om, niet -em. Een vrouw zegt [[zadovoljna sam]].", "Ja sam zadovoljan imenom.", "Zadovoljna sam imenom.", "Ja sam zadovoljna imenom."],
      ["Ik denk na over de naam.", "Razmišljam o imenu.", "[[o]] over krijgt de locatief. Stam [[imen]] + ((-u)), gelijk aan de datief.", "Ja razmišljam o imenu."],
    ],
    plS: [
      ["De namen zijn mooi.", "Imena su lepa.", "De namen zijn het onderwerp. Stam [[imen]] + onzijdig meervoud ((-a))."],
      ["Dit is een lijst met namen.", "Ovo je spisak imena.", "Een lijst 'van' namen: genitief meervoud, zonder voorzetsel. 'Met' vertaal je hier dus niet met [[sa]].", "Ovo je lista imena."],
      ["Volgens de namen zijn zij Serviërs. (gebruik [[prema]])", "Prema imenima, oni su Srbi.", "Na [[prema]] volgens komt de datief. Meervoud: [[imen]] + ((-ima)).", "Prema imenima su Srbi.", "Oni su prema imenima Srbi."],
      ["Ik schrijf de namen op.", "Zapisujem imena.", "Lijdend voorwerp. Onzijdig: accusatief = nominatief. In het meervoud is de n er altijd.", "Ja zapisujem imena.", "Pišem imena."],
      ["Vaarwel, namen!", "Zbogom, imena!", "Aanspreken. In het meervoud is de vocatief gelijk aan de nominatief. Ook dit is een kunstmatige oefenzin."],
      ["Ik ben tevreden met de namen.", "Zadovoljan sam imenima.", "Na [[zadovoljan]] tevreden komt de instrumentalis zonder [[sa]]. Meervoud op ((-ima)).", "Ja sam zadovoljan imenima.", "Zadovoljna sam imenima.", "Ja sam zadovoljna imenima."],
      ["Wij denken na over de namen.", "Razmišljamo o imenima.", "[[o]] over krijgt de locatief. Meervoud op ((-ima)).", "Mi razmišljamo o imenima."],
    ],
  },
  {
    lemma: "žena", nl: "vrouw", name: "Vrouwelijk op -a: žena (vrouw)", stem: "žen",
    sg: "žena žene ženi ženu ženo ženom ženi", pl: "žene žena ženama žene žene ženama ženama",
    recognise: "[[žena]] is vrouwelijk, want het eindigt op ((-a)). De stam is [[žen]].\n\nGevolgen:\n- genitief op ((-e)), datief en locatief op ((-i)), accusatief op ((-u))\n- in het meervoud ((-ama)) in plaats van -ima\n- bezield of onbezield maakt niets uit\n\nZo gaan ook: [[kuća]] huis, [[voda]] water, [[sestra]] zus. Bij k, g en h verandert de medeklinker vóór ((-i)): [[knjiga]] → [[knjizi]].",
    recNote: "Vrouwelijk op -a. Kenmerkend: accusatief -u, genitief -e of meervoud -ama.",
    trap: ["Wat kan de vorm [[žene]] allemaal zijn, en wat is dan [[žena]]?", "[[žene]] is:\n- genitief enkelvoud: [[bez žene]] zonder de vrouw\n- nominatief, accusatief en vocatief meervoud: [[Žene čitaju.]] De vrouwen lezen.\n\n[[žena]] is:\n- nominatief enkelvoud: [[Žena čita.]] De vrouw leest.\n- genitief meervoud: [[mnogo žena]] veel vrouwen\n\nHet lijkt dus omgekeerd: de vorm op ((-a)) hoort ook bij 'veel vrouwen'.", "žene: genitief enkelvoud en nominatief/accusatief/vocatief meervoud. žena: nominatief enkelvoud en genitief meervoud."],
    sgS: [
      ["De vrouw leest.", "Žena čita.", "De vrouw is het onderwerp."],
      ["Ik ga zonder de vrouw.", "Idem bez žene.", "Na [[bez]] zonder komt altijd de genitief. Vrouwelijk op ((-a)) krijgt daar ((-e)).", "Ja idem bez žene."],
      ["Ik geef de vrouw een boek.", "Dajem ženi knjigu.", "De vrouw ontvangt iets: datief op ((-i)). Het boek is het lijdend voorwerp: accusatief [[knjigu]].", "Dajem knjigu ženi.", "Ja dajem ženi knjigu.", "Ja dajem knjigu ženi."],
      ["Ik zie de vrouw.", "Vidim ženu.", "Lijdend voorwerp. Vrouwelijk op ((-a)) heeft een eigen accusatief op ((-u)).", "Ja vidim ženu."],
      ["Vrouw, waar ben je?", "Ženo, gde si?", "Aanspreken. Vrouwelijk op ((-a)) krijgt meestal ((-o)). Bij voornamen gebruik je vaak gewoon de nominatief: [[Ana!]]"],
      ["Ik praat met de vrouw.", "Razgovaram sa ženom.", "Samen met iemand: [[sa]] + instrumentalis. Vrouwelijk op ((-a)) krijgt altijd ((-om)), ook na een zachte stam. [[sa]] is verplicht vóór ž.", "Pričam sa ženom.", "Ja razgovaram sa ženom.", "Ja pričam sa ženom."],
      ["Wij praten over de vrouw.", "Pričamo o ženi.", "[[o]] over krijgt de locatief. De vorm is gelijk aan de datief.", "Razgovaramo o ženi.", "Govorimo o ženi.", "Mi pričamo o ženi."],
    ],
    plS: [
      ["De vrouwen lezen.", "Žene čitaju.", "De vrouwen zijn het onderwerp. Vrouwelijk op ((-a)) krijgt in het meervoud ((-e))."],
      ["Hier werken veel vrouwen.", "Ovde radi mnogo žena.", "Na [[mnogo]] veel komt de genitief meervoud. Het werkwoord staat in het enkelvoud: [[radi]].", "Ovde radi puno žena.", "Mnogo žena radi ovde.", "Mnogo žena ovde radi.", "Puno žena radi ovde.", "Puno žena ovde radi."],
      ["Ik geef de vrouwen een boek.", "Dajem ženama knjigu.", "De vrouwen ontvangen iets: datief. Vrouwelijk op ((-a)) krijgt in het meervoud ((-ama)).", "Dajem knjigu ženama.", "Ja dajem ženama knjigu.", "Ja dajem knjigu ženama."],
      ["Ik zie de vrouwen.", "Vidim žene.", "Lijdend voorwerp. In het vrouwelijk meervoud is de accusatief gelijk aan de nominatief.", "Ja vidim žene."],
      ["Vrouwen, waar zijn jullie?", "Žene, gde ste?", "Aanspreken. In het meervoud is de vocatief gelijk aan de nominatief."],
      ["Ik praat met de vrouwen.", "Razgovaram sa ženama.", "Samen met iemand: [[sa]] + instrumentalis. Meervoud op ((-ama)).", "Pričam sa ženama.", "Ja razgovaram sa ženama.", "Ja pričam sa ženama."],
      ["Wij praten over de vrouwen.", "Pričamo o ženama.", "[[o]] over krijgt de locatief. Meervoud op ((-ama)), gelijk aan datief en instrumentalis.", "Razgovaramo o ženama.", "Govorimo o ženama.", "Mi pričamo o ženama."],
    ],
  },
  {
    lemma: "reč", nl: "woord", name: "Vrouwelijk op een medeklinker: reč (woord)", stem: "reč",
    sg: "reč reči reči reč reči rečju reči", pl: "reči reči rečima reči reči rečima rečima",
    recognise: "[[reč]] is vrouwelijk, ook al eindigt het op een medeklinker. Dat zie je aan het bijvoeglijk naamwoord: [[kratka reč]] een kort woord.\n\nGevolgen:\n- bijna alle uitgangen zijn ((-i))\n- accusatief enkelvoud = nominatief: [[reč]]\n- instrumentalis enkelvoud op ((-ju)) of ((-i)): [[rečju]] of [[reči]]\n\nZo gaan ook: [[noć]] nacht, [[stvar]] ding, [[ljubav]] liefde.",
    recNote: "Vrouwelijk op een medeklinker. Gevolg: bijna overal -i, accusatief = nominatief.",
    trap: ["Welke vormen van [[reč]] eindigen NIET op alleen een -i?", "- [[reč]]: nominatief en accusatief enkelvoud\n- [[rečju]]: instrumentalis enkelvoud (al mag [[reči]] daar ook)\n- [[rečima]]: datief, instrumentalis en locatief meervoud\n\nAlle andere vormen zijn [[reči]]. Leer dus de uitzonderingen, dan weet je de rest.", "reč (nominatief/accusatief enkelvoud), rečju (instrumentalis), rečima (datief/instrumentalis/locatief meervoud)."],
    sgS: [
      ["Het woord is kort.", "Reč je kratka.", "Het woord is het onderwerp. [[kratka]] kort is vrouwelijk en verraadt dat [[reč]] vrouwelijk is."],
      ["Ik ken de betekenis van het woord.", "Znam značenje reči.", "'Van het woord' is een genitief zonder voorzetsel.", "Ja znam značenje reči."],
      ["Ik voeg een letter toe aan het woord.", "Dodajem slovo reči.", "Je voegt iets toe áán het woord: datief. [[slovo]] letter is het lijdend voorwerp.", "Dodajem reči slovo.", "Ja dodajem slovo reči."],
      ["Ik schrijf het woord.", "Pišem reč.", "Lijdend voorwerp. Bij vrouwelijk op een medeklinker is de accusatief gelijk aan de nominatief, dus niet -u zoals bij [[ženu]].", "Ja pišem reč."],
      ["Woord, waar ben je?", "Reči, gde si?", "Aanspreken. Vrouwelijk op een medeklinker krijgt in de vocatief ((-i))."],
      ["De zin begint met dat woord.", "Rečenica počinje tom rečju.", "Iets begint met iets: instrumentalis zonder [[sa]]. De uitgang is ((-ju)); [[tom reči]] is ook goed. [[tom]] dat is de vrouwelijke instrumentalis.", "Rečenica počinje tom reči.", "Rečenica počinje sa tom rečju.", "Rečenica počinje sa tom reči.", "Rečenica počinje s tom rečju."],
      ["Wij praten over het woord.", "Pričamo o reči.", "[[o]] over krijgt de locatief. De vorm is gelijk aan de datief.", "Razgovaramo o reči.", "Govorimo o reči.", "Mi pričamo o reči."],
    ],
    plS: [
      ["De woorden zijn kort.", "Reči su kratke.", "De woorden zijn het onderwerp. Meervoud op ((-i)); het bijvoeglijk naamwoord [[kratke]] is gewoon vrouwelijk meervoud op ((-e))."],
      ["Ik ken veel woorden.", "Znam mnogo reči.", "Na [[mnogo]] veel komt de genitief meervoud. Dit type krijgt daar ((-i)) en geen -a.", "Znam puno reči.", "Ja znam mnogo reči."],
      ["Ik voeg letters toe aan de woorden.", "Dodajem slova rečima.", "Je voegt iets toe áán de woorden: datief. Meervoud op ((-ima)), niet -ama. [[slova]] letters is het lijdend voorwerp.", "Dodajem rečima slova.", "Ja dodajem slova rečima."],
      ["Ik schrijf de woorden.", "Pišem reči.", "Lijdend voorwerp. In het meervoud is de accusatief gelijk aan de nominatief.", "Ja pišem reči."],
      ["Woorden, waar zijn jullie?", "Reči, gde ste?", "Aanspreken. In het meervoud is de vocatief gelijk aan de nominatief. Alleen [[ste]] laat hier zien dat het meervoud is."],
      ["De zinnen beginnen met die woorden.", "Rečenice počinju tim rečima.", "Iets begint met iets: instrumentalis zonder [[sa]]. Meervoud op ((-ima)); [[tim]] die staat in dezelfde naamval.", "Rečenice počinju sa tim rečima.", "Rečenice počinju s tim rečima."],
      ["Wij praten over de woorden.", "Pričamo o rečima.", "[[o]] over krijgt de locatief. Meervoud op ((-ima)), gelijk aan datief en instrumentalis.", "Razgovaramo o rečima.", "Govorimo o rečima.", "Mi pričamo o rečima."],
    ],
  },
];

// ── Opbouw ──────────────────────────────────────────────────────────────────
const blocks = [];
const cards = [];
function block(name, { parent = null, after = [] } = {}) {
  const b = { id: randomUUID(), name, depends_on: after };
  if (parent) b.parent_id = parent;
  blocks.push(b);
  return b.id;
}
const grammar = (blockId, [q, a, notes]) =>
  cards.push({ block_id: blockId, question: inQ(q), answer: inA(a), speech: null, check: { notes } });

let prev = [];
for (const [name, list] of GENERAL) {
  const id = block(name, { after: prev });
  for (const c of list) grammar(id, c);
  prev = [id];
}

const words = (s) => s.toLowerCase().split(/[^\p{L}]+/u).filter(Boolean);
TYPES.forEach((t, n) => {
  const top = block(`${n + 4}. ${t.name}`, { after: prev });
  const rules = block(`Regels: ${t.lemma}`, { parent: top });
  const sgB = block(`Zinnen enkelvoud: ${t.lemma}`, { parent: top, after: [rules] });
  const plB = block(`Zinnen meervoud: ${t.lemma}`, { parent: top, after: [sgB] });

  const ending = (f) => (f === t.stem ? "geen uitgang" : f.startsWith(t.stem) ? `((-${f.slice(t.stem.length)}))` : "korte vorm, zonder n");
  const rows = (forms) => forms.map((f, i) => `- ${CASES[i][1]}: [[${f}]], ${ending(f)}`).join("\n");
  const sg = t.sg.split(" "), pl = t.pl.split(" ");
  if (sg.length !== 7 || pl.length !== 7) throw new Error(`${t.lemma}: geen 7 vormen`);

  grammar(rules, [`Wat voor type naamwoord is [[${t.lemma}]] (${t.nl}), en wat betekent dat voor de verbuiging?`, t.recognise, t.recNote]);
  grammar(rules, [`Verbuig [[${t.lemma}]] (${t.nl}) in het enkelvoud, alle zeven naamvallen.`,
    `${rows(sg)}\n\nStam: [[${t.stem}]]. De datief en de locatief zijn gelijk.`,
    `Alle zeven vormen in volgorde N G D A V I L: ${sg.join(", ")}${t.lemma === "reč" ? " (instrumentalis reči ook goed)" : ""}. Latijns of Cyrillisch.`]);
  grammar(rules, [`Verbuig [[${t.lemma}]] (${t.nl}) in het meervoud, alle zeven naamvallen.`,
    `${rows(pl)}\n\nDe vocatief is gelijk aan de nominatief. De datief, instrumentalis en locatief zijn alle drie [[${pl[2]}]].`,
    `Alle zeven vormen in volgorde N G D A V I L: ${pl.join(", ")}. Latijns of Cyrillisch.`]);
  grammar(rules, t.trap);

  for (const [forms, sentences, number, id] of [[sg, t.sgS, "enkelvoud", sgB], [pl, t.plS, "meervoud", plB]]) {
    if (sentences.length !== 7) throw new Error(`${t.lemma} ${number}: ${sentences.length} zinnen`);
    sentences.forEach(([q, s, why, ...alts], i) => {
      const f = forms[i];
      for (const x of [s, ...alts]) {
        const ok = words(x).includes(f) || (f === "rečju" && words(x).includes("reči"));
        if (!ok) throw new Error(`"${x}" mist ${f}`);
      }
      const step = f === t.lemma ? `[[${f}]], gelijk aan de woordenboekvorm` : `[[${t.lemma}]] → [[${f}]], uitgang ${ending(f)}`;
      cards.push({
        block_id: id, question: inQ(q),
        answer: `${sr(s)}\n${sr(cyr(s))}\n\n` + inA(`Naamval: ${CASES[i][1]} ${number}\nVorm: ${step}\n\n${why}`),
        speech: { answer_languages: ["sr"] },
        check: {
          accepted: [s, ...alts].flatMap((x) => [x, cyr(x)]),
          notes: `- Alleen de Servische zin is nodig, geen uitleg. Latijns of Cyrillisch is allebei goed.\n- ${t.nl} moet in de ${CASES[i][1]} ${number} staan: ${f} (${cyr(f)})${f === "rečju" ? ", of reči (речи)" : ""}.\n- Andere woordvolgorde of een goed synoniem voor de overige woorden mag.`,
        },
      });
    });
  }
});

// ── Controle ────────────────────────────────────────────────────────────────
const parsed = parseBlocks(blocks);
if (parsed.error) throw new Error(parsed.error);
for (const c of cards) {
  c.answer_check = cleanAnswerCheck(c.check);
  const err = invalidCardText(c.question, "question") || invalidCardText(c.answer, "answer")
    || invalidAnswerCheck(c.answer_check) || invalidSpeech(c.speech);
  if (err || /\[\[|\]\]|\(\(/.test(c.question + c.answer)) throw new Error(`${err ?? "notatie"}: ${c.question}`);
  if (!/[Ѐ-ӿ]/.test(c.answer)) throw new Error(`geen Cyrillisch: ${c.question}`);
}
if (new Set(cards.map((c) => c.question)).size !== cards.length) throw new Error("dubbele vraag");
console.log(`${cards.length} kaarten in ${parsed.blocks.length} blokken`);
if (process.argv.includes("--print")) for (const c of cards) console.log(`\n### ${c.question}\n${c.answer}`);

// ── Schrijven ───────────────────────────────────────────────────────────────
if (process.argv.includes("--write")) {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    await client.query("BEGIN");
    const { rows: [d] } = await client.query(
      `SELECT d.title, d.blocks, d.user_id, u.username,
              (SELECT COUNT(*)::int FROM cards c WHERE c.deck_id = d.id AND c.deleted_at IS NULL) AS n
         FROM decks d JOIN users u ON u.id = d.user_id
        WHERE d.id = $1 AND d.deleted_at IS NULL FOR UPDATE OF d`, [DECK_ID]);
    if (!d || d.username !== "niels") throw new Error("deck niet gevonden");
    if (d.n > 0 || d.blocks.length > 0) throw new Error(`deck is niet leeg (${d.n} kaarten)`);
    await setStatsActor(client, d.user_id);
    await client.query(`UPDATE decks SET blocks = $2::jsonb WHERE id = $1`, [DECK_ID, JSON.stringify(parsed.blocks)]);
    // created_at oplopend: de volgorde in de editor is die van de lijst.
    for (let i = 0; i < cards.length; i++) {
      const c = cards[i];
      await client.query(
        `INSERT INTO cards (deck_id, question, answer, block_id, answer_check, speech, created_at)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, NOW() - make_interval(secs => $7))`,
        [DECK_ID, c.question, c.answer, c.block_id, JSON.stringify(c.answer_check),
          c.speech ? JSON.stringify(c.speech) : null, (cards.length - i) / 1000]);
    }
    await client.query("COMMIT");
    console.log(`geschreven in "${d.title}"`);
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    console.error(`FOUT, niets opgeslagen: ${e.message}`);
    process.exitCode = 1;
  } finally { await client.end(); }
}
