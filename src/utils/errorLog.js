// Foutlogboek: elke console.error en console.warn, en een crash van het proces,
// komt als één JSON-regel in een bestand dat de beheerder (ADMIN_USERS) in de
// app kan lezen (GET /v2/admin/errors).
//
// Bewust een bestand en geen databasetabel: de lokale backend op fedora draait
// standaard tegen de PRODUCTIE-database, en dan zouden de fouten van beide
// backends door elkaar staan. Zo heeft elke backend zijn eigen logboek, en de
// app toont dat van de backend waar hij mee praat. Een bestand overleeft ook
// een crash: de regel wordt synchroon geschreven voordat het proces stopt.
//
// Het bestand staat buiten de repo (deploy.sh rsynct met --delete):
//   ERROR_LOG_FILE, anders ~/.local/state/goldfish/errors.jsonl
// Groter dan MAX_BYTES → hernoemd naar errors.jsonl.1 (één oude generatie).
import fs from "fs";
import os from "os";
import path from "path";
import util from "util";
import { AsyncLocalStorage } from "async_hooks";

const MAX_BYTES = 5 * 1024 * 1024;
/** Eén logregel wordt niet groter dan dit: een stack of dump van een object
 * hoort leesbaar te blijven, en één enorme regel mag het bestand niet vullen. */
const MAX_ENTRY_CHARS = 8000;

const requestStore = new AsyncLocalStorage();

export function errorLogFile() {
  return (
    process.env.ERROR_LOG_FILE ||
    path.join(os.homedir(), ".local", "state", "goldfish", "errors.jsonl")
  );
}

/**
 * Express-middleware: onthoudt het request, zodat een fout die tijdens dat
 * request gelogd wordt erbij zegt waar (methode, pad, gebruiker).
 */
export function errorLogContext(req, _res, next) {
  requestStore.run(req, next);
}

function requestInfo() {
  const req = requestStore.getStore();
  if (!req) return undefined;
  return {
    method: req.method,
    path: (req.originalUrl || req.url || "").split("?")[0],
    ...(req.user?.id != null ? { user: req.user.id } : {}),
  };
}

function firstStack(args) {
  for (const a of args) {
    if (a instanceof Error && a.stack) return a.stack;
  }
  return undefined;
}

let dirReady = false;

/** Schrijft één regel; faalt nooit naar buiten (een logboek mag niets breken). */
export function writeErrorEntry(level, args) {
  try {
    const file = errorLogFile();
    if (!dirReady) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      dirReady = true;
    }
    // Errors zonder stack in het bericht zelf; de stack apart.
    const msg = util
      .formatWithOptions(
        { depth: 4, breakLength: Infinity },
        ...args.map((a) => (a instanceof Error ? `${a.name}: ${a.message}` : a))
      )
      .slice(0, MAX_ENTRY_CHARS);
    const stack = firstStack(args)?.slice(0, MAX_ENTRY_CHARS);
    const entry = {
      ts: new Date().toISOString(),
      level,
      msg,
      ...(stack ? { stack } : {}),
      ...(requestInfo() ? { req: requestInfo() } : {}),
      pid: process.pid,
    };
    try {
      if (fs.statSync(file).size > MAX_BYTES) fs.renameSync(file, `${file}.1`);
    } catch {
      // bestaat nog niet
    }
    fs.appendFileSync(file, JSON.stringify(entry) + "\n");
  } catch {
    // schijf vol, geen rechten: dan alleen nog de gewone console
  }
}

let installed = false;

/**
 * Laat console.error/warn ook in het logboek schrijven, en legt een crash vast
 * voordat het proces stopt. Na een crash stopt het proces nog steeds (exit 1):
 * doordraaien in een kapotte toestand is erger dan een schone herstart door
 * pm2 (productie) of de bewaker van scripts/dev.sh (fedora).
 *
 * Een onafgehandelde promise-rejection komt hier ook langs: Node maakt daar
 * standaard (--unhandled-rejections=throw) een uncaughtException van.
 */
export function installErrorLog() {
  if (installed) return;
  installed = true;

  for (const level of ["error", "warn"]) {
    const original = console[level].bind(console);
    console[level] = (...args) => {
      original(...args);
      writeErrorEntry(level, args);
    };
  }

  process.on("uncaughtException", (err, origin) => {
    writeErrorEntry("fatal", [`proces gecrasht (${origin})`, err]);
    // Rechtstreeks naar stderr, net als Node zelf zou doen (en niet via de
    // ingepakte console.error: dan stond hij er dubbel in).
    process.stderr.write(`${err?.stack || err}\n`);
    process.exit(1);
  });
}

/**
 * De nieuwste regels uit het logboek (en zo nodig de vorige generatie), nieuwste
 * eerst. [levels]: alleen deze niveaus; leeg = alles.
 */
export function readErrorEntries({ limit = 200, levels = [] } = {}) {
  const file = errorLogFile();
  const entries = [];
  for (const f of [file, `${file}.1`]) {
    let text;
    try {
      text = fs.readFileSync(f, "utf8");
    } catch {
      continue;
    }
    const lines = text.split("\n");
    for (let i = lines.length - 1; i >= 0 && entries.length < limit; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      try {
        const e = JSON.parse(line);
        if (levels.length === 0 || levels.includes(e.level)) entries.push(e);
      } catch {
        // half geschreven regel (crash tijdens schrijven): overslaan
      }
    }
    if (entries.length >= limit) break;
  }
  return entries;
}

/** Leegt het logboek (beide generaties). */
export function clearErrorEntries() {
  const file = errorLogFile();
  for (const f of [file, `${file}.1`]) {
    try {
      fs.rmSync(f, { force: true });
    } catch {
      // niets
    }
  }
}
