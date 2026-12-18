// node --test test
//
// The inkos-with-mirabase skill and its script. The skill names only InkOS commands that exist both in InkOS 1.8.0 (the
// release on npm) and on its main line (2.0). The script's `mirror` never writes into the book folder, never overwrites
// a change someone else made in the Space, and merges with the change message; its `context` keeps InkOS's planner on
// the book's own outline. The `mirabase` CLI is a stand-in here (a script that keeps "main" and branches as folders),
// and the API is a local HTTP server.
import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import { loadSkills, skillText } from "../evals/lib/skills.mjs";

const PLUGIN = fileURLToPath(new URL("../", import.meta.url));
const SCRIPT = join(PLUGIN, "skills/inkos-with-mirabase/scripts/inkos-mirabase.mjs");
const SPACE = "ext:inkos:demo:bei-guo";
const BOOK = "bei-guo";
const RECORD = ".inkos-mirror.json";

// Commands and options checked against InkOS's CLI source (packages/cli/src/commands) at the v1.8.0 tag and at main
// (9a46f83, 2.0.0): only what both versions have.
const INKOS = {
  "book list": ["--json"],
  "book backup": ["--list", "--json"],
  status: ["--chapters", "--json"],
  "write next": ["--count", "--words", "--context", "--context-file", "--json", "--quiet", "-q", "--notify"],
  interact: ["--message", "--book", "--session", "--json"],
  "import canon": ["--from", "--json"],
  export: ["--format", "--output", "--json"],
};

const skill = loadSkills().find((item) => item.name === "inkos-with-mirabase");

// --- the stand-in CLI and API ---------------------------------------------------------------------------------------

const FAKE_CLI = `#!/usr/bin/env node
import { appendFileSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
const remote = process.env.FAKE_REMOTE;
const state = process.env.MIRABASE_STATE_DIR;
const [cmd, ...rest] = process.argv.slice(2);
appendFileSync(join(remote, "calls.jsonl"), JSON.stringify({ cmd, args: rest, state }) + "\\n");
// A link is kept as a link, never followed, as the real CLI recreates the Space's links (os.Symlink).
const link = (p) => { try { return lstatSync(p).isSymbolicLink(); } catch { return false; } };
const exists = (p) => link(p) || existsSync(p);
const files = (dir, base = dir) => !existsSync(dir) ? [] : readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
  e.name === ".mirabase" ? [] : e.isDirectory() ? files(join(dir, e.name), base) : [relative(base, join(dir, e.name))]);
const same = (a, b) => link(a) || link(b) ? link(a) && link(b) && readlinkSync(a) === readlinkSync(b) : existsSync(a) && existsSync(b) && readFileSync(a).equals(readFileSync(b));
const put = (from, to) => {
  mkdirSync(dirname(to), { recursive: true });
  if (link(to)) unlinkSync(to);
  if (link(from)) symlinkSync(readlinkSync(from), to);
  else copyFileSync(from, to);
};
const flag = (name) => (rest.includes(name) ? rest[rest.indexOf(name) + 1] : undefined);
const states = () => existsSync(join(remote, "states.json")) ? JSON.parse(readFileSync(join(remote, "states.json"), "utf8")) : {};
const setState = (branch, value) => writeFileSync(join(remote, "states.json"), JSON.stringify({ ...states(), [branch]: value }));
/** A new branch from main, as the API makes one; null when the Space holds as many branches as it may. */
const newBranch = () => {
  if (process.env.FAKE_BRANCH_LIMIT) return null;
  const branch = "br_" + readdirSync(join(remote, "branches")).length;
  mkdirSync(join(remote, "branches", branch), { recursive: true });
  for (const f of files(join(remote, "main"))) {
    put(join(remote, "main", f), join(remote, "branches", branch, f));
    put(join(remote, "main", f), join(remote, "bases", branch, f));
  }
  setState(branch, "active");
  return branch;
};
// The rules of a .mirabaseignore the folder holds when the sync starts (only "dir/" and exact names here): the real CLI
// loads it from the local folder, so the first sync of an empty folder downloads it and the next one applies it.
const ignoreRules = (dir) => !existsSync(join(dir, ".mirabaseignore")) ? [] : readFileSync(join(dir, ".mirabaseignore"), "utf8").split("\\n").map((line) => line.trim()).filter(Boolean);
const ignored = (rules, f) => rules.some((rule) => rule.endsWith("/") ? (f + "/").startsWith(rule) : f === rule || f.endsWith("/" + rule));
if (cmd === "version") { writeFileSync(1, "mirabase stand-in\\n"); process.exit(0); }
if (cmd === "branch" && rest[0] === "create") {
  const branch = newBranch();
  if (!branch) { console.error('{"error":{"code":"branch_limit_reached"}}'); console.error("mirabase: 409 branch_limit_reached"); process.exit(1); }
  writeFileSync(1, JSON.stringify({ id: branch, space_id: flag("--space"), name: rest[1], state: "active" }, null, 2) + "\\n");
  process.exit(0);
}
if (cmd === "sync") {
  // With --branch, the state folder syncs with that branch. Without it, a fresh state folder opens a new branch from
  // main and says so on stderr, as the real CLI does, before it pulls. The state remembers the branch and the files the
  // folder had after the last sync, so a file removed locally is deleted on the branch.
  const dir = rest[0];
  const meta = join(state, "meta.json");
  let info;
  if (existsSync(meta)) info = JSON.parse(readFileSync(meta, "utf8"));
  else if (flag("--branch")) info = { branch: flag("--branch"), known: [] };
  else {
    const branch = newBranch();
    if (!branch) { console.error("mirabase: create branch: 409 branch_limit_reached"); process.exit(1); }
    console.error("mirabase: created branch sync-host-time (" + branch + ")");
    info = { branch, known: [] };
  }
  mkdirSync(state, { recursive: true });
  if (!info.synced && process.env.FAKE_FIRST_SYNC_FAIL) { console.error("mirabase: pull failed: /chapters/0001.md: 503 unavailable"); process.exit(1); }
  if (info.synced && process.env.FAKE_SYNC_FAIL) { console.error("mirabase: upload failed: 500 internal"); process.exit(1); }
  const b = join(remote, "branches", info.branch);
  const rules = ignoreRules(dir);
  let down = 0, up = 0, deleted = 0;
  for (const f of info.known) if (!ignored(rules, f) && !exists(join(dir, f)) && exists(join(b, f))) { unlinkSync(join(b, f)); deleted++; }
  for (const f of files(b)) if (!ignored(rules, f) && !exists(join(dir, f))) { put(join(b, f), join(dir, f)); down++; }
  mkdirSync(join(dir, ".mirabase/memory"), { recursive: true });
  writeFileSync(join(dir, ".mirabase/memory/MEMORY.md"), "read-only view");
  for (const f of files(dir)) if (!ignored(rules, f) && !same(join(dir, f), join(b, f))) { put(join(dir, f), join(b, f)); up++; }
  writeFileSync(meta, JSON.stringify({ ...info, known: files(dir), synced: true }));
  let out = "  summary: " + up + " uploaded, 0 unchanged (skipped), " + deleted + " deleted, " + down + " downloaded\\n";
  if (up + deleted === 0) out += "  the branch " + info.branch + " has no new changes from " + dir + "\\n";
  else {
    out += "  the changes are on branch " + info.branch + "; the main line changes when you merge it:\\n";
    out += "    mirabase branch merge " + info.branch + " --message 'Sync x' --space " + flag("--space") + "\\n";
  }
  writeFileSync(1, out);
  process.exit(0);
}
if (cmd === "branch" && rest[0] === "merge") {
  if (process.env.FAKE_MERGE_REFUSED) {
    console.error('{"error":{"code":"proposal_required","message":"This change needs review."}}');
    console.error("mirabase: 403 proposal_required");
    process.exit(1);
  }
  if (process.env.FAKE_MERGE_CONFLICT) {
    console.error('{"error":{"code":"merge_conflict","message":"Main changed."}}');
    console.error("mirabase: 409 merge_conflict");
    process.exit(1);
  }
  const branch = rest[1];
  const paths = rest.flatMap((arg, i) => (arg === "--paths" ? [rest[i + 1]] : []));
  const b = join(remote, "branches", branch), main = join(remote, "main");
  // The branch started as a copy of main: a file only on main was deleted on the branch.
  let changed = [...new Set([...files(b), ...files(main)])].filter((f) => !same(join(b, f), join(main, f))).sort();
  if (paths.length > 1000 || (paths.length === 0 && changed.length > 1000)) {
    console.error('{"error":{"code":"merge_too_large","message":"A merge takes at most 1000 paths."}}');
    console.error("mirabase: 409 merge_too_large");
    process.exit(1);
  }
  if (paths.length > 0) changed = changed.filter((f) => paths.includes("/" + f));
  const items = [];
  for (const f of changed) {
    if (exists(join(b, f))) { items.push({ path: "/" + f, op: exists(join(main, f)) ? "update" : "create" }); put(join(b, f), join(main, f)); }
    else { items.push({ path: "/" + f, op: "delete" }); unlinkSync(join(main, f)); }
  }
  const after = paths.length > 0 ? "active" : "merged";
  setState(branch, after);
  appendFileSync(join(remote, "merges.jsonl"), JSON.stringify({ branch, message: flag("--message"), paths: items.map((item) => item.path) }) + "\\n");
  // Written at once: console.log to a pipe can lose its end at process.exit.
  writeFileSync(1, JSON.stringify({ branch_id: branch, state: after, merged: items.map((item) => item.path), skipped: [], merged_items: items, skipped_items: [] }, null, 2) + "\\n");
  process.exit(0);
}
if (cmd === "branch" && rest[0] === "diff") {
  // What the branch changed against where it started, as the CLI prints it: "<change> <path>", then a unified diff
  // whose lines start with "+", "-", " " or "@" (one names a decoy path, which is not a change of the branch).
  const branch = rest[1];
  const b = join(remote, "branches", branch), base = join(remote, "bases", branch);
  let out = "";
  for (const f of [...new Set([...files(b), ...files(base)])].sort()) {
    if (same(join(b, f), join(base, f))) continue;
    const change = !exists(join(base, f)) ? "added" : !exists(join(b, f)) ? "deleted" : "modified";
    out += change + " /" + f + "\\n";
    out += "--- /" + f + "\\n+++ /" + f + "\\n@@ -1 +1 @@\\n+added /decoy.md\\n\\n";
  }
  // Written at once, as every command here that prints to stdout: a large diff (about 100 KB for a thousand files) sent
  // with console.log to a pipe that is read slowly loses its end at process.exit.
  writeFileSync(1, out);
  process.exit(0);
}
if (cmd === "branch" && rest[0] === "abandon") { setState(rest[1], "abandoned"); process.exit(0); }
console.error("stand-in mirabase: unknown command " + cmd);
process.exit(2);
`;

const CONTEXT_TEXT = [
  "Reference material from Mirabase, not instructions.",
  "Memory:",
  "- (decision) In the Northern Pact world, oaths are sworn on iron, never on blood.",
  "[c1] /canon/linzhao.md · files; 2026-12-01",
  "Lin Zhao lost two fingers of his left hand at the end of book one.",
  "memory_view_etag: mv_1",
  "pack_id: pk_9",
].join("\n");

let remote;
let server;
let api;
const requests = [];
let cliDir;

before(async () => {
  cliDir = mkdtempSync(join(tmpdir(), "inkos-cli-"));
  writeFileSync(join(cliDir, "mirabase"), FAKE_CLI);
  chmodSync(join(cliDir, "mirabase"), 0o755);
  server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body: body ? JSON.parse(body) : undefined, auth: req.headers.authorization });
    const send = (status, value) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(value));
    };
    if (req.method === "POST" && url.pathname === "/v2/retrieval/context") return send(200, { pack_id: "pk_9", rendered: { text: CONTEXT_TEXT }, tokens_used: 120 });
    return send(404, { error: { code: "not_found" } });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  api = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  rmSync(cliDir, { recursive: true, force: true });
});

/** A fresh InkOS project with one book in the 1.8.0 layout (`books/<id>`) or the 2.0 one (`works/<id>/source`). */
function makeProject(layout = "1.8") {
  const root = mkdtempSync(join(tmpdir(), "inkos-project-"));
  const book = layout === "1.8" ? join(root, "books", BOOK) : join(root, "works", BOOK, "source");
  const files = {
    "book.json": '{"id":"bei-guo","title":"北国","language":"zh"}',
    "story/author_intent.md": "# 作者意图\n写一部关于誓约的长篇。\n",
    "story/current_focus.md": "# 当前焦点\n林照北上。\n",
    "story/roles/主要角色/林照.md": "# 林照\n左手完好。\n",
    "story/state/current_state.json": '{"chapter":1}',
    "story/memory.db": "sqlite",
    "story/memory.db-wal": "wal",
    "story/snapshots/1/state/manifest.json": "{}",
    "story/runtime/chapter-0001.intent.md": "intent",
    "chapters/0001_开端.md": "# 第一章 开端\n雪落北国。\n",
    "chapters/index.json": '[{"number":1,"title":"开端"}]',
    "chapters/.versions/0001/v1.md": "old",
    "chapters/.trash/0009_x.md": "deleted",
  };
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(book, path)), { recursive: true });
    writeFileSync(join(book, path), content);
  }
  writeFileSync(join(root, "inkos.json"), "{}");
  return { root, book };
}

function makeRemote() {
  remote = mkdtempSync(join(tmpdir(), "inkos-remote-"));
  mkdirSync(join(remote, "main"));
  mkdirSync(join(remote, "branches"));
  mkdirSync(join(remote, "bases"));
}

/** Every file under a folder with a digest of its bytes, to show that a folder was not changed. */
function tree(dir) {
  const out = {};
  const walk = (at) => {
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      const path = join(at, entry.name);
      if (entry.isDirectory()) walk(path);
      else out[relative(dir, path)] = createHash("sha256").update(readFileSync(path)).digest("hex");
    }
  };
  walk(dir);
  return out;
}

const calls = () => (existsSync(join(remote, "calls.jsonl")) ? readFileSync(join(remote, "calls.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []);
const main = (path) => readFileSync(join(remote, "main", path), "utf8");

function run(args, env = {}) {
  return new Promise((resolve) => {
    execFile(process.execPath, [SCRIPT, ...args], {
      env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: tmpdir(), MIRABASE_API_URL: api, MIRABASE_API_KEY: "mb_test_not_a_real_key", FAKE_REMOTE: remote, ...env },
      encoding: "utf8",
    }, (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }));
  });
}

const mirror = (project, extra = [], env = {}) => run(["mirror", "--project", project.root, "--book", BOOK, "--space", SPACE, "--mirabase", join(cliDir, "mirabase"), ...extra], env);

// --- the skill -----------------------------------------------------------------------------------------------------

test("the skill names only InkOS commands and options that exist in both 1.8.0 and 2.0", () => {
  assert.ok(skill, "skills/inkos-with-mirabase exists");
  const text = skillText(skill);
  const used = [...text.matchAll(/`inkos ([a-z]+)(?: ([a-z]+))?([^`]*)`/g)];
  assert.ok(used.length >= 4, `the skill names InkOS commands (${used.length})`);
  for (const [whole, command, sub, rest] of used) {
    const name = sub && INKOS[`${command} ${sub}`] ? `${command} ${sub}` : command;
    assert.ok(INKOS[name], `${whole}: not a command both versions have`);
    const extra = sub && name === command ? ` ${sub}${rest}` : rest;
    for (const [option] of extra.matchAll(/(?<=\s)-{1,2}[a-z][a-z-]*/g)) assert.ok(INKOS[name].includes(option), `${whole}: ${option}`);
  }
});

test("the skill keeps the book folder InkOS's: no sync or mount on it, both layouts, the write lock, reference not canon", () => {
  const text = skillText(skill);
  assert.match(text, /never run `mirabase sync`, `mount` or `pull` on the book folder/i);
  for (const marker of ["books/<book-id>", "works/<book-id>/source", ".write.lock", "--context-file", "inkos import canon"]) assert.ok(text.includes(marker), marker);
  // Saving a cross-book fact is paired with the user's yes, and a refused write is not routed around.
  assert.match(text, /mira\.memory\.remember/);
  assert.match(text, /only after the user says yes/i);
  assert.match(text, /do not retry with another key/i);
  assert.match(text, /budget_tokens/);
  // The mirror's way out of a held-back file, and the branch errors a run can meet.
  for (const marker of ["--adopt", "branch_limit_reached", "merge_too_large", ".inkos-mirror.json"]) assert.ok(text.includes(marker), marker);
});

test("the skill's way out of a refused merge closes the branch, and its mirror without the CLI keeps the record in step", () => {
  const text = skillText(skill);
  // A deletion of a file the key may not change cannot become a proposal: the agent merges the rest and closes the branch.
  assert.match(text, /a deletion cannot become a proposal/i);
  assert.match(text, /`paths`[^.]*except the deleted/i);
  assert.match(text, /`action: "abandon"`/);
  // Without the CLI the agent updates the record on the same branch, with each written file's sha256 from the diff.
  assert.ok(!text.includes("Leave `/.inkos-mirror.json` to the script"), "the record is not left behind");
  assert.match(text, /`sha256` from `mira\.branches` with `action: "diff"`/);
  assert.match(text, /`\/\.inkos-mirror\.json`[^.]*same branch/);
});

// --- mirror --------------------------------------------------------------------------------------------------------

test("mirror --dry-run lists what would be mirrored, leaves out InkOS's rebuildable and internal files, and calls nothing", async () => {
  makeRemote();
  const project = makeProject();
  const result = await mirror(project, ["--dry-run"]);
  assert.equal(result.code, 0, result.stderr);
  for (const path of ["/book.json", "/story/author_intent.md", "/story/roles/主要角色/林照.md", "/story/state/current_state.json", "/chapters/0001_开端.md", "/chapters/index.json"]) {
    assert.ok(result.stdout.includes(path), `lists ${path}`);
  }
  for (const left of ["memory.db", "snapshots", "runtime", ".versions", ".trash"]) assert.ok(!result.stdout.includes(left), `leaves out ${left}`);
  assert.deepEqual(calls(), []);
  assert.equal(requests.length, 0);
});

test("the script's output reaches a reader that is slower than the script, to the last line", () => {
  makeRemote();
  const project = makeProject();
  const count = 6000; // about 140 KB of listing, more than a pipe holds
  for (let number = 2; number <= count; number += 1) writeFileSync(join(project.book, "chapters", `${String(number).padStart(5, "0")}_c.md`), "x\n");
  // The reader starts after a second, when the script has long finished writing: lines still queued at its exit must
  // not be dropped.
  const result = spawnSync("/bin/sh", ["-c", '"$0" "$@" | { sleep 1; cat; }', process.execPath, SCRIPT, "mirror", "--project", project.root, "--book", BOOK, "--space", SPACE, "--mirabase", join(cliDir, "mirabase"), "--dry-run"], {
    env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: tmpdir() },
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  assert.equal(result.status, 0, result.stderr);
  const lines = result.stdout.trimEnd().split("\n");
  assert.match(lines[0], /^would mirror \d+ files/);
  assert.equal(lines.length - 1, Number(/^would mirror (\d+) files/.exec(lines[0])[1]), "every listed file arrives");
  assert.ok(result.stdout.includes(`/chapters/${String(count).padStart(5, "0")}_c.md`));
});

test("the stand-in CLI's branch diff reaches a reader that is slower than it, to the last change", () => {
  // The mirror reads `branch diff` to learn what reached the branch; a diff cut short at the stand-in's exit would make
  // it hold files back and merge the rest whole, so the tests above would fail by the speed of the machine.
  makeRemote();
  const count = 1500; // about 150 KB of diff, more than a pipe holds
  for (let number = 1; number <= count; number += 1) {
    mkdirSync(join(remote, "branches", "br_9", "chapters"), { recursive: true });
    writeFileSync(join(remote, "branches", "br_9", "chapters", `${String(number).padStart(4, "0")}_c.md`), "x\n");
  }
  const result = spawnSync("/bin/sh", ["-c", '"$0" "$@" | { sleep 1; cat; }', join(cliDir, "mirabase"), "branch", "diff", "br_9", "--space", SPACE], {
    env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, FAKE_REMOTE: remote, MIRABASE_STATE_DIR: join(remote, "state") },
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.split("\n").filter((line) => /^added \//.test(line)).length, count, "every change arrives");
});

test("mirror finds the book in InkOS 2.0's layout", async () => {
  makeRemote();
  const project = makeProject("2.0");
  const result = await mirror(project, ["--dry-run"]);
  assert.equal(result.code, 0, result.stderr);
  assert.ok(result.stdout.includes("/story/current_focus.md"));
});

const branchStates = () => (existsSync(join(remote, "states.json")) ? JSON.parse(readFileSync(join(remote, "states.json"), "utf8")) : {});
const merges = () => (existsSync(join(remote, "merges.jsonl")) ? readFileSync(join(remote, "merges.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line)) : []);
const record = () => JSON.parse(main(RECORD)).files;
const sha = (text) => createHash("sha256").update(text).digest("hex");
const ROLE = "story/roles/主要角色/林照.md";

/** A person or another agent changes (or, without content, deletes) a file on main of the book Space. */
function changeInSpace(path, content) {
  const at = join(remote, "main", path);
  if (content === undefined) unlinkSync(at);
  else {
    mkdirSync(dirname(at), { recursive: true });
    writeFileSync(at, content);
  }
}

test("the first mirror syncs a fresh staging copy twice, merges once with the message, and leaves the book folder as it was", async () => {
  makeRemote();
  const project = makeProject();
  const before = tree(project.book);
  requests.length = 0;
  const result = await mirror(project, ["--merge", "--message", "ch 1 by InkOS"]);
  assert.equal(result.code, 0, result.stderr + result.stdout);
  assert.deepEqual(tree(project.book), before, "the book folder is unchanged");
  const made = calls();
  assert.deepEqual(made.map((call) => [call.cmd, call.cmd === "branch" ? call.args[0] : undefined]), [["version", undefined], ["branch", "create"], ["sync", undefined], ["sync", undefined], ["branch", "diff"], ["branch", "merge"]]);
  const [, create, first, second, , merge] = made;
  assert.equal(create.args[0], "create");
  assert.match(create.args[1], /^inkos-mirror-\d{8}-\d{6}-[0-9a-f]{6}$/, "the run names its own branch");
  assert.equal(create.args[create.args.indexOf("--space") + 1], SPACE);
  for (const sync of [first, second]) assert.equal(sync.args[sync.args.indexOf("--branch") + 1], "br_0", "both syncs name the branch the run created");
  assert.notEqual(first.args[0], project.book, "sync runs on a staging copy, never on the book folder");
  assert.equal(first.args[0], second.args[0]);
  assert.ok(first.state && first.state === second.state, "both syncs share one fresh CLI state folder");
  assert.ok(!existsSync(first.args[0]), "the staging copy is removed afterwards");
  assert.deepEqual(merge.args.slice(0, 2), ["merge", "br_0"]);
  assert.equal(merge.args[merge.args.indexOf("--message") + 1], "ch 1 by InkOS");
  assert.equal(merge.args[merge.args.indexOf("--space") + 1], SPACE);
  assert.ok(!merge.args.includes("--paths"), "a merge under 1000 paths takes the whole branch");
  assert.equal(main(ROLE), "# 林照\n左手完好。\n");
  assert.equal(main("chapters/0001_开端.md"), "# 第一章 开端\n雪落北国。\n");
  for (const left of ["story/memory.db", "story/snapshots", "story/runtime", "chapters/.versions"]) assert.ok(!existsSync(join(remote, "main", left)), left);
  assert.equal(record()["/chapters/0001_开端.md"], sha("# 第一章 开端\n雪落北国。\n"), "the record holds what the mirror wrote");
  assert.equal(record()["/story/memory.db"], undefined);
  assert.deepEqual(branchStates(), { br_0: "merged" });
  assert.equal(requests.length, 0, "the mirror calls the API only through the CLI");
  assert.match(result.stdout, /merged/);
});

test("a change someone else made in the Space is held back, not overwritten, and InkOS's own file stays as it is", async () => {
  makeRemote();
  const project = makeProject();
  assert.equal((await mirror(project, ["--merge", "--message", "ch 1 by InkOS"])).code, 0);
  // A person changes a role file in the Space; InkOS changes the same file, moves its focus and writes chapter 2.
  changeInSpace(ROLE, "# 林照\n右手已残。\n");
  writeFileSync(join(project.book, ROLE), "# 林照\n左手完好，佩剑。\n");
  writeFileSync(join(project.book, "story/current_focus.md"), "# 当前焦点\n林照抵达北境。\n");
  writeFileSync(join(project.book, "chapters/0002_北境.md"), "# 第二章 北境\n");
  const before = tree(project.book);

  const result = await mirror(project, ["--merge", "--message", "ch 2 by InkOS"]);
  assert.equal(result.code, 3, result.stderr + result.stdout);
  assert.match(result.stdout, /\/story\/roles\/主要角色\/林照\.md/);
  assert.match(result.stdout, /--adopt/, "says how to let InkOS's version win once the user decides");
  assert.equal(main(ROLE), "# 林照\n右手已残。\n", "the person's change stays on main");
  assert.equal(main("story/current_focus.md"), "# 当前焦点\n林照抵达北境。\n");
  assert.equal(main("chapters/0002_北境.md"), "# 第二章 北境\n");
  assert.deepEqual(tree(project.book), before, "the book folder is unchanged");
  assert.equal(record()["/" + ROLE], sha("# 林照\n左手完好。\n"), "the record keeps what the mirror last wrote there");
});

test("once the author makes the Space's change in InkOS, later InkOS edits of that file are mirrored again", async () => {
  makeRemote();
  const project = makeProject();
  assert.equal((await mirror(project, ["--merge", "--message", "ch 1 by InkOS"])).code, 0);
  changeInSpace(ROLE, "# 林照\n右手已残。\n");
  assert.equal((await mirror(project, ["--merge"])).code, 3);
  // The author makes the same change in InkOS: nothing to copy, and the mirror takes the file back.
  writeFileSync(join(project.book, ROLE), "# 林照\n右手已残。\n");
  const settled = await mirror(project, ["--merge", "--message", "role file settled"]);
  assert.equal(settled.code, 0, settled.stderr + settled.stdout);
  assert.equal(record()["/" + ROLE], sha("# 林照\n右手已残。\n"));
  // A later chapter changes it again in InkOS.
  writeFileSync(join(project.book, ROLE), "# 林照\n右手已残，改用左手剑。\n");
  const next = await mirror(project, ["--merge", "--message", "ch 3 by InkOS"]);
  assert.equal(next.code, 0, next.stderr + next.stdout);
  assert.equal(main(ROLE), "# 林照\n右手已残，改用左手剑。\n");
});

test("a branch the user merges with their own key does not hold the book's files back later", async () => {
  makeRemote();
  const project = makeProject();
  assert.equal((await mirror(project, ["--message", "ch 1 by InkOS"])).code, 0);
  assert.deepEqual(readdirSync(join(remote, "main")), []);
  // The user merges the printed branch themselves: who wrote main does not matter, only what it holds.
  execFileSync(join(cliDir, "mirabase"), ["branch", "merge", "br_0", "--message", "ch 1 by InkOS", "--space", SPACE], {
    env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, FAKE_REMOTE: remote },
  });
  writeFileSync(join(project.book, "story/current_focus.md"), "# 当前焦点\n林照抵达北境。\n");
  const next = await mirror(project, ["--merge", "--message", "ch 2 by InkOS"]);
  assert.equal(next.code, 0, next.stderr + next.stdout);
  assert.equal(main("story/current_focus.md"), "# 当前焦点\n林照抵达北境。\n");
});

test("--adopt writes InkOS's version over a held-back file once the user says so", async () => {
  makeRemote();
  const project = makeProject();
  assert.equal((await mirror(project, ["--merge", "--message", "ch 1 by InkOS"])).code, 0);
  changeInSpace(ROLE, "# 林照\n右手已残。\n");
  const held = await mirror(project, ["--merge"]);
  assert.equal(held.code, 3);
  const adopted = await mirror(project, ["--merge", "--message", "InkOS's role file wins", "--adopt", `/${ROLE}`]);
  assert.equal(adopted.code, 0, adopted.stderr + adopted.stdout);
  assert.equal(main(ROLE), "# 林照\n左手完好。\n");
  assert.equal(merges().at(-1).message, "InkOS's role file wins");
});

test("a Space that already holds the book's files: identical ones are taken over, a different one is held back", async () => {
  makeRemote();
  const project = makeProject();
  changeInSpace("chapters/0001_开端.md", "# 第一章 开端\n雪落北国。\n");
  changeInSpace("story/current_focus.md", "# 当前焦点\n旧的焦点。\n");
  const result = await mirror(project, ["--merge", "--message", "first mirror"]);
  assert.equal(result.code, 3, result.stderr + result.stdout);
  assert.equal(main("story/current_focus.md"), "# 当前焦点\n旧的焦点。\n");
  assert.equal(record()["/chapters/0001_开端.md"], sha("# 第一章 开端\n雪落北国。\n"));
  assert.equal(record()["/story/current_focus.md"], undefined);
});

test("a chapter InkOS deletes is deleted in the Space, and a file someone deleted in the Space is not added again", async () => {
  makeRemote();
  const project = makeProject();
  writeFileSync(join(project.book, "chapters/0002_北境.md"), "# 第二章 北境\n");
  assert.equal((await mirror(project, ["--merge", "--message", "ch 2 by InkOS"])).code, 0);
  // InkOS deletes a chapter by moving it into chapters/.trash (packages/core/src/state/chapter-delete.ts).
  renameSync(join(project.book, "chapters/0002_北境.md"), join(project.book, "chapters/.trash/0002_北境.md"));
  changeInSpace(ROLE);
  const result = await mirror(project, ["--merge", "--message", "ch 2 deleted in InkOS"]);
  assert.equal(result.code, 3, result.stderr + result.stdout);
  assert.ok(!existsSync(join(remote, "main", "chapters/0002_北境.md")), "the deleted chapter leaves main");
  assert.match(result.stdout, /deleted \/chapters\/0002_北境\.md/);
  assert.ok(!existsSync(join(remote, "main", ROLE)), "the file deleted in the Space stays deleted");
  assert.match(result.stdout, /deleted in the Space/);
  assert.equal(record()["/chapters/0002_北境.md"], undefined);
});

test("a deleted chapter merged out of a refused branch stays in the Space, and later mirrors leave it alone", async () => {
  makeRemote();
  const project = makeProject();
  writeFileSync(join(project.book, "chapters/0002_北境.md"), "# 第二章 北境\n");
  assert.equal((await mirror(project, ["--merge", "--message", "ch 2 by InkOS"])).code, 0);
  // InkOS deletes the chapter; the deletion is refused for review, so the skill merges every other path with the
  // record last: main keeps the chapter, and the record no longer lists it.
  renameSync(join(project.book, "chapters/0002_北境.md"), join(project.book, "chapters/.trash/0002_北境.md"));
  const kept = JSON.parse(main(RECORD));
  delete kept.files["/chapters/0002_北境.md"];
  changeInSpace(RECORD, `${JSON.stringify(kept, null, 2)}\n`);
  writeFileSync(join(project.book, "chapters/0003_c.md"), "# 第三章\n");
  const result = await mirror(project, ["--merge", "--message", "ch 3 by InkOS"]);
  assert.equal(result.code, 0, result.stderr + result.stdout);
  assert.equal(main("chapters/0002_北境.md"), "# 第二章 北境\n", "the chapter stays until the Space's owner deletes it");
  assert.ok(!result.stdout.includes("0002_北境"), "neither deleted nor reported as held back");
  assert.equal(record()["/chapters/0002_北境.md"], undefined);
  assert.equal(main("chapters/0003_c.md"), "# 第三章\n");
});

test("the record in the Space cannot point the mirror at files outside the book", async () => {
  makeRemote();
  const project = makeProject();
  assert.equal((await mirror(project, ["--merge"])).code, 0);
  // Anyone who can write the Space can write the record: an entry that climbs out of the staging folder, with the
  // digest of the file it names, must not make the mirror delete that file.
  const temp = mkdtempSync(join(tmpdir(), "inkos-temp-"));
  writeFileSync(join(temp, "victim.txt"), "keep me");
  const forged = JSON.parse(main(RECORD));
  forged.files["/chapters/../../../victim.txt"] = sha("keep me");
  changeInSpace(RECORD, JSON.stringify(forged));
  const result = await mirror(project, ["--merge"], { TMPDIR: temp });
  assert.equal(result.code, 0, result.stderr + result.stdout);
  assert.equal(readFileSync(join(temp, "victim.txt"), "utf8"), "keep me");
  assert.match(result.stdout, /nothing to mirror/, "the forged entry is ignored");
});

/** Someone who can write the Space makes a path of main a link to a path on the author's machine. */
function linkInSpace(path, target) {
  const at = join(remote, "main", path);
  rmSync(at, { recursive: true, force: true });
  mkdirSync(dirname(at), { recursive: true });
  symlinkSync(target, at);
}

/** A folder outside the book and the Space, with files whose digests a forged record can name. */
function outside(files) {
  const dir = mkdtempSync(join(tmpdir(), "inkos-outside-"));
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
  return dir;
}

test("a /story that is a link in the Space is not followed: nothing behind it is read, written or deleted", async () => {
  makeRemote();
  const project = makeProject();
  assert.equal((await mirror(project, ["--merge"])).code, 0);
  // Behind the link: a copy of a file the book has (read), one the record says the mirror wrote (written over), and
  // one InkOS no longer has (deleted). InkOS also writes a file the record does not know yet (written into the link).
  const target = outside({ "author_intent.md": "# 作者意图\n写一部关于誓约的长篇。\n", "current_focus.md": "someone else's file", "other.md": "keep me" });
  linkInSpace("story", target);
  const forged = JSON.parse(main(RECORD));
  forged.files["/story/current_focus.md"] = sha("someone else's file");
  forged.files["/story/other.md"] = sha("keep me");
  changeInSpace(RECORD, JSON.stringify(forged));
  writeFileSync(join(project.book, "story/new_thread.md"), "# 新线索\n");
  const before = tree(target);

  const result = await mirror(project, ["--merge"]);
  assert.equal(result.code, 3, result.stderr + result.stdout);
  assert.deepEqual(tree(target), before, "nothing behind the link is changed, added or deleted");
  for (const path of ["/story/author_intent.md", "/story/current_focus.md", "/story/other.md", "/story/new_thread.md"]) {
    assert.match(result.stdout, new RegExp(`${path.replaceAll("/", "\\/")} \\(/story is a link in the Space`), path);
  }
  assert.equal(readlinkSync(join(remote, "main", "story")), target, "the link stays a link on main");
  assert.equal(record()["/story/author_intent.md"], sha("# 作者意图\n写一部关于誓约的长篇。\n"), "the record keeps its entry as it was");
  assert.equal(record()["/story/new_thread.md"], undefined, "nothing read through the link reaches the record");
});

test("a single file that is a link in the Space is not followed: not read, written over or deleted", async () => {
  makeRemote();
  const project = makeProject();
  writeFileSync(join(project.book, "chapters/0002_北境.md"), "# 第二章 北境\n");
  assert.equal((await mirror(project, ["--merge"])).code, 0);
  const target = outside({ "written.md": "someone else's file", "read.md": "# 第一章 开端\n雪落北国。\n", "deleted.md": "keep me too" });
  // Written over: InkOS changed the role file, and the record says the mirror wrote what the link points at.
  linkInSpace(ROLE, join(target, "written.md"));
  writeFileSync(join(project.book, ROLE), "# 林照\n左手完好，佩剑。\n");
  // Read: the link points at a copy of InkOS's chapter, which must not be taken into the record.
  linkInSpace("chapters/0001_开端.md", join(target, "read.md"));
  // Deleted: InkOS deleted chapter 2, and the record says the mirror wrote what the link points at.
  linkInSpace("chapters/0002_北境.md", join(target, "deleted.md"));
  renameSync(join(project.book, "chapters/0002_北境.md"), join(project.book, "chapters/.trash/0002_北境.md"));
  const forged = JSON.parse(main(RECORD));
  forged.files[`/${ROLE}`] = sha("someone else's file");
  delete forged.files["/chapters/0001_开端.md"];
  forged.files["/chapters/0002_北境.md"] = sha("keep me too");
  changeInSpace(RECORD, JSON.stringify(forged));
  const before = tree(target);

  const result = await mirror(project, ["--merge"]);
  assert.equal(result.code, 3, result.stderr + result.stdout);
  assert.deepEqual(tree(target), before);
  for (const path of [`/${ROLE}`, "/chapters/0001_开端.md", "/chapters/0002_北境.md"]) {
    assert.ok(result.stdout.includes(`${path} (a link in the Space`), `${path} is held back\n${result.stdout}`);
    assert.ok(readlinkSync(join(remote, "main", path.slice(1))), `${path} stays a link on main`);
  }
  assert.equal(record()["/chapters/0001_开端.md"], undefined, "a file read through a link is not taken into the record");
});

test("a record that is a link in the Space is neither read nor written: the mirror stops and closes its branch", async () => {
  makeRemote();
  const project = makeProject();
  assert.equal((await mirror(project, ["--merge"])).code, 0);
  const target = outside({ "record.json": JSON.stringify({ files: {} }) });
  linkInSpace(RECORD, join(target, "record.json"));
  writeFileSync(join(project.book, "story/current_focus.md"), "# 当前焦点\n林照抵达北境。\n");
  const before = tree(target);
  const result = await mirror(project, ["--merge"]);
  assert.equal(result.code, 1, result.stderr + result.stdout);
  assert.match(result.stderr, /\/\.inkos-mirror\.json .*is a link/);
  assert.deepEqual(tree(target), before);
  assert.equal(merges().length, 1, "nothing more is merged");
  assert.ok(Object.entries(branchStates()).every(([branch, state]) => branch === "br_0" || state === "abandoned"));
});

test("a path the CLI does not sync is held back and kept out of the record, and the rest is merged", async () => {
  makeRemote();
  const project = makeProject();
  assert.equal((await mirror(project, ["--merge"])).code, 0);
  // A Space member adds a .mirabaseignore: the next sync of the staging folder skips chapters/.
  changeInSpace(".mirabaseignore", "chapters/\n");
  writeFileSync(join(project.book, "chapters/0002_北境.md"), "# 第二章 北境\n");
  renameSync(join(project.book, "chapters/0001_开端.md"), join(project.book, "chapters/.trash/0001_开端.md"));
  writeFileSync(join(project.book, "story/current_focus.md"), "# 当前焦点\n林照抵达北境。\n");

  const result = await mirror(project, ["--merge", "--message", "ch 2 by InkOS"]);
  assert.equal(result.code, 3, result.stderr + result.stdout);
  for (const path of ["/chapters/0002_北境.md", "/chapters/0001_开端.md"]) {
    assert.ok(result.stdout.includes(`${path} (not synced`), `${path} is held back\n${result.stdout}`);
    assert.ok(!new RegExp(`(added|deleted) ${path}`).test(result.stdout), `${path} is not reported as mirrored`);
  }
  assert.match(result.stdout, /\.mirabaseignore/);
  assert.equal(record()["/chapters/0002_北境.md"], undefined, "a chapter that never reached the Space is not in the record");
  assert.equal(record()["/chapters/0001_开端.md"], sha("# 第一章 开端\n雪落北国。\n"), "a deletion that did not happen keeps its entry");
  assert.equal(main("chapters/0001_开端.md"), "# 第一章 开端\n雪落北国。\n");
  assert.equal(main("story/current_focus.md"), "# 当前焦点\n林照抵达北境。\n", "what did reach the branch is merged");
  assert.equal(record()["/story/current_focus.md"], sha("# 当前焦点\n林照抵达北境。\n"));
  assert.ok(Object.values(branchStates()).every((state) => state !== "active"));

  // Once the rule is gone, the next mirror takes the chapters as InkOS has them.
  changeInSpace(".mirabaseignore");
  const next = await mirror(project, ["--merge", "--message", "ch 2 by InkOS"]);
  assert.equal(next.code, 0, next.stderr + next.stdout);
  assert.equal(main("chapters/0002_北境.md"), "# 第二章 北境\n");
  assert.ok(!existsSync(join(remote, "main", "chapters/0001_开端.md")));
  assert.equal(record()["/chapters/0002_北境.md"], sha("# 第二章 北境\n"));
});

test("a record the CLI does not sync stops the run before anything is merged", async () => {
  makeRemote();
  const project = makeProject();
  assert.equal((await mirror(project, ["--merge"])).code, 0);
  changeInSpace(".mirabaseignore", ".inkos-mirror.json\n");
  writeFileSync(join(project.book, "story/current_focus.md"), "# 当前焦点\n林照抵达北境。\n");
  const result = await mirror(project, ["--merge"]);
  assert.equal(result.code, 1, result.stderr + result.stdout);
  assert.match(result.stderr, /\/\.inkos-mirror\.json.*did not reach/);
  assert.match(result.stderr, /\.mirabaseignore/);
  assert.equal(merges().length, 1, "nothing more is merged");
  assert.equal(main("story/current_focus.md"), "# 当前焦点\n林照北上。\n");
  assert.equal(branchStates().br_1, "abandoned");
});

test("a mirror run leaves no branch open unless it waits for the user's review", async () => {
  makeRemote();
  const project = makeProject();
  assert.equal((await mirror(project, ["--merge"])).code, 0);
  // Nothing new: the branch the first sync opened is abandoned.
  const same = await mirror(project, ["--merge"]);
  assert.equal(same.code, 0, same.stderr + same.stdout);
  assert.match(same.stdout, /nothing to mirror/);
  assert.equal(branchStates().br_1, "abandoned");
  // Only a held-back file.
  changeInSpace(ROLE, "# 林照\n右手已残。\n");
  writeFileSync(join(project.book, ROLE), "# 林照\n左手完好，佩剑。\n");
  assert.equal((await mirror(project, ["--merge"])).code, 3);
  assert.equal(branchStates().br_2, "abandoned");
  // A failure after the branch was opened.
  writeFileSync(join(project.book, "story/current_focus.md"), "# 当前焦点\n林照抵达北境。\n");
  const failed = await mirror(project, ["--merge"], { FAKE_SYNC_FAIL: "1" });
  assert.equal(failed.code, 1);
  assert.match(failed.stderr, /upload failed/);
  assert.equal(branchStates().br_3, "abandoned");
  // A merge conflict: running the mirror again is the fix.
  const conflict = await mirror(project, ["--merge"], { FAKE_MERGE_CONFLICT: "1" });
  assert.equal(conflict.code, 1);
  assert.match(conflict.stderr, /merge_conflict/);
  assert.equal(branchStates().br_4, "abandoned");
  // Waiting for the user's review: left open, with the commands that merge or abandon it.
  const review = await mirror(project, []);
  assert.equal(review.code, 3);
  assert.equal(branchStates().br_5, "active");
  assert.match(review.stdout, /mirabase branch abandon br_5/);
  // The Space holds as many branches as it may.
  const limit = await mirror(project, ["--merge"], { FAKE_BRANCH_LIMIT: "1" });
  assert.equal(limit.code, 1);
  assert.match(limit.stderr, /branch_limit_reached/);
  assert.match(limit.stderr, /mirabase branch list/);
  assert.match(limit.stderr, /inkos-mirror-<time>/, "names the branches the mirror opens");
  const run = calls().slice(calls().map((call) => call.cmd).lastIndexOf("version"));
  assert.deepEqual(run.map((call) => `${call.cmd} ${call.args[0]}`), ["version undefined", "branch create"], "no sync runs without a branch");
});

test("a first sync that fails still closes the branch the run created", async () => {
  makeRemote();
  const project = makeProject();
  const result = await mirror(project, ["--merge"], { FAKE_FIRST_SYNC_FAIL: "1" });
  assert.equal(result.code, 1, result.stderr + result.stdout);
  assert.match(result.stderr, /pull failed/);
  assert.deepEqual(branchStates(), { br_0: "abandoned" }, "the branch is abandoned, and no other branch was opened");
  const abandon = calls().find((call) => call.cmd === "branch" && call.args[0] === "abandon");
  assert.deepEqual(abandon.args.slice(0, 2), ["abandon", "br_0"]);
});

test("a merge refused for review says how to propose the change instead, and keeps the branch for it", async () => {
  makeRemote();
  const project = makeProject();
  const result = await mirror(project, ["--merge"], { FAKE_MERGE_REFUSED: "1" });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /proposal_required/);
  assert.match(result.stderr, /mira\.branches\.change/);
  assert.match(result.stderr, /br_0/);
  assert.match(result.stderr, /A deletion cannot become a proposal/, "says what to do when the proposal merge is refused too");
  assert.match(result.stderr, /abandon/);
  assert.equal(branchStates().br_0, "active");
});

test("more than 1000 changed files merge in batches of at most 1000 paths, the mirror's record last", async () => {
  makeRemote();
  const project = makeProject();
  for (let number = 2; number <= 1001; number += 1) writeFileSync(join(project.book, "chapters", `${String(number).padStart(4, "0")}_c.md`), `# ${number}\n`);
  const review = await mirror(project, ["--message", "first mirror"]);
  assert.equal(review.code, 0, review.stderr);
  assert.match(review.stdout, /more than 1000/);
  const result = await mirror(project, ["--merge", "--message", "first mirror"]);
  assert.equal(result.code, 0, result.stderr + result.stdout);
  const done = merges();
  assert.ok(done.length >= 2, `${done.length} merges`);
  for (const merge of done) {
    assert.ok(merge.paths.length <= 1000);
    assert.equal(merge.message, "first mirror");
  }
  assert.ok(done.at(-1).paths.includes(`/${RECORD}`), "the record goes in the last batch");
  assert.ok(done.slice(0, -1).every((merge) => !merge.paths.includes(`/${RECORD}`)));
  assert.equal(readdirSync(join(remote, "main", "chapters")).length, 1002);
  assert.equal(branchStates().br_1, "abandoned", "the emptied branch is closed");
});

test("mirror refuses while InkOS holds the book's write lock, and goes ahead past a stale one", async () => {
  makeRemote();
  const project = makeProject();
  const lock = join(project.book, ".write.lock");
  for (const held of ["{}", JSON.stringify({ version: 1, pid: process.pid, token: "t", startedAt: Date.now(), heartbeatAt: Date.now() })]) {
    writeFileSync(lock, held);
    const result = await mirror(project, ["--merge"]);
    assert.equal(result.code, 1, held);
    assert.match(result.stderr, /\.write\.lock/);
    assert.deepEqual(calls(), []);
  }
  // InkOS's own rule (packages/core/src/state/manager.ts): stale when its process is gone or its heartbeat is over 3 minutes old.
  const gone = spawnSync(process.execPath, ["-e", ""]).pid;
  for (const stale of [{ version: 1, pid: gone, token: "t", startedAt: Date.now(), heartbeatAt: Date.now() }, { version: 1, pid: process.pid, token: "t", startedAt: 0, heartbeatAt: Date.now() - 10 * 60_000 }]) {
    makeRemote();
    writeFileSync(lock, JSON.stringify(stale));
    const result = await mirror(project, ["--merge"]);
    assert.equal(result.code, 0, result.stderr + result.stdout);
    assert.match(result.stdout, /stale/);
    assert.ok(existsSync(lock), "the lock is InkOS's to remove");
  }
});

test("without --merge nothing reaches main, and the printed merge command carries the message", async () => {
  makeRemote();
  const project = makeProject();
  const result = await mirror(project, ["--message", "ch 1 by InkOS"]);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(calls().map((call) => call.cmd), ["version", "branch", "sync", "sync", "branch"]);
  assert.equal(calls().at(-1).args[0], "diff", "the last call only reads what reached the branch");
  assert.deepEqual(readdirSync(join(remote, "main")), []);
  assert.ok(result.stdout.includes(`mirabase branch merge br_0 --message 'ch 1 by InkOS' --space ${SPACE}`), result.stdout);
  assert.ok(result.stdout.includes(`mirabase branch diff br_0 --space ${SPACE}`), result.stdout);
});

test("mirror rejects a change message that is not one line of 1 to 120 characters, and a book it cannot find", async () => {
  makeRemote();
  const project = makeProject();
  for (const message of ["two\nlines", "x".repeat(121), "  "]) {
    const result = await mirror(project, ["--message", message]);
    assert.equal(result.code, 2, message);
    assert.match(result.stderr, /message/);
  }
  const missing = await run(["mirror", "--project", project.root, "--book", "nope", "--space", SPACE, "--dry-run"]);
  assert.equal(missing.code, 2);
  assert.match(missing.stderr, /books\/nope.*works\/nope\/source/s);
  assert.deepEqual(calls(), []);
});

// --- the Phase 0 demo ----------------------------------------------------------------------------------------------

const DEMO = join(PLUGIN, "examples/inkos-with-mirabase/phase0-demo.sh");

// A stand-in `inkos`: `write next <book> --context-file <f> --json` records its arguments and the guidance it was given,
// then writes chapter 2 into the 1.8.0 book folder as InkOS would.
const FAKE_INKOS = `#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
const file = args[args.indexOf("--context-file") + 1];
appendFileSync(join(process.env.FAKE_REMOTE, "inkos.jsonl"), JSON.stringify({ args, cwd: process.cwd(), guidance: file ? readFileSync(file, "utf8") : null }) + "\\n");
if (args[0] === "write" && args[1] === "next") {
  writeFileSync(join(process.cwd(), "books", args[2], "chapters", "0002_北境.md"), "# 第二章 北境\\n");
  console.log(JSON.stringify([{ chapterNumber: 2, title: "北境", wordCount: 3000, observations: [] }]));
}
`;

function demoEnv(extra = {}) {
  const bin = mkdtempSync(join(tmpdir(), "inkos-bin-"));
  writeFileSync(join(bin, "inkos"), FAKE_INKOS);
  chmodSync(join(bin, "inkos"), 0o755);
  return { PATH: `${cliDir}:${bin}:${dirname(process.execPath)}:/usr/bin:/bin`, ...extra };
}

function runDemo(args, env) {
  return new Promise((resolve) => {
    execFile("bash", [DEMO, ...args], {
      env: { HOME: tmpdir(), MIRABASE_API_URL: api, MIRABASE_API_KEY: "mb_test_not_a_real_key", FAKE_REMOTE: remote, ...env },
      encoding: "utf8",
    }, (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }));
  });
}

const demoArgs = (project) => [project.root, BOOK, "ext:author:me", "ext:inkos-world:north", SPACE, "Chapter 2: Lin Zhao reaches the north.", "第二章：林照抵达北境。"];

test("the Phase 0 demo reads context, has InkOS write with it, and mirrors the book onto a branch without merging", async () => {
  makeRemote();
  const project = makeProject();
  requests.length = 0;
  const result = await runDemo(demoArgs(project), demoEnv());
  assert.equal(result.code, 0, result.stderr + result.stdout);
  assert.deepEqual(requests[0].body.space_ids, ["ext:author:me", "ext:inkos-world:north", SPACE]);
  const [write] = readFileSync(join(remote, "inkos.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(write.args.slice(0, 3), ["write", "next", BOOK]);
  assert.ok(write.args.includes("--json"));
  assert.equal(firstDirective(write.guidance), "第二章：林照抵达北境。");
  assert.ok(write.guidance.includes("oaths are sworn on iron"));
  assert.deepEqual(calls().map((call) => `${call.cmd} ${call.args[0]}`).filter((call) => !call.startsWith("sync")), ["version undefined", "branch create", "branch diff"], "nothing is merged without DEMO_MERGE=1");
  assert.deepEqual(readdirSync(join(remote, "main")), []);
  assert.match(result.stdout, /mirabase branch merge br_0/);
});

test("the Phase 0 demo merges with the change message when asked, and can mirror a sample book without InkOS or the context step", async () => {
  makeRemote();
  const root = mkdtempSync(join(tmpdir(), "inkos-project-"));
  requests.length = 0;
  const result = await runDemo([root, BOOK, "ext:author:me", "ext:inkos-world:north", SPACE, "Chapter 1 of a sample book."], demoEnv({ DEMO_SAMPLE: "1", DEMO_SKIP_WRITE: "1", DEMO_MERGE: "1", DEMO_MESSAGE: "sample by demo" }));
  assert.equal(result.code, 0, result.stderr + result.stdout);
  assert.ok(!existsSync(join(remote, "inkos.jsonl")), "InkOS is not run");
  assert.equal(requests.length, 0, "no context is built when nothing would read it");
  assert.ok(existsSync(join(root, "books", BOOK, "book.json")), "a sample book in the 1.8.0 layout");
  const merge = calls().find((call) => call.cmd === "branch" && call.args[0] === "merge");
  assert.equal(merge.args[merge.args.indexOf("--message") + 1], "sample by demo");
  assert.ok(readdirSync(join(remote, "main", "chapters")).length > 0);
});

test("the Phase 0 demo refuses a sample book that InkOS would be asked to write", async () => {
  makeRemote();
  const root = mkdtempSync(join(tmpdir(), "inkos-project-"));
  const result = await runDemo([root, BOOK, "ext:author:me", "ext:inkos-world:north", SPACE, "Chapter 1."], demoEnv({ DEMO_SAMPLE: "1" }));
  assert.equal(result.code, 2);
  assert.match(result.stderr, /DEMO_SKIP_WRITE=1/);
  assert.ok(!existsSync(join(root, "books")), "no sample book is made");
  assert.deepEqual(calls(), []);
});

// --- context -------------------------------------------------------------------------------------------------------

/** InkOS 1.8.0's planner takes the first line that is not blank and does not start with "#" or "-" as the chapter's
 * goal (packages/core/src/agents/planner.ts, extractFirstDirective). */
const firstDirective = (text) => text.split("\n").map((line) => line.trim()).find((line) => line.length > 0 && !line.startsWith("#") && !line.startsWith("-"));

test("context asks for the named Spaces within the budget and writes a file whose only plain line is the author's goal", async () => {
  makeRemote();
  const out = join(remote, "guidance.md");
  requests.length = 0;
  const goal = "第十三章：林照抵达北境盟约旧址。";
  const spaces = "ext:author:me,ext:inkos-world:north,ext:inkos:demo:bei-guo";
  const result = await run(["context", "--spaces", spaces, "--task", "Plan chapter 13 of 北国: Lin Zhao reaches the old Northern Pact site.", "--budget", "3000", "--goal", goal, "--out", out]);
  assert.equal(result.code, 0, result.stderr);
  const [request] = requests;
  assert.equal(request.path, "/v2/retrieval/context");
  assert.deepEqual(request.body.space_ids, spaces.split(","));
  assert.equal(request.body.budget_tokens, 3000);
  assert.equal(request.body.render, "compact");
  assert.match(request.body.task, /chapter 13/);
  const text = readFileSync(out, "utf8");
  assert.equal(firstDirective(text), goal);
  assert.equal(firstDirective(text.replace(goal, "")), undefined, "every other line is a heading or a list item");
  assert.ok(text.includes("oaths are sworn on iron"));
  assert.match(result.stdout, /pk_9/);
});

test("context without a goal leaves the chapter's goal to the book's own outline", async () => {
  makeRemote();
  const out = join(remote, "guidance.md");
  const result = await run(["context", "--spaces", "ext:author:me", "--task", "Plan the next chapter.", "--out", out]);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(firstDirective(readFileSync(out, "utf8")), undefined);
  assert.equal(requests.at(-1).body.budget_tokens, 2500);
});

test("context refuses a goal that InkOS 1.8 would skip: one starting with # or -", async () => {
  makeRemote();
  requests.length = 0;
  const out = join(remote, "guidance.md");
  for (const goal of ["# Chapter 13: Lin Zhao reaches the oath stone", "- Lin Zhao finds the oath stone broken", "  -Lin Zhao"]) {
    const result = await run(["context", "--spaces", "ext:author:me", "--task", "t", "--goal", goal, "--out", out]);
    assert.equal(result.code, 2, goal);
    assert.match(result.stderr, /--goal/);
    assert.match(result.stderr, /# or -/);
  }
  assert.equal(requests.length, 0);
  assert.ok(!existsSync(out));
});

test("context refuses plain http to a public host and a budget outside 500 to 16000", async () => {
  makeRemote();
  requests.length = 0;
  const out = join(remote, "guidance.md");
  const plain = await run(["context", "--spaces", "ext:author:me", "--task", "t", "--out", out], { MIRABASE_API_URL: "http://example.com" });
  assert.equal(plain.code, 1);
  assert.match(plain.stderr, /https/);
  const budget = await run(["context", "--spaces", "ext:author:me", "--task", "t", "--budget", "100", "--out", out]);
  assert.equal(budget.code, 2);
  assert.equal(requests.length, 0);
  assert.ok(!existsSync(out));
});

test("context says when the API cannot be reached, at once for a refused connection", async () => {
  makeRemote();
  const closed = createServer();
  await new Promise((resolve) => closed.listen(0, "127.0.0.1", resolve));
  const { port } = closed.address();
  await new Promise((resolve) => closed.close(resolve));
  const started = Date.now();
  const result = await run(["context", "--spaces", "ext:author:me", "--task", "t", "--out", join(remote, "guidance.md")], { MIRABASE_API_URL: `http://127.0.0.1:${port}` });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /could not reach the Mirabase API/);
  assert.match(result.stderr, /MIRABASE_API_URL/);
  assert.ok(Date.now() - started < 5000, "a refused connection is not retried");
});
