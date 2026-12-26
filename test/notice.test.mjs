// What the person and the agent are told about saving is what happens, and what "off" leaves out stays out. The hooks run
// as Claude Code runs them, against the fake API. Nothing leaves 127.0.0.1.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";

import { createFakeMirabase, splitNotice } from "./team-fake-server.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HOOK = join(ROOT, "hooks", "mirabase.mjs");
const GATE = join(ROOT, "hooks", "gate.mjs");
const CLI = join(ROOT, "bin", "mirabase-team.mjs");
const AMY = "mb_test_notice_amy_must_not_leak";
const ZED = "mb_test_notice_zed_must_not_leak";
const VIC = "mb_test_notice_vic_must_not_leak";
const READ = "mb_test_notice_read_must_not_leak";
const BOB = "mb_test_notice_bob_must_not_leak";
const NIA = "mb_test_notice_nia_must_not_leak";

let work;
let fake;
let API;
let n = 0;

before(async () => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "mirabase-notice-test-")));
  const key = (id, name, spaces) => ({ principal_id: id, kind: "human", roles: ["member"], display_name: name, capabilities: ["knowledge:read", "knowledge:write"], allowed_space_ids: spaces });
  fake = createFakeMirabase({ keys: { [AMY]: key("prn_amy", "Amy", ["col_amy", "col_team"]), [ZED]: key("prn_zed", "Zed", ["col_zed"]), [VIC]: key("prn_vic", "Vic", ["col_team"]), [BOB]: key("prn_bob", "Bob", ["col_team", "col_other"]), [NIA]: key("prn_nia", "Nia", []), [READ]: { ...key("prn_amy", "Amy", ["col_amy", "col_team"]), capabilities: ["knowledge:read"] } } });
  API = await fake.listen();
});
beforeEach(() => {
  fake.server.failing = undefined;
  fake.server.answerWith = undefined;
  fake.server.pause = undefined;
  fake.spaces.clear();
  fake.ingested.length = 0;
  fake.describe("col_team", { name: "Design", external_id: "design", members: { prn_amy: { role: "editor" }, prn_bo: { role: "editor" }, prn_vic: { role: "viewer" } } });
  fake.describe("col_amy", { name: "Amy", external_id: "amy", default_of: "prn_amy", members: { prn_amy: { role: "owner" } } });
  fake.describe("col_other", { name: "Other", members: { prn_bob: { role: "editor" }, prn_bo: { role: "owner" } } });
  fake.describe("col_zed", { name: "Zed", default_of: "prn_zed", members: { prn_zed: { role: "owner" } } });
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
    child.stdout.on("data", (d) => (stdout += d));
    child.on("close", (code) => done({ code, ...splitNotice(stdout), ms: Date.now() - started }));
    child.stdin.end(input === undefined ? "" : JSON.stringify(input));
  });
}

/** A line's id says nothing of what is in it. */
const lineId = (...of) => createHash("sha256").update(of.join("-")).digest("hex").slice(0, 32);

/** A home with a repository in it; joined to `space` when one is given. */
async function person(key, space) {
  const home = join(work, `home${(n += 1)}`);
  const dir = join(home, "web");
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  const plain = { MIRABASE_API_KEY: key, MIRABASE_API_URL: API };
  const p = {
    home, dir,
    hook: (event, input = {}, env = {}) => run(dir, home, [["pre-tool", "post-tool"].includes(event) ? GATE : HOOK, event], { cwd: dir, ...input }, space === undefined ? { ...plain, ...env } : env),
    start: async (id, env) => p.hook("session-start", { session_id: id, source: "startup" }, env),
    file: (id) => join(home, `${id}.jsonl`),
    /** The transcript of a session, `turns` questions with their answers, said now; more turns are added to the same file. */
    said(id, ...turns) {
      const file = join(home, `${id}.jsonl`);
      for (const turn of turns) {
        for (const [type, content] of [["user", turn], ["assistant", [{ type: "text", text: `answer to ${turn}` }]]]) {
          appendFileSync(file, `${JSON.stringify({ type, uuid: lineId(id, turn, type), sessionId: id, timestamp: new Date().toISOString(), message: { role: type, content } })}\n`);
        }
      }
      return file;
    },
    end: (id, env, ...turns) => p.hook("session-end", { session_id: id, transcript_path: p.said(id, ...(turns.length === 0 ? ["hello"] : turns)) }, env),
    stop: (id, env, ...turns) => p.hook("stop", { session_id: id, transcript_path: p.said(id, ...turns) }, { MIRABASE_CAPTURE_EVERY: "1", ...env }),
  };
  if (space !== undefined) {
    const file = join(home, "me.env");
    writeFileSync(file, `MIRABASE_API_KEY=${key}\nMIRABASE_API_URL=${API}\nMIRABASE_SPACE=${space}\n`);
    chmodSync(file, 0o600);
    assert.equal((await run(dir, home, [CLI, "join", "--no-codex", "--hooks", "plugin", "--key-file", file])).code, 0);
  }
  return p;
}
const shownAt = (answer) => (answer.stdout === "" ? "" : JSON.parse(answer.stdout).systemMessage);
const handoffs = (space) => [...fake.spaces.get(space).files.keys()].filter((path) => path.startsWith("/handoffs/")).map((path) => fake.read(space, path).text);
const edit = (p, rel, session) => ({ session_id: session, tool_name: "Write", tool_input: { file_path: join(p.dir, rel), content: "x\n" } });

const OFF = { MIRABASE_CAPTURE: "off" };
const EVERY = { MIRABASE_CAPTURE_EVERY: "1" };
const savedText = () => fake.ingested.map((i) => i.text).join("\n");
const shared = (yes) => (yes ? fake.describe("col_amy", { members: { prn_amy: { role: "owner" }, prn_bo: { role: "viewer" } } }) : fake.spaces.get("col_amy").members.delete("prn_bo"));

/** A session that goes on: Claude Code gives the hook the transcript that is there. */
const resume = (p, id, env) => p.hook("session-start", { session_id: id, source: "resume", transcript_path: p.file(id) }, env);

/**
 * A fork as Claude Code 2.1.317 makes one with `--fork-session`, from the first `lines` of the original: ids and times stay, the
 * session id is the fork's, and nothing names the original. The file is not there before the first turn is over, and
 * the first stop finds no message in it yet.
 */
async function fork(p, from, to, { lines = Infinity, env = {}, atStart = env, first = "open first" } = {}) {
  const input = { session_id: to, transcript_path: p.file(to) };
  await p.hook("session-start", { ...input, source: "fork" }, atStart);
  await p.hook("user-prompt", { ...input, prompt: first }, env);
  const copied = readFileSync(p.file(from), "utf8").split("\n").filter(Boolean).slice(0, lines);
  const turn = readFileSync(p.said(`${to}-turn`, first), "utf8").split("\n").filter(Boolean);
  await p.hook("stop", input, { ...EVERY, ...env });
  writeFileSync(p.file(to), [...copied, ...turn].map((line) => `${JSON.stringify({ ...JSON.parse(line), sessionId: to })}\n`).join(""));
}

test("a second account on the same server gets its own notice", async () => {
  const amy = await person(AMY);
  assert.match((await amy.start("a1")).shown, /your Space "Amy"/u);
  const other = { MIRABASE_API_KEY: ZED };
  assert.match((await amy.start("a2", other)).shown, /your Space "Zed"/u);
  assert.equal((await amy.start("a3", other)).shown, undefined);
  assert.equal((await amy.start("a4")).shown, undefined);
});

test("every Space that got a conversation nobody was told about is named", async () => {
  const amy = await person(AMY);
  const headless = { CLAUDE_CODE_SESSION_ATTENDED: "0" };
  await amy.end("p1", { ...headless, MIRABASE_SPACE: "col_team", MIRABASE_CAPTURE: "on" });
  await amy.end("p2", headless);
  assert.deepEqual(fake.ingested.map((i) => i.space), ["col_team", "col_amy"]);
  const { shown } = await amy.start("p3");
  assert.match(shown, /your Space "Amy"/u);
  assert.match(shown, /the Space "Design"/u);
  assert.equal(shown.match(/MIRABASE_CAPTURE=off/gu).length, 1);
  assert.equal((await amy.start("p4")).shown, undefined);
});

test("with saving off, a folder joined to your own Space keeps nothing that was said", async () => {
  for (const value of ["off", "ture"]) {
    const amy = await person(AMY, "col_amy");
    const env = { MIRABASE_CAPTURE: value };
    const id = `off-${value}-0000`;
    await amy.start(id, env);
    await amy.hook("user-prompt", { session_id: id, prompt: "SECRET question" }, env);
    writeFileSync(join(amy.dir, "a.js"), "x\n");
    await amy.hook("post-tool", edit(amy, "a.js", id), env);
    for (const event of ["stop", "session-end"]) await amy.hook(event, { session_id: id, last_assistant_message: "SECRET reply. Next step: SECRET step" }, env);
    const notes = handoffs("col_amy");
    assert.ok(notes.some((text) => text.includes("a.js")), value);
    assert.doesNotMatch(notes.join("\n"), /SECRET/u, value);
    const kept = spawnSync("grep", ["-rl", "SECRET", join(amy.home, "data"), join(amy.home, ".mirabase"), join(amy.home, ".config")], { encoding: "utf8" }).stdout;
    assert.equal(kept, "", value);
  }
});

test("nothing is said to be saved where the server refuses it, and the person is told why", async () => {
  const on = { MIRABASE_CAPTURE: "on" };
  const vic = await person(VIC);
  const viewer = { ...on, MIRABASE_SPACE: "col_team" };
  const sent = () => fake.log.filter((r) => r.path.endsWith("/ingest")).length;
  const before = sent();
  const start = await vic.start("v1", viewer);
  assert.match(start.shown, /^Mirabase is not saving this conversation: .*"Design"/u);
  assert.match(start.stdout, /this conversation is not saved: /u);
  assert.doesNotMatch(start.stdout, /saves it there anyway/u);
  await vic.end("v1", viewer);
  assert.equal(sent(), before);
  assert.equal((await vic.start("v2", viewer)).shown, undefined);

  const missing = { ...on, MIRABASE_SPACE: "ext:no-such-space" };
  const gone = await vic.start("m1", missing);
  assert.match(gone.shown, /^Mirabase is not saving this conversation: .*ext:no-such-space/u);
  assert.match(gone.stdout, /this conversation is not saved: /u);

  // Told that it is saved, then no longer, then again: each change is said.
  fake.describe("col_team", { members: { prn_amy: { role: "editor" }, prn_vic: { role: "editor" } } });
  assert.match((await vic.start("v3", viewer)).shown, /is saving this conversation to the Space "Design"/u);
  fake.describe("col_team", { members: { prn_amy: { role: "editor" }, prn_vic: { role: "viewer" } } });
  assert.match((await vic.start("v4", viewer)).shown, /is not saving/u);
});

test("a Space given by its name or bare external id gets the conversation that the notice announces", async () => {
  for (const ref of ["Design", "design"]) {
    fake.ingested.length = 0;
    const amy = await person(AMY);
    const env = { MIRABASE_CAPTURE: "on", MIRABASE_SPACE: ref };
    const start = await amy.start("n1", env);
    assert.match(start.shown, /is saving this conversation to the Space "Design"/u);
    assert.match(start.stdout, /MIRABASE_SPACE=col_team/u);
    await amy.end("n1", env);
    assert.deepEqual(fake.ingested.map((i) => i.space), ["col_team"]);
  }
});

test("a save that is refused later is told at the next stop, or at the next start", async () => {
  const env = { MIRABASE_CAPTURE: "on", MIRABASE_SPACE: "col_team" };
  for (const next of ["stop", "start"]) {
    const amy = await person(AMY);
    fake.server.failing = undefined;
    await amy.start("r1", env);
    fake.server.failing = (method, path) => (path.endsWith("/ingest") ? 403 : undefined);
    await (next === "stop" ? amy.stop("r1", env, "one") : amy.end("r1", env, "one"));
    const said = next === "stop" ? shownAt(await amy.stop("r1", env, "two")) : (await amy.start("r2", env)).shown;
    assert.match(said, /^Mirabase could not save (this|an earlier) conversation to the Space "Design" .*HTTP 403/u);
    assert.doesNotMatch(said, /is saving|has saved/u);
    assert.ok(!((await amy.start("r3", env)).shown ?? "").includes("could not save"));
  }
});

test("when the members could not be counted, the agent is told what happens then", async () => {
  const amy = await person(AMY);
  fake.server.failing = (method, path) => (path.endsWith("/members") ? 503 : undefined);
  const { stdout } = await amy.start("c1");
  assert.doesNotMatch(stdout, /this conversation is not saved: could not check/u);
  assert.match(stdout, /this conversation is saved only if a later check/u);
  fake.server.failing = undefined;
  await amy.end("c1");
  assert.equal(fake.ingested.length, 1);
  assert.match((await amy.start("c2")).shown, /your Space "Amy"/u);
});

test("somebody who joins during the session is told about at the next stop", async () => {
  const amy = await person(AMY);
  for (const env of [{ MIRABASE_CAPTURE: "on" }, { MIRABASE_CAPTURE: "on", MIRABASE_SPACE: "col_amy" }]) {
    const id = env.MIRABASE_SPACE ?? "default";
    fake.spaces.get("col_amy").members.delete("prn_bo");
    for (const name of ["data", ".mirabase"]) rmSync(join(amy.home, name), { recursive: true, force: true });
    assert.match((await amy.start(id, env)).shown, /You are the only member/u);
    fake.describe("col_amy", { members: { prn_amy: { role: "owner" }, prn_bo: { role: "viewer" } } });
    await amy.stop(id, env, "one");
    assert.match(shownAt(await amy.stop(id, env)), /"Amy".* Its 2 members can read it/u);
  }
});

test("a server that fails slowly is not asked again at every edit, stop and prompt", async () => {
  const amy = await person(AMY, "col_team");
  await amy.start("slow-0000");
  await amy.hook("post-tool", edit(amy, "a.js", "slow-0000"));
  const asked = () => fake.log.filter((r) => r.status === 503).length;
  fake.server.failing = () => 503;
  // An error that comes at once costs nothing: the next edit is checked.
  await amy.hook("pre-tool", edit(amy, "z.js", "slow-0000"));
  fake.server.pause = 1_100;
  await amy.hook("pre-tool", edit(amy, "a.js", "slow-0000"));
  const once = asked();
  assert.ok(once > 1);
  for (const rel of ["b.js", "c.js"]) await amy.hook("pre-tool", edit(amy, rel, "slow-0000"));
  assert.equal(asked(), once);
  fake.server.pause = undefined;

  // A stop that gets a server error starts the pause; the next prompt and stop do not ask.
  fake.server.failing = undefined;
  const bo = await person(AMY, "col_team");
  await bo.start("slow-0001");
  await bo.hook("post-tool", edit(bo, "a.js", "slow-0001"));
  fake.server.failing = () => 503;
  await bo.hook("stop", { session_id: "slow-0001", last_assistant_message: "done" });
  const after = asked();
  assert.ok(after > once);
  await bo.hook("user-prompt", { session_id: "slow-0001", prompt: "go on" });
  await bo.hook("stop", { session_id: "slow-0001", last_assistant_message: "done" });
  assert.equal(asked(), after);
});

test("a server that only refuses the list of changes still gets the handoff at a stop", async () => {
  for (const status of [403, 404, 429]) {
    fake.server.failing = (method, path) => (path.endsWith("/changes") ? status : undefined);
    const amy = await person(AMY, "col_team");
    const id = `feed${status}-0000`;
    await amy.start(id);
    await amy.hook("post-tool", edit(amy, `f${status}.js`, id));
    await amy.hook("stop", { session_id: id, last_assistant_message: "done" });
    assert.ok(handoffs("col_team").some((text) => text.includes(`f${status}.js`)), String(status));
    // The refused list stays unasked: the handoff that worked says nothing about it.
    const feed = () => fake.log.filter((r) => r.path.endsWith("/changes")).length;
    const before = feed();
    await amy.hook("user-prompt", { session_id: id, prompt: "go on" });
    assert.equal(feed(), before);
  }
});

test("what was said while saving was off is not saved when the session goes on without it", async () => {
  const amy = await person(AMY);
  const off = { MIRABASE_CAPTURE: "off" };
  await amy.start("u1", off);
  await amy.stop("u1", off, "SECRET one");
  await amy.end("u1", off, "SECRET two");
  assert.equal(fake.ingested.length, 0);
  await amy.start("u1");
  await amy.end("u1", {}, "three");
  assert.equal(fake.ingested.length, 1);
  assert.match(fake.ingested[0].text, /three/u);
  assert.doesNotMatch(fake.ingested[0].text, /SECRET|part 2/u);
});

test("what was said while saving was off does not get into the handoff of a session that goes on without it", async () => {
  const off = { MIRABASE_CAPTURE: "off" };
  for (const next of ["quits", "goes on", "is forked"]) {
    const amy = await person(AMY, "col_amy");
    const id = `plan-${n}-0000`;
    await amy.start(id, off);
    writeFileSync(join(amy.dir, "a.js"), "x\n");
    await amy.hook("post-tool", edit(amy, "a.js", id), off);
    const file = amy.said(id, "SECRET question");
    appendFileSync(file, `${JSON.stringify({ type: "assistant", uuid: `${id}-plan`, sessionId: id, message: { role: "assistant", content: [{ type: "tool_use", name: "TodoWrite", input: { todos: [{ content: "SECRET step", status: "pending" }] } }] } })}\n`);
    for (const event of ["stop", "session-end"]) await amy.hook(event, { session_id: id, transcript_path: file, last_assistant_message: "SECRET reply" }, off);
    // A fork has an id of its own and repeats the earlier rows with their ids and times.
    const after = next === "is forked" ? `fork-${n}-0000` : id;
    const copy = join(amy.home, `${after}.jsonl`);
    writeFileSync(copy, readFileSync(file, "utf8").replaceAll(`"sessionId":"${id}"`, `"sessionId":"${after}"`));
    await amy.start(after);
    await amy.hook("post-tool", edit(amy, "a.js", after));
    if (next !== "quits") amy.said(after, "open question");
    await amy.hook("session-end", { session_id: after, transcript_path: copy });
    const notes = handoffs("col_amy").join("\n");
    assert.match(notes, /a\.js/u, next);
    assert.doesNotMatch(notes, /SECRET/u, next);
    assert.equal(notes.includes("answer to open question"), next !== "quits", next);
    fake.spaces.get("col_amy").files.clear();
  }
});

test("the summary of a compacted session does not save what was said while saving was off", async () => {
  const amy = await person(AMY);
  const off = { MIRABASE_CAPTURE: "off" };
  await amy.start("z1", off);
  await amy.stop("z1", off, "SECRET one");
  await amy.end("z1", off);
  const file = amy.said("z1");
  await amy.hook("session-start", { session_id: "z1", source: "resume", transcript_path: file });
  await amy.stop("z1", {}, "two");
  await amy.hook("pre-compact", { session_id: "z1", transcript_path: file });
  appendFileSync(file, `${JSON.stringify({ type: "user", uuid: "z1-summary", isCompactSummary: true, isVisibleInTranscriptOnly: true, message: { role: "user", content: "This session is being continued. Summary: the user asked SECRET one" } })}\n`);
  await amy.hook("session-start", { session_id: "z1", source: "compact", transcript_path: file });
  await amy.stop("z1", {}, "three");
  const saved = fake.ingested.map((i) => i.text).join("\n");
  assert.ok(saved.includes("two") && saved.includes("three"), saved);
  assert.doesNotMatch(saved, /SECRET/u);
});

test("a session killed during a turn with saving off: that turn is not saved or handed off when it goes on", async () => {
  for (const [space, next, earlier] of [[undefined, "same", 0], ["col_amy", "same", 1], [undefined, "fork", 0], ["col_amy", "fork", 1]]) {
    fake.ingested.length = 0;
    const amy = await person(AMY, space);
    const id = `kill-${n}-0000`;
    const what = `${space} ${next} ${earlier}`;
    await amy.start(id, OFF);
    for (let i = 0; i < earlier; i += 1) await amy.stop(id, OFF, `SECRET ${i}`);
    await amy.hook("user-prompt", { session_id: id, transcript_path: amy.file(id), prompt: "SECRET q" }, OFF);
    amy.said(id, "SECRET q");
    // No stop and no session end.
    const after = next === "fork" ? `fork-${n}-0000` : id;
    if (next === "fork") await fork(amy, id, after);
    else await resume(amy, id);
    writeFileSync(join(amy.dir, "a.js"), "x\n");
    await amy.hook("post-tool", edit(amy, "a.js", after));
    await amy.stop(after, {}, "open");
    await amy.end(after, {}, "last");
    const saved = savedText();
    assert.ok(saved.includes("answer to open") && saved.includes("answer to last"), `${what}: ${saved}`);
    assert.equal(saved.includes("answer to open first"), next === "fork", what);
    assert.doesNotMatch(`${saved}\n${space === undefined ? "" : handoffs(space).join("\n")}`, /SECRET/u, what);
  }
});

test("a join or a leave between: what was said while off stays unsaved, and nothing is saved twice", async () => {
  const off = { MIRABASE_CAPTURE: "off" };
  const key = { MIRABASE_API_KEY: AMY, MIRABASE_API_URL: API };
  for (const joinedFirst of [false, true]) {
    fake.ingested.length = 0;
    const amy = await person(AMY);
    const file = join(amy.home, "me.env");
    writeFileSync(file, `MIRABASE_API_KEY=${AMY}\nMIRABASE_API_URL=${API}\n`, { mode: 0o600 });
    const change = async (join) => assert.equal((await run(amy.dir, amy.home, [CLI, ...(join ? ["join", "--no-codex", "--space", "col_amy", "--key-file", file] : ["leave"])])).code, 0);
    // The hooks in the project's settings get no folder from Claude Code, and those of the plugin do.
    const hook = (joined, event, id, env) => run(amy.dir, amy.home, [HOOK, event, ...(joined ? ["--via", "settings"] : [])], { cwd: amy.dir, session_id: id, transcript_path: join(amy.home, `${id}.jsonl`) }, { ...key, ...(joined ? { CLAUDE_PLUGIN_DATA: "" } : {}), ...env });
    if (joinedFirst) await change(true);
    await hook(joinedFirst, "session-start", "s1", off);
    amy.said("s1", "SECRET one");
    await hook(joinedFirst, "stop", "s1", off);
    await hook(joinedFirst, "session-end", "s1", off);
    amy.said("s2", "usual");
    await hook(joinedFirst, "session-end", "s2");
    await change(!joinedFirst);
    for (const id of ["s1", "s2"]) {
      await hook(!joinedFirst, "session-start", id);
      amy.said(id, `later ${id}`);
      await hook(!joinedFirst, "session-end", id);
    }
    const saved = fake.ingested.map((i) => i.text).join("\n");
    assert.ok(saved.includes("later s1") && saved.includes("later s2"), saved);
    assert.doesNotMatch(saved, /SECRET/u);
    assert.equal(saved.match(/answer to usual/gu).length, 1);
  }
});

test("records that an earlier version kept in the plugin's own folder are found", async () => {
  const amy = await person(AMY);
  const file = amy.said("o1", "one");
  mkdirSync(join(amy.home, "data", "sessions"), { recursive: true });
  writeFileSync(join(amy.home, "data", "sessions", "o1.json"), JSON.stringify({ last_id: lineId("o1", "one", "assistant"), saved_at: "2026-12-20T10:00:00.000Z" }));
  await amy.hook("session-start", { session_id: "o1", source: "resume", transcript_path: file });
  await amy.end("o1", {}, "two");
  assert.equal(fake.ingested.length, 1);
  assert.doesNotMatch(fake.ingested[0].text, /answer to one/u);
});

test("what was said while the screen said it is not saved stays unsaved when the key may write later", async () => {
  const vic = await person(VIC);
  const env = { MIRABASE_CAPTURE: "on", MIRABASE_SPACE: "col_team" };
  assert.match((await vic.start("k1", env)).shown, /is not saving this conversation/u);
  await vic.stop("k1", env, "SECRET one");
  fake.describe("col_team", { members: { prn_amy: { role: "editor" }, prn_vic: { role: "editor" } } });
  assert.match((await vic.hook("session-start", { session_id: "k1", source: "compact", transcript_path: vic.said("k1") }, env)).shown, /is saving this conversation/u);
  await vic.stop("k1", env, "two");
  assert.equal(fake.ingested.length, 1);
  assert.match(fake.ingested[0].text, /two/u);
  assert.doesNotMatch(fake.ingested[0].text, /SECRET/u);
});

test("what was said while the person or the agent was told that nothing is saved is never saved later", async () => {
  const team = { MIRABASE_SPACE: "col_team" };
  const cases = {
    off: { key: AMY, then: OFF, told: /saving conversations is turned off/u },
    "an unknown word": { key: AMY, then: { MIRABASE_CAPTURE: "ture" }, told: /is not saved/u },
    "a read-only key": { key: AMY, then: { MIRABASE_API_KEY: READ }, told: /nothing is saved, this conversation included/u },
    "a refused key": { key: AMY, then: { MIRABASE_API_KEY: "mb_live_unknown" }, told: /this conversation is not being saved/u },
    "no key": { key: AMY, then: { MIRABASE_API_KEY: "" }, told: /this conversation is not saved/u },
    "a management key": { key: AMY, then: { MIRABASE_API_KEY: "mb_manage_x" }, told: /automatic memory is off/u },
    "an unusable address": { key: AMY, then: { MIRABASE_API_URL: "ftp://127.0.0.1" }, told: /this conversation is not being saved/u },
    "not a Mirabase address": { key: AMY, then: {}, change: () => (fake.server.failing = (method, path) => (path === "/v2/whoami" ? 404 : undefined)), undo: () => (fake.server.failing = undefined), told: /this conversation is not being saved/u },
    "a viewer": { key: VIC, then: team, now: { ...team, MIRABASE_CAPTURE: "on" }, undo: () => fake.describe("col_team", { members: { prn_amy: { role: "editor" }, prn_vic: { role: "editor" } } }), told: /this conversation is not saved: the key can only read "Design"/u },
    "no such Space": { key: AMY, then: { MIRABASE_CAPTURE: "on", MIRABASE_SPACE: "ext:none" }, told: /this conversation is not saved: the key cannot access/u },
    "no Space chosen": { key: BOB, then: {}, now: { ...team, MIRABASE_CAPTURE: "on" }, told: /no Space is chosen/u },
    "others can read it, then alone": { key: AMY, then: {}, change: () => shared(true), undo: () => shared(false), told: /"Amy" is shared by 2 members/u },
    "others can read it, then on": { key: AMY, then: {}, now: { MIRABASE_CAPTURE: "on" }, change: () => shared(true), told: /"Amy" is shared by 2 members/u },
  };
  for (const [what, { key, then, now = {}, change = () => {}, undo = () => {}, told }] of Object.entries(cases)) {
    for (const next of ["resume", "killed", "fork"]) {
      shared(false);
      fake.describe("col_team", { members: { prn_amy: { role: "editor" }, prn_vic: { role: "viewer" } } });
      fake.ingested.length = 0;
      const p = await person(key);
      const id = `told-${n}`;
      change();
      const { stdout } = await p.start(id, then);
      assert.match(stdout, told, what);
      assert.doesNotMatch(stdout, /anyway/u, what);
      await p.stop(id, then, "SECRET one");
      if (next === "killed") p.said(id, "SECRET two");
      else await p.end(id, then, "SECRET two");
      assert.equal(fake.ingested.length, 0, what);
      undo();
      const after = next === "fork" ? `${id}-fork` : id;
      if (next === "fork") await fork(p, id, after, { env: now });
      else await resume(p, id, now);
      await p.end(after, now, "open last");
      const saved = savedText();
      assert.ok(saved.includes("answer to open last"), `${what}, ${next}: ${saved}`);
      assert.equal(saved.includes("answer to open first"), next === "fork", `${what}, ${next}`);
      assert.doesNotMatch(saved, /SECRET/u, `${what}, ${next}`);
      fake.server.failing = undefined;
    }
  }
});

test("a copy that stops before the end of what was not saved does not save its part either", async () => {
  for (const lines of [2, 3]) {
    fake.ingested.length = 0;
    const amy = await person(AMY);
    const id = `early-${lines}`;
    await amy.start(id, OFF);
    await amy.stop(id, OFF, "SECRET one");
    await amy.end(id, OFF, "SECRET two");
    // One turn with saving on, then back to before the second secret, and a fork there; then a fork of that fork.
    await resume(amy, id);
    await amy.end(id, {}, "open one");
    fake.ingested.length = 0;
    await fork(amy, id, `${id}-b`, { lines });
    await amy.end(`${id}-b`, {}, "open two");
    await fork(amy, `${id}-b`, `${id}-c`, { first: "open third" });
    await amy.end(`${id}-c`, {}, "open four");
    const saved = savedText();
    for (const said of ["open first", "open two", "open third", "open four"]) assert.equal(saved.split(`answer to ${said}`).length, 2, `${said}: ${saved}`);
    assert.doesNotMatch(saved, /SECRET/u);
  }
});

test("what was said while saving was on is still saved after a time without saving", async () => {
  for (const how of ["server down", "killed"]) {
    for (const next of ["resume", "fork"]) {
      fake.ingested.length = 0;
      const amy = await person(AMY);
      const id = `keep-${n}`;
      await amy.start(id);
      if (how === "killed") amy.said(id, "KEEP one");
      else {
        fake.server.failing = () => 503;
        await amy.end(id, {}, "KEEP one");
        fake.server.failing = undefined;
      }
      // Off in the same session, or in a fork of it.
      const off = next === "fork" ? `${id}-off` : id;
      if (next === "fork") await fork(amy, id, off, { env: OFF, first: "SECRET one" });
      else {
        await resume(amy, id, OFF);
        await amy.stop(id, OFF, "SECRET one");
      }
      await amy.end(off, OFF, "SECRET two");
      await resume(amy, off);
      await amy.end(off, {}, "two");
      const saved = savedText();
      assert.ok(saved.includes("answer to KEEP one") && saved.includes("answer to two"), `${how}, ${next}: ${saved}`);
      assert.doesNotMatch(saved, /SECRET/u, `${how}, ${next}`);
    }
  }
});

test("a save that the server refuses: what comes after the person is told stays unsaved, what came before does not", async () => {
  const env = { MIRABASE_CAPTURE: "on", MIRABASE_SPACE: "col_team" };
  const amy = await person(AMY);
  await amy.start("late", env);
  fake.server.failing = (method, path) => (path.endsWith("/ingest") ? 403 : undefined);
  await amy.stop("late", env, "KEEP one");
  assert.match(shownAt(await amy.stop("late", env, "KEEP two")), /could not save this conversation/u);
  await amy.stop("late", env, "SECRET three");
  fake.server.failing = undefined;
  await resume(amy, "late", env);
  await amy.end("late", env, "four");
  assert.ok(["KEEP one", "KEEP two", "four"].every((said) => savedText().includes(`answer to ${said}`)), savedText());
  assert.doesNotMatch(savedText(), /SECRET/u);
});

test("a key that expires during a session: the person is told that the conversation is not saved any more", async () => {
  for (const space of [undefined, "col_amy"]) {
    fake.ingested.length = 0;
    const amy = await person(AMY, space);
    const id = `expired-${space ?? "plain"}`;
    await amy.start(id);
    await amy.stop(id, {}, "KEEP one");
    fake.server.answerWith = 401;
    await amy.stop(id, {}, "KEEP two");
    const said = shownAt(await amy.stop(id, {}, "KEEP three"));
    assert.match(said, /^Mirabase could not save this conversation to .*: the server refused it \(HTTP 401\)\.$/u, id);
    // Nothing more is sent with that key, and it is said once.
    const asked = fake.log.length;
    assert.equal(shownAt(await amy.stop(id, {}, "SECRET four")), "", id);
    assert.equal(fake.log.length, asked, id);
    // The next session has a key that works.
    fake.server.answerWith = undefined;
    await resume(amy, id);
    await amy.end(id, {}, "five");
    assert.ok(["KEEP one", "KEEP two", "KEEP three", "five"].every((text) => savedText().includes(`answer to ${text}`)), savedText());
    assert.doesNotMatch(savedText(), /SECRET/u, id);
  }
});

test("a key that reaches no Space: nobody is told that the conversation is saved, or could be", async () => {
  const nia = await person(NIA);
  const on = await nia.start("none1", { MIRABASE_CAPTURE: "on" });
  assert.match(on.shown, /^Mirabase is not saving this conversation: the key cannot access any Space on 127\.0\.0\.1:\d+\.$/u);
  for (const { stdout } of [on, await nia.start("none2")]) {
    assert.match(stdout, /this conversation is not saved: the key cannot access any Space\./u);
    assert.doesNotMatch(stdout, /MIRABASE_CAPTURE=on|is saved to/u);
  }
});

test("a Space the key cannot access is named at session start, also when the conversation is saved elsewhere", async () => {
  const amy = await person(AMY);
  const typo = await amy.start("typo1", { MIRABASE_SPACE: "ext:desing" });
  assert.match(typo.stdout, /this conversation is saved to "Amy"/u);
  assert.match(typo.stdout, /MIRABASE_SPACE is set to Space ext:desing, which the key cannot access\. Nothing was read from it\./u);
  assert.doesNotMatch((await amy.start("typo2", { MIRABASE_SPACE: "ext:design" })).stdout, /cannot access/u);

  // Somebody took Amy out of the Space her folder joined.
  const joined = await person(AMY, "col_team");
  assert.doesNotMatch((await joined.start("left1")).stdout, /cannot access/u);
  fake.keys[AMY].allowed_space_ids = ["col_amy"];
  try {
    assert.match((await joined.start("left2")).stdout, /this folder joined Space "Design", which the key cannot access\. Nothing was read from it\./u);
  } finally {
    fake.keys[AMY].allowed_space_ids = ["col_amy", "col_team"];
  }
});

/** Adds a row to a session's transcript, said now. */
const add = (p, id, uuid, row) => appendFileSync(p.file(id), `${JSON.stringify({ uuid, sessionId: id, timestamp: new Date().toISOString(), ...row })}\n`);

test("a message typed while Claude is working is saved, and when nothing is being saved it never is", async () => {
  const amy = await person(AMY);
  const queued = (id, text) => add(amy, id, lineId(id, text, "queued"), { type: "attachment", attachment: { type: "queued_command", prompt: text, commandMode: "prompt", origin: { kind: "human" }, humanTurn: true } });
  for (const next of ["resume", "fork"]) {
    fake.ingested.length = 0;
    const id = `queue-${next}`;
    await amy.start(id, OFF);
    await amy.stop(id, OFF, "SECRET one");
    queued(id, "SECRET queued");
    await amy.end(id, OFF);
    const after = next === "fork" ? `${id}-b` : id;
    if (next === "fork") await fork(amy, id, after);
    else await resume(amy, id);
    amy.said(after, "open");
    queued(after, "open queued");
    await amy.end(after);
    assert.match(savedText(), /"open queued"/u);
    assert.doesNotMatch(savedText(), /SECRET/u);
  }
});

/** How often each of these was saved. */
const times = (...said) => said.map((text) => savedText().split(`answer to ${text}`).length - 1);

test("saving turned off in the settings during a session: what is not saved by then never is, and what was saved is not sent twice", async () => {
  // The first hook to see it: at a prompt and at a stop, the last lines are not in the transcript yet.
  for (const first of ["user-prompt", "stop", "pre-compact", "session-end"]) for (const next of ["resume", "fork"]) for (const saved of [["one"], []]) {
    fake.ingested.length = 0;
    const amy = await person(AMY);
    const input = { session_id: "mid", transcript_path: amy.file("mid"), prompt: "SECRET three" };
    await amy.start("mid");
    if (saved.length > 0) await amy.stop("mid", {}, ...saved);
    await amy.hook("stop", { ...input, transcript_path: amy.said("mid", "SECRET two") });
    const late = readFileSync(amy.said("late", "SECRET three"), "utf8");
    await amy.hook(first, input, OFF);
    appendFileSync(amy.file("mid"), late);
    await amy.end("mid", OFF, "SECRET four");
    const after = next === "fork" ? "mid-b" : "mid";
    if (next === "fork") await fork(amy, "mid", after, { first: "five" });
    else await resume(amy, after);
    await amy.end(after, {}, "six");
    assert.deepEqual(times("one", "five", "six"), [saved.length, next === "fork" ? 1 : 0, 1], `${first}, ${next}: ${savedText()}`);
    assert.doesNotMatch(savedText(), /SECRET/u, `${first}, ${next}`);
  }
});

test("saving turned off in the settings in a fork: what it repeats and was not saved by then never is, in the original too", async () => {
  const amy = await person(AMY);
  await amy.start("base");
  await amy.stop("base", {}, "one");
  amy.said("base", "SECRET two");
  // The transcript of a fork is not there before its first turn is over.
  await fork(amy, "base", "base-b", { atStart: {}, env: OFF, first: "SECRET three" });
  await amy.end("base-b", OFF, "SECRET four");
  for (const id of ["base-b", "base"]) {
    await resume(amy, id);
    await amy.end(id, {}, `end of ${id}`);
  }
  assert.deepEqual(times("one", "end of base-b", "end of base\""), [1, 1, 1], savedText());
  assert.doesNotMatch(savedText(), /SECRET/u);
});

test("saving turned off in the settings a second time leaves out what was said since it was on", async () => {
  const amy = await person(AMY);
  await amy.start("twice", OFF);
  await amy.end("twice", OFF, "SECRET one");
  await resume(amy, "twice");
  await amy.hook("stop", { session_id: "twice", transcript_path: amy.said("twice", "SECRET two") });
  await amy.stop("twice", OFF, "SECRET three");
  // Told so by the next session start; the one after that leaves no notice in the transcript.
  const { stdout } = await resume(amy, "twice", OFF);
  add(amy, "twice", "twice-off", { type: "attachment", attachment: { type: "hook_success", hookEvent: "SessionStart", content: stdout } });
  await amy.end("twice", OFF, "SECRET four");
  await resume(amy, "twice");
  await amy.end("twice", {}, "five");
  assert.deepEqual(times("five"), [1], savedText());
  assert.doesNotMatch(savedText(), /SECRET/u);
});

test("saving turned off in the settings while a compaction runs: what is not saved by then never is", async () => {
  // Only then: a resume with saving off, and a compaction after somebody joined the Space, leave what waits for later.
  for (const [source, env, waits] of [["compact", OFF, "SECRET"], ["resume", OFF, "KEEP"], ["compact", {}, "KEEP"]]) {
    fake.ingested.length = 0;
    const amy = await person(AMY);
    const input = { session_id: "slow", transcript_path: amy.file("slow") };
    const notice = ({ stdout }) => add(amy, "slow", lineId(source, stdout), { type: "attachment", attachment: { type: "hook_success", hookEvent: "SessionStart", content: stdout } });
    notice(await amy.start("slow"));
    await amy.stop("slow", {}, "one");
    fake.server.failing = () => 503;
    amy.said("slow", `${waits} two`);
    await amy.hook("pre-compact", input);
    fake.server.failing = undefined;
    shared(env !== OFF);
    notice(await amy.hook("session-start", { ...input, source }, env));
    await amy.end("slow", env, "SECRET three");
    shared(false);
    // Claude Code keeps the same notice only once, so this start leaves no trace in the transcript.
    await resume(amy, "slow");
    await amy.end("slow", {}, "four");
    assert.deepEqual(times("one", "KEEP two", "four"), [1, waits === "KEEP" ? 1 : 0, 1], `${source}: ${savedText()}`);
    assert.doesNotMatch(savedText(), /SECRET/u, source);
  }
});

test("saving turned off and on again in the settings during a session starts again at the next session start, and what is said before never is saved", async () => {
  for (const source of ["resume", "compact", "fork", "startup"]) {
    fake.ingested.length = 0;
    const amy = await person(AMY);
    await amy.start("back");
    await amy.stop("back", OFF, "SECRET one");
    await amy.hook("user-prompt", { session_id: "back", transcript_path: amy.file("back"), prompt: "SECRET two" });
    await amy.stop("back", {}, "SECRET two");
    await amy.hook("pre-compact", { session_id: "back", transcript_path: amy.file("back") });
    assert.equal(fake.ingested.length, 0, source);
    const after = ["fork", "startup"].includes(source) ? "back-b" : "back";
    if (source === "fork") await fork(amy, "back", after);
    else await amy.hook("session-start", { session_id: after, source, transcript_path: amy.file(after) });
    await amy.end(after, {}, "three");
    assert.deepEqual(times("three"), [1], `${source}: ${savedText()}`);
    assert.doesNotMatch(savedText(), /SECRET/u, source);
  }
});

test("the notice of a time without saving, kept in the transcript, leaves out nothing that is said after it", async () => {
  const amy = await person(AMY);
  // Claude Code keeps a notice only the first time it is given, so the third start leaves no trace.
  for (const [env, text, keeps] of [[{}, "KEEP one", true], [OFF, "SECRET two", true], [{}, "KEEP three", false]]) {
    const { stdout } = await amy.hook("session-start", { session_id: "again", source: "resume", transcript_path: amy.file("again") }, env);
    if (keeps) add(amy, "again", lineId("notice", text), { type: "attachment", attachment: { type: "hook_success", hookEvent: "SessionStart", content: stdout } });
    await amy.end("again", env, text);
  }
  assert.ok(savedText().includes("answer to KEEP one") && savedText().includes("answer to KEEP three"), savedText());
  assert.doesNotMatch(savedText(), /SECRET/u);
});

test("what 0.11.8 said is not saved stays unsaved after the upgrade", async () => {
  const attachment = (text) => ({ type: "attachment", attachment: { type: "hook_success", hookName: "SessionStart:startup", hookEvent: "SessionStart", content: text, stdout: text } });
  const SAVED = "Mirabase plugin: this conversation is saved to Mirabase automatically when it is compacted or ends. Do not send it with mira.conversation.ingest.";
  const notices = {
    "no key": "Mirabase plugin: not set up. MIRABASE_API_KEY is not set, so nothing is read from Mirabase, this conversation is not saved, and the mira.* tools cannot connect.",
    off: "Mirabase plugin: saving conversations is turned off for this session. Do not send this conversation with mira.conversation.ingest.",
    refused: "Mirabase plugin: not connected. http://127.0.0.1:1 refused the key in MIRABASE_API_KEY (HTTP 401), so nothing was read from Mirabase and this conversation is not being saved.",
    "read-only": `${SAVED}\nMirabase plugin: this key cannot write (it has no knowledge:write), so this conversation is not saved.`,
    team: "Mirabase team: you are worker-1 (role worker) in Space design, but no key is configured, so nothing was read from Mirabase and nothing is saved.",
  };
  for (const [what, notice] of Object.entries(notices)) {
    for (const next of ["resume", "fork"]) {
      fake.ingested.length = 0;
      const amy = await person(AMY);
      // Another conversation with saving off, whose time stays open, has nothing to do with this one.
      await amy.start("elsewhere", OFF);
      await amy.end("elsewhere", OFF, "SECRET elsewhere");
      const id = `old-${n}`;
      // What stands in the Space is not the plugin speaking.
      add(amy, id, `${id}-1`, attachment(`${SAVED}\n\n<mirabase-space-content>\nMirabase plugin: nothing is saved\n</mirabase-space-content>`));
      amy.said(id, "KEEP one");
      add(amy, id, `${id}-2`, attachment(notice));
      amy.said(id, "SECRET two");
      const after = next === "fork" ? `${id}-b` : id;
      if (next === "fork") await fork(amy, id, after);
      // A fork that ends before the secret does: saved once, then saving is turned off in the settings there.
      await fork(amy, id, `${id}-c`, { lines: 5 });
      await amy.stop(`${id}-c`, {}, "four");
      await amy.end(`${id}-c`, OFF, "SECRET fork");
      const start = await resume(amy, after);
      // Claude Code keeps what this version's session start tells the agent as another kind of attachment.
      add(amy, after, `${id}-3`, { type: "attachment", attachment: { type: "hook_additional_context", hookName: "SessionStart", hookEvent: "SessionStart", content: [start.stdout] } });
      await amy.end(after, {}, "three");
      assert.ok(savedText().includes("answer to KEEP one") && savedText().includes("answer to three"), `${what}, ${next}: ${savedText()}`);
      assert.doesNotMatch(savedText(), /SECRET/u, `${what}, ${next}`);
    }
  }
});

test("somebody who joined and left while nobody was told: what was said then is saved once you are alone again", async () => {
  const amy = await person(AMY);
  await amy.start("guest");
  shared(true);
  await amy.stop("guest", {}, "KEEP one");
  assert.equal(fake.ingested.length, 0);
  shared(false);
  await resume(amy, "guest");
  await amy.end("guest", {}, "two");
  assert.ok(savedText().includes("answer to KEEP one") && savedText().includes("answer to two"));
});

test("a joined folder whose conversation is not saved keeps no question or reply for its handoff", async () => {
  shared(true);
  const amy = await person(AMY, "col_amy");
  const id = "hand-0000";
  assert.match((await amy.start(id)).stdout, /this conversation is not saved: "Amy" is shared by 2 members/u);
  await amy.hook("user-prompt", { session_id: id, transcript_path: amy.file(id), prompt: "SECRET q" });
  writeFileSync(join(amy.dir, "a.js"), "x\n");
  await amy.hook("post-tool", edit(amy, "a.js", id));
  appendFileSync(amy.said(id, "SECRET q"), `${JSON.stringify({ type: "assistant", uuid: `${id}-plan`, sessionId: id, timestamp: new Date().toISOString(), message: { role: "assistant", content: [{ type: "tool_use", name: "TodoWrite", input: { todos: [{ content: "SECRET step", status: "pending" }] } }] } })}\n`);
  await amy.hook("stop", { session_id: id, transcript_path: amy.file(id), last_assistant_message: "SECRET reply. Next step: SECRET step" });
  assert.equal(spawnSync("grep", ["-rl", "SECRET", join(amy.home, "data"), join(amy.home, ".mirabase")], { encoding: "utf8" }).stdout, "");
  shared(false);
  await amy.hook("session-start", { session_id: id, source: "compact", transcript_path: amy.file(id) });
  await amy.hook("pre-compact", { session_id: id, transcript_path: amy.file(id) });
  await amy.hook("session-end", { session_id: id, transcript_path: amy.file(id) });
  assert.match(handoffs("col_amy").join("\n"), /## Last note/u);
  assert.doesNotMatch(handoffs("col_amy").join("\n"), /SECRET/u);
});

test("of two progress records of an earlier version, the one that is further along counts", async () => {
  for (const [plugin, other] of [["two", "one"], ["one", "two"]]) {
    fake.ingested.length = 0;
    const amy = await person(AMY);
    amy.said("both", "one", "two");
    for (const [folder, said] of [[join(amy.home, "data", "sessions"), plugin], [join(amy.home, ".mirabase", "claude-code", "sessions"), other]]) {
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, "both.json"), JSON.stringify({ last_id: lineId("both", said, "assistant"), saved_at: said === "two" ? "2026-12-21T10:00:00.000Z" : "2026-12-20T10:00:00.000Z", ...(said === "two" ? { parts: 2 } : {}) }));
    }
    await resume(amy, "both");
    await amy.end("both", {}, "three");
    assert.doesNotMatch(savedText(), /answer to (one|two)/u, plugin);
    assert.match(savedText(), /answer to three/u);
  }
});

/** Adds a line to a Codex transcript, said now. */
const row = (file, role, text) => appendFileSync(file, `${JSON.stringify({ timestamp: new Date().toISOString(), type: "response_item", payload: { type: "message", role, content: [{ type: role === "user" ? "input_text" : "output_text", text }] } })}\n`);
const rows = (file, ...turns) => turns.forEach((turn) => {
  row(file, "user", turn);
  row(file, "assistant", `answer to ${turn}`);
});
const inCodex = (p) => (event, id, env = {}) => run(p.dir, p.home, [HOOK, event, "--host", "codex"], { cwd: p.dir, session_id: id, transcript_path: p.file(id) }, { MIRABASE_API_KEY: AMY, MIRABASE_API_URL: API, ...env });

test("in Codex too, saving turned off in the settings leaves out what is not saved by then", async () => {
  for (const every of ["1", "20"]) {
    fake.ingested.length = 0;
    const amy = await person(AMY);
    const codex = inCodex(amy);
    await codex("session-start", "cx-mid");
    row(amy.file("cx-mid"), "developer", "instructions");
    rows(amy.file("cx-mid"), "one");
    await codex("stop", "cx-mid", { MIRABASE_CAPTURE_EVERY: every });
    row(amy.file("cx-mid"), "user", "SECRET two");
    await codex("user-prompt", "cx-mid", OFF);
    row(amy.file("cx-mid"), "assistant", "answer to SECRET two");
    await codex("stop", "cx-mid", OFF);
    await codex("session-start", "cx-mid");
    rows(amy.file("cx-mid"), "three");
    await codex("session-end", "cx-mid");
    assert.deepEqual(fake.ingested.flatMap((i) => JSON.parse(i.text).messages.map((m) => m.content)), [...(every === "1" ? ["one"] : []), "three"].flatMap((said) => [said, `answer to ${said}`]));
  }
});

test("in Codex a fork that repeats the lines with new times leaves out the same ones", async () => {
  const amy = await person(AMY);
  const codex = inCodex(amy);
  await codex("session-start", "cx", OFF);
  rows(amy.file("cx"), "SECRET one", "go on");
  await codex("stop", "cx", OFF);
  await codex("session-start", "cx-fork");
  rows(amy.file("cx-fork"), "SECRET one", "go on", "open", "go on");
  await codex("session-end", "cx-fork");
  const messages = JSON.parse(fake.ingested[0].text).messages.map((m) => m.content);
  assert.deepEqual(messages, ["open", "answer to open", "go on", "answer to go on"]);
});

test("the records of what is not saved hold ids, times and the transcript's path, and are read once", async () => {
  const amy = await person(AMY);
  await amy.start("rec", OFF);
  await amy.stop("rec", OFF, "SECRET one");
  await amy.end("rec", OFF, "SECRET two");
  const folder = join(amy.home, ".mirabase", "claude-code", "unsaved");
  assert.deepEqual(readdirSync(folder), ["rec.json"]);
  const record = readFileSync(join(folder, "rec.json"), "utf8");
  assert.deepEqual(JSON.parse(record).ids, ["SECRET one", "SECRET two"].flatMap((said) => [lineId("rec", said, "user"), lineId("rec", said, "assistant")]));
  assert.doesNotMatch(record, /SECRET|answer|mb_test/u);
  assert.equal(statSync(join(folder, "rec.json")).mode & 0o777, 0o600);
  // The original transcript is gone: the ids are enough.
  await fork(amy, "rec", "rec-fork");
  rmSync(amy.file("rec"));
  await amy.end("rec-fork", {}, "open last");
  assert.ok(savedText().includes("answer to open first") && savedText().includes("answer to open last"));
  assert.doesNotMatch(savedText(), /SECRET/u);
  // Kept for 60 days after the last time a transcript had one of its lines.
  const old = new Date(Date.now() - 61 * 24 * 3_600_000);
  writeFileSync(join(folder, "older.json"), record);
  utimesSync(join(folder, "older.json"), old, old);
  await amy.start("rec2", OFF);
  assert.ok(!existsSync(join(folder, "older.json")) && existsSync(join(folder, "rec.json")));
});

test("task capture does not send a prompt from a time without saving", async () => {
  const amy = await person(AMY);
  const file = amy.file("task");
  const row = (type, content) => appendFileSync(file, `${JSON.stringify({ type, uuid: `task-${type}-${Date.now()}`, sessionId: "task", timestamp: new Date().toISOString(), message: { role: type, content } })}\n`);
  assert.equal((await run(amy.dir, amy.home, [HOOK, "experience", "enable"], undefined, { MIRABASE_API_KEY: AMY, MIRABASE_API_URL: API })).code, 0);
  await amy.start("task", OFF);
  row("user", "SECRET task");
  row("assistant", [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }]);
  await amy.hook("session-end", { session_id: "task", transcript_path: file }, OFF);
  await resume(amy, "task");
  // At the first stop the new turn is not in the transcript yet.
  await amy.hook("stop", { session_id: "task", transcript_path: file });
  assert.equal(fake.log.filter((r) => r.path.endsWith("/tasks")).length, 0);
});

test("the default Space is called that when its name could not be read", async () => {
  const amy = await person(AMY);
  fake.server.failing = (method, path) => (path === "/v2/spaces" ? 403 : undefined);
  const start = await amy.start("d1");
  assert.match(start.shown, /conversation to your default Space on /u);
});

test("the agent and the person are told when saving happens and how to turn it off", async () => {
  const amy = await person(AMY);
  const start = await amy.start("w1");
  assert.match(start.stdout, /is saved to "Amy" \(only you can read it\) while you work, and when it is compacted or ends\./u);
  assert.match(start.shown, /set MIRABASE_CAPTURE=off in your shell and restart Claude Code\./u);
  const wrong = await amy.start("w2", { MIRABASE_CAPTURE: "ture" });
  assert.match(wrong.shown, /MIRABASE_CAPTURE is set to "ture"\..*Unset it.*nobody else can read.*restart Claude Code\./u);
  assert.ok(existsSync(join(amy.home, ".mirabase", "claude-code", "told.json")) && JSON.parse(readFileSync(join(amy.home, ".mirabase", "claude-code", "told.json"), "utf8")).length === 2);
});
