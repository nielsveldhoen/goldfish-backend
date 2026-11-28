// Woorden voor het spraaktestdeck (scripts/create_speech_test_deck.js):
// veelgebruikte Servische zelfstandige naamwoorden (ekavisch, Latijns schrift),
// elk in alle zeven naamvallen, enkel- en meervoud. Per vorm één zo simpel
// mogelijke zin waarin de naamval duidelijk is:
//   nl  — de Nederlandse zin
//   sr  — dezelfde zin in het Servisch, letterlijk (Idem ka gradu = Ik ga
//         richting de stad, niet "ik loop naar de stad toe")
// Het script kiest de eerste drie woorden die nog niet in je kaarten staan.

const C = { N: "nominatief", G: "genitief", D: "datief", A: "accusatief", V: "vocatief", I: "instrumentalis", L: "locatief" };

const form = (kase, plural, nl, sr) => ({ case: C[kase], plural, nl, sr });

export const WORDS = [
  {
    lemma: "prijatelj", meaning: "vriend",
    forms: [
      form("N", false, "Dit is een vriend.", "Ovo je prijatelj."),
      form("N", true, "Dit zijn vrienden.", "Ovo su prijatelji."),
      form("G", false, "Ik kom van de vriend.", "Dolazim od prijatelja."),
      form("G", true, "Ik heb veel vrienden.", "Imam mnogo prijatelja."),
      form("D", false, "Ik schrijf aan de vriend.", "Pišem prijatelju."),
      form("D", true, "Ik schrijf aan de vrienden.", "Pišem prijateljima."),
      form("A", false, "Ik zie de vriend.", "Vidim prijatelja."),
      form("A", true, "Ik zie de vrienden.", "Vidim prijatelje."),
      form("V", false, "Hallo, vriend!", "Zdravo, prijatelju!"),
      form("V", true, "Hallo, vrienden!", "Zdravo, prijatelji!"),
      form("I", false, "Ik wandel met de vriend.", "Šetam sa prijateljem."),
      form("I", true, "Ik wandel met de vrienden.", "Šetam sa prijateljima."),
      form("L", false, "Ik praat over de vriend.", "Pričam o prijatelju."),
      form("L", true, "Ik praat over de vrienden.", "Pričam o prijateljima."),
    ],
  },
  {
    lemma: "kuća", meaning: "huis",
    forms: [
      form("N", false, "Dit is het huis.", "Ovo je kuća."),
      form("N", true, "Dit zijn de huizen.", "Ovo su kuće."),
      form("G", false, "Ik ga het huis uit.", "Izlazim iz kuće."),
      form("G", true, "Ik zie veel huizen.", "Vidim mnogo kuća."),
      form("D", false, "Ik ga richting het huis.", "Idem ka kući."),
      form("D", true, "We gaan richting de huizen.", "Idemo ka kućama."),
      form("A", false, "Ik zie het huis.", "Vidim kuću."),
      form("A", true, "Ik zie de huizen.", "Vidim kuće."),
      form("V", false, "Vaarwel, huis!", "Zbogom, kućo!"),
      form("V", true, "Vaarwel, huizen!", "Zbogom, kuće!"),
      form("I", false, "Ik sta voor het huis.", "Stojim pred kućom."),
      form("I", true, "Ik sta voor de huizen.", "Stojim pred kućama."),
      form("L", false, "Ik woon in het huis.", "Živim u kući."),
      form("L", true, "Ik praat over de huizen.", "Pričam o kućama."),
    ],
  },
  {
    lemma: "grad", meaning: "stad",
    forms: [
      form("N", false, "Dit is de stad.", "Ovo je grad."),
      form("N", true, "Dit zijn de steden.", "Ovo su gradovi."),
      form("G", false, "Ik kom uit de stad.", "Dolazim iz grada."),
      form("G", true, "Ik ken veel steden.", "Znam mnogo gradova."),
      form("D", false, "Ik ga richting de stad.", "Idem ka gradu."),
      form("D", true, "We gaan richting de steden.", "Idemo ka gradovima."),
      form("A", false, "Ik zie de stad.", "Vidim grad."),
      form("A", true, "Ik zie de steden.", "Vidim gradove."),
      form("V", false, "Vaarwel, stad!", "Zbogom, grade!"),
      form("V", true, "Vaarwel, steden!", "Zbogom, gradovi!"),
      form("I", false, "Ik sta voor de stad.", "Stojim pred gradom."),
      form("I", true, "Ik sta voor de steden.", "Stojim pred gradovima."),
      form("L", false, "Ik woon in de stad.", "Živim u gradu."),
      form("L", true, "Ik praat over de steden.", "Pričam o gradovima."),
    ],
  },
  {
    lemma: "knjiga", meaning: "boek",
    forms: [
      form("N", false, "Dit is het boek.", "Ovo je knjiga."),
      form("N", true, "Dit zijn de boeken.", "Ovo su knjige."),
      form("G", false, "Ik ben zonder boek.", "Ja sam bez knjige."),
      form("G", true, "Ik heb veel boeken.", "Imam mnogo knjiga."),
      form("D", false, "Volgens het boek is het zo.", "Prema knjizi je tako."),
      form("D", true, "Volgens de boeken is het zo.", "Prema knjigama je tako."),
      form("A", false, "Ik lees het boek.", "Čitam knjigu."),
      form("A", true, "Ik lees de boeken.", "Čitam knjige."),
      form("V", false, "Vaarwel, boek!", "Zbogom, knjigo!"),
      form("V", true, "Vaarwel, boeken!", "Zbogom, knjige!"),
      form("I", false, "Ik werk met het boek.", "Radim sa knjigom."),
      form("I", true, "Ik werk met de boeken.", "Radim sa knjigama."),
      form("L", false, "Dat staat in het boek.", "To piše u knjizi."),
      form("L", true, "Ik praat over de boeken.", "Pričam o knjigama."),
    ],
  },
  {
    lemma: "selo", meaning: "dorp",
    forms: [
      form("N", false, "Dit is het dorp.", "Ovo je selo."),
      form("N", true, "Dit zijn de dorpen.", "Ovo su sela."),
      form("G", false, "Ik kom uit het dorp.", "Dolazim iz sela."),
      form("G", true, "Ik ken veel dorpen.", "Znam mnogo sela."),
      form("D", false, "Ik ga richting het dorp.", "Idem ka selu."),
      form("D", true, "We gaan richting de dorpen.", "Idemo ka selima."),
      form("A", false, "Ik zie het dorp.", "Vidim selo."),
      form("A", true, "Ik zie de dorpen.", "Vidim sela."),
      form("V", false, "Vaarwel, dorp!", "Zbogom, selo!"),
      form("V", true, "Vaarwel, dorpen!", "Zbogom, sela!"),
      form("I", false, "Ik sta voor het dorp.", "Stojim pred selom."),
      form("I", true, "Ik sta voor de dorpen.", "Stojim pred selima."),
      form("L", false, "Ik woon in het dorp.", "Živim u selu."),
      form("L", true, "Ik praat over de dorpen.", "Pričam o selima."),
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
