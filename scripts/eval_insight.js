#!/usr/bin/env node
// Meet de kwaliteit van inzichtvragen per model en promptversie, zonder iets
// op te slaan: geen sessies, geen vragen, geen verbruiksregel (de calls gaan
// zonder userId). Alleen-lezen op de database, en alleen als je deck-ids
// opgeeft.
//
//   node scripts/eval_insight.js --decks <id>[,<id>…] [opties]
//   node scripts/eval_insight.js --file decks.json [opties]
//
// Opties:
//   --model <id>      model (standaard: wat het doel insight_generate krijgt)
//   --runs <n>        aantal keer genereren per deckset (standaard 3)
//   --count <n>       vragen per keer (standaard 5)
//   --language <xx>   app-taal als terugval (standaard nl)
//   --instructions <tekst>  sessie-instructies, zoals de gebruiker ze typt
//   --show            alle vragen tonen, niet alleen de afgekeurde
//   --json            ruwe uitkomst als JSON
//
// decks.json: [{ "title": "…", "knowledge": "…", "instructions"?: "…",
//               "language"?: "nl" }]
//
// Per vraag telt het script:
//   taal        de vraag en criteria staan in de verwachte taal
//   voorzeggen  een criterium staat voor het grootste deel al in de vraag
//   criteria    twee tot vier criteria
//   meta        de vraag heeft het over "het deck", "de kaarten", "de tekst"
//   lengte      de vraag is korter dan 60 woorden
import "../src/config/env.js";
import { readFileSync } from "node:fs";
import { complete } from "../src/utils/aiProvider.js";
import { modelFor, PURPOSES } from "../src/config/ai.js";
import { TASKS, buildInput, insightClosing, insightSchema } from "../src/ai/prompts.js";
import { languageRule, isWrongLanguage, detectLanguage, resolveLanguage } from "../src/ai/language.js";
import { insightInstructions } from "../src/routes/insight.js";

function args(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) out[key] = true;
    else { out[key] = next; i++; }
  }
  return out;
}

async function loadDecks(opt) {
  if (opt.file) {
    return JSON.parse(readFileSync(opt.file, "utf8")).map((d) => ({
      title: d.title ?? "deck",
      content: d.knowledge ?? "",
      insight_instructions: d.instructions ?? "",
      language: d.language ?? null,
    }));
  }
  if (!opt.decks) throw new Error("geef --decks <id,…> of --file decks.json");
  const { pool } = await import("../src/db.js");
  const ids = String(opt.decks).split(",").map((s) => s.trim());
  const { rows } = await pool.query(
    `SELECT d.title, k.content, COALESCE(k.insight_instructions, '') AS insight_instructions, k.language
     FROM unnest($1::uuid[]) WITH ORDINALITY AS t(id, ord)
     JOIN decks d ON d.id = t.id
     LEFT JOIN deck_knowledge k ON k.deck_id = d.id
     ORDER BY t.ord`,
    [ids]
  );
  await pool.end();
  if (rows.length !== ids.length) throw new Error("niet alle decks gevonden");
  const missing = rows.filter((r) => !r.content).map((r) => r.title);
  if (missing.length) throw new Error(`geen kennistekst: ${missing.join(", ")}`);
  return rows;
}

const STOP = new Set(("de het een en van is dat niet wat op te zijn met voor als ook maar bij " +
  "the a an and of is that not what on to are with for as also but at " +
  "noemt zegt geeft legt uit names says gives explains").split(" "));

function contentWords(text) {
  return (String(text).toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
    .filter((w) => w.length >= 4 && !STOP.has(w));
}

// Aandeel van de inhoudswoorden van een criterium dat al in de vraag staat.
function leakShare(question, criterion) {
  const words = contentWords(criterion);
  if (words.length < 2) return 0;
  const q = new Set(contentWords(question));
  return words.filter((w) => q.has(w)).length / words.length;
}

const META = /\b(deck|decks|kaart|kaarten|card|cards|kennistekst|knowledge text|de tekst|the text)\b/i;

function judge(q, lang) {
  const criteria = Array.isArray(q.criteria) ? q.criteria : [];
  const own = [q.question, ...criteria].join("\n");
  const detected = detectLanguage(own, { minHits: 3 });
  const leak = Math.max(0, ...criteria.map((c) => leakShare(q.question, c)));
  const checks = {
    taal: !isWrongLanguage(own, lang) && (detected === null || detected === lang),
    voorzeggen: leak < 0.6,
    criteria: criteria.length >= 2 && criteria.length <= 4,
    meta: !META.test(q.question),
    lengte: contentWords(q.question).length < 60,
  };
  return { checks, leak: Math.round(leak * 100), detected };
}

async function main() {
  const opt = args(process.argv.slice(2));
  const decks = await loadDecks(opt);
  const runs = Number(opt.runs ?? 3);
  const count = Number(opt.count ?? 5);
  const model = opt.model ?? modelFor(PURPOSES.INSIGHT_GENERATE);
  const lang = resolveLanguage({
    explicit: decks.map((d) => d.language),
    texts: decks.map((d) => d.content),
    appLanguage: opt.language ?? "nl",
  });
  const instructions = insightInstructions(decks, opt.instructions === true ? "" : opt.instructions);

  const results = [];
  let previous = [];
  for (let run = 1; run <= runs; run++) {
    const started = Date.now();
    let json, usage;
    try {
      ({ json, usage } = await complete({
        purpose: PURPOSES.INSIGHT_GENERATE,
        system: TASKS.insight_generate.system,
        input: buildInput("insight_generate", {
          count,
          decks: decks.map((d, i) => ({ ref: `d${i + 1}`, title: d.title, knowledge: d.content })),
          previous_questions: previous,
        }, instructions, insightClosing(lang, languageRule("insight", lang))),
        schema: insightSchema(lang),
        model,
      }));
    } catch (err) {
      results.push({ run, error: err.message });
      console.error(`ronde ${run}: ${err.message}`);
      continue;
    }
    const questions = Array.isArray(json.questions) ? json.questions : [];
    previous = [...previous, ...questions.map((q) => q.question)];
    for (const q of questions) results.push({ run, ...q, ...judge(q, lang) });
    console.error(`ronde ${run}: ${questions.length} vragen, ${((Date.now() - started) / 1000).toFixed(1)} s, ` +
      `${usage?.input ?? "?"} in / ${usage?.output ?? "?"} uit tokens`);
  }

  if (opt.json) {
    console.log(JSON.stringify({ model, language: lang, results }, null, 2));
    return;
  }

  const judged = results.filter((r) => r.checks);
  const names = ["taal", "voorzeggen", "criteria", "meta", "lengte"];
  console.log(`\nmodel ${model} · taal ${lang} · ${judged.length} vragen in ${runs} rondes` +
    (results.length > judged.length ? ` · ${results.length - judged.length} mislukte rondes` : ""));
  for (const n of names) {
    const ok = judged.filter((r) => r.checks[n]).length;
    const pct = judged.length ? Math.round((ok / judged.length) * 100) : 0;
    console.log(`  ${n.padEnd(11)} ${String(pct).padStart(3)}%  (${ok}/${judged.length})`);
  }
  const allOk = judged.filter((r) => names.every((n) => r.checks[n])).length;
  console.log(`  ${"alles goed".padEnd(11)} ${String(judged.length ? Math.round((allOk / judged.length) * 100) : 0).padStart(3)}%`);

  const shown = opt.show ? judged : judged.filter((r) => !names.every((n) => r.checks[n]));
  if (shown.length) console.log(opt.show ? "\nAlle vragen:" : "\nAfgekeurd:");
  for (const r of shown) {
    const failed = names.filter((n) => !r.checks[n]);
    console.log(`\n[ronde ${r.run}] ${failed.length ? `✗ ${failed.join(", ")}` : "✓"}` +
      ` (taal herkend: ${r.detected ?? "?"}, voorzeggen ${r.leak}%)`);
    console.log(`  V: ${r.question}`);
    for (const c of r.criteria ?? []) console.log(`  - ${c}`);
  }
}

main().then(() => process.exit(0)).catch((err) => {
  console.error(err.message);
  process.exit(1);
});
