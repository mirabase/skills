// node --test test
//
// The inkos-with-mirabase skill and its script. The skill names only InkOS commands that exist both in InkOS 1.8.0 (the
// release on npm) and on its main line (2.0). The script's `mirror` never writes into the book folder, never overwrites
// a change someone else made in the Space, and merges with the change message; its `context` keeps InkOS's planner on
// the book's own outline. The `mirabase` CLI is a stand-in here (a script that keeps "main" and branches as folders),
// and the API is a local HTTP server.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
const ME = "prn_mirror";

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
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
const remote = process.env.FAKE_REMOTE;
const state = process.env.MIRABASE_STATE_DIR;
const [cmd, ...rest] = process.argv.slice(2);
appendFileSync(join(remote, "calls.jsonl"), JSON.stringify({ cmd, args: rest, state }) + "\\n");
const files = (dir, base = dir) => !existsSync(dir) ? [] : readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
  e.name === ".mirabase" ? [] : e.isDirectory() ? files(join(dir, e.name), base) : [relative(base, join(dir, e.name))]);
const same = (a, b) => existsSync(b) && readFileSync(a).equals(readFileSync(b));
const put = (from, to) => { mkdirSync(dirname(to), { recursive: true }); copyFileSync(from, to); };
const flag = (name) => rest[rest.indexOf(name) + 1];
if (cmd === "version") { console.log("mirabase stand-in"); process.exit(0); }
if (cmd === "sync") {
  const dir = rest[0];
  const meta = join(state, "meta.json");
  let branch;
  if (existsSync(meta)) branch = JSON.parse(readFileSync(meta, "utf8")).branch;
  else {
    branch = "br_" + readdirSync(join(remote, "branches")).length;
    for (const f of files(join(remote, "main"))) put(join(remote, "main", f), join(remote, "branches", branch, f));
    mkdirSync(join(remote, "branches", branch), { recursive: true });
    mkdirSync(state, { recursive: true });
    writeFileSync(meta, JSON.stringify({ branch }));
  }
  const b = join(remote, "branches", branch);
  let down = 0, up = 0;
  for (const f of files(b)) if (!existsSync(join(dir, f))) { put(join(b, f), join(dir, f)); down++; }
  mkdirSync(join(dir, ".mirabase/memory"), { recursive: true });
  writeFileSync(join(dir, ".mirabase/memory/MEMORY.md"), "read-only view");
  for (const f of files(dir)) if (!same(join(dir, f), join(b, f))) { put(join(dir, f), join(b, f)); up++; }
  console.log("  summary: " + up + " uploaded, 0 unchanged (skipped), 0 deleted, " + down + " downloaded");
  if (up === 0) console.log("  the branch " + branch + " has no new changes from " + dir);
  else {
    console.log("  the changes are on branch " + branch + "; the main line changes when you merge it:");
    console.log("    mirabase branch merge " + branch + " --message 'Sync x' --space " + flag("--space"));
  }
  process.exit(0);
}
if (cmd === "branch" && rest[0] === "merge") {
  if (process.env.FAKE_MERGE_REFUSED) {
    console.error('{"error":{"code":"proposal_required","message":"This change needs review."}}');
    console.error("mirabase: 403 proposal_required");
    process.exit(1);
  }
  const branch = rest[1];
  const b = join(remote, "branches", branch), main = join(remote, "main");
  const authors = JSON.parse(readFileSync(join(remote, "authors.json"), "utf8"));
  const merged = [];
  for (const f of files(b)) if (!same(join(b, f), join(main, f))) { put(join(b, f), join(main, f)); merged.push("/" + f); authors["/" + f] = "${ME}"; }
  writeFileSync(join(remote, "authors.json"), JSON.stringify(authors));
  console.log(JSON.stringify({ branch_id: branch, state: "merged", merged, skipped: [], merged_items: merged.map((path) => ({ path, op: "update" })), skipped_items: [] }, null, 2));
  process.exit(0);
}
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
    if (req.method === "GET" && url.pathname === "/v2/whoami") return send(200, { tenant_id: "t1", principal: { id: ME, kind: "agent" }, display_name: "InkOS mirror", effective_capabilities: ["knowledge:read", "knowledge:write"] });
    if (req.method === "GET" && url.pathname === `/v2/spaces/${SPACE}/files/versions`) {
      const author = JSON.parse(readFileSync(join(remote, "authors.json"), "utf8"))[url.searchParams.get("path")];
      return send(200, { data: [{ id: "ver_1", entry_id: "ent_1", status: "ready", created_at: "2026-12-18T00:00:00Z", written_by: null, ...(author ? { author_principal_id: author } : {}) }] });
    }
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
  writeFileSync(join(remote, "authors.json"), "{}");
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

const mirror = (project, extra = []) => run(["mirror", "--project", project.root, "--book", BOOK, "--space", SPACE, "--mirabase", join(cliDir, "mirabase"), ...extra]);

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

test("mirror finds the book in InkOS 2.0's layout", async () => {
  makeRemote();
  const project = makeProject("2.0");
  const result = await mirror(project, ["--dry-run"]);
  assert.equal(result.code, 0, result.stderr);
  assert.ok(result.stdout.includes("/story/current_focus.md"));
});

test("the first mirror syncs a fresh staging copy twice, merges once with the message, and leaves the book folder as it was", async () => {
  makeRemote();
  const project = makeProject();
  const before = tree(project.book);
  const result = await mirror(project, ["--merge", "--message", "ch 1 by InkOS"]);
  assert.equal(result.code, 0, result.stderr + result.stdout);
  assert.deepEqual(tree(project.book), before, "the book folder is unchanged");
  const made = calls();
  assert.deepEqual(made.map((call) => call.cmd), ["version", "sync", "sync", "branch"]);
  const [, first, second, merge] = made;
  assert.notEqual(first.args[0], project.book, "sync runs on a staging copy, never on the book folder");
  assert.equal(first.args[0], second.args[0]);
  assert.ok(first.state && first.state === second.state, "both syncs share one fresh CLI state folder");
  assert.ok(!existsSync(first.args[0]), "the staging copy is removed afterwards");
  assert.deepEqual(merge.args.slice(0, 2), ["merge", "br_0"]);
  assert.equal(merge.args[merge.args.indexOf("--message") + 1], "ch 1 by InkOS");
  assert.equal(merge.args[merge.args.indexOf("--space") + 1], SPACE);
  assert.equal(main("story/roles/主要角色/林照.md"), "# 林照\n左手完好。\n");
  assert.equal(main("chapters/0001_开端.md"), "# 第一章 开端\n雪落北国。\n");
  for (const left of ["story/memory.db", "story/snapshots", "story/runtime", "chapters/.versions"]) assert.ok(!existsSync(join(remote, "main", left)), left);
  assert.match(result.stdout, /merged/);
});

test("a change someone else made in the Space is held back, not overwritten, and InkOS's own file stays as it is", async () => {
  makeRemote();
  const project = makeProject();
  assert.equal((await mirror(project, ["--merge", "--message", "ch 1 by InkOS"])).code, 0);
  // A person changes a role file in the Space (no agent author); InkOS writes chapter 2 and moves its focus.
  writeFileSync(join(remote, "main", "story/roles/主要角色/林照.md"), "# 林照\n右手已残。\n");
  const authors = JSON.parse(readFileSync(join(remote, "authors.json"), "utf8"));
  delete authors["/story/roles/主要角色/林照.md"];
  writeFileSync(join(remote, "authors.json"), JSON.stringify(authors));
  writeFileSync(join(project.book, "story/current_focus.md"), "# 当前焦点\n林照抵达北境。\n");
  writeFileSync(join(project.book, "chapters/0002_北境.md"), "# 第二章 北境\n");
  const before = tree(project.book);
  requests.length = 0;

  const result = await mirror(project, ["--merge", "--message", "ch 2 by InkOS"]);
  assert.equal(result.code, 3, result.stderr + result.stdout);
  assert.match(result.stdout, /\/story\/roles\/主要角色\/林照\.md/);
  assert.equal(main("story/roles/主要角色/林照.md"), "# 林照\n右手已残。\n", "the person's change stays on main");
  assert.equal(main("story/current_focus.md"), "# 当前焦点\n林照抵达北境。\n");
  assert.equal(main("chapters/0002_北境.md"), "# 第二章 北境\n");
  assert.deepEqual(tree(project.book), before, "the book folder is unchanged");
  assert.ok(requests.some((request) => request.path === "/v2/whoami"));
  const asked = requests.filter((request) => request.path.endsWith("/files/versions")).map((request) => request.query.path).sort();
  assert.deepEqual(asked, ["/story/current_focus.md", "/story/roles/主要角色/林照.md"], "only files that differ are looked up");
  assert.ok(requests.every((request) => request.auth === "Bearer mb_test_not_a_real_key"));
});

test("without --merge nothing reaches main, and the printed merge command carries the message", async () => {
  makeRemote();
  const project = makeProject();
  const result = await mirror(project, ["--message", "ch 1 by InkOS"]);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(calls().map((call) => call.cmd), ["version", "sync", "sync"]);
  assert.deepEqual(readdirSync(join(remote, "main")), []);
  assert.ok(result.stdout.includes(`mirabase branch merge br_0 --message 'ch 1 by InkOS' --space ${SPACE}`), result.stdout);
  assert.ok(result.stdout.includes(`mirabase branch diff br_0 --space ${SPACE}`), result.stdout);
});

test("mirror refuses while InkOS holds the book's write lock", async () => {
  makeRemote();
  const project = makeProject();
  writeFileSync(join(project.book, ".write.lock"), "{}");
  const result = await mirror(project, ["--merge"]);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /\.write\.lock/);
  assert.deepEqual(calls(), []);
});

test("a merge refused for review says how to propose the change instead", async () => {
  makeRemote();
  const project = makeProject();
  const result = await run(["mirror", "--project", project.root, "--book", BOOK, "--space", SPACE, "--mirabase", join(cliDir, "mirabase"), "--merge"], { FAKE_MERGE_REFUSED: "1" });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /proposal_required/);
  assert.match(result.stderr, /mira\.branches\.change/);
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
  assert.deepEqual(calls().map((call) => call.cmd), ["version", "sync", "sync"], "nothing is merged without DEMO_MERGE=1");
  assert.deepEqual(readdirSync(join(remote, "main")), []);
  assert.match(result.stdout, /mirabase branch merge br_0/);
});

test("the Phase 0 demo merges with the change message when asked, and can mirror a sample book without InkOS", async () => {
  makeRemote();
  const root = mkdtempSync(join(tmpdir(), "inkos-project-"));
  const result = await runDemo([root, BOOK, "ext:author:me", "ext:inkos-world:north", SPACE, "Chapter 1 of a sample book."], demoEnv({ DEMO_SAMPLE: "1", DEMO_SKIP_WRITE: "1", DEMO_MERGE: "1", DEMO_MESSAGE: "sample by demo" }));
  assert.equal(result.code, 0, result.stderr + result.stdout);
  assert.ok(!existsSync(join(remote, "inkos.jsonl")), "InkOS is not run");
  assert.ok(existsSync(join(root, "books", BOOK, "book.json")), "a sample book in the 1.8.0 layout");
  const merge = calls().find((call) => call.cmd === "branch");
  assert.equal(merge.args[merge.args.indexOf("--message") + 1], "sample by demo");
  assert.ok(readdirSync(join(remote, "main", "chapters")).length > 0);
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
