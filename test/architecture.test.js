// Architectuurregels voor de backend (zie ARCHITECTURE.md). Bronscan, geen
// database nodig.
//
// Regels met bestaande overtreders hebben een KNOWN-lijst die alleen korter
// mag worden:
//   - een nieuwe overtreder faalt: los het op, zet hem niet op de lijst;
//   - een opgeloste overtreder die nog op de lijst staat faalt ook: haal hem
//     van de lijst, zodat hij niet ongemerkt terugkomt.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src");

function jsFiles(sub) {
  const dir = path.join(SRC, sub);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { recursive: true })
    .filter((f) => f.endsWith(".js"))
    .map((f) => path.join(dir, f));
}

const rel = (f) => path.relative(SRC, f).split(path.sep).join("/");

// Haalt commentaar weg (regels blijven bestaan), zodat tekst in comments
// geen valse meldingen geeft.
function stripComments(code) {
  return code
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
    .replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
}

// SQL in een bestand: een aanroep van .query( op pool/db/client/conn, of een
// template string die met een SQL-statement begint.
const QUERY_CALL = /\b(?:pool|db|client|conn|tx)\s*\.\s*query\s*\(/;
const SQL_TEMPLATE =
  /`\s*(?:SELECT\s[\s\S]*?\sFROM\s|INSERT\s+INTO\s|UPDATE\s+\w+\s+SET\s|DELETE\s+FROM\s|WITH\s+\w+\s+AS\s*\()/i;

function sqlHits(file) {
  const code = stripComments(fs.readFileSync(file, "utf8"));
  const hits = [];
  if (QUERY_CALL.test(code)) hits.push("query-aanroep");
  if (SQL_TEMPLATE.test(code)) hits.push("SQL-template");
  return hits;
}

function expectOnlyKnown(found, known, rule) {
  const problems = [
    ...[...found.keys()]
      .filter((k) => !known.has(k))
      .map((k) => `nieuwe overtreding: ${k} (${found.get(k).join(", ")})`),
    ...[...known]
      .filter((k) => !found.has(k))
      .map((k) => `opgelost, haal uit de KNOWN-lijst: ${k}`),
  ];
  assert.deepEqual(problems, [], `${rule}\n${problems.join("\n")}`);
}

// Routes die nog zelf SQL doen. Alleen korter maken: verhuis de SQL naar
// src/queries/<domein>.js.
const KNOWN_SQL_IN_ROUTES = new Set([
  "routes/account.js",
  "routes/admin.js",
  "routes/adminModeration.js",
  "routes/aiInstructions.js",
  "routes/ai.js",
  "routes/answerCheck.js",
  "routes/auth.js",
  "routes/cards.js",
  "routes/confirmRestore.js",
  "routes/contacts.js",
  "routes/decks.js",
  "routes/exams.js",
  "routes/flags.js",
  "routes/groups.js",
  "routes/insight.js",
  "routes/invites.js",
  "routes/knowledge.js",
  "routes/media.js",
  "routes/passwordReset.js",
  "routes/review.js",
  "routes/shares.js",
  "routes/speechLab.js",
  "routes/srs.js",
  "routes/stats.js",
  "routes/sync.js",
  "routes/topo.js",
  "routes/translations.js",
  "routes/verifyEmail.js",
]);

test("routes bevatten geen SQL (behalve de KNOWN-lijst)", () => {
  const found = new Map();
  for (const f of jsFiles("routes")) {
    const hits = sqlHits(f);
    if (hits.length) found.set(rel(f), hits);
  }
  expectOnlyKnown(found, KNOWN_SQL_IN_ROUTES, "Nieuwe SQL hoort niet in src/routes/.");
});

// Bekende omgekeerde import: invites.js haalt isAdmin/GOLDFISH_USER_ID uit
// routes/admin.js. Oplossen door die twee naar utils/ te verplaatsen.
const KNOWN_ROUTE_IMPORTS = new Set(["utils/invites.js"]);

test("utils, ai, jobs, config en middleware importeren niets uit routes", () => {
  const found = new Map();
  for (const sub of ["utils", "ai", "jobs", "config", "middleware"]) {
    for (const f of jsFiles(sub)) {
      const code = stripComments(fs.readFileSync(f, "utf8"));
      const bad = [...code.matchAll(/(?:from\s+|import\s*\(\s*|require\s*\(\s*)["']([^"']*\/routes\/[^"']*)["']/g)].map(
        (m) => m[1],
      );
      if (bad.length) found.set(rel(f), bad);
    }
  }
  expectOnlyKnown(found, KNOWN_ROUTE_IMPORTS, "Lagere lagen mogen routes niet kennen.");
});
