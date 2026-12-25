// Leaving a Space when something went wrong before: a file is gone or is a link, the folder was moved, the record is not
// readable, another folder cannot be changed. The person's own servers and keys are never lost without a word. The
// command runs as a person runs it, with its own home folder, against the fake API. Nothing leaves 127.0.0.1.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import { createFakeMirabase } from "./team-fake-server.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HOOK = join(ROOT, "hooks", "mirabase.mjs");
const CLI = join(ROOT, "bin", "mirabase-team.mjs");
const KEY = "mb_test_leaving_amy_must_not_leak";
const OWN = "mb_test_leaving_own_server_must_not_leak";
const MCP = { mcpServers: { mirabase: { type: "http", url: "https://own.example/mcp", headers: { Authorization: `Bearer ${OWN}` } }, gh: { command: "gh-mcp" } } };
const TOML = 'model = "x"\n\n[mcp_servers.mirabase]\nurl = "https://own.example/mcp"\nbearer_token_env_var = "MY_KEY"\n';

let work;
let fake;
let API;
let n = 0;
/** Everything the command printed, looked at once for keys at the end. */
let printed = "";

before(async () => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "mirabase-leaving-test-")));
  fake = createFakeMirabase({ keys: { [KEY]: { principal_id: "prn_amy", kind: "human", roles: ["member"], display_name: "Amy", capabilities: ["knowledge:read", "knowledge:write"] } } });
  API = await fake.listen();
  fake.describe("col_design", { name: "Design", members: { prn_amy: { role: "editor" } } });
  fake.describe("col_writing", { name: "Writing", members: { prn_amy: { role: "editor" } } });
});
after(async () => {
  await fake.close();
  rmSync(work, { recursive: true, force: true });
  assert.ok(!printed.includes(KEY) && !printed.includes(OWN), "a key was printed");
});

const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const put = (file, text) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, typeof text === "string" ? text : JSON.stringify(text));
};
const json = (...path) => JSON.parse(readFileSync(join(...path), "utf8"));

/** A computer with one home folder: Codex is there, the person's key is in me.env. */
function computer(env = {}) {
  const home = join(work, `home${(n += 1)}`);
  mkdirSync(join(home, ".codex"), { recursive: true });
  writeFileSync(join(home, "me.env"), `MIRABASE_API_KEY=${KEY}\nMIRABASE_API_URL=${API}\n`, { mode: 0o600 });
  const start = (cwd, args, input) => new Promise((done) => {
    const child = spawn(process.execPath, args, { cwd, env: { PATH: process.env.PATH, HOME: home, CLAUDE_PLUGIN_DATA: join(home, "data"), MIRABASE_HOOK_FOREGROUND: "1", ...env } });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("close", (code) => {
      printed += out + err;
      done({ code, out, err });
    });
    child.stdin.end(input === undefined ? "" : JSON.stringify(input));
  });
  const team = join(home, ".config", "mirabase", "team");
  return {
    home, team,
    cli: (cwd, ...args) => start(cwd, [CLI, ...args]),
    session: (cwd) => start(cwd, [HOOK, "session-start"], { session_id: `s${(n += 1)}`, source: "startup", cwd }),
    checkouts: () => json(team, "checkouts.json"),
    key: (space) => join(team, space, "member.env"),
    /** A repository with the person's own `mirabase` servers in it, unless `own` is false. */
    repo(name, { own = true, track = false } = {}) {
      const dir = join(home, name);
      put(join(dir, "README.md"), "one\n");
      git(dir, "init", "-q", "-b", "main");
      if (own) {
        put(join(dir, ".mcp.json"), MCP);
        put(join(dir, ".codex", "config.toml"), TOML);
      }
      git(dir, "add", ...(track ? ["."] : ["README.md"]));
      git(dir, "commit", "-qm", "first");
      return dir;
    },
    async join(dir, space = "col_design", ...more) {
      const joined = await start(dir, [CLI, "join", "--space", space, "--key-file", join(home, "me.env"), ...more]);
      assert.equal(joined.code, 0, joined.err);
      return joined;
    },
  };
}
const ownBack = (dir) => {
  assert.deepEqual(json(dir, ".mcp.json"), MCP);
  assert.equal(readFileSync(join(dir, ".codex", "config.toml"), "utf8"), TOML);
};

test("one's own servers come back when the hooks file or the entry of this plugin is gone", async () => {
  const pc = computer();
  const a = pc.repo("a");
  await pc.join(a);
  rmSync(join(a, ".codex", "hooks.json"));
  const mcp = json(a, ".mcp.json");
  delete mcp.mcpServers.mirabase;
  put(join(a, ".mcp.json"), mcp);
  assert.match((await pc.cli(a, "leave")).out, /Restored your own `mirabase` server in \.mcp\.json and \.codex\/config\.toml/u);
  assert.deepEqual(json(a, ".mcp.json").mcpServers.mirabase, MCP.mcpServers.mirabase);
  assert.equal(readFileSync(join(a, ".codex", "config.toml"), "utf8"), TOML);
});

test("another server put there since stays, and the person is told that the earlier one was not restored", async () => {
  const pc = computer();
  const a = pc.repo("a");
  await pc.join(a);
  const since = { mcpServers: { mirabase: { type: "http", url: "https://since.example/mcp" } } };
  put(join(a, ".mcp.json"), since);
  const left = await pc.cli(a, "leave");
  assert.deepEqual(json(a, ".mcp.json"), since);
  assert.match(left.out, /own\.example/u);
  assert.match(left.out, /\.mcp\.json/u);
});

test("a leave that was killed is finished by the next one, also when agent.json is gone or empty", async () => {
  for (const how of ["killed", "clean", "empty"]) {
    const pc = computer();
    const a = pc.repo("a", { track: how === "clean" });
    await pc.join(a);
    if (how === "killed") {
      rmSync(join(a, ".codex", "hooks.json"));
      rmSync(join(a, ".mirabase"), { recursive: true });
    } else if (how === "clean") git(a, "clean", "-fdxq");
    else writeFileSync(join(a, ".mirabase", "agent.json"), "");
    const left = await pc.cli(a, "leave", "--delete-key");
    assert.match(left.out, /^Left "Design"/u, how);
    ownBack(a);
    assert.ok(!existsSync(pc.key("col_design")) && !existsSync(join(a, ".mirabase")), how);
    assert.doesNotMatch(readFileSync(join(a, ".git", "info", "exclude"), "utf8"), /mirabase|mcp\.json/u);
  }
});

test("a worktree whose files are links to the main folder leaves without touching the main folder", async () => {
  const pc = computer();
  const a = pc.repo("a");
  await pc.join(a);
  const tree = join(pc.home, "tree");
  git(a, "worktree", "add", "-q", "-b", "side", tree);
  symlinkSync(join(a, ".mcp.json"), join(tree, ".mcp.json"));
  symlinkSync(join(a, ".claude"), join(tree, ".claude"));
  const files = () => [".mcp.json", ".claude/settings.local.json"].map((rel) => readFileSync(join(a, rel), "utf8"));
  const seen = files();
  await pc.session(tree);
  assert.ok(existsSync(join(tree, ".mirabase", "agent.json")));
  assert.equal((await pc.cli(tree, "leave")).code, 0);
  assert.deepEqual(files(), seen);
  // Joining there by hand does not take the main folder's entry over either.
  const joined = await pc.join(tree);
  assert.match(joined.err, /\.mcp\.json is a link into/u);
  assert.deepEqual(files(), seen);
  await pc.cli(tree, "leave");
  assert.deepEqual(files(), seen);
  await pc.cli(a, "leave");
  ownBack(a);
});

test("a file that is a link stays one, and what it points to is cleaned", async () => {
  const pc = computer();
  const a = pc.repo("a", { own: false });
  const shared = join(pc.home, "shared");
  put(join(shared, "mcp.json"), "{}\n");
  put(join(shared, "settings.json"), "{}\n");
  mkdirSync(join(a, ".claude"));
  symlinkSync(join(shared, "mcp.json"), join(a, ".mcp.json"));
  symlinkSync(join(shared, "settings.json"), join(a, ".claude", "settings.local.json"));
  await pc.join(a);
  assert.ok(lstatSync(join(a, ".mcp.json")).isSymbolicLink());
  assert.match(readFileSync(join(shared, "mcp.json"), "utf8"), /mirabase-hook/u);
  await pc.cli(a, "leave");
  assert.ok(lstatSync(join(a, ".mcp.json")).isSymbolicLink() && lstatSync(join(a, ".claude", "settings.local.json")).isSymbolicLink());
  for (const name of ["mcp.json", "settings.json"]) assert.doesNotMatch(readFileSync(join(shared, name), "utf8"), /mirabase/u);
});

test("one file behind the links of two joined folders: one's own servers come back with the last one that leaves", async () => {
  for (const order of ["first", "last", "all"]) {
    const pc = computer();
    const shared = join(pc.home, "shared");
    put(join(shared, ".mcp.json"), MCP);
    put(join(shared, ".codex", "config.toml"), TOML);
    const [a, b] = ["a", "b"].map((name) => {
      const dir = pc.repo(name, { own: false });
      mkdirSync(join(dir, ".codex"));
      for (const rel of [".mcp.json", join(".codex", "config.toml")]) symlinkSync(join(shared, rel), join(dir, rel));
      return dir;
    });
    await pc.join(a);
    // What the first folder wrote is not the person's own.
    assert.doesNotMatch((await pc.join(b)).err, /already had a server/u);
    if (order === "all") assert.equal((await pc.cli(pc.home, "leave", "--all")).code, 0);
    else {
      const left = (await pc.cli(order === "first" ? a : b, "leave")).out;
      assert.equal(left.includes(`.mcp.json is shared with ${b}, which is still joined`), order === "first", left);
      assert.doesNotMatch(left, /not restored\./u);
      assert.match(readFileSync(join(shared, ".mcp.json"), "utf8"), /mirabase-hook/u);
      assert.match((await pc.cli(order === "first" ? b : a, "leave")).out, /Restored your own `mirabase` server in \.mcp\.json and \.codex\/config\.toml/u);
    }
    ownBack(shared);
  }
});

test("a worktree with links that joined before its main folder: one's own servers come back in either order", async () => {
  for (const treeFirst of [true, false]) {
    const pc = computer();
    const a = pc.repo("a");
    const tree = join(pc.home, "tree");
    git(a, "worktree", "add", "-q", "-b", "side", tree);
    mkdirSync(join(tree, ".codex"));
    for (const rel of [".mcp.json", join(".codex", "config.toml")]) symlinkSync(join(a, rel), join(tree, rel));
    await pc.join(tree);
    await pc.join(a);
    for (const dir of treeFirst ? [tree, a] : [a, tree]) assert.equal((await pc.cli(dir, "leave")).code, 0);
    ownBack(a);
  }
});

test("a folder that is not there keeps the record of one's own servers; moved, it can leave and join", async () => {
  const pc = computer();
  const a = pc.repo("a");
  await pc.join(a);
  const moved = join(pc.home, "moved");
  renameSync(a, moved);
  const all = await pc.cli(pc.home, "leave", "--all", "--delete-key");
  assert.equal(all.code, 0, all.err);
  assert.ok(all.out.includes(a) && all.out.includes(join(pc.team, "checkouts.json")), all.out);
  assert.ok(pc.checkouts()[a]?.replaced?.codex !== undefined && !existsSync(pc.key("col_design")));
  // Joined again in its new place, it does not take the plugin's own entry for the person's.
  await pc.join(moved);
  assert.deepEqual(Object.keys(pc.checkouts()), [moved]);
  assert.match((await pc.cli(moved, "leave")).out, /Restored/u);
  ownBack(moved);

  await pc.join(moved);
  renameSync(moved, a);
  assert.match((await pc.cli(a, "leave")).out, /^Left "Design"/u);
  ownBack(a);
  // Gone for good: named, it is dropped.
  await pc.join(a);
  rmSync(a, { recursive: true });
  assert.ok((await pc.cli(pc.home, "leave", "--delete-key")).out.includes(`leave --dir "${a}"`));
  assert.match((await pc.cli(pc.home, "leave", "--dir", a)).out, /is not there/u);
  assert.equal(pc.checkouts()[a]?.space, undefined);
});

test("leave --delete-key deletes the key of this folder, and names the others that no folder uses", async () => {
  const pc = computer();
  const a = pc.repo("a", { own: false });
  const b = pc.repo("b", { own: false });
  await pc.join(a);
  await pc.join(b, "col_writing");
  await pc.cli(a, "leave");
  await pc.cli(b, "leave");
  const never = await pc.cli(pc.home, "leave", "--delete-key");
  assert.ok(existsSync(pc.key("col_design")) && existsSync(pc.key("col_writing")), never.out);
  assert.ok(never.out.includes(pc.key("col_design")) && never.out.includes(pc.key("col_writing")), never.out);
  const kept = await pc.cli(pc.home, "leave", "--all");
  assert.deepEqual([kept.code, kept.err], [0, ""]);
  assert.match(kept.out, /leave --all --delete-key/u);
  await pc.join(a);
  await pc.cli(a, "leave");
  const left = await pc.cli(a, "leave", "--delete-key");
  assert.ok(!existsSync(pc.key("col_design")) && existsSync(pc.key("col_writing")), left.out);
  assert.ok(left.out.includes(pc.key("col_writing")), left.out);
  // By its name, from anywhere; never one in use, and never a file this command did not make.
  await pc.join(a);
  assert.equal((await pc.cli(pc.home, "leave", "--delete-key", pc.key("col_design"))).code, 1);
  assert.equal((await pc.cli(pc.home, "leave", "--delete-key", join(pc.home, "me.env"))).code, 1);
  assert.equal((await pc.cli(a, "leave", "--delete-key", pc.key("col_writing"))).code, 0);
  assert.ok(existsSync(pc.key("col_design")) && !existsSync(pc.key("col_writing")) && existsSync(join(pc.home, "me.env")));
  assert.ok(existsSync(join(a, ".mirabase", "agent.json")));
});

test("a folder that goes to another Space: the first key is named at join and at leave", async () => {
  const pc = computer();
  const a = pc.repo("a", { own: false });
  await pc.join(a);
  assert.ok((await pc.join(a, "col_writing")).out.includes(pc.key("col_design")));
  const left = await pc.cli(a, "leave", "--delete-key");
  assert.ok(!existsSync(pc.key("col_writing")) && left.out.includes(pc.key("col_design")), left.out);
});

test("leave --all goes on after a folder that cannot be changed, and says which one", async () => {
  const pc = computer();
  const [a, b, c] = ["a", "b", "c"].map((name) => pc.repo(name, { own: false }));
  await pc.join(a);
  await pc.join(b);
  await pc.join(c, "col_writing");
  const broken = `{ // mine\n "k": "${OWN}" }`;
  writeFileSync(join(b, ".mcp.json"), broken);
  const left = await pc.cli(pc.home, "leave", "--all", "--delete-key");
  assert.equal(left.code, 1);
  assert.ok(left.err.includes(join(b, ".mcp.json")) && left.err.trimEnd().endsWith(b), left.err);
  assert.deepEqual([a, b, c].map((dir) => existsSync(join(dir, ".mirabase"))), [false, true, false]);
  assert.ok(left.out.includes(pc.key("col_design")) && existsSync(pc.key("col_design")) && !existsSync(pc.key("col_writing")), left.out);
  assert.equal(readFileSync(join(b, ".mcp.json"), "utf8"), broken);
});

test("a record others can read is made private and kept; one that is not readable stops the command", async () => {
  const pc = computer();
  const a = pc.repo("a");
  const b = pc.repo("b", { own: false });
  await pc.join(a);
  const file = join(pc.team, "checkouts.json");
  chmodSync(file, 0o644);
  await pc.join(b);
  assert.deepEqual(Object.keys(pc.checkouts()).sort(), [a, b]);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const good = readFileSync(file, "utf8");
  for (const [text, mode] of [[good.slice(0, -9), 0o600], [good, 0o666]]) {
    writeFileSync(file, text);
    chmodSync(file, mode);
    for (const args of [["leave"], ["leave", "--all"], ["join", "--space", "col_design", "--key-file", join(pc.home, "me.env")]]) {
      const stopped = await pc.cli(a, ...args);
      assert.equal(stopped.code, 1, args.join(" "));
      assert.ok(stopped.err.includes(file), stopped.err);
      assert.equal(readFileSync(file, "utf8"), text);
    }
  }
  writeFileSync(file, good);
  chmodSync(file, 0o600);
  await pc.cli(a, "leave");
  ownBack(a);
});

test("--mcp env: a worktree that joined by itself leaves the project's own entry alone; env and then none", async () => {
  const pc = computer();
  const entry = { mcpServers: { mirabase: { type: "http", url: `${API}/mcp`, headers: { Authorization: "Bearer ${MIRABASE_API_KEY}", "X-Team": "a" } } } };
  const a = pc.repo("a", { own: false });
  put(join(a, ".mcp.json"), entry);
  git(a, "add", ".mcp.json");
  git(a, "commit", "-qm", "mcp");
  const assign = (mode) => pc.cli(a, "assign", "--role", "worker", "--space", "col_design", "--api-url", API, "--key-file", join(pc.home, "me.env"), "--mcp", mode);
  assert.equal((await assign("env")).code, 0);
  const tree = join(pc.home, "tree");
  git(a, "worktree", "add", "-q", "-b", "side", tree);
  await pc.session(tree);
  assert.ok(existsSync(join(tree, ".mirabase", "agent.json")));
  await pc.cli(tree, "leave");
  assert.equal(git(tree, "status", "--short"), "");
  assert.equal((await assign("none")).code, 0);
  await pc.cli(a, "leave");
  assert.deepEqual(json(a, ".mcp.json"), entry);
});

test("a copy of the key left by a command that was killed goes at the next join or leave", async () => {
  const pc = computer();
  const a = pc.repo("a", { own: false });
  await pc.join(a);
  const gone = `${pc.key("col_design")}.999999.tmp`;
  const running = `${pc.key("col_design")}.${process.pid}.tmp`;
  for (const file of [gone, running]) writeFileSync(file, `MIRABASE_API_KEY=${KEY}\n`, { mode: 0o600 });
  await pc.cli(a, "leave", "--delete-key");
  assert.deepEqual([existsSync(gone), existsSync(running)], [false, true]);
});

test("a team folder written with a slash at the end: the key is deleted", async () => {
  const team = join(work, "team-slash");
  const pc = computer({ MIRABASE_TEAM_HOME: `${team}/` });
  const a = pc.repo("a", { own: false });
  await pc.join(a);
  assert.match((await pc.cli(a, "leave", "--delete-key")).out, /Deleted .*member\.env/u);
  assert.ok(!existsSync(join(team, "col_design", "member.env")));
});

test("join says where one's own server is kept", async () => {
  const pc = computer();
  const joined = await pc.join(pc.repo("a"));
  assert.ok(joined.err.includes(join(pc.team, "checkouts.json")), joined.err);
});

test("the exclude lines go when the worktree that inherited them is gone", async () => {
  const pc = computer();
  const a = pc.repo("a", { own: false });
  const exclude = join(a, ".git", "info", "exclude");
  const seen = existsSync(exclude) ? readFileSync(exclude, "utf8") : "";
  await pc.join(a);
  const tree = join(pc.home, "tree");
  git(a, "worktree", "add", "-q", "-b", "side", tree);
  await pc.session(tree);
  await pc.cli(a, "leave");
  assert.notEqual(readFileSync(exclude, "utf8"), seen);
  git(a, "worktree", "remove", "--force", tree);
  await pc.cli(pc.home, "leave", "--all");
  assert.equal(readFileSync(exclude, "utf8"), seen);
});

test("leave --all with a main folder and its worktree takes the exclude lines out", async () => {
  const pc = computer();
  const a = pc.repo("a", { own: false });
  const exclude = join(a, ".git", "info", "exclude");
  const before = existsSync(exclude) ? readFileSync(exclude, "utf8") : "";
  await pc.join(a);
  const tree = join(pc.home, "tree");
  git(a, "worktree", "add", "-q", "-b", "side", tree);
  await pc.session(tree);
  assert.ok(existsSync(join(tree, ".mirabase", "agent.json")));
  assert.notEqual(readFileSync(exclude, "utf8"), before);
  assert.equal((await pc.cli(pc.home, "leave", "--all")).code, 0);
  assert.equal(readFileSync(exclude, "utf8"), before);
});

test("a server written inline in config.toml stops the join, with the line", async () => {
  const pc = computer();
  for (const [i, [text, line]] of [
    ['[mcp_servers]\nmirabase = { url = "https://own.example/mcp" }\n', 2],
    ['model = "x"\nmcp_servers.mirabase.url = "https://own.example/mcp"\n', 2],
    ['mcp_servers = { mirabase = { url = "https://own.example/mcp" } }\n', 1],
    ['[mcp_servers]\n"mirabase".url = "https://own.example/mcp"\n', 2],
  ].entries()) {
    const a = pc.repo(`a${i}`, { own: false });
    put(join(a, ".codex", "config.toml"), text);
    const stopped = await pc.cli(a, "join", "--space", "col_design", "--key-file", join(pc.home, "me.env"));
    assert.equal(stopped.code, 1, text);
    assert.match(stopped.err, new RegExp(`config\\.toml.*line ${line}\\b`, "u"));
    assert.equal(readFileSync(join(a, ".codex", "config.toml"), "utf8"), text);
    assert.ok(!existsSync(join(a, ".mirabase")) && !existsSync(join(a, ".mcp.json")));
    await pc.join(a, "col_design", "--no-codex");
  }
  const b = pc.repo("b", { own: false });
  put(join(b, ".codex", "config.toml"), '[mcp_servers]\nother = { url = "u" }\n\n[tools]\nmirabase = true\n');
  await pc.join(b);
});

test("a write that fails half-way: what can be put back is, and the rest is named", async () => {
  const pc = computer();
  const a = pc.repo("a");
  await pc.join(a);
  const toml = join(a, ".codex", "config.toml");
  const seen = readFileSync(join(a, ".mcp.json"), "utf8");
  chmodSync(toml, 0o400);
  const stopped = await pc.cli(a, "leave");
  chmodSync(toml, 0o600);
  assert.equal(stopped.code, 1);
  assert.match(stopped.err, /everything was put back/u);
  assert.equal(readFileSync(join(a, ".mcp.json"), "utf8"), seen);
  await pc.cli(a, "leave");
  ownBack(a);
});
