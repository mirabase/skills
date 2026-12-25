// What the person and the agent are told about saving is what happens, and what "off" leaves out stays out. The hooks run
// as Claude Code runs them, against the fake API. Nothing leaves 127.0.0.1.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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

let work;
let fake;
let API;
let n = 0;

before(async () => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "mirabase-notice-test-")));
  const key = (id, name, spaces) => ({ principal_id: id, kind: "human", roles: ["member"], display_name: name, capabilities: ["knowledge:read", "knowledge:write"], allowed_space_ids: spaces });
  fake = createFakeMirabase({ keys: { [AMY]: key("prn_amy", "Amy", ["col_amy", "col_team"]), [ZED]: key("prn_zed", "Zed", ["col_zed"]), [VIC]: key("prn_vic", "Vic", ["col_team"]) } });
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
    /** The transcript of a session, `turns` questions with their answers; more turns are added to the same file. */
    said(id, ...turns) {
      const file = join(home, `${id}.jsonl`);
      for (const turn of turns) {
        for (const [type, content] of [["user", turn], ["assistant", [{ type: "text", text: `answer to ${turn}` }]]]) {
          appendFileSync(file, `${JSON.stringify({ type, uuid: `${id}-${turn}-${type}`, timestamp: "2026-12-25T10:00:00.000Z", message: { role: type, content } })}\n`);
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
    // A fork has an id of its own and repeats the earlier rows with their ids.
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
  const off = { MIRABASE_CAPTURE: "off" };
  for (const [space, next, earlier] of [[undefined, "same", 0], ["col_amy", "same", 1], [undefined, "fork", 0], ["col_amy", "fork", 1]]) {
    fake.ingested.length = 0;
    const amy = await person(AMY, space);
    const id = `kill-${n}-0000`;
    const what = `${space} ${next} ${earlier}`;
    await amy.start(id, off);
    for (let i = 0; i < earlier; i += 1) await amy.stop(id, off, `SECRET ${i}`);
    await amy.hook("user-prompt", { session_id: id, transcript_path: join(amy.home, `${id}.jsonl`), prompt: "SECRET q" }, off);
    const file = amy.said(id, "SECRET q");
    // No stop and no session end. A fork names the session it comes from.
    const after = next === "fork" ? `fork-${n}-0000` : id;
    const copy = join(amy.home, `${after}.jsonl`);
    writeFileSync(copy, readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => `${JSON.stringify({ ...JSON.parse(line), forkedFrom: { sessionId: id } })}\n`).join(""));
    await amy.hook("session-start", { session_id: after, source: "resume", transcript_path: copy });
    writeFileSync(join(amy.dir, "a.js"), "x\n");
    await amy.hook("post-tool", edit(amy, "a.js", after));
    await amy.stop(after, {}, "open");
    await amy.end(after, {}, "last");
    const saved = fake.ingested.map((i) => i.text).join("\n");
    assert.ok(saved.includes("open") && saved.includes("last"), `${what}: ${saved}`);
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
    amy.said("s1", "SECRET one");
    await hook(joinedFirst, "stop", "s1", off);
    await hook(joinedFirst, "session-end", "s1", off);
    amy.said("s2", "usual");
    await hook(joinedFirst, "session-end", "s2");
    await change(!joinedFirst);
    for (const id of ["s1", "s2"]) {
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
  writeFileSync(join(amy.home, "data", "sessions", "o1.json"), JSON.stringify({ last_id: "o1-one-assistant", saved_at: "2026-12-20T10:00:00.000Z" }));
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

test("not saved because others can read the Space: `on` saves the whole conversation, being alone there only the rest", async () => {
  for (const later of ["on", "alone"]) {
    fake.ingested.length = 0;
    fake.describe("col_amy", { members: { prn_amy: { role: "owner" }, prn_bo: { role: "viewer" } } });
    const amy = await person(AMY);
    const id = `shared-${later}`;
    assert.match((await amy.start(id)).stdout, /this conversation is not saved: "Amy" is shared by 2 members/u);
    await amy.stop(id, {}, "one");
    assert.equal(fake.ingested.length, 0);
    if (later === "alone") fake.spaces.get("col_amy").members.delete("prn_bo");
    const env = later === "on" ? { MIRABASE_CAPTURE: "on" } : {};
    await amy.hook("session-start", { session_id: id, source: "resume", transcript_path: amy.said(id) }, env);
    await amy.stop(id, env, "two");
    const saved = fake.ingested.map((i) => i.text).join("\n");
    assert.ok(saved.includes("answer to two"), saved);
    assert.equal(saved.includes("answer to one"), later === "on");
  }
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
