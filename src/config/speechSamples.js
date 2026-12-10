// Testzinnen voor de taalcheck van de docentstem (src/utils/speechCheck.js):
// per taal uit DECK_LANGUAGES een korte, gewone zin zonder cijfers of
// namen ("Goedemorgen, ik wil graag een kopje koffie."), zodat de herkenner
// hem woord voor woord kan teruggeven. Talen met twee schriften die er voor
// de stem toe doen (Servisch) hebben een zin per schrift.
//
// Een zin hier hoeft niet perfect te zijn: de check laat zien wat de
// herkenner hoorde. Scoort een taal met alle manieren laag, kijk dan eerst
// of de zin klopt.

export const SPEECH_SAMPLES = Object.freeze({
  af: "Goeie môre, ek wil asseblief 'n koppie koffie hê.",
  ar: "صباح الخير، أريد فنجان قهوة من فضلك.",
  be: "Добрай раніцы, я хачу кубак кавы, калі ласка.",
  bg: "Добро утро, искам една чаша кафе, моля.",
  bn: "সুপ্রভাত, আমি এক কাপ কফি চাই।",
  bs: "Dobro jutro, želio bih šoljicu kafe, molim.",
  ca: "Bon dia, voldria una tassa de cafè, si us plau.",
  cs: "Dobré ráno, chtěl bych šálek kávy, prosím.",
  cy: "Bore da, hoffwn i gael paned o goffi, os gwelwch yn dda.",
  da: "Godmorgen, jeg vil gerne have en kop kaffe.",
  de: "Guten Morgen, ich hätte gern eine Tasse Kaffee, bitte.",
  el: "Καλημέρα, θα ήθελα ένα φλιτζάνι καφέ, παρακαλώ.",
  en: "Good morning, I would like a cup of coffee, please.",
  eo: "Bonan matenon, mi ŝatus tason da kafo, mi petas.",
  es: "Buenos días, quisiera una taza de café, por favor.",
  et: "Tere hommikust, ma sooviksin tassi kohvi, palun.",
  eu: "Egun on, kafe bat nahi nuke, mesedez.",
  fa: "صبح بخیر، یک فنجان قهوه می‌خواهم، لطفاً.",
  fi: "Hyvää huomenta, haluaisin kupin kahvia, kiitos.",
  fil: "Magandang umaga, gusto ko po ng isang tasang kape.",
  fr: "Bonjour, je voudrais une tasse de café, s'il vous plaît.",
  fy: "Goeiemoarn, ik wol graach in kopke kofje.",
  ga: "Dia duit ar maidin, ba mhaith liom cupán caife, le do thoil.",
  gl: "Bos días, quería unha cunca de café, por favor.",
  gu: "સુપ્રભાત, મને એક કપ કોફી જોઈએ છે.",
  he: "בוקר טוב, אני רוצה כוס קפה, בבקשה.",
  hi: "सुप्रभात, मुझे एक कप कॉफ़ी चाहिए।",
  hr: "Dobro jutro, želio bih šalicu kave, molim.",
  hu: "Jó reggelt, kérnék egy csésze kávét.",
  hy: "Բարի լույս, ես կուզեի մեկ բաժակ սուրճ, խնդրում եմ։",
  id: "Selamat pagi, saya mau secangkir kopi, tolong.",
  is: "Góðan daginn, ég ætla að fá einn kaffibolla, takk.",
  it: "Buongiorno, vorrei una tazza di caffè, per favore.",
  ja: "おはようございます、コーヒーを一杯ください。",
  ka: "დილა მშვიდობისა, ერთი ფინჯანი ყავა მინდა.",
  kk: "Қайырлы таң, маған бір шыны аяқ кофе беріңізші.",
  km: "អរុណសួស្តី ខ្ញុំចង់បានកាហ្វេមួយកែវ។",
  kn: "ಶುಭೋದಯ, ನನಗೆ ಒಂದು ಕಪ್ ಕಾಫಿ ಬೇಕು.",
  ko: "좋은 아침입니다, 커피 한 잔 주세요.",
  ku: "Rojbaş, ez qehweyek dixwazim.",
  la: "Salve, poculum aquae velim.",
  lb: "Gudde Moien, ech hätt gär eng Taass Kaffi.",
  lt: "Labas rytas, norėčiau puodelio kavos.",
  lv: "Labrīt, es vēlētos tasi kafijas, lūdzu.",
  mk: "Добро утро, сакам една шолја кафе, ве молам.",
  ml: "സുപ്രഭാതം, എനിക്ക് ഒരു കപ്പ് കാപ്പി വേണം.",
  mn: "Өглөөний мэнд, надад нэг аяга кофе өгөөч.",
  mr: "सुप्रभात, मला एक कप कॉफी हवी आहे.",
  ms: "Selamat pagi, saya mahu secawan kopi.",
  mt: "L-għodwa t-tajba, nixtieq tazza kafè, jekk jogħġbok.",
  nb: "God morgen, jeg vil gjerne ha en kopp kaffe.",
  ne: "शुभ प्रभात, मलाई एक कप कफी चाहियो।",
  nl: "Goedemorgen, ik wil graag een kopje koffie, alstublieft.",
  pa: "ਸ਼ੁਭ ਸਵੇਰ, ਮੈਨੂੰ ਇੱਕ ਕੱਪ ਕੌਫੀ ਚਾਹੀਦੀ ਹੈ।",
  pl: "Dzień dobry, poproszę filiżankę kawy.",
  pt: "Bom dia, queria uma chávena de café, por favor.",
  ro: "Bună dimineața, aș dori o ceașcă de cafea, vă rog.",
  ru: "Доброе утро, я хотел бы чашку кофе, пожалуйста.",
  sk: "Dobré ráno, prosím si šálku kávy.",
  sl: "Dobro jutro, rad bi skodelico kave, prosim.",
  so: "Subax wanaagsan, waxaan rabaa koob qaxwo ah.",
  sq: "Mirëmëngjes, do të doja një filxhan kafe, ju lutem.",
  sr: { latn: "Dobro jutro, mogu li da dobijem šoljicu kafe, molim.", cyrl: "Добро јутро, могу ли да добијем шољицу кафе, молим." },
  sv: "God morgon, jag skulle vilja ha en kopp kaffe, tack.",
  sw: "Habari za asubuhi, ningependa kikombe cha kahawa, tafadhali.",
  ta: "காலை வணக்கம், எனக்கு ஒரு கப் காபி வேண்டும்.",
  te: "శుభోదయం, నాకు ఒక కప్పు కాఫీ కావాలి.",
  th: "สวัสดีตอนเช้า ขอกาแฟหนึ่งแก้วครับ",
  tr: "Günaydın, bir fincan kahve istiyorum, lütfen.",
  uk: "Доброго ранку, я хотів би чашку кави, будь ласка.",
  ur: "صبح بخیر، مجھے ایک کپ کافی چاہیے۔",
  uz: "Xayrli tong, menga bir piyola qahva bering, iltimos.",
  vi: "Chào buổi sáng, cho tôi một tách cà phê.",
  zh: "早上好，我想要一杯咖啡，谢谢。",
  zu: "Sawubona, ngicela inkomishi yekhofi.",
});

/** De testzin voor een taal en schrift ('latn'/'cyrl'/''), of null. */
export function sampleFor(lang, script = "") {
  const s = SPEECH_SAMPLES[lang];
  if (!s) return null;
  if (typeof s === "string") return s;
  return s[script] ?? s.latn ?? Object.values(s)[0];
}
