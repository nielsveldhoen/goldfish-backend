// Driver "claude-cli": start de Claude Code-CLI headless (`claude -p`) onder
// de OS-gebruiker die de backend draait en gebruikt diens abonnement.
// Alleen voor eigen, lokaal gebruik (zie assertAiConfig in aiProvider.js).
//
// Zonder tools, zonder sessie-opslag en zonder MCP: het model krijgt alleen
// de prompt en moet één JSON-object volgens het schema teruggeven. De prompt
// gaat via stdin (geen lengtegrens van de commandline, niet zichtbaar in ps).
//
// Vereist: `claude` op het PATH en ingelogd voor deze gebruiker. Een ander
// pad kan met AI_CLAUDE_BIN.
import { spawn } from "child_process";
import os from "os";

const BIN = process.env.AI_CLAUDE_BIN || "claude";
const TIMEOUT_MS = Number(process.env.AI_TIMEOUT_MS) || 10 * 60 * 1000;

function run(args, stdin) {
  return new Promise((resolve, reject) => {
    // cwd buiten de repo: de CLI zoekt anders project-instellingen en
    // CLAUDE.md-bestanden in de werkmap.
    const child = spawn(BIN, args, { cwd: os.tmpdir(), stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`claude-cli: geen antwoord binnen ${TIMEOUT_MS / 1000} s`));
    }, TIMEOUT_MS);

    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(
        e.code === "ENOENT"
          ? new Error(`claude-cli: "${BIN}" niet gevonden — is Claude Code geïnstalleerd voor deze gebruiker?`)
          : e
      );
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, out, err });
    });
    child.stdin.on("error", () => {}); // EPIPE als de CLI al gestopt is
    child.stdin.end(stdin);
  });
}

export async function complete({ model, system, input, schema }) {
  const args = [
    "-p",
    "--output-format", "json",
    "--model", model,
    "--tools", "",
    "--no-session-persistence",
    "--strict-mcp-config",
    "--disable-slash-commands",
    "--system-prompt", system,
    "--json-schema", JSON.stringify(schema),
  ];

  const { code, out, err } = await run(args, input);

  let data;
  try {
    data = JSON.parse(out);
  } catch {
    throw new Error(`claude-cli: onleesbare uitvoer (exit ${code}): ${(err || out).slice(0, 300)}`);
  }

  if (data.is_error || data.subtype !== "success") {
    throw new Error(`claude-cli: ${String(data.result || data.subtype || "onbekende fout").slice(0, 300)}`);
  }

  // Met --json-schema staat het resultaat in structured_output; `result` is
  // dezelfde JSON als tekst (terugval voor oudere CLI-versies).
  let json = data.structured_output ?? null;
  if (json === null && typeof data.result === "string") {
    try {
      json = JSON.parse(data.result);
    } catch {
      json = null;
    }
  }

  const u = data.usage || {};
  // Het werkelijk gebruikte model (een alias als "sonnet" wordt hier de
  // volledige naam); bij meerdere het model met de meeste uitvoer.
  const used = Object.entries(data.modelUsage || {})
    .sort((a, b) => (b[1].outputTokens || 0) - (a[1].outputTokens || 0))[0]?.[0];

  return {
    json,
    model: used || model,
    usage: {
      input: u.input_tokens,
      output: u.output_tokens,
      cacheRead: u.cache_read_input_tokens,
      cacheWrite: u.cache_creation_input_tokens,
    },
    reportedCostUsd: data.total_cost_usd,
  };
}
