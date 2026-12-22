// Driver "fake": geen netwerk, geen kosten. Voor de tests (AI_PROVIDER=fake)
// en om de app-schermen te proberen zonder een model aan te roepen.
//
// Standaard geeft hij per taak een voorspelbaar antwoord. Een test kan met
// setFakeHandler een eigen antwoord per call geven; fakeCalls houdt bij wat
// er gevraagd is.
export const fakeCalls = [];

let handler = null;

// fn({ task, data, instruction, purpose, system, input }) → json | undefined
// (undefined = het standaardantwoord). Mag gooien om een fout te testen.
export function setFakeHandler(fn) {
  handler = fn;
}

export function resetFake() {
  handler = null;
  fakeCalls.length = 0;
}

function parseInput(input) {
  const data = /<data>\n([\s\S]*)\n<\/data>/.exec(input);
  const instruction = /<instruction>\n([\s\S]*?)\n<\/instruction>/.exec(input);
  return {
    data: data ? JSON.parse(data[1]) : {},
    instruction: instruction ? instruction[1] : "",
  };
}

function knowledgeText(lines) {
  return [
    "## Afbakening", "-",
    "## Begrippen en feiten", ...(lines.length ? lines : ["-"]),
    "## Regels", "-",
    "## Uitzonderingen", "-",
    "## Voorbeelden", "-",
    "## Veelgemaakte fouten", "-",
    "## Vraagrichtingen", "-",
  ].join("\n");
}

function defaultAnswer(task, data, instruction) {
  switch (task) {
    case "edit":
      return {
        changes: (data.cards || []).map((c) => ({
          ref: c.ref,
          action: "update",
          question: c.question,
          answer: `${c.answer} (${instruction || "bewerkt"})`,
          note: "nep-bewerking",
        })),
      };
    case "generate":
      return {
        cards: [1, 2, 3].map((n) => ({
          question: `Nepvraag ${n}: ${instruction.slice(0, 40)}`,
          answer: `Nepantwoord ${n}`,
        })),
      };
    case "languages":
      // Standaard: niets te veranderen.
      return { changes: [] };
    case "split":
      return {
        splits: (data.cards || []).map((c) => ({
          ref: c.ref,
          cards: [
            // Foto en geluid naar het eerste deel.
            { question: `${c.question} (deel 1)`, answer: c.answer, media: (c.media || []).map((m) => m.ref) },
            { question: `${c.question} (deel 2)`, answer: c.answer, media: [] },
          ],
          note: "nep-splitsing",
        })),
      };
    case "dependencies": {
      const first = (data.candidates || [])[0];
      return {
        links: first ? (data.cards || []).map((c) => ({ ref: c.ref, depends_on: [first.ref] })) : [],
      };
    }
    case "blocks": {
      // Twee blokken: de eerste helft van de kaarten, en de rest die ervan
      // afhangt. Een bestaand blok wordt hergebruikt als eerste.
      const cards = data.cards || [];
      const half = Math.ceil(cards.length / 2);
      const firstKey = (data.blocks || [])[0]?.ref ?? "n1";
      return {
        blocks: [
          { key: firstKey, name: "Basis", depends_on: [], cards: cards.slice(0, half).map((c) => c.ref) },
          { key: "n2", name: "Verder", depends_on: [firstKey], cards: cards.slice(half).map((c) => c.ref) },
        ],
        note: "nep-indeling",
      };
    }
    case "knowledge_chunk":
      return { content: knowledgeText((data.cards || []).map((c) => `- ${c.question}: ${c.answer}`)) };
    case "knowledge_merge":
      return { content: (data.parts || []).join("\n\n") };
    case "knowledge_update":
      return {
        content: `${data.current}\n${(data.changed_cards || []).map((c) => `- ${c.question}: ${c.answer}`).join("\n")}`,
      };
    case "insight_combine": {
      const titles = (data.decks || []).map((d) => d.title);
      return {
        content: [
          "## Rollen", ...titles.map((t) => `- ${t}: nep-rol`),
          "## Verbindingen",
          `- ${titles.join(" + ")}: nep-verbinding één. Bijv.: x`,
          `- ${titles.join(" + ")}: nep-verbinding twee. Bijv.: y`,
          "## Leemtes", "-",
          "## Produceren en herkennen", "- nep",
          "## Vraagrichtingen", "- nep",
        ].join("\n"),
      };
    }
    case "insight_generate":
      return {
        questions: Array.from({ length: data.count || 1 }, (_, i) => ({
          question: `Nep-inzichtvraag ${i + 1}`,
          model_answer: `Modelantwoord ${i + 1}`,
          criteria: ["noemt het kernbegrip"],
          deck_refs: (data.decks || []).map((d) => d.ref),
        })),
      };
    case "quiz_generate":
      return {
        questions: Array.from({ length: data.count || 1 }, (_, i) => ({
          kind: "single",
          question: `Nep-meerkeuzevraag ${i + 1}`,
          correct: [`Goed antwoord ${i + 1}`],
          distractors: [`Fout ${i + 1}a`, `Fout ${i + 1}b`, `Fout ${i + 1}c`],
          pairs: [],
          explanation: `Uitleg ${i + 1}`,
          deck_refs: (data.decks || []).map((d) => d.ref),
        })),
      };
    case "insight_grade":
      return {
        score: (data.answer || "").trim().length > 20 ? 80 : 30,
        feedback: "Nep-beoordeling.",
      };
    case "insight_chat": {
      // "herzie 85" in het laatste bericht: de nep-AI past de score aan.
      const last = (data.messages || []).at(-1)?.text ?? "";
      const revised = /herzie (-?\d+)/.exec(last);
      return {
        grading_check: "Nep-controle.",
        revise_score: revised !== null,
        new_score: revised ? Number(revised[1]) : data.score,
        reply: `Nep-antwoord op: ${last}`,
      };
    }
    case "answer_check": {
      const norm = (s) => String(s ?? "").trim().toLowerCase();
      const same = norm(data.answer) === norm(data.expected);
      return {
        verdict: same ? "correct" : "wrong", feedback: same ? "Goed." : "Nep-controle: niet hetzelfde.",
        // Live mode: het voor te lezen antwoord, de eerste regel van de achterkant.
        ...(data.say_language ? { say_answer: String(data.expected ?? "").split("\n")[0] } : {}),
      };
    }
    case "answer_chat": {
      // Vraagt de leerling om een "voorstel", dan stelt de nep-AI een ander
      // antwoord voor (om het voorstelkaartje in de app te kunnen zien).
      const last = (data.messages || []).at(-1)?.text ?? "";
      const propose = data.can_edit === true && /voorstel|proposal/i.test(last);
      return {
        reply: `Nep-uitleg bij: ${last}`,
        proposal: propose
          ? { propose: true, question: "", answer: `${data.expected} (verbeterd)`, reason: "Nep-voorstel." }
          : { propose: false, question: "", answer: "", reason: "" },
      };
    }
    case "translate":
      // Voorspelbaar: "[fr] " voor vraag en antwoord.
      return {
        cards: (data.cards || []).map((c) => ({
          ref: c.ref,
          question: `[${String(data.target_language).slice(0, 2)}] ${c.question}`,
          answer: `[${String(data.target_language).slice(0, 2)}] ${c.answer}`,
          accepted: c.accepted || [],
          notes: c.notes ? `[${String(data.target_language).slice(0, 2)}] ${c.notes}` : "",
        })),
      };
    case "translate_deck":
      return {
        title: `[${String(data.target_language).slice(0, 2)}] ${data.title}`,
        description: data.description ? `[${String(data.target_language).slice(0, 2)}] ${data.description}` : "",
        blocks: (data.blocks || []).map((b) => ({ ref: b.ref, name: `[${String(data.target_language).slice(0, 2)}] ${b.name}` })),
        tags: (data.tags || []).map((t) => `${String(data.target_language).slice(0, 2)}-${t}`),
      };
    case "description_suggest":
      return { description: `Een deck over ${data.title} met ${data.card_count} kaarten.` };
    case "tag_suggest":
      return { existing: (data.existing_tags || []).slice(0, 1), new: [String(data.title).toLowerCase()] };
    case "check_suggest":
      return { notes: "- noemt het kernwoord", accepted: [`${data.answer} (variant)`] };
    case "speech_mark":
      return { segments: [{ text: data.text, lang: data.languages[0] }] };
    case "speech_interpret":
      return {
        unknown_words: [], text: data.alternatives[0].transcript, segments: [],
        logical: true, meant: "", note: "",
      };
    case "speech_complete":
      return { complete: true, reason: "nep" };
    default:
      return {};
  }
}

export async function complete({ model, system, input, purpose, images = [] }) {
  const { data, instruction } = parseInput(input);
  const task = data.task;
  // Van een foto alleen het type en de grootte: ook de nepdriver bewaart hem
  // niet.
  const photos = images.map((img) => ({ mediaType: img.mediaType, base64Length: img.data.length }));
  fakeCalls.push({ task, purpose, data, instruction, system, input, model, images: photos });

  let json;
  if (handler) json = await handler({ task, data, instruction, purpose, system, input });
  if (json === undefined) json = defaultAnswer(task, data, instruction);

  return {
    json,
    model: "fake",
    usage: {
      input: Math.ceil((system.length + input.length) / 4),
      output: Math.ceil(JSON.stringify(json).length / 4),
      cacheRead: 0,
      cacheWrite: 0,
    },
    reportedCostUsd: 0,
  };
}
