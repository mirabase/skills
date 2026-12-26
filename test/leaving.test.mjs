// Joining and leaving a Space next to servers of the person's own, and when something went wrong before: a file is gone
// or is a link, the folder was moved, the record is not readable, another folder cannot be changed, a command was killed.
// A `mirabase` server this plugin did not write is never changed. The command runs as a person runs it, with its own home
// folder, against the fake API. Nothing leaves 127.0.0.1.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import { createFakeMirabase } from "./team-fake-server.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HOOK = join(ROOT, "hooks", "mirabase.mjs");
const CLI = join(ROOT, "bin", "mirabase-team.mjs");
const KEY = "mb_test_leaving_amy_must_not_leak";
const OWN = "mb_test_leaving_own_server_must_not_leak";
/** What a repository has in the two files before it joins, and a `mirabase` server of the person's own for each. */
const MCP = { mcpServers: { gh: { command: "gh-mcp" } } };
const TOML = 'model = "x"\n';
const OWN_MCP = { mcpServers: { mirabase: { type: "http", url: `https://amy:${OWN}@own.example/mcp?k=${OWN}`, headers: { Authorization: `Bearer ${OWN}` } }, gh: { command: "gh-mcp" } } };
const OWN_TOML = `model = "x"\n\n[mcp_servers.mirabase]\nurl = "https://own.example/mcp?k=${OWN}"\nbearer_token_env_var = "MY_KEY"\n`;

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
  const start = (cwd, args, input, more = {}) => new Promise((done) => {
    const child = spawn(process.execPath, args, { cwd, env: { PATH: process.env.PATH, HOME: home, CLAUDE_PLUGIN_DATA: join(home, "data"), MIRABASE_HOOK_FOREGROUND: "1", ...env, ...more } });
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
    home, team, start,
    cli: (cwd, ...args) => start(cwd, [CLI, ...args]),
    session: (cwd, more) => start(cwd, [HOOK, "session-start"], { session_id: `s${(n += 1)}`, source: "startup", cwd }, more),
    checkouts: () => json(team, "checkouts.json"),
    key: (space) => join(team, space, "member.env"),
    /** A repository with the two files in it, or with neither when it is `bare`. */
    repo(name, { mcp = MCP, toml = TOML, bare = false, track = false } = {}) {
      const dir = join(home, name);
      put(join(dir, "README.md"), "one\n");
      git(dir, "init", "-q", "-b", "main");
      if (!bare) {
        put(join(dir, ".mcp.json"), mcp);
        put(join(dir, ".codex", "config.toml"), toml);
      }
      git(dir, "add", ...(track ? ["."] : ["README.md"]));
      git(dir, "commit", "-qm", "first");
      return dir;
    },
    tryJoin: (dir, ...more) => start(dir, [CLI, "join", "--space", "col_design", "--key-file", join(home, "me.env"), ...more]),
    tryAssign: (dir, ...more) => start(dir, [CLI, "assign", "--role", "worker", "--space", "col_design", "--api-url", API, "--key-file", join(home, "me.env"), ...more]),
    async join(dir, space = "col_design", ...more) {
      const joined = await start(dir, [CLI, "join", "--space", space, "--key-file", join(home, "me.env"), ...more]);
      assert.equal(joined.code, 0, joined.err);
      return joined;
    },
  };
}
const asBefore = (dir) => {
  assert.deepEqual(json(dir, ".mcp.json"), MCP);
  assert.equal(readFileSync(join(dir, ".codex", "config.toml"), "utf8"), TOML);
};

const PLUGIN = /mirabase-hook|MIRABASE_API_KEY/u;
const FILES = [".mcp.json", join(".codex", "config.toml")];
/** Makes the two files with servers in them links from `dir` to `target`. */
function link(dir, target) {
  mkdirSync(join(dir, ".codex"), { recursive: true });
  for (const rel of FILES) symlinkSync(join(target, rel), join(dir, rel));
}
function shared(pc, name = "shared") {
  const at = join(pc.home, name);
  put(join(at, ".mcp.json"), MCP);
  put(join(at, ".codex", "config.toml"), TOML);
  return at;
}
test("a leave that was killed is finished by the next one, also when agent.json is gone or empty", async () => {
  for (const how of ["killed", "clean", "empty"]) {
    const pc = computer();
    const a = pc.repo("a", { track: how === "clean" });
    await pc.join(a);
    const entry = readFileSync(join(a, ".mcp.json"), "utf8");
    assert.match(entry, /mirabase-hook/u);
    if (how === "killed") {
      rmSync(join(a, ".codex", "hooks.json"));
      rmSync(join(a, ".mirabase"), { recursive: true });
    } else if (how === "clean") git(a, "clean", "-fdxq");
    else writeFileSync(join(a, ".mirabase", "agent.json"), "");
    const left = await pc.cli(a, "leave", "--delete-key");
    assert.match(left.out, /^Left "Design"/u, how);
    asBefore(a);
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
  asBefore(a);
});

test("a file that is a link stays one, and what it points to is cleaned", async () => {
  const pc = computer();
  const a = pc.repo("a", { bare: true });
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

test("one file behind the links of two joined folders: the plugin's entry goes with the last one that leaves", async () => {
  for (const order of ["first", "last", "all"]) {
    const pc = computer();
    const at = shared(pc);
    const [a, b] = ["a", "b"].map((name) => pc.repo(name, { bare: true }));
    for (const dir of [a, b]) link(dir, at);
    await pc.join(a);
    await pc.join(b);
    if (order === "all") assert.equal((await pc.cli(pc.home, "leave", "--all")).code, 0);
    else {
      const [goes, stays] = order === "first" ? [a, b] : [b, a];
      const left = (await pc.cli(goes, "leave")).out;
      assert.ok(left.includes(`.mcp.json and .codex/config.toml are shared with ${stays}, which is still joined`), left);
      assert.doesNotMatch(left, /did not write/u);
      const { headersHelper } = json(at, ".mcp.json").mcpServers.mirabase;
      assert.ok(headersHelper.includes(stays) && !headersHelper.includes(goes), headersHelper);
      assert.match(readFileSync(join(at, ".codex", "config.toml"), "utf8"), PLUGIN);
      await pc.cli(stays, "leave");
    }
    asBefore(at);
  }
});

test("a worktree with links that joined before its main folder: both leave in either order", async () => {
  for (const treeFirst of [true, false]) {
    const pc = computer();
    const a = pc.repo("a");
    const tree = join(pc.home, "tree");
    git(a, "worktree", "add", "-q", "-b", "side", tree);
    link(tree, a);
    await pc.join(tree);
    await pc.join(a);
    for (const dir of treeFirst ? [tree, a] : [a, tree]) assert.equal((await pc.cli(dir, "leave")).code, 0);
    asBefore(a);
  }
});

test("a folder that is not there leaves the record; moved, it can leave and join", async () => {
  const pc = computer();
  const a = pc.repo("a");
  await pc.join(a);
  const moved = join(pc.home, "moved");
  renameSync(a, moved);
  await pc.join(moved);
  assert.deepEqual(Object.keys(pc.checkouts()), [moved]);
  renameSync(moved, a);
  assert.match((await pc.cli(a, "leave")).out, /^Left "Design"/u);
  asBefore(a);

  await pc.join(a);
  renameSync(a, moved);
  const all = await pc.cli(pc.home, "leave", "--all", "--delete-key");
  assert.equal(all.code, 0, all.err);
  assert.ok(all.out.includes(`${a} is missing`), all.out);
  assert.deepEqual(pc.checkouts(), {});
  assert.ok(!existsSync(pc.key("col_design")));
  // Back again, on a disk that was not there: its files say what the plugin wrote.
  renameSync(moved, a);
  await pc.join(a);
  await pc.cli(a, "leave");
  asBefore(a);
});

test("leave --delete-key deletes the key of this folder, and names the others that no folder uses", async () => {
  const pc = computer();
  const a = pc.repo("a", { bare: true });
  const b = pc.repo("b", { bare: true });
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
  const a = pc.repo("a", { bare: true });
  await pc.join(a);
  assert.ok((await pc.join(a, "col_writing")).out.includes(pc.key("col_design")));
  const left = await pc.cli(a, "leave", "--delete-key");
  assert.ok(!existsSync(pc.key("col_writing")) && left.out.includes(pc.key("col_design")), left.out);
});

test("leave --all goes on after a folder that cannot be changed, and says which one", async () => {
  const pc = computer();
  const [a, b, c] = ["a", "b", "c"].map((name) => pc.repo(name, { bare: true }));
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
  const b = pc.repo("b", { bare: true });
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
  asBefore(a);
});

test("--mcp env and then none: the entry goes at leave", async () => {
  const pc = computer();
  const a = pc.repo("a");
  for (const mode of ["env", "none"]) assert.equal((await pc.tryAssign(a, "--mcp", mode)).code, 0);
  assert.deepEqual(json(a, ".mcp.json").mcpServers.mirabase, { type: "http", url: `${API}/mcp`, headers: { Authorization: "Bearer ${MIRABASE_API_KEY}" } });
  await pc.cli(a, "leave");
  asBefore(a);
});

test("a copy of the key left by a command that was killed goes at the next join or leave", async () => {
  const pc = computer();
  const a = pc.repo("a", { bare: true });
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
  const a = pc.repo("a", { bare: true });
  await pc.join(a);
  assert.match((await pc.cli(a, "leave", "--delete-key")).out, /Deleted .*member\.env/u);
  assert.ok(!existsSync(join(team, "col_design", "member.env")));
});

test("the exclude lines go when the worktree that inherited them is gone", async () => {
  const pc = computer();
  const a = pc.repo("a", { bare: true });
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
  const a = pc.repo("a", { bare: true });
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

test("a server written inline in config.toml stops the join, with the line and the host", async () => {
  const pc = computer();
  for (const [i, [text, line]] of [
    ['[mcp_servers]\nmirabase = { url = "https://own.example/mcp" }\n', 2],
    ['model = "x"\nmcp_servers.mirabase.url = "https://own.example/mcp"\n', 2],
    ['mcp_servers = { mirabase = { url = "https://own.example/mcp" } }\n', 1],
    ['[mcp_servers]\n"mirabase".url = "https://own.example/mcp"\n', 2],
  ].entries()) {
    const a = pc.repo(`a${i}`, { bare: true });
    put(join(a, ".codex", "config.toml"), text);
    const stopped = await pc.cli(a, "join", "--space", "col_design", "--key-file", join(pc.home, "me.env"));
    assert.equal(stopped.code, 1, text);
    assert.match(stopped.err, new RegExp(`config\\.toml.*line ${line}\\b.*own\\.example`, "u"));
    assert.equal(readFileSync(join(a, ".codex", "config.toml"), "utf8"), text);
    assert.ok(!existsSync(join(a, ".mirabase")) && !existsSync(join(a, ".mcp.json")));
    await pc.join(a, "col_design", "--no-codex");
    assert.match((await pc.cli(a, "leave")).out, /config\.toml.*own\.example/u);
    assert.equal(readFileSync(join(a, ".codex", "config.toml"), "utf8"), text);
  }
  const b = pc.repo("b", { bare: true });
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
  asBefore(a);
});

test("a file stays as it is for a folder that uses it and did not write into it", async () => {
  // Joined with --no-codex next to one that has the Codex section.
  const pc = computer();
  const at = shared(pc);
  const [a, b] = ["a", "b"].map((name) => pc.repo(name, { bare: true }));
  for (const dir of [a, b]) link(dir, at);
  await pc.join(a);
  await pc.join(b, "col_design", "--no-codex");
  await pc.cli(a, "leave");
  assert.match(readFileSync(join(at, ".codex", "config.toml"), "utf8"), PLUGIN);
  assert.ok(json(at, ".mcp.json").mcpServers.mirabase.headersHelper.includes(b));
  await pc.cli(b, "leave");
  asBefore(at);

  // A worktree that joined by itself.
  await pc.join(a);
  const tree = join(pc.home, "tree");
  git(a, "worktree", "add", "-q", "-b", "side", tree);
  link(tree, at);
  await pc.session(tree);
  assert.ok(existsSync(join(tree, ".mirabase", "agent.json")));
  assert.equal((await pc.cli(a, "leave")).code, 0);
  assert.equal(asksFor(at), tree);
  assert.match(readFileSync(join(at, ".codex", "config.toml"), "utf8"), PLUGIN);
  assert.equal((await pc.cli(tree, "leave")).code, 0);
  asBefore(at);
});

test("a folder is gone, but the file behind its link is not: the plugin's entry goes there", async () => {
  for (const how of ["named", "all", "main joined since"]) {
    const pc = computer();
    const a = pc.repo("a");
    const tree = join(pc.home, "tree");
    git(a, "worktree", "add", "-q", "-b", "side", tree);
    link(tree, a);
    await pc.join(tree);
    git(a, "worktree", "remove", "--force", tree);
    if (how === "main joined since") {
      await pc.join(a);
      await pc.cli(a, "leave");
    } else {
      const left = (await pc.cli(a, ...(how === "all" ? ["leave", "--all"] : ["leave", "--dir", tree]))).out;
      assert.ok(left.includes(join(a, ".mcp.json")) && left.includes(join(a, ".codex", "config.toml")), left);
    }
    asBefore(a);
    await pc.cli(pc.home, "leave", "--all");
    assert.deepEqual(pc.checkouts(), {}, how);
    asBefore(a);
  }
});

test("a link to a file inside another joined folder that is not that folder's setup is cleaned", async () => {
  for (const kitFirst of [false, true]) {
    const pc = computer();
    const kit = pc.repo("kit", { bare: true });
    const at = shared(pc, join("kit", "shared"));
    const a = pc.repo("a", { bare: true });
    link(a, at);
    for (const dir of kitFirst ? [kit, a] : [a, kit]) await pc.join(dir);
    await pc.cli(a, "leave");
    asBefore(at);
    await pc.cli(kit, "leave");
    asBefore(at);
  }
});

test("one .mcp.json for two folders: the one that is still joined keeps its tools, and a join says that it is shared", async () => {
  const pc = computer();
  const at = shared(pc);
  const [a, b] = ["a", "b"].map((name) => pc.repo(name, { bare: true }));
  for (const dir of [a, b]) link(dir, at);
  assert.doesNotMatch((await pc.join(a)).err, /shared/u);
  const second = await pc.join(b, "col_writing");
  assert.ok(second.err.includes(".mcp.json is shared with") && second.err.includes(a), second.err);
  await pc.cli(b, "leave");
  const seen = printed;
  assert.equal((await pc.cli(a, "key", "--format", "header")).code, 0);
  // The one command that prints a key.
  printed = seen;
  await pc.cli(a, "leave");
  asBefore(at);
});

// ---------- a `mirabase` server the plugin did not write ----------

/** Every file under a folder with its content, without git's own. */
const files = (dir) => Object.fromEntries(readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile() && !f.parentPath.includes(`${sep}.git${sep}objects`)).map((f) => join(f.parentPath, f.name)).sort().map((file) => [file, readFileSync(file, "utf8")]));

test("a server of one's own stops join and assign before anything is written; what the message says helps", async () => {
  for (const [name, own, rels, instead] of [
    ["mcp", { mcp: OWN_MCP }, [".mcp.json"], ["--mcp", "none"]],
    ["codex", { toml: OWN_TOML }, [".codex/config.toml"], ["--no-codex"]],
    ["both", { mcp: OWN_MCP, toml: OWN_TOML }, [".mcp.json", ".codex/config.toml"], []],
  ]) {
    const pc = computer();
    const a = pc.repo("a", own);
    const seen = files(pc.home);
    const asked = fake.log.length;
    for (const [command, stopped] of [["join", await pc.tryJoin(a)], ["assign", await pc.tryAssign(a, "--codex")], ["init", await pc.cli(a, "init", "--space", "ext:x", "--admin-key-file", join(pc.home, "me.env"), "--api-url", API, "--codex")]]) {
      assert.equal(stopped.code, 1, stopped.out);
      assert.deepEqual(files(pc.home), seen, `${command} ${name}`);
      for (const rel of [".mcp.json", ".codex/config.toml"]) assert.equal(stopped.err.includes(join(a, rel)), rels.includes(rel), stopped.err);
      assert.equal(stopped.err.split("(own.example)").length - 1, rels.length, stopped.err);
      assert.doesNotMatch(stopped.err, /amy:|MY_KEY|\n\s+at /u);
      assert.equal(stopped.err.includes("--no-codex"), command === "join" && name !== "mcp", stopped.err);
      assert.equal(stopped.err.includes("--mcp none"), command !== "join" && name !== "codex", stopped.err);
    }
    assert.equal(fake.log.length, asked);
    // What the message names works, and leaving does not touch the person's server.
    if (name === "mcp") assert.equal((await pc.tryAssign(a, "--codex", ...instead)).code, 0);
    if (name === "codex") assert.equal((await pc.tryJoin(a, ...instead)).code, 0);
    if (name === "both") {
      const { mirabase, gh } = OWN_MCP.mcpServers;
      put(join(a, ".mcp.json"), { mcpServers: { "mirabase-own": mirabase, gh } });
      put(join(a, ".codex", "config.toml"), OWN_TOML.replace("mirabase]", "mirabase_own]"));
      assert.equal((await pc.tryJoin(a)).code, 0);
    }
    const left = (await pc.cli(a, "leave")).out;
    if (name === "both") {
      assert.deepEqual(Object.keys(json(a, ".mcp.json").mcpServers), ["mirabase-own", "gh"]);
      assert.equal(readFileSync(join(a, ".codex", "config.toml"), "utf8"), OWN_TOML.replace("mirabase]", "mirabase_own]"));
      assert.doesNotMatch(left, /own\.example/u);
    } else {
      assert.deepEqual(json(a, ".mcp.json"), own.mcp ?? MCP);
      assert.equal(readFileSync(join(a, ".codex", "config.toml"), "utf8"), own.toml ?? TOML);
      assert.match(left, new RegExp(`${rels[0].replaceAll(".", "\\.")}.*own\\.example`, "u"));
    }
  }
});

test("a server without an address, with a quoted name or with nothing in it is one's own too", async () => {
  for (const own of [
    { mcp: { mcpServers: { mirabase: { command: "node", args: [OWN] } } } },
    { mcp: { mcpServers: { mirabase: null } } },
    { toml: `["mcp_servers"."mirabase"]\ncommand = "node"\nargs = ["${OWN}"]\n` },
    { toml: '[mcp_servers.mirabase.env]\nA = "1"\n' },
  ]) {
    const pc = computer();
    const a = pc.repo("a", own);
    const seen = files(pc.home);
    const stopped = await pc.tryJoin(a);
    assert.equal(stopped.code, 1, JSON.stringify(own));
    assert.ok(stopped.err.includes(join(a, own.mcp ? ".mcp.json" : join(".codex", "config.toml"))), stopped.err);
    assert.doesNotMatch(stopped.err, /undefined|\(\)/u);
    assert.deepEqual(files(pc.home), seen);
  }
});

test("an entry at the same address is one's own when it has another key, or when something in it was changed or added", async () => {
  const change = {
    "another key": [(e) => ({ type: e.type, url: e.url, headers: { Authorization: `Bearer ${OWN}` } }), (t) => t.replace("MIRABASE_API_KEY", "MY_OWN_KEY")],
    "the key from the environment": [(e) => ({ type: e.type, url: e.url, headers: { Authorization: "Bearer ${MIRABASE_API_KEY}" } }), (t) => `${t.trimEnd()}\nhttp_headers = { Authorization = "Bearer ${OWN}" }\n`],
    "something added": [(e) => ({ ...e, headers: { "X-Team": "a" } }), (t) => `${t.trimEnd()}\n\n[mcp_servers.mirabase.tools."mira.search"]\napproval_mode = "approve"\n`],
    "another list of tools": [(e) => ({ ...e, url: `${e.url}?toolsets=core` }), (t) => t.replace("/mcp", "/mcp?toolsets=core")],
  };
  for (const [name, [mcp, toml]] of Object.entries(change)) {
    const pc = computer();
    const a = pc.repo("a");
    await pc.join(a);
    const entry = json(a, ".mcp.json");
    entry.mcpServers.mirabase = mcp(entry.mcpServers.mirabase);
    const text = toml(readFileSync(join(a, ".codex", "config.toml"), "utf8"));
    put(join(a, ".mcp.json"), entry);
    put(join(a, ".codex", "config.toml"), text);
    const seen = files(pc.home);
    const stopped = await pc.tryJoin(a);
    assert.equal(stopped.code, 1, name);
    assert.ok(stopped.err.includes(join(a, ".mcp.json")) && stopped.err.includes(join(a, ".codex", "config.toml")), stopped.err);
    assert.deepEqual(files(pc.home), seen, name);
    const left = await pc.cli(a, "leave");
    assert.equal(left.code, 0, left.err);
    assert.deepEqual(json(a, ".mcp.json"), entry, name);
    assert.equal(readFileSync(join(a, ".codex", "config.toml"), "utf8"), text, name);
    assert.match(left.out, /\.mcp\.json.*127\.0\.0\.1/u);
    assert.match(left.out, /config\.toml.*127\.0\.0\.1/u);
    assert.ok(!existsSync(join(a, ".mirabase")) && !existsSync(join(a, ".codex", "hooks.json")));
  }
});

test("a project's own entry that says the same as this plugin's is the project's", async () => {
  const pc = computer();
  const env = { mcpServers: { mirabase: { type: "http", url: `${API}/mcp`, headers: { Authorization: "Bearer ${MIRABASE_API_KEY}" } } } };
  const a = pc.repo("a", { mcp: env, track: true });
  assert.equal((await pc.tryAssign(a, "--mcp", "env")).code, 1);
  // Another folder that has this entry from the plugin changes nothing about that.
  const b = pc.repo("b");
  assert.equal((await pc.tryAssign(b, "--mcp", "env")).code, 0);
  assert.equal((await pc.tryAssign(a, "--mcp", "env")).code, 1);
  assert.equal((await pc.tryAssign(a, "--mcp", "none")).code, 0);
  await pc.cli(a, "leave");
  assert.equal(git(a, "status", "--short"), "");
});

/** What `assign` of 0.11.8 left in a folder: no list of what it wrote in the record. */
function released(pc, dir, { mcp = "helper", codex = true } = {}) {
  const shim = join(pc.team, "bin", "mirabase-hook.mjs");
  const agent = { space: "col_design", role: "worker", instance: "worker@a", api_url: API, key_file: join(pc.home, "me.env") };
  put(join(dir, ".mirabase", "agent.json"), { ...agent, hooks: "plugin", plugin_version: "0.11.8", settings_file: "settings.local.json", mcp, codex, worktree_role: "worker", tool: "mirabase-team" });
  put(join(pc.team, "checkouts.json"), { [dir]: { ...agent, hooks: "plugin", recorded_at: "2026-12-20T00:00:00.000Z" } });
  chmodSync(join(pc.team, "checkouts.json"), 0o600);
  const { mcpServers } = json(dir, ".mcp.json");
  put(join(dir, ".mcp.json"), { mcpServers: { ...mcpServers, mirabase: { type: "http", url: `${API}/mcp`, ...(mcp === "env" ? { headers: { Authorization: "Bearer ${MIRABASE_API_KEY}" } } : { headersHelper: `node "${shim}" key --dir "${dir}"` }) } } });
  if (codex) put(join(dir, ".codex", "config.toml"), `${TOML}\n[mcp_servers.mirabase]\nurl = "${API}/mcp"\nbearer_token_env_var = "MIRABASE_API_KEY"\n`);
}

test("a folder that joined with 0.11.8 can join again, be assigned again and leave", async () => {
  for (const mcp of ["helper", "env"]) for (const how of ["leave", "join", "assign", "changed"]) {
    const pc = computer();
    const a = pc.repo("a");
    released(pc, a, { mcp });
    if (how === "join") await pc.join(a);
    if (how === "assign") assert.equal((await pc.tryAssign(a, "--codex", "--mcp", mcp)).code, 0);
    if (how === "changed") {
      const entry = json(a, ".mcp.json");
      entry.mcpServers.mirabase.url += "?toolsets=core";
      put(join(a, ".mcp.json"), entry);
      assert.equal((await pc.tryJoin(a)).code, 1);
      assert.match((await pc.cli(a, "leave")).out, /\.mcp\.json.*127\.0\.0\.1/u);
      assert.deepEqual(json(a, ".mcp.json"), entry);
      assert.equal(readFileSync(join(a, ".codex", "config.toml"), "utf8"), TOML);
      continue;
    }
    const left = await pc.cli(a, "leave");
    assert.match(left.out, /^Left /u, left.err);
    asBefore(a);
    assert.ok(!existsSync(join(a, ".mirabase")));
  }
  // It wrote no Codex section: one that says the same is the person's.
  const pc = computer();
  const a = pc.repo("a");
  released(pc, a, { codex: false });
  const text = `[mcp_servers.mirabase]\nurl = "${API}/mcp"\nbearer_token_env_var = "MIRABASE_API_KEY"\n`;
  put(join(a, ".codex", "config.toml"), text);
  assert.equal((await pc.tryJoin(a)).code, 1);
  await pc.cli(a, "leave");
  assert.equal(readFileSync(join(a, ".codex", "config.toml"), "utf8"), text);
});

test("a worktree that joins by itself leaves a server of the project's own alone and says so once", async () => {
  const pc = computer();
  const a = pc.repo("a");
  await pc.join(a, "col_design", "--hooks", "plugin");
  const tree = join(pc.home, "tree");
  git(a, "worktree", "add", "-q", "-b", "side", tree);
  put(join(tree, ".mcp.json"), OWN_MCP);
  put(join(tree, ".codex", "config.toml"), OWN_TOML);
  const first = await pc.session(tree);
  assert.deepEqual([first.code, first.err], [0, ""]);
  assert.match(first.out, /you are .*tree in Space/u);
  assert.match(first.out, /\.mcp\.json[^\n]*own\.example[^\n]*Claude Code uses that entry/u);
  assert.match(first.out, /config\.toml[^\n]*own\.example[^\n]*Codex uses that entry/u);
  assert.doesNotMatch((await pc.session(tree)).out, /own\.example/u);
  const same = () => {
    assert.deepEqual(json(tree, ".mcp.json"), OWN_MCP);
    assert.equal(readFileSync(join(tree, ".codex", "config.toml"), "utf8"), OWN_TOML);
  };
  same();
  await pc.cli(tree, "leave");
  same();

  // A copy of the main folder's entry is nobody's own server: it goes when the worktree leaves.
  const copied = join(pc.home, "copy");
  git(a, "worktree", "add", "-q", "-b", "copy", copied);
  put(join(copied, ".mcp.json"), readFileSync(join(a, ".mcp.json"), "utf8"));
  assert.doesNotMatch((await pc.session(copied)).out, /127\.0\.0\.1[^\n]*Tell the user/u);
  assert.doesNotMatch((await pc.cli(copied, "leave")).out, /did not write/u);
  assert.deepEqual(json(copied, ".mcp.json"), MCP);
  assert.equal(asksFor(a), a);

  // A file that is no JSON does not keep the worktree out either.
  const broken = join(pc.home, "broken");
  git(a, "worktree", "add", "-q", "-b", "broken", broken);
  put(join(broken, ".mcp.json"), "{ not json");
  assert.match((await pc.session(broken)).out, /you are .*broken in Space/u);

  // Made by the plugin's WorktreeCreate hook from a commit that has the servers.
  git(a, "checkout", "-q", "-b", "own");
  const mine = [".mcp.json", join(".codex", "config.toml")].map((rel) => [join(a, rel), readFileSync(join(a, rel), "utf8")]);
  put(join(a, ".mcp.json"), OWN_MCP);
  put(join(a, ".codex", "config.toml"), OWN_TOML);
  git(a, "add", "-f", ".mcp.json", ".codex/config.toml");
  git(a, "commit", "-qm", "servers");
  for (const [file, text] of mine) put(file, text);
  const made = await pc.start(a, [HOOK, "worktree-create"], { session_id: "w1", cwd: a, name: "auto" });
  assert.equal(made.code, 0, made.err);
  const auto = made.out.trim();
  const told = (await pc.session(auto)).out;
  assert.match(told, /\.mcp\.json[^\n]*own\.example/u);
  assert.match(told, /config\.toml[^\n]*own\.example/u);
  assert.doesNotMatch((await pc.session(auto)).out, /own\.example/u);
  assert.equal(git(auto, "status", "--short"), "");
});

test("a join or a leave that is killed between two files: both join and leave go on from there", async () => {
  // In the order they are written: a join to another address over an earlier one, then leaving.
  const written = (pc, a) => [join(pc.team, "checkouts.json"), ...[join(".mirabase", "agent.json"), ".mcp.json", join(".claude", "settings.local.json"), join(".codex", "config.toml"), join(".codex", "hooks.json")].map((rel) => join(a, rel))];
  const removed = (pc, a) => [".mcp.json", join(".codex", "config.toml"), join(".claude", "settings.local.json"), join(".codex", "hooks.json"), join(".mirabase", "agent.json")].map((rel) => join(a, rel)).concat(join(pc.team, "checkouts.json"));
  const other = API.replace("127.0.0.1", "localhost");
  const pc = computer();
  const a = pc.repo("a");
  const read = (list) => list.map((file) => (existsSync(file) ? readFileSync(file, "utf8") : undefined));
  const set = (list, texts) => list.forEach((file, i) => {
    if (texts[i] === undefined) rmSync(file, { force: true });
    else {
      put(file, texts[i]);
      chmodSync(file, 0o600);
    }
  });
  for (const [list, step] of [[written(pc, a), () => pc.tryJoin(a, "--api-url", other)], [removed(pc, a), () => pc.cli(a, "leave")]]) {
    await pc.join(a);
    const before_ = read(list);
    assert.equal((await step()).code, 0);
    const after_ = read(list);
    assert.notDeepEqual(before_, after_);
    for (let done = 1; done < list.length; done += 1) for (const next of ["join", "leave"]) {
      set(list, list.map((file, i) => (i < done ? after_ : before_)[i]));
      if (next === "join") await pc.join(a);
      const left = await pc.cli(a, "leave");
      assert.equal(left.code, 0, left.err);
      assert.doesNotMatch(left.out, /127\.0\.0\.1|localhost/u, `${done} ${next}`);
      asBefore(a);
      assert.ok(!existsSync(join(a, ".mirabase")) && !existsSync(join(a, ".codex", "hooks.json")), `${done} ${next}`);
    }
  }
});

// ---------- several folders, one file ----------

const HOOKS = [join(".claude", "settings.local.json"), join(".codex", "hooks.json")];
const text = (...path) => readFileSync(join(...path), "utf8");
/** Makes all four setup files of `dir` links to those of `target`. */
function linkAll(dir, target) {
  link(dir, target);
  mkdirSync(join(dir, ".claude"), { recursive: true });
  for (const rel of HOOKS) symlinkSync(join(target, rel), join(dir, rel));
}
/** The folder whose key an entry of .mcp.json asks for. */
const asksFor = (...path) => / key --dir "(.*)"$/u.exec(json(...path, ".mcp.json").mcpServers.mirabase?.headersHelper)?.[1];
const worktree = (pc, main, name = "tree") => {
  const dir = join(pc.home, name);
  git(main, "worktree", "add", "-q", "-b", name, dir);
  return dir;
};

test("a folder whose files are links into another one keeps all of them when that one leaves", async () => {
  for (const order of ["linked last", "linked first", "a worktree that joins by itself"]) {
    const pc = computer();
    const a = pc.repo("a");
    for (const rel of HOOKS) put(join(a, rel), { mine: true });
    let b;
    if (order === "a worktree that joins by itself") {
      await pc.join(a);
      b = worktree(pc, a);
      linkAll(b, a);
      await pc.session(b);
    } else {
      b = pc.repo("b", { bare: true });
      linkAll(b, a);
      for (const dir of order === "linked last" ? [a, b] : [b, a]) await pc.join(dir);
    }
    assert.ok(pc.checkouts()[b], order);
    const left = (await pc.cli(a, "leave")).out;
    assert.equal(asksFor(b), b, order);
    assert.match(text(b, ".codex", "config.toml"), PLUGIN);
    for (const rel of HOOKS) assert.match(text(b, rel), /--via settings/u, `${order} ${rel}`);
    assert.ok([...FILES, ...HOOKS].every((rel) => left.includes(rel)) && left.includes(`shared with ${b}, which is still joined`), left);
    assert.doesNotMatch(left, /Removed from [^\n]*(?:mcp\.json|config\.toml|settings|hooks\.json)/u);
    const last = (await pc.cli(b, "leave")).out;
    assert.doesNotMatch(last, /did not write/u);
    asBefore(a);
    for (const rel of HOOKS) assert.deepEqual(json(a, rel), { mine: true }, order);
  }
});

test("a deleted folder whose hooks files were links: the plugin's hooks go from the files behind them", async () => {
  const pc = computer();
  const at = shared(pc);
  for (const rel of HOOKS) put(join(at, rel), { mine: true });
  const a = pc.repo("a", { bare: true });
  linkAll(a, at);
  await pc.join(a);
  rmSync(a, { recursive: true });
  const left = (await pc.cli(pc.home, "leave", "--all")).out;
  asBefore(at);
  for (const rel of HOOKS) {
    assert.deepEqual(json(at, rel), { mine: true });
    assert.ok(left.includes(join(at, rel)), left);
  }
});

test("a .mirabase folder that is a link: the other folder's agent.json stays as it is", async () => {
  for (const linkedFirst of [false, true]) {
    const pc = computer();
    const a = pc.repo("a");
    const tree = worktree(pc, a);
    mkdirSync(join(a, ".mirabase"), { recursive: true });
    symlinkSync(join(a, ".mirabase"), join(tree, ".mirabase"));
    const [first, second] = linkedFirst ? [tree, a] : [a, tree];
    await pc.join(first);
    const seen = files(pc.home);
    for (const stopped of [await pc.tryJoin(second), await pc.tryAssign(second)]) {
      assert.equal(stopped.code, 1);
      assert.ok(stopped.err.includes(join(second, ".mirabase", "agent.json")) && stopped.err.includes(first), stopped.err);
      assert.deepEqual(files(pc.home), seen);
    }
    // Both joined with an older version: the first that leaves does not empty the other's file.
    const all = pc.checkouts();
    put(join(pc.team, "checkouts.json"), { ...all, [second]: { ...all[first], wrote: {} } });
    assert.equal((await pc.cli(second, "leave")).code, 0);
    assert.equal(text(first, ".mirabase", "agent.json"), seen[join(a, ".mirabase", "agent.json")]);
  }
});

// ---------- which hooks run ----------

test("a worktree keeps the plugin's hooks after its main folder left, and they run once before", async () => {
  for (const mode of ["join", "shared"]) {
    const pc = computer();
    const a = pc.repo("a");
    if (mode === "join") await pc.join(a);
    else assert.equal((await pc.tryAssign(a, "--settings", "shared", "--worktree-role", "member")).code, 0);
    const tree = worktree(pc, a);
    const first = (await pc.session(tree)).out;
    assert.ok(existsSync(join(tree, ".mirabase", "agent.json")));
    // Claude Code reads the main folder's settings.local.json in a worktree, and not its settings.json.
    if (mode === "join") assert.equal(first, "");
    else assert.match(first, /you are \S*tree/u);
    assert.equal((await pc.session(a)).out, "");
    // A worktree session of the desktop app has the main folder as its project, and reads both of its files.
    assert.equal((await pc.session(tree, { CLAUDE_PROJECT_DIR: a })).out, "");
    assert.equal((await pc.cli(a, "leave")).code, 0);
    assert.match((await pc.session(tree)).out, /you are \S*tree/u, mode);
    assert.match((await pc.cli(tree, "status")).out, /^hooks: plugin;/mu);
    // The hooks written there again: the plugin's step aside again.
    await pc.join(tree);
    assert.equal((await pc.session(tree)).out, "");
    assert.match((await pc.cli(tree, "status")).out, /^hooks: settings \(.*settings\.local\.json\);/mu);
  }
});

const SECTION = /^\[mcp_servers\.mirabase\]\nurl = "http:\/\/127\.0\.0\.1:\d+\/mcp"\nbearer_token_env_var = "MIRABASE_API_KEY"$/mu;
const inCodex = (pc, cwd) => pc.start(cwd, [HOOK, "session-start", "--host", "codex", "--via", "settings"], { session_id: `s${(n += 1)}`, source: "startup", cwd });

// Seen with codex-cli 0.166.0: a worktree has the servers of its own config.toml, and only the main folder's hooks, and
// those only when there is a `.codex` folder in the worktree.
test("a worktree that joins by itself has Codex's server too; leave names the worktrees where Codex has no hooks any more", async () => {
  const pc = computer();
  const a = pc.repo("a", { bare: true });
  await pc.join(a, "col_design", "--hooks", "plugin");
  const tree = worktree(pc, a);
  const other = worktree(pc, a, "other");
  await pc.session(tree);
  assert.match(text(tree, ".codex", "config.toml"), SECTION);
  assert.equal(git(tree, "status", "--short"), "");
  // In Codex the first session says when the tools are there, and how; the next one does not.
  mkdirSync(join(other, ".codex"));
  const first = await inCodex(pc, other);
  assert.match(first.out, /just joined[^\n]*next Codex session[^\n]*mirabase-team\.mjs\\" run -- codex/u);
  assert.match(text(other, ".codex", "config.toml"), SECTION);
  assert.doesNotMatch((await inCodex(pc, other)).out, /just joined/u);

  rmSync(join(other, ".codex"), { recursive: true });
  const left = (await pc.cli(a, "leave")).out;
  assert.match(left, /Codex runs only the main folder's hooks/u);
  assert.ok(left.split("Codex runs only")[1].includes(tree) && !left.split("Codex runs only")[1].includes(other), left);
  assert.match(text(tree, ".codex", "config.toml"), SECTION);
  const gone = (await pc.cli(tree, "leave")).out;
  assert.doesNotMatch(gone, /did not write|main folder's hooks/u);
  assert.ok(!existsSync(join(tree, ".codex")) && !existsSync(join(tree, ".mcp.json")));

  // Without Codex in the main folder there is nothing for it in the worktree.
  const b = pc.repo("b", { bare: true });
  await pc.join(b, "col_design", "--no-codex");
  const plain = worktree(pc, b, "plain");
  await pc.session(plain);
  assert.ok(!existsSync(join(plain, ".codex")));
  assert.doesNotMatch((await pc.cli(b, "leave")).out, /Codex/u);
});

test("a worktree whose config.toml is the project's keeps it, and its first session says how Codex gets the tools", async () => {
  for (const open of ["claude", "codex"]) {
    const pc = computer();
    const a = pc.repo("a", { track: true });
    await pc.join(a, "col_design", "--hooks", "plugin");
    const tree = worktree(pc, a);
    const start = () => (open === "codex" ? inCodex(pc, tree) : pc.session(tree));
    const first = (await start()).out;
    assert.match(first, /config\.toml has no Mirabase server[^\n]*Codex has no `mira\.\*` tools here[^\n]*mirabase-team\.mjs\\?" join/u, open);
    assert.doesNotMatch(first, /next Codex session/u);
    assert.equal(text(tree, ".codex", "config.toml"), TOML);
    assert.doesNotMatch((await start()).out, /has no Mirabase server/u);
    // What it says helps.
    assert.equal((await pc.cli(tree, "join")).code, 0);
    assert.match(text(tree, ".codex", "config.toml"), SECTION);
  }
});

test("join and assign in a worktree say when Codex runs no hooks there", async () => {
  const pc = computer();
  const a = pc.repo("a", { bare: true });
  const tree = worktree(pc, a);
  assert.match((await pc.join(tree)).err, /Codex runs only the main folder's hooks/u);
  assert.match((await pc.tryAssign(tree, "--codex")).err, /Codex runs only the main folder's hooks/u);
  assert.doesNotMatch((await pc.tryAssign(tree)).err, /Codex/u);
  assert.doesNotMatch((await pc.join(a)).err, /Codex/u);
  assert.doesNotMatch((await pc.join(tree)).err, /Codex/u);
  // Seen with codex-cli 0.166.0: a worktree of a bare repository has no main folder and runs its own hooks.
  const hub = join(pc.home, "hub");
  git(pc.home, "clone", "-q", "--bare", a, join(hub, ".bare"));
  git(join(hub, ".bare"), "worktree", "add", "-q", "-b", "one", join(hub, "one"));
  assert.doesNotMatch((await pc.join(join(hub, "one"))).err, /Codex/u);
  assert.match((await pc.start(join(hub, "one"), [HOOK, "session-start", "--host", "codex"], { session_id: "hub", source: "startup", cwd: join(hub, "one") })).out, /^$/u);
});

test("a worktree whose config.toml has the plugin's server from a commit: the first session says that only of Codex", async () => {
  const pc = computer();
  const a = pc.repo("a");
  await pc.join(a, "col_design", "--hooks", "plugin");
  git(a, "add", "-f", ".codex/config.toml");
  git(a, "commit", "-qm", "codex");
  const tree = worktree(pc, a);
  const first = (await pc.session(tree)).out;
  assert.equal(asksFor(tree), tree);
  assert.match(first, /config\.toml[^\n]*did not write it in this worktree[^\n]*Codex uses that entry/u);
  assert.doesNotMatch(first, /Claude Code uses that entry|tools here come from/u);
});

test("the assign that a worktree's first session suggests keeps the choices of the main folder", async () => {
  for (const choices of [["--mcp", "none", "--hooks", "plugin"], ["--mcp", "env", "--hooks", "plugin"], []]) {
    const pc = computer();
    const a = pc.repo("a");
    // A worktree gets the file as it is committed here.
    git(a, "add", "-f", ".codex/config.toml");
    git(a, "commit", "-qm", "codex");
    assert.equal((await pc.tryAssign(a, "--codex", ...choices)).code, 0);
    mkdirSync(join(pc.team, "col_design"), { recursive: true });
    writeFileSync(join(pc.team, "col_design", "worker.env"), text(pc.home, "me.env"), { mode: 0o600 });
    const tree = worktree(pc, a);
    // Without a choice the hooks are in the main folder's settings, which Claude Code reads in a worktree too.
    const { out } = await pc.start(tree, [HOOK, "session-start", ...(choices.length === 0 ? ["--via", "settings"] : [])], { session_id: "s", source: "startup", cwd: tree });
    const command = / assign (--role worker --codex[^`]*)`/u.exec(out)?.[1];
    assert.equal(command, ["--role", "worker", "--codex", ...choices].join(" "), out);
    const done = await pc.cli(tree, "assign", ...command.split(" "), "--space", "col_design", "--api-url", API);
    assert.equal(done.code, 0, done.err);
    assert.match(text(tree, ".codex", "config.toml"), SECTION);
    assert.equal(existsSync(join(tree, ".claude", "settings.local.json")), choices.length === 0);
    assert.equal(existsSync(join(tree, ".mcp.json")), !choices.includes("none"));
  }
});

// The desktop app starts a session in a worktree with the main folder as its project: Claude Code then reads settings and
// .mcp.json there. The same holds in a session that entered a worktree.
test("a session whose project is the main folder: hooks, join and session start go by that folder's files", async () => {
  const pc = computer();
  const a = pc.repo("a", { bare: true });
  const tree = worktree(pc, a);
  const desktop = { CLAUDE_PROJECT_DIR: a };
  const refused = await pc.cli(tree, "join", "--project", a, "--key-file", join(pc.home, "me.env"), "--space", "col_design");
  assert.equal(refused.code, 1);
  assert.ok(refused.err.includes(`--dir "${a}"`) && refused.err.includes("Nothing was changed"), refused.err);
  assert.ok(!existsSync(join(tree, ".mirabase")) && !existsSync(join(tree, ".mcp.json")) && !existsSync(join(pc.team, "checkouts.json")));
  // What it says works, and then the worktree joins by itself and can be joined.
  await pc.join(tree, "col_design", "--project", a, "--dir", a);
  assert.ok(existsSync(join(a, ".mirabase", "agent.json")) && !existsSync(join(tree, ".mirabase")));
  await pc.join(tree, "col_design", "--project", a);
  // An older Claude Code leaves the placeholder empty; in a terminal the project is the worktree.
  for (const project of ["", tree]) await pc.join(tree, "col_design", "--project", project);

  // The worktree has hooks in its own settings, which are not read: the plugin's run, unless the main folder has them.
  assert.equal((await pc.session(tree, desktop)).out, "");
  await pc.cli(a, "leave");
  const told = JSON.parse((await pc.session(tree, desktop)).out).hookSpecificOutput.additionalContext;
  assert.match(told, /you are \S*tree/u);
  assert.ok(told.includes(`team-join --dir "${a}"`), told);
  const again = (await pc.session(tree, desktop)).out;
  assert.match(again, /you are \S*tree/u);
  assert.doesNotMatch(again, /team-join --dir/u);
  // In a terminal the worktree's own hooks and tools are there.
  assert.equal((await pc.session(tree)).out, "");
});

test("leave in a copied folder says what the folder is, and does not blame the repository", async () => {
  const pc = computer();
  const a = pc.repo("a");
  await pc.join(a);
  const copied = join(pc.home, "copied");
  cpSync(a, copied, { recursive: true });
  const refused = await pc.cli(copied, "leave");
  assert.equal(refused.code, 1);
  assert.match(refused.err, /was not created for this folder[^\n]*copy of a joined folder/u);
  assert.doesNotMatch(refused.err, /repository/u);
  // The folder can hold a project.json of the repository.
  assert.match(refused.err, /delete \.mirabase\/agent\.json/u);
  assert.ok(existsSync(join(copied, ".mirabase", "agent.json")));
  git(copied, "add", "-f", ".mirabase/agent.json");
  assert.match((await pc.cli(copied, "leave")).err, /came with the repository/u);
});

// ---------- the plugin's own entries, in copies and from 0.11.8 ----------

/** Copies the two files with servers from one folder into another. */
const copy = (from, to) => FILES.forEach((rel) => put(join(to, rel), text(from, rel)));

test("the plugin's entries copied into a worktree are the plugin's: join, assign and leave work there", async () => {
  for (const mcp of ["helper", "env"]) for (const how of ["join", "assign", "leave --all", "main first", "worktree first"]) {
    const pc = computer();
    const a = pc.repo("a");
    assert.equal((await pc.tryAssign(a, "--codex", "--mcp", mcp, "--worktree-role", "member")).code, 0);
    const tree = worktree(pc, a);
    copy(a, tree);
    const name = `${mcp} ${how}`;
    if (how === "join") await pc.join(tree);
    else if (how === "assign") assert.equal((await pc.tryAssign(tree, "--codex", "--mcp", mcp)).code, 0, name);
    else assert.doesNotMatch((await pc.session(tree)).out, /did not write/u);
    let out = "";
    if (how === "leave --all") out = (await pc.cli(pc.home, "leave", "--all")).out;
    else for (const dir of how === "worktree first" ? [tree, a] : [a, tree]) {
      out += (await pc.cli(dir, "leave")).out;
      // The copy asked for the key of the folder that left.
      if (dir === a && how === "main first" && mcp === "helper") assert.equal(asksFor(tree), tree, name);
    }
    assert.doesNotMatch(out, /did not write/u, name);
    asBefore(a);
    asBefore(tree);
  }
});

test("a copy in a worktree that has not joined does not stop a join after leave --all", async () => {
  const pc = computer();
  const a = pc.repo("a");
  await pc.join(a, "col_design", "--no-codex");
  const tree = worktree(pc, a);
  put(join(tree, ".mcp.json"), text(a, ".mcp.json"));
  put(join(tree, ".codex", "config.toml"), TOML);
  await pc.cli(pc.home, "leave", "--all");
  await pc.join(tree);
  assert.equal(asksFor(tree), tree);
  await pc.cli(tree, "leave");
  asBefore(tree);
});

test("what a person or a project wrote in a worktree stays, also when it says the same", async () => {
  const pc = computer();
  const same = { mcpServers: { mirabase: { type: "http", url: `${API}/mcp`, headers: { Authorization: "Bearer ${MIRABASE_API_KEY}" } } } };
  const section = `[mcp_servers.mirabase]\nurl = "${API}/mcp"\nbearer_token_env_var = "MIRABASE_API_KEY"\n`;
  const a = pc.repo("a");
  // On a branch of the project, the two servers are committed.
  const tree = worktree(pc, a);
  put(join(tree, ".mcp.json"), same);
  put(join(tree, ".codex", "config.toml"), section);
  git(tree, "add", "-f", ...FILES);
  git(tree, "commit", "-qm", "servers");
  assert.equal((await pc.tryAssign(a, "--codex", "--mcp", "env", "--worktree-role", "member")).code, 0);
  assert.equal((await pc.tryAssign(tree, "--codex", "--mcp", "env")).code, 1);
  await pc.session(tree);
  await pc.cli(a, "leave");
  await pc.cli(tree, "leave");
  assert.equal(git(tree, "status", "--short"), "");
  // An entry of the plugin that was sent to another server by hand, in the folder, in a copy and after leaving.
  await pc.join(a);
  const entry = json(a, ".mcp.json");
  entry.mcpServers.mirabase.url = "https://own.example/mcp";
  for (const dir of [a, tree]) put(join(dir, ".mcp.json"), entry);
  for (const command of ["join", "leave", "join"]) {
    for (const dir of [a, tree]) {
      if (command === "join") assert.match((await pc.tryJoin(dir)).err, /own\.example/u);
      else if (dir === a) assert.match((await pc.cli(dir, "leave")).out, /own\.example/u);
      assert.deepEqual(json(dir, ".mcp.json"), entry, command);
    }
  }
});

test("what 0.11.8 left when it was assigned again without Codex or with --mcp none goes at leave", async () => {
  const hooks = { hooks: { Stop: [{ hooks: [{ type: "command", command: 'node "/x/mirabase-hook.mjs" "/x/hooks/mirabase.mjs" stop --host codex --via settings', timeout: 10 }] }] } };
  for (const mcp of ["helper", "env"]) for (const how of ["leave", "join"]) {
    const pc = computer();
    const a = pc.repo("a");
    released(pc, a, { mcp });
    put(join(a, ".git", "info", "exclude"), ".mirabase/\n/.mcp.json\n/.codex/config.toml\n/.codex/hooks.json\n");
    put(join(a, ".codex", "hooks.json"), hooks);
    put(join(a, ".mirabase", "agent.json"), { ...json(a, ".mirabase", "agent.json"), mcp: "none", codex: false });
    if (how === "join") await pc.join(a);
    assert.doesNotMatch((await pc.cli(a, "leave")).out, /did not write/u, mcp);
    asBefore(a);
    assert.ok(!existsSync(join(a, ".codex", "hooks.json")));
  }
  // Nothing says that it wrote this one.
  const pc = computer();
  const a = pc.repo("a");
  released(pc, a, { mcp: "env", codex: false });
  put(join(a, ".mirabase", "agent.json"), { ...json(a, ".mirabase", "agent.json"), mcp: "none" });
  const own = text(a, ".mcp.json");
  assert.match((await pc.cli(a, "leave")).out, /did not write/u);
  assert.equal(text(a, ".mcp.json"), own);
});

// ---------- at the same moment as another process ----------

/**
 * Holds the lock of the record from the moment `ready`, until `command` waits for it. Then the record becomes what
 * `change` returns, as when another process finishes there.
 */
async function meanwhile(pc, command, change, ready = () => true) {
  const file = join(pc.team, "checkouts.json");
  const lock = `${file}.lock`;
  const until = async (what, done) => {
    for (let i = 0; !done(); i += 1) {
      assert.ok(i < 3_000, `waited too long for ${what}`);
      await new Promise((next) => setTimeout(next, 10));
    }
  };
  const take = () => {
    try {
      mkdirSync(lock);
      writeFileSync(join(lock, `${process.pid}.test`), "");
      return true;
    } catch {
      return false;
    }
  };
  if (ready()) assert.ok(take());
  const running = command();
  if (!existsSync(lock)) await until("the moment", () => ready() && take());
  await until("the command to wait", () => readdirSync(pc.team).some((name) => name.startsWith("checkouts.json.lock.")));
  writeFileSync(file, JSON.stringify(change(pc.checkouts())));
  rmSync(lock, { recursive: true });
  return running;
}

test("a leave keeps a folder that another process joins again at that moment", async () => {
  const pc = computer();
  const a = pc.repo("a", { bare: true });
  await pc.join(a);
  const joined = pc.checkouts();
  put(join(pc.team, "checkouts.json"), { [a]: { left: true } });
  const all = await meanwhile(pc, () => pc.cli(pc.home, "leave", "--all"), () => joined);
  assert.equal(all.code, 0, all.err);
  assert.deepEqual(pc.checkouts(), joined);

  // The other place: the note which key the folder used, after the Space was told. That takes a while here.
  fake.server.pause = 3_000;
  try {
    const left = await meanwhile(pc, () => pc.cli(a, "leave"), () => joined, () => pc.checkouts()[a] === undefined);
    assert.equal(left.code, 0, left.err);
  } finally {
    fake.server.pause = 0;
  }
  assert.deepEqual(pc.checkouts(), joined);
});

test("a leave keeps what another process records at that moment for a folder that shares its files", async () => {
  const pc = computer();
  const [a, b] = ["a", "b"].map((name) => pc.repo(name, { bare: true }));
  const at = shared(pc);
  for (const dir of [a, b]) {
    link(dir, at);
    await pc.join(dir);
  }
  const server = { type: "http", url: "https://other.example/mcp" };
  const left = await meanwhile(pc, () => pc.cli(a, "leave"), (all) => ({ ...all, [b]: { ...all[b], wrote: { ...all[b].wrote, mcp: [server] } } }));
  assert.equal(left.code, 0, left.err);
  const { mcp } = pc.checkouts()[b].wrote;
  assert.ok(mcp.some(({ url }) => url === server.url) && mcp.some(({ url }) => url === `${API}/mcp`), JSON.stringify(mcp));
});

test("a worktree that cannot join because the record is in use says so", async () => {
  const pc = computer();
  const a = pc.repo("a", { bare: true });
  await pc.join(a);
  const tree = join(pc.home, "tree");
  git(a, "worktree", "add", "-q", "-b", "side", tree);
  const lock = join(pc.team, "checkouts.json.lock");
  mkdirSync(lock);
  writeFileSync(join(lock, `${process.pid}.test`), "");
  const busy = await pc.session(tree);
  assert.equal(busy.code, 0);
  assert.match(busy.out, /this worktree belongs to a joined folder, but it could not join: .*still using it.*Start a new session here/u);
  const log = readFileSync(join(pc.home, "data", "hook.log"), "utf8");
  assert.match(log, /a worktree did not join: LOCK_BUSY/u);
  assert.ok(!log.includes(tree) && !log.includes("checkouts.json"), "hook.log names no path");
  rmSync(lock, { recursive: true });
  // A worktree that takes no file stays so in the next session: nothing on the screen, a line in the log.
  if (process.platform !== "win32" && process.getuid?.() !== 0) {
    const mode = statSync(tree).mode & 0o777;
    chmodSync(tree, 0o500);
    try {
      assert.doesNotMatch((await pc.session(tree)).out, /could not join/u);
    } finally {
      chmodSync(tree, mode);
    }
    assert.match(readFileSync(join(pc.home, "data", "hook.log"), "utf8"), /a worktree did not join: EACCES/u);
  }
  assert.doesNotMatch((await pc.session(tree)).out, /could not join/u);
  assert.equal(pc.checkouts()[tree].space, "col_design");
});

// ---------- smaller ones ----------

test("an assign that fails half-way puts everything back", async () => {
  const pc = computer();
  const a = pc.repo("a");
  put(join(a, ".claude", "settings.local.json"), '{\n  // mine\n  "a": 1\n}\n');
  const seen = files(pc.home);
  const stopped = await pc.tryAssign(a, "--codex");
  assert.equal(stopped.code, 1);
  assert.match(stopped.err, /not valid JSON/u);
  assert.match(stopped.err, /everything was put back/u);
  assert.deepEqual(files(pc.home), seen);
  assert.match((await pc.cli(a, "status")).out, /not part of a team/u);
});

test("servers on one line of config.toml without a `mirabase`: the message says that, and leave has nothing to say", async () => {
  for (const line of ['mcp_servers = { gh = { url = "https://own.example/mcp" } }', 'mcp_servers = { gh = { command = "mirabase", env = { mirabase = "1" } } }']) {
    const pc = computer();
    const toml = `model = "x"\n${line}\n`;
    const a = pc.repo("a", { toml });
    for (const stopped of [await pc.tryJoin(a), await pc.tryAssign(a, "--codex")]) {
      assert.equal(stopped.code, 1);
      assert.match(stopped.err, /Nothing was changed\. Line 2 of [^\n]*config\.toml/u);
      assert.doesNotMatch(stopped.err, /did not write|Rename or remove|own\.example/u);
    }
    await pc.join(a, "col_design", "--no-codex");
    assert.doesNotMatch((await pc.cli(a, "leave")).out, /config\.toml/u);
    assert.equal(text(a, ".codex", "config.toml"), toml);
  }
});
