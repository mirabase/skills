// What makes the plugin pleasant or not on an ordinary day: several agents at once, two repositories in one Space, a
// server that does not answer, what the person is told, and taking everything out again. The hooks and the command run
// as Claude Code runs them, against the fake API. Nothing leaves 127.0.0.1.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { repositoryMark } from "../hooks/team.mjs";
import { createFakeMirabase, splitNotice } from "./team-fake-server.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HOOK = join(ROOT, "hooks", "mirabase.mjs");
const GATE = join(ROOT, "hooks", "gate.mjs");
const CLI = join(ROOT, "bin", "mirabase-team.mjs");
const AMY = "mb_test_everyday_amy_must_not_leak";
const BO = "mb_test_everyday_bo_must_not_leak";
const TEAM = "col_team";

let work;
let fake;
let API;
let n = 0;

before(async () => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "mirabase-everyday-test-")));
  const person = (id, name) => ({ principal_id: id, kind: "human", roles: ["member"], display_name: name, capabilities: ["knowledge:read", "knowledge:write"] });
  fake = createFakeMirabase({ keys: { [AMY]: person("prn_amy", "Amy"), [BO]: person("prn_bo", "Bo") } });
  API = await fake.listen();
  fake.describe(TEAM, { name: "Design", external_id: "design", members: { prn_amy: { role: "editor" }, prn_bo: { role: "editor" } } });
  fake.describe("col_amy", { name: "Amy", default_of: "prn_amy", members: { prn_amy: { role: "owner" } } });
});
after(async () => {
  await fake.close();
  rmSync(work, { recursive: true, force: true });
});

function run(cwd, home, args, input, env = {}) {
  return new Promise((done) => {
    const started = Date.now();
    const child = spawn(process.execPath, args, { cwd, env: { PATH: process.env.PATH, HOME: home, CLAUDE_PLUGIN_DATA: join(home, "data"), MIRABASE_HOOK_FOREGROUND: "1", ...env } });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code) => done({ code, ...splitNotice(stdout), stderr, ms: Date.now() - started }));
    child.stdin.end(input === undefined ? "" : JSON.stringify(input));
  });
}
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

/** A home and a repository in it, joined with the person's key unless `join` is false. */
async function person(key, { origin, join: joined = true, folder = "web", before: prepare } = {}) {
  const home = join(work, `home${(n += 1)}`);
  const dir = join(home, folder);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "README.md"), "one\n");
  git(dir, "init", "-q", "-b", "main");
  git(dir, "add", ".");
  git(dir, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "first");
  if (origin) git(dir, "remote", "add", "origin", origin);
  prepare?.(dir);
  const file = join(home, "me.env");
  writeFileSync(file, `MIRABASE_API_KEY=${key}\nMIRABASE_API_URL=${API}\nMIRABASE_SPACE=ext:design\n`);
  chmodSync(file, 0o600);
  const p = {
    home, dir, file,
    cli: (args, cwd = dir) => run(cwd, home, [CLI, ...args]),
    hook: (event, input = {}, env = {}, cwd = dir) => run(cwd, home, [["pre-tool", "post-tool"].includes(event) ? GATE : HOOK, event], { cwd, ...input }, env),
  };
  if (joined) {
    const r = await p.cli(["join", "--no-codex", "--hooks", "plugin", "--key-file", file]);
    assert.equal(r.code, 0, r.stderr);
  }
  return p;
}
const edit = (dir, rel, session, agent) => ({ session_id: session, tool_name: "Write", tool_input: { file_path: join(dir, rel), content: "x\n" }, ...(agent === undefined ? {} : { agent_id: agent }) });
const listOf = (space, folder) => [...fake.spaces.get(space).files.keys()].filter((path) => path.startsWith(folder));

// ---------- several agents at once ----------

test("eight subagents of one session editing at once: every file is in the handoff, every lease is released", async () => {
  const amy = await person(AMY);
  const session = "parallel1-0000";
  await amy.hook("session-start", { session_id: session, source: "startup" });
  await Promise.all(Array.from({ length: 8 }, async (_, i) => {
    const input = edit(amy.dir, `part${i}.js`, session, `agent${i}`);
    assert.equal((await amy.hook("pre-tool", input)).stdout, "");
    writeFileSync(join(amy.dir, `part${i}.js`), "x\n");
    await amy.hook("post-tool", input);
  }));
  await amy.hook("session-end", { session_id: session, reason: "exit" });
  const note = listOf(TEAM, "/handoffs/").map((path) => fake.read(TEAM, path).text).find((text) => text.includes("parallel1".slice(0, 8)));
  const edited = note.split("## Uncommitted changes")[0];
  for (let i = 0; i < 8; i += 1) assert.match(edited, new RegExp(`part${i}\\.js`, "u"));
  const leases = listOf(TEAM, "/leases/").map((path) => JSON.parse(fake.read(TEAM, path).text)).filter((l) => l.path.startsWith("part"));
  assert.equal(leases.length, 8);
  assert.deepEqual(leases.filter((l) => !l.released).map((l) => l.path), []);
});

test("twelve worktrees recorded at the same moment are all recorded", async () => {
  const home = join(work, "race");
  mkdirSync(home, { recursive: true });
  const code = `import { recordCheckout } from ${JSON.stringify(pathToFileURL(join(ROOT, "hooks", "team.mjs")).href)}; recordCheckout(process.argv[1], { space: "col_x" });`;
  await Promise.all(Array.from({ length: 12 }, (_, i) => run(home, home, ["--input-type=module", "-e", code, `/tmp/worktree-${i}`])));
  const all = JSON.parse(readFileSync(join(home, ".config", "mirabase", "team", "checkouts.json"), "utf8"));
  assert.equal(Object.keys(all).length, 12);
  assert.deepEqual(readdirSync(join(home, ".config", "mirabase", "team")), ["checkouts.json"]);
});

test("a subagent's edit leaves the news for the agent the user talks to", async () => {
  const amy = await person(AMY);
  const session = "newsagent-0000";
  await amy.hook("session-start", { session_id: session, source: "startup" });
  const state = join(amy.home, "data", "news", `${session}.json`);
  const old = () => writeFileSync(state, JSON.stringify({ ...JSON.parse(readFileSync(state, "utf8")), checkedAt: 0 }));
  fake.put(TEAM, "/docs/plan.md", "new plan", "prn_bo");
  old();
  assert.equal((await amy.hook("post-tool", edit(amy.dir, "a.js", session, "agent1"))).stdout, "");
  old();
  assert.match((await amy.hook("post-tool", edit(amy.dir, "a.js", session))).stdout, /Bo added \/docs\/plan\.md/u);
});

test("a worktree made by another tool joins, and its next session has the tools", async () => {
  const amy = await person(AMY);
  const tree = join(amy.home, "tree");
  git(amy.dir, "worktree", "add", "-q", "-b", "side", tree);
  const start = await amy.hook("session-start", { session_id: "tree1-0000", source: "startup" }, {}, tree);
  assert.match(start.stdout, /you are amy@[0-9a-f]{4}\.tree in Space "Design"/u);
  assert.match(start.stdout, /this worktree has just joined/u);
  const { mirabase } = JSON.parse(readFileSync(join(tree, ".mcp.json"), "utf8")).mcpServers;
  assert.equal(mirabase.url, `${API}/mcp`);
  assert.ok(mirabase.headersHelper.includes(tree) && !JSON.stringify(mirabase).includes(AMY));
  assert.equal(git(tree, "status", "--short"), "");
  assert.doesNotMatch((await amy.hook("session-start", { session_id: "tree2-0000", source: "startup" }, {}, tree)).stdout, /has just joined/u);
});

// ---------- two repositories, one Space ----------

test("the same path in two repositories of a team is two files; in clones of one repository it is one", async () => {
  assert.equal(repositoryMark("git@example.com:acme/web.git"), repositoryMark("https://example.com/amy/Web/"));
  assert.notEqual(repositoryMark("git@example.com:acme/web.git"), repositoryMark("git@example.com:acme/api.git"));
  assert.equal(repositoryMark(""), "");
  const amy = await person(AMY, { origin: "git@example.com:acme/shop-web.git" });
  await amy.hook("session-start", { session_id: "repoamy1-0", source: "startup" });
  await amy.hook("pre-tool", edit(amy.dir, "package.json", "repoamy1-0"));
  const other = await person(BO, { origin: "https://example.com/acme/shop-api.git", folder: "api" });
  assert.doesNotMatch((await other.hook("session-start", { session_id: "repobo1-0", source: "startup" })).stdout, /package\.json is being edited/u);
  assert.equal((await other.hook("pre-tool", edit(other.dir, "package.json", "repobo1-0"))).stdout, "");
  const clone = await person(BO, { origin: "https://example.com/bo/shop-web.git", folder: "copy" });
  assert.match((await clone.hook("pre-tool", edit(clone.dir, "package.json", "repobo2-0"))).stdout, /package\.json is being edited by amy@/u);
  // A folder without an origin says nothing about its repository, so it is still compared.
  const bare = await person(BO, { folder: "bare" });
  assert.match((await bare.hook("pre-tool", edit(bare.dir, "package.json", "repobo3-0"))).stdout, /package\.json is being edited by amy@/u);
});

// ---------- a server that does not answer ----------

test("a server that never answers costs time at the start, and not again at every prompt", async () => {
  const hole = createServer((socket) => socket.on("error", () => {}));
  await new Promise((done) => hole.listen(0, "127.0.0.1", done));
  let asked = 0;
  hole.on("connection", () => (asked += 1));
  try {
    const amy = await person(AMY, { join: false });
    const env = { MIRABASE_API_KEY: AMY, MIRABASE_API_URL: `http://127.0.0.1:${hole.address().port}`, MIRABASE_SPACE: TEAM };
    const start = await amy.hook("session-start", { session_id: "hole", source: "startup" }, env);
    assert.match(start.stdout, /did not answer within 3 seconds/u);
    asked = 0;
    for (let i = 0; i < 3; i += 1) assert.equal((await amy.hook("user-prompt", { session_id: "hole", prompt: "go on" }, env)).stdout, "");
    assert.equal(asked, 0);
    // Each failure in a row makes the pause longer.
    const file = join(amy.home, "data", "news", "hole.json");
    const first = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify({ ...first, quietUntil: 0 }));
    await amy.hook("user-prompt", { session_id: "hole", prompt: "go on" }, env);
    const second = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(second.misses, 2);
    assert.ok(second.quietUntil - Date.now() > 20_000);
    // Back again: the next prompt after the pause gets its context.
    writeFileSync(file, JSON.stringify({ ...second, apiUrl: API, quietUntil: 0 }));
    fake.put(TEAM, "/docs/launch.md", "The launch date is Friday.", "prn_bo");
    assert.match((await amy.hook("user-prompt", { session_id: "hole", prompt: "launch date" }, { ...env, MIRABASE_API_URL: API })).stdout, /launch/u);
  } finally {
    hole.close();
  }
});

test("why the server was not reached, and a fix that fits", async () => {
  // A port that was just free. Port 1 would not do: fetch refuses it before it connects.
  const probe = createServer();
  await new Promise((done) => probe.listen(0, "127.0.0.1", done));
  const closed = `http://127.0.0.1:${probe.address().port}`;
  await new Promise((done) => probe.close(done));
  const amy = await person(AMY, { join: false });
  const start = async (url) => (await amy.hook("session-start", { session_id: "why", source: "startup" }, { MIRABASE_API_KEY: AMY, MIRABASE_API_URL: url })).stdout;
  const refused = await start(closed);
  assert.match(refused, /refused the connection: nothing is running at that address/u);
  assert.match(refused, /Fix: start the server, or correct MIRABASE_API_URL/u);
  assert.match(await start("https://nothing.invalid"), /could not be found: this computer is offline, or the address is wrong|could not be reached/u);
  const joined = await person(AMY);
  const file = join(joined.home, ".config", "mirabase", "team", "checkouts.json");
  writeFileSync(file, readFileSync(file, "utf8").replaceAll(API, closed));
  const text = (await joined.hook("session-start", { session_id: "why2", source: "startup" })).stdout;
  assert.match(text, /Fix: check this computer's internet connection/u);
  assert.doesNotMatch(text, /MIRABASE_API_URL/u);
});

// ---------- what the person is told ----------

test("the person is told once where the conversation is saved, and again when that changes", async () => {
  const amy = await person(AMY, { join: false });
  const start = (env = {}) => amy.hook("session-start", { session_id: "told", source: "startup" }, { MIRABASE_API_KEY: AMY, MIRABASE_API_URL: API, ...env });
  const first = await start();
  assert.equal(first.shown, 'Mirabase saves this conversation to "Amy", where only you can read it. Set MIRABASE_CAPTURE=off to disable saving.');
  assert.match(first.stdout, /this conversation is saved to "Amy"/u);
  assert.equal((await start()).shown, undefined);
  const shared = await start({ MIRABASE_SPACE: TEAM, MIRABASE_CAPTURE: "on" });
  assert.equal(shared.shown, 'Mirabase saves this conversation to "Design", where 2 members can read it. Set MIRABASE_CAPTURE=off to disable saving.');
});

test("without a key the person is told once what is missing; nothing is said about a session that is not saved", async () => {
  const amy = await person(AMY, { join: false });
  const start = (env) => amy.hook("session-start", { session_id: "nokey", source: "startup" }, env);
  assert.match((await start({})).shown, /^Mirabase is installed with no key yet, so nothing is recalled or saved automatically\./u);
  assert.equal((await start({})).shown, undefined);
  assert.equal((await start({ MIRABASE_API_KEY: AMY, MIRABASE_API_URL: API, MIRABASE_CAPTURE: "off" })).shown, undefined);
  assert.equal((await start({ MIRABASE_API_KEY: BO, MIRABASE_API_URL: API, MIRABASE_SPACE: TEAM })).shown, undefined);
});

test("off is off in every spelling, and a word that means nothing does not save where others read", async () => {
  const amy = await person(AMY, { join: false });
  const line = async (value) => (await amy.hook("session-start", { session_id: "spelling", source: "startup" }, { MIRABASE_API_KEY: BO, MIRABASE_API_URL: API, MIRABASE_SPACE: TEAM, MIRABASE_CAPTURE: value })).stdout.split("\n")[0];
  for (const value of ["off", "false", "0", "No"]) assert.match(await line(value), /saving conversations is turned off/u, value);
  assert.match(await line("ture"), /is not saved: "Design" is shared by 2 members/u);
  for (const value of ["on", "true", "1"]) assert.match(await line(value), /is saved to "Design" \(2 members can read it\)/u, value);
});

test("a Space with nothing in it adds no empty sections", async () => {
  fake.describe("col_new", { name: "New", external_id: "new", members: { prn_amy: { role: "owner" } } });
  fake.put("col_new", "/.mirabase/memory/MEMORY.md", "# Memory\n", "prn_amy");
  const amy = await person(AMY, { join: false });
  const env = { MIRABASE_API_KEY: AMY, MIRABASE_API_URL: API, MIRABASE_SPACE: "col_new" };
  assert.doesNotMatch((await amy.hook("session-start", { session_id: "empty", source: "startup" }, env)).stdout, /What Mirabase remembers/u);
  assert.equal((await amy.hook("user-prompt", { session_id: "empty", prompt: "zebra quartz" }, env)).stdout, "");
});

// ---------- leaving ----------

test("leave takes out what join wrote and nothing else", async () => {
  const own = { mcpServers: { other: { type: "http", url: "https://example.com/mcp" } } };
  const settings = { permissions: { allow: ["Bash(ls:*)"] }, hooks: { Stop: [{ hooks: [{ type: "command", command: "echo mine" }] }] } };
  const toml = 'model = "x"\n\n[mcp_servers.other]\nurl = "https://example.com/mcp"\n';
  const amy = await person(AMY, {
    join: false,
    before: (dir) => {
      mkdirSync(join(dir, ".claude"));
      mkdirSync(join(dir, ".codex"));
      writeFileSync(join(dir, ".mcp.json"), JSON.stringify(own));
      writeFileSync(join(dir, ".claude", "settings.local.json"), JSON.stringify(settings));
      writeFileSync(join(dir, ".codex", "config.toml"), toml);
    },
  });
  mkdirSync(join(amy.home, ".codex"));
  const exclude = join(amy.dir, ".git", "info", "exclude");
  const excluded = existsSync(exclude) ? readFileSync(exclude, "utf8") : "";
  const joined = await amy.cli(["join", "--hooks", "settings", "--key-file", amy.file]);
  assert.equal(joined.code, 0, joined.stderr);
  // The plugin puts nothing on PATH: what is printed can be pasted as it is.
  assert.ok(joined.stdout.includes(`\`node "${CLI}" run -- codex\``), joined.stdout);
  assert.match(readFileSync(join(amy.dir, ".codex", "config.toml"), "utf8"), /mcp_servers\.mirabase/u);
  const left = await amy.cli(["leave"]);
  assert.equal(left.code, 0, left.stderr);
  assert.match(left.stdout, /^Left "Design" \(/u);
  assert.match(left.stdout, /Pass --delete-key to delete it/u);
  const json = (...path) => JSON.parse(readFileSync(join(amy.dir, ...path), "utf8"));
  assert.deepEqual(json(".mcp.json"), own);
  assert.deepEqual(json(".claude", "settings.local.json"), settings);
  assert.equal(readFileSync(join(amy.dir, ".codex", "config.toml"), "utf8"), toml);
  assert.ok(!existsSync(join(amy.dir, ".codex", "hooks.json")) && !existsSync(join(amy.dir, ".mirabase")));
  // Lines for files of the person's own stay out of sight: this tool cannot tell who wrote those.
  assert.equal(readFileSync(exclude, "utf8").includes(".mirabase"), excluded.includes(".mirabase"));
  assert.match((await amy.hook("session-start", { session_id: "gone", source: "startup" })).stdout, /no key is set up on this computer/u);
  assert.match((await amy.cli(["leave"])).stdout, /has not joined a Space\. Nothing was changed\./u);
});

test("a folder that had none of the files has none after leaving; a worktree that left stays out", async () => {
  const amy = await person(AMY);
  const tree = join(amy.home, "tree");
  git(amy.dir, "worktree", "add", "-q", "-b", "side", tree);
  await amy.hook("session-start", { session_id: "wt1-0000", source: "startup" }, {}, tree);
  assert.match((await amy.cli(["leave"], tree)).stdout, new RegExp(`Still joined, worktrees of the same repository:\n  ${amy.dir}`, "u"));
  assert.match((await amy.hook("session-start", { session_id: "wt2-0000", source: "startup" }, {}, tree)).stdout, /no key is set up/u);
  assert.equal(existsSync(join(tree, ".mirabase")), false);
  assert.equal(git(amy.dir, "status", "--short"), "");
  await amy.cli(["leave"]);
  assert.deepEqual(readdirSync(amy.dir).sort(), [".git", "README.md"]);
  assert.equal(git(amy.dir, "status", "--short"), "");
});

test("leave --all --delete-key leaves no key and no record on the computer; a file that is no JSON stops it unchanged", async () => {
  const amy = await person(AMY);
  const broken = join(amy.dir, ".mcp.json");
  const good = readFileSync(broken, "utf8");
  writeFileSync(broken, "{ not json");
  const failed = await amy.cli(["leave", "--all", "--delete-key"]);
  assert.equal(failed.code, 1);
  assert.match(failed.stderr, /everything was put back/u);
  assert.ok(existsSync(join(amy.dir, ".mirabase", "agent.json")));
  writeFileSync(broken, good);
  const gone = join(amy.home, "gone");
  git(amy.dir, "worktree", "add", "-q", "-b", "side", gone);
  await amy.hook("session-start", { session_id: "all1-0000", source: "startup" }, {}, gone);
  rmSync(gone, { recursive: true });
  const left = await amy.cli(["leave", "--all", "--delete-key"]);
  assert.equal(left.code, 0, left.stderr);
  assert.match(left.stdout, /Deleted .*member\.env\. The key still works until revoked\./u);
  const home = join(amy.home, ".config", "mirabase", "team");
  const kept = execFileSync("find", [home, "-type", "f"], { encoding: "utf8" });
  assert.doesNotMatch(kept, /member\.env|mirabase-hook\.mjs/u);
  assert.deepEqual(JSON.parse(readFileSync(join(home, "checkouts.json"), "utf8")), {});
});

test("the command explains itself", async () => {
  const amy = await person(AMY, { join: false });
  const help = await amy.cli(["--help"]);
  assert.equal(help.code, 0);
  for (const command of ["join", "status", "leave", "init", "assign", "rotate", "run"]) assert.match(help.stdout, new RegExp(`^ {2}${command}`, "mu"));
  const wrong = await amy.cli(["jion"]);
  assert.equal(wrong.code, 2);
  assert.match(wrong.stderr, /there is no command jion/u);
});
