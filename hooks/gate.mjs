#!/usr/bin/env node
// The plugin's PreToolUse and PostToolUse hooks run on every edit and shell command, and do work only in a checkout set
// up for a team (`.mirabase/agent.json`, see team.mjs), or, after an edit, when five minutes have passed since the
// session last asked what others changed (news.mjs). This gate decides both with node:fs and node:path alone, so any
// other session exits without loading the hook script and its modules; otherwise it hands the input it read
// to mirabase.mjs, which decides everything else as before (whether the team is trusted, whether the project's own
// settings run the hooks instead).
//
// The search is a superset of team.mjs findAgent: it looks for the file in the same folders (up to and including the
// first one with `.git`), but does not skip the home folder or check the file's contents, so it never stops a hook that
// findAgent would have run.
import { existsSync, statSync } from "node:fs";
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

/** The same number as EDIT_EVERY_MS in news.mjs. */
const NEWS_EVERY_MS = 5 * 60_000;

/**
 * Whether this session keeps a place in the change feed (`news/<session>.json`, written on every check) and has not
 * asked for five minutes. Claude Code gives a plugin's hooks CLAUDE_PLUGIN_DATA.
 */
export function newsDue(sessionId, dataDir = process.env.CLAUDE_PLUGIN_DATA, now = Date.now()) {
  if (typeof sessionId !== "string" || sessionId === "" || !dataDir) return false;
  try {
    return now - statSync(join(dataDir, "news", `${sessionId.replace(/[^A-Za-z0-9._-]/gu, "_").slice(0, 120)}.json`)).mtimeMs >= NEWS_EVERY_MS;
  } catch {
    return false;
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
  // A subagent's edit does not fetch the news: it would be told, and the agent the user talks to would not.
  if (!teamFileNear(where) && !(argv[0] === "post-tool" && input.agent_id === undefined && newsDue(input.session_id))) return;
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
