// Woorden voor het spraaktestdeck (scripts/create_speech_test_deck.js):
// veelgebruikte Servische zelfstandige naamwoorden (ekavisch, Latijns schrift),
// elk in alle zeven naamvallen, enkel- en meervoud. Per vorm één zo simpel
// mogelijke zin waarin de naamval duidelijk is:
//   nl  — de Nederlandse zin
//   sr  — dezelfde zin in het Servisch
//   mix — Nederlands met het Servische zinsdeel erin (voorzetsel + vorm)
// Het script kiest de eerste drie woorden die nog niet in je kaarten staan.

const C = { N: "nominatief", G: "genitief", D: "datief", A: "accusatief", V: "vocatief", I: "instrumentalis", L: "locatief" };

const form = (kase, plural, nl, sr, mix) => ({ case: C[kase], plural, nl, sr, mix });

export const WORDS = [
  {
    lemma: "prijatelj", meaning: "vriend",
    forms: [
      form("N", false, "Dit is een vriend.", "Ovo je prijatelj.", "Dit is prijatelj."),
      form("N", true, "Dit zijn vrienden.", "Ovo su prijatelji.", "Dit zijn prijatelji."),
      form("G", false, "Ik kom van de vriend.", "Dolazim od prijatelja.", "Ik kom od prijatelja."),
      form("G", true, "Ik heb veel vrienden.", "Imam mnogo prijatelja.", "Ik heb mnogo prijatelja."),
      form("D", false, "Ik schrijf aan de vriend.", "Pišem prijatelju.", "Ik schrijf prijatelju."),
      form("D", true, "Ik schrijf aan de vrienden.", "Pišem prijateljima.", "Ik schrijf prijateljima."),
      form("A", false, "Ik zie de vriend.", "Vidim prijatelja.", "Ik zie prijatelja."),
      form("A", true, "Ik zie de vrienden.", "Vidim prijatelje.", "Ik zie prijatelje."),
      form("V", false, "Hallo, vriend!", "Zdravo, prijatelju!", "Hallo, prijatelju!"),
      form("V", true, "Hallo, vrienden!", "Zdravo, prijatelji!", "Hallo, prijatelji!"),
      form("I", false, "Ik wandel met de vriend.", "Šetam sa prijateljem.", "Ik wandel sa prijateljem."),
      form("I", true, "Ik wandel met de vrienden.", "Šetam sa prijateljima.", "Ik wandel sa prijateljima."),
      form("L", false, "Ik praat over de vriend.", "Pričam o prijatelju.", "Ik praat o prijatelju."),
      form("L", true, "Ik praat over de vrienden.", "Pričam o prijateljima.", "Ik praat o prijateljima."),
    ],
  },
  {
    lemma: "kuća", meaning: "huis",
    forms: [
      form("N", false, "Dit is het huis.", "Ovo je kuća.", "Dit is kuća."),
      form("N", true, "Dit zijn de huizen.", "Ovo su kuće.", "Dit zijn kuće."),
      form("G", false, "Ik kom het huis uit.", "Izlazim iz kuće.", "Ik kom iz kuće."),
      form("G", true, "Ik zie veel huizen.", "Vidim mnogo kuća.", "Ik zie mnogo kuća."),
      form("D", false, "Ik loop naar het huis toe.", "Idem ka kući.", "Ik loop ka kući."),
      form("D", true, "We lopen naar de huizen toe.", "Idemo ka kućama.", "We lopen ka kućama."),
      form("A", false, "Ik zie het huis.", "Vidim kuću.", "Ik zie kuću."),
      form("A", true, "Ik zie de huizen.", "Vidim kuće.", "Ik zie kuće."),
      form("V", false, "Vaarwel, huis!", "Zbogom, kućo!", "Vaarwel, kućo!"),
      form("V", true, "Vaarwel, huizen!", "Zbogom, kuće!", "Vaarwel, kuće!"),
      form("I", false, "Ik sta voor het huis.", "Stojim pred kućom.", "Ik sta pred kućom."),
      form("I", true, "Ik sta voor de huizen.", "Stojim pred kućama.", "Ik sta pred kućama."),
      form("L", false, "Ik woon in het huis.", "Živim u kući.", "Ik woon u kući."),
      form("L", true, "Ik praat over de huizen.", "Pričam o kućama.", "Ik praat o kućama."),
    ],
  },
  {
    lemma: "grad", meaning: "stad",
    forms: [
      form("N", false, "Dit is de stad.", "Ovo je grad.", "Dit is grad."),
      form("N", true, "Dit zijn de steden.", "Ovo su gradovi.", "Dit zijn gradovi."),
      form("G", false, "Ik kom uit de stad.", "Ja sam iz grada.", "Ik kom iz grada."),
      form("G", true, "Ik ken veel steden.", "Znam mnogo gradova.", "Ik ken mnogo gradova."),
      form("D", false, "Ik loop naar de stad toe.", "Idem ka gradu.", "Ik loop ka gradu."),
      form("D", true, "We lopen naar de steden toe.", "Idemo ka gradovima.", "We lopen ka gradovima."),
      form("A", false, "Ik zie de stad.", "Vidim grad.", "Ik zie grad."),
      form("A", true, "Ik zie de steden.", "Vidim gradove.", "Ik zie gradove."),
      form("V", false, "Vaarwel, stad!", "Zbogom, grade!", "Vaarwel, grade!"),
      form("V", true, "Vaarwel, steden!", "Zbogom, gradovi!", "Vaarwel, gradovi!"),
      form("I", false, "Ik sta voor de stad.", "Stojim pred gradom.", "Ik sta pred gradom."),
      form("I", true, "Ik sta voor de steden.", "Stojim pred gradovima.", "Ik sta pred gradovima."),
      form("L", false, "Ik woon in de stad.", "Živim u gradu.", "Ik woon u gradu."),
      form("L", true, "Ik praat over de steden.", "Pričam o gradovima.", "Ik praat o gradovima."),
    ],
  },
  {
    lemma: "knjiga", meaning: "boek",
    forms: [
      form("N", false, "Dit is het boek.", "Ovo je knjiga.", "Dit is knjiga."),
      form("N", true, "Dit zijn de boeken.", "Ovo su knjige.", "Dit zijn knjige."),
      form("G", false, "Ik ben zonder boek.", "Ja sam bez knjige.", "Ik ben bez knjige."),
      form("G", true, "Ik heb veel boeken.", "Imam mnogo knjiga.", "Ik heb mnogo knjiga."),
      form("D", false, "Volgens het boek is het zo.", "Prema knjizi, tako je.", "Prema knjizi is het zo."),
      form("D", true, "Volgens de boeken is het zo.", "Prema knjigama, tako je.", "Prema knjigama is het zo."),
      form("A", false, "Ik lees het boek.", "Čitam knjigu.", "Ik lees knjigu."),
      form("A", true, "Ik lees de boeken.", "Čitam knjige.", "Ik lees knjige."),
      form("V", false, "Vaarwel, boek!", "Zbogom, knjigo!", "Vaarwel, knjigo!"),
      form("V", true, "Vaarwel, boeken!", "Zbogom, knjige!", "Vaarwel, knjige!"),
      form("I", false, "Ik werk met het boek.", "Radim sa knjigom.", "Ik werk sa knjigom."),
      form("I", true, "Ik werk met de boeken.", "Radim sa knjigama.", "Ik werk sa knjigama."),
      form("L", false, "Het staat in het boek.", "To piše u knjizi.", "Het staat u knjizi."),
      form("L", true, "Ik praat over de boeken.", "Pričam o knjigama.", "Ik praat o knjigama."),
    ],
  },
  {
    lemma: "selo", meaning: "dorp",
    forms: [
      form("N", false, "Dit is het dorp.", "Ovo je selo.", "Dit is selo."),
      form("N", true, "Dit zijn de dorpen.", "Ovo su sela.", "Dit zijn sela."),
      form("G", false, "Ik kom uit het dorp.", "Ja sam iz sela.", "Ik kom iz sela."),
      form("G", true, "Ik ken veel dorpen.", "Znam mnogo sela.", "Ik ken mnogo sela."),
      form("D", false, "Ik loop naar het dorp toe.", "Idem ka selu.", "Ik loop ka selu."),
      form("D", true, "We lopen naar de dorpen toe.", "Idemo ka selima.", "We lopen ka selima."),
      form("A", false, "Ik zie het dorp.", "Vidim selo.", "Ik zie selo."),
      form("A", true, "Ik zie de dorpen.", "Vidim sela.", "Ik zie sela."),
      form("V", false, "Vaarwel, dorp!", "Zbogom, selo!", "Vaarwel, selo!"),
      form("V", true, "Vaarwel, dorpen!", "Zbogom, sela!", "Vaarwel, sela!"),
      form("I", false, "Ik sta voor het dorp.", "Stojim pred selom.", "Ik sta pred selom."),
      form("I", true, "Ik sta voor de dorpen.", "Stojim pred selima.", "Ik sta pred selima."),
      form("L", false, "Ik woon in het dorp.", "Živim u selu.", "Ik woon u selu."),
      form("L", true, "Ik praat over de dorpen.", "Pričam o selima.", "Ik praat o selima."),
    ],
  },
];

// De Servische vorm uit een zin: het woord dat met de stam begint. Alleen
// voor het herkennen van woorden die je al kent.
export function formsOf(word) {
  const stem = word.lemma.slice(0, Math.min(4, word.lemma.length - 1));
  const out = new Set([word.lemma]);
  for (const f of word.forms) {
    for (const t of f.sr.toLowerCase().split(/[^a-zčćšžđ]+/)) {
      if (t.startsWith(stem)) out.add(t);
    }
  }
  return [...out];
}
