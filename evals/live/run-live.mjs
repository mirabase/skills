#!/usr/bin/env node
// Live behaviour evaluation: runs each scenario of evals/behaviour.json through a real agent (Claude Code in print
// mode, with this plugin) against the local stand-in server, then grades the calls the server recorded.
//
// It calls a paid model, so it does nothing without both an explicit flag and an environment variable:
//
//   node evals/live/run-live.mjs                  plan only: scenarios, commands, token estimate
//   MIRABASE_LIVE_EVAL_APPROVED=1 node .../run-live.mjs --approved [--runs 3] [--only B05] [--out dir]
//
// The stand-in server holds no data and forwards nothing; the agent's key is a dummy. See README.md next to this file.
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { grade } from "../lib/grade.mjs";
import { startMockServer } from "../lib/mock-server.mjs";

const PLUGIN_DIR = fileURLToPath(new URL("../../", import.meta.url));
const SCENARIOS = fileURLToPath(new URL("../behaviour.json", import.meta.url));
const DUMMY_KEY = "mb_eval_not_a_real_key";
/** A rough input size per turn: system prompt, tool list (about 18k tokens for the 22 tools), skills, a few tool rounds. */
const TOKENS_PER_TURN = { low: 30_000, high: 70_000 };

export function parseArgs(argv) {
  const options = { approved: false, runs: 3, only: undefined, out: undefined, claude: "claude", allowedTools: ["mcp__plugin_mirabase_mirabase", "Bash(curl:*)", "Skill"] };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--approved") options.approved = true;
    else if (arg === "--runs") options.runs = Number.parseInt(argv[++index], 10);
    else if (arg === "--only") options.only = argv[++index];
    else if (arg === "--out") options.out = argv[++index];
    else if (arg === "--claude") options.claude = argv[++index];
    else if (arg === "--allowed-tools") options.allowedTools = argv[++index].split(",");
    else throw new Error(`unknown argument ${arg}`);
  }
  if (!Number.isInteger(options.runs) || options.runs < 1) throw new Error("--runs must be a positive integer");
  return options;
}

export function selectScenarios(options) {
  const all = JSON.parse(readFileSync(SCENARIOS, "utf8")).scenarios;
  return options.only ? all.filter((scenario) => scenario.id.startsWith(options.only)) : all;
}

/** The command for one turn. `resume` continues the scenario's session from the previous turn. */
export function turnCommand(options, prompt, resume) {
  return [
    options.claude, "-p", prompt, "--output-format", "json", "--plugin-dir", PLUGIN_DIR,
    "--allowedTools", ...options.allowedTools,
    ...(resume ? ["--resume", resume] : []),
  ];
}

export function plan(options) {
  const scenarios = selectScenarios(options);
  const turns = scenarios.reduce((sum, scenario) => sum + scenario.turns.length, 0) * options.runs;
  return {
    scenarios: scenarios.map((scenario) => ({ id: scenario.id, turns: scenario.turns.length })),
    runs: options.runs,
    turns,
    estimated_input_tokens: { low: turns * TOKENS_PER_TURN.low, high: turns * TOKENS_PER_TURN.high },
    example_command: turnCommand(options, scenarios[0]?.turns[0] ?? "", undefined).map((part) => (part.includes(" ") ? JSON.stringify(part) : part)).join(" "),
  };
}

function runTurn(command, env, cwd) {
  return new Promise((resolve) => {
    const child = spawn(command[0], command.slice(1), { env, cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("close", (code) => {
      let parsed;
      try {
        parsed = JSON.parse(stdout);
      } catch {
        parsed = undefined;
      }
      resolve({ code, result: parsed, stderr: stderr.slice(-2000) });
    });
  });
}

async function runScenario(options, scenario, attempt, outDir) {
  const server = await startMockServer({ fixtures: scenario.fixtures ?? {} });
  const work = mkdtempSync(join(tmpdir(), "mirabase-live-eval-"));
  const env = {
    ...process.env,
    MIRABASE_API_URL: server.url,
    MIRABASE_API_KEY: DUMMY_KEY,
    MIRABASE_CAPTURE: "off",
    CLAUDE_PLUGIN_DATA: join(work, "plugin-data"),
    ...(scenario.env ?? {}),
  };
  let session;
  const turns = [];
  try {
    for (const [index, prompt] of scenario.turns.entries()) {
      server.mark({ type: "turn", index });
      const outcome = await runTurn(turnCommand(options, prompt, session), env, work);
      session = outcome.result?.session_id ?? session;
      server.mark({ type: "final", text: outcome.result?.result ?? "" });
      turns.push({ prompt, code: outcome.code, usage: outcome.result?.usage, stderr: outcome.code === 0 ? undefined : outcome.stderr });
    }
  } finally {
    await server.close();
  }
  const graded = grade(server.events, scenario.expect);
  const record = { id: scenario.id, attempt, ...graded, turns, events: server.events };
  writeFileSync(join(outDir, `${scenario.id}.${attempt}.json`), `${JSON.stringify(record, null, 2)}\n`);
  return record;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const summary = plan(options);
  if (!options.approved || process.env.MIRABASE_LIVE_EVAL_APPROVED !== "1") {
    console.log(JSON.stringify({ mode: "plan only: nothing was run", ...summary }, null, 2));
    console.log("\nThis calls a paid model. To run it after the owner approves: MIRABASE_LIVE_EVAL_APPROVED=1 node run-live.mjs --approved");
    return;
  }
  const outDir = options.out ?? mkdtempSync(join(tmpdir(), "mirabase-live-eval-out-"));
  mkdirSync(outDir, { recursive: true });
  const results = [];
  for (const scenario of selectScenarios(options)) {
    for (let attempt = 1; attempt <= options.runs; attempt += 1) {
      const record = await runScenario(options, scenario, attempt, outDir);
      results.push(record);
      console.log(`${record.pass ? "pass" : "FAIL"} ${scenario.id} #${attempt}${record.pass ? "" : `: ${record.failures.join("; ")}`}`);
    }
  }
  const passed = results.filter((record) => record.pass).length;
  console.log(`\n${passed}/${results.length} passed. Records in ${outDir}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
