#!/usr/bin/env node
// The plugin's PreToolUse and PostToolUse hooks run on every edit and shell command, and do work only in a checkout set
// up for a team (`.mirabase/agent.json`, see team.mjs). This gate decides that with node:fs and node:path alone, so a
// session without a team exits without loading the hook script and its modules; otherwise it hands the input it read
// to mirabase.mjs, which decides everything else as before (whether the team is trusted, whether the project's own
// settings run the hooks instead).
//
// The search is a superset of team.mjs findAgent: it looks for the file in the same folders (up to and including the
// first one with `.git`), but does not skip the home folder or check the file's contents, so it never stops a hook that
// findAgent would have run.
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/** Whether `dir` or a folder above it, up to the repository's top, holds `.mirabase/agent.json`. */
export function teamFileNear(dir) {
  if (typeof dir !== "string" || dir === "") return false;
  let at = resolve(dir);
  for (;;) {
    if (existsSync(join(at, ".mirabase", "agent.json"))) return true;
    if (existsSync(join(at, ".git"))) return false;
    const up = dirname(at);
    if (up === at) return false;
    at = up;
  }
}

/** The hook input as mirabase.mjs reads it: a JSON object, else an empty one. */
export function parseInput(raw) {
  try {
    const input = JSON.parse(raw);
    return input !== null && typeof input === "object" ? input : {};
  } catch {
    return {};
  }
}

async function gate(argv) {
  let raw = "";
  for await (const chunk of process.stdin) raw += chunk;
  const input = parseInput(raw);
  const where = typeof input.cwd === "string" && input.cwd !== "" ? input.cwd : process.cwd();
  if (!teamFileNear(where)) return;
  const { runHook } = await import("./mirabase.mjs");
  await runHook(argv, input);
}

// Run as a script (the plugin's hooks.json), not when a test imports it.
if (process.argv[1] !== undefined && resolve(process.argv[1]).endsWith(join("hooks", "gate.mjs"))) {
  // Like mirabase.mjs, the gate never fails a tool call.
  gate(process.argv.slice(2)).then(
    () => {
      process.exitCode = 0;
    },
    () => {
      process.exitCode = 0;
    },
  );
}
