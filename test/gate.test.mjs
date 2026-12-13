// The gate in front of the PreToolUse and PostToolUse hooks: a session with no `.mirabase/agent.json` near its working
// folder exits without loading the hook script; any other hands the input to mirabase.mjs. Its search must never miss a
// file team.mjs findAgent would find.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import module from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { parseInput, teamFileNear } from "../hooks/gate.mjs";
import { findAgent } from "../hooks/team.mjs";

const PLUGIN = fileURLToPath(new URL("../", import.meta.url));
const GATE = join(PLUGIN, "hooks", "gate.mjs");
const work = mkdtempSync(join(tmpdir(), "mirabase-gate-"));
after(() => rmSync(work, { recursive: true, force: true }));

const dir = (...parts) => {
  const path = join(work, ...parts);
  mkdirSync(path, { recursive: true });
  return path;
};
const agentFile = (root, body = { space: "ext:demo", role: "worker" }) => writeFileSync(join(dir(root, ".mirabase"), "agent.json"), JSON.stringify(body));

// Layouts: a solo repository; a team checkout (from its root and a subfolder); a linked worktree inside it with its own
// `.git` file and no agent.json (the main checkout's file is not picked up); a team file above a repository's top (not
// searched); an agent.json that is not valid (findAgent rejects it, the gate passes it on).
dir("solo", ".git");
dir("solo", "src");
dir("team", ".git");
dir("team", "src", "deep");
agentFile("team");
dir("team", "wt");
writeFileSync(join(work, "team", "wt", ".git"), "gitdir: ../.git/worktrees/wt\n");
dir("outer", "repo", ".git");
agentFile("outer");
dir("broken", ".git");
mkdirSync(join(work, "broken", ".mirabase"), { recursive: true });
writeFileSync(join(work, "broken", ".mirabase", "agent.json"), "not json");

test("the gate finds the team file wherever findAgent does, and never misses one", () => {
  const cases = [["solo"], ["solo", "src"], ["team"], ["team", "src", "deep"], ["team", "wt"], ["outer", "repo"], ["broken"]];
  const seen = {};
  for (const parts of cases) {
    const at = join(work, ...parts);
    const gate = teamFileNear(at);
    seen[parts.join("/")] = gate;
    if (findAgent(at) !== undefined) assert.ok(gate, `the gate misses ${parts.join("/")}`);
  }
  assert.deepEqual(seen, { solo: false, "solo/src": false, team: true, "team/src/deep": true, "team/wt": false, "outer/repo": false, broken: true });
  assert.equal(teamFileNear(""), false);
});

test("the gate reads the input as mirabase.mjs does", () => {
  assert.deepEqual(parseInput('{"cwd":"/x"}'), { cwd: "/x" });
  assert.deepEqual(parseInput("not json"), {});
  assert.deepEqual(parseInput("null"), {});
});

test("the gate imports only node:fs and node:path", () => {
  const imports = [...readFileSync(GATE, "utf8").matchAll(/^import .* from "([^"]+)";$/gmu)].map((m) => m[1]);
  assert.deepEqual(imports.sort(), ["node:fs", "node:path"]);
  assert.match(readFileSync(GATE, "utf8"), /await import\("\.\/mirabase\.mjs"\)/u);
});

test("the plugin's PreToolUse and PostToolUse hooks go through the gate; the others do not", () => {
  const hooks = JSON.parse(readFileSync(join(PLUGIN, "hooks", "hooks.json"), "utf8")).hooks;
  const command = (event) => hooks[event][0].hooks[0].command;
  assert.match(command("PreToolUse"), /hooks\/gate\.mjs" pre-tool$/u);
  assert.match(command("PostToolUse"), /hooks\/gate\.mjs" post-tool$/u);
  for (const event of ["SessionStart", "UserPromptSubmit", "Stop", "PreCompact", "SessionEnd"]) assert.match(command(event), /hooks\/mirabase\.mjs" /u);
});

// Which modules a run loads, from a module hook in a preload file (Node 22.15 or newer).
const traced = typeof module.registerHooks === "function";
test("without a team file the hook script is never loaded; with one it runs with the input the gate read", { skip: !traced && "module.registerHooks needs Node 22.15+" }, () => {
  const tracer = join(work, "trace.mjs");
  writeFileSync(tracer, 'import module from "node:module";\nmodule.registerHooks({ resolve(specifier, context, next) { const r = next(specifier, context); if (r.url.endsWith("/hooks/mirabase.mjs")) process.stderr.write("loaded mirabase.mjs\\n"); return r; } });\n');
  const env = { PATH: process.env.PATH, HOME: join(work, "home"), CLAUDE_PLUGIN_DATA: dir("data"), MIRABASE_TEAM_HOME: dir("team-home") };
  const run = (cwd, event) => spawnSync(process.execPath, ["--import", tracer, GATE, event], { input: JSON.stringify({ session_id: "s1", cwd, hook_event_name: "PreToolUse", tool_name: "Edit", tool_input: { file_path: join(cwd, "a.txt") } }), env, encoding: "utf8" });
  for (const event of ["pre-tool", "post-tool"]) {
    const solo = run(join(work, "solo", "src"), event);
    assert.equal(solo.status, 0);
    assert.equal(solo.stdout, "");
    assert.doesNotMatch(solo.stderr, /loaded mirabase\.mjs/u, `${event} in a solo checkout loads nothing`);
    // An agent.json this machine never assigned: mirabase.mjs is loaded, finds the team untrusted and does nothing.
    const team = run(join(work, "team", "src"), event);
    assert.equal(team.status, 0);
    assert.equal(team.stdout, "");
    assert.match(team.stderr, /loaded mirabase\.mjs/u, `${event} in a team checkout runs the hook script`);
  }
});
