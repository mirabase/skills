// Released leases older than a day are removed by the computer that wrote them, a few per session start, and nobody
// else's (hooks/team.mjs, removeOldLeases). The real hook against the fake API; nothing leaves 127.0.0.1.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";

import { gitInfo, leaseFile, leaseScope } from "../hooks/team.mjs";
import { createFakeMirabase } from "./team-fake-server.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const AMY = "mb_test_old_leases_amy";
const SPACE = "col_design";
const DAY = 24 * 3_600_000;
const keys = { [AMY]: { principal_id: "prn_amy", kind: "agent", display_name: "Amy", capabilities: ["knowledge:read", "knowledge:write"], allowed_space_ids: [SPACE] } };
let work;
let fake;
let home;
let web;
let gone;
let mine;
let there;

const run = (args, { input, env = {}, cwd = web } = {}) => new Promise((done) => {
  const child = spawn(process.execPath, args, { cwd, stdio: ["pipe", "pipe", "pipe"], env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: home, CLAUDE_PLUGIN_DATA: join(home, "data"), MIRABASE_HOOK_FOREGROUND: "1", ...env } });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d) => (stdout += d));
  child.stderr.on("data", (d) => (stderr += d));
  child.on("close", (code) => done({ code, stdout, stderr }));
  child.stdin.end(input === undefined ? "" : JSON.stringify(input));
});
let n = 0;
const start = (env = {}) => run([join(ROOT, "hooks", "mirabase.mjs"), "session-start", "--via", "settings"], { input: { session_id: `clean${(n += 1)}`, cwd: web, hook_event_name: "SessionStart", source: "startup" }, env });

/** A lease of `who` on `path`, last changed `days` ago. Returns where it is. */
function lease(path, who, days, extra = {}, owner = "prn_amy") {
  const at = new Date(Date.now() - days * DAY).toISOString();
  const file = leaseFile(leaseScope("main", who.checkout), path, who.instance);
  fake.put(SPACE, file, JSON.stringify({ type: "lease", path, instance: who.instance, session: "oldsess", branch: "main", checkout: who.checkout, since: at, last_edit_at: at, expires: at, released: true, ...extra }), owner);
  fake.spaces.get(SPACE).files.get(file).versions.at(-1).created_at = at;
  return file;
}
const kept = () => [...fake.spaces.get(SPACE).files.keys()].filter((p) => p.startsWith("/leases/")).sort();
const deletes = () => fake.log.filter((l) => l.method === "DELETE");

before(async () => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "mirabase-old-leases-test-")));
  home = join(work, "amy");
  fake = createFakeMirabase({ keys });
  const url = await fake.listen();
  fake.describe(SPACE, { name: "Design", members: { prn_bo: { role: "owner" }, prn_amy: { role: "editor" } } });
  const checkout = async (name) => {
    const dir = join(home, name);
    mkdirSync(dir, { recursive: true });
    for (const args of [["init", "-q", "-b", "main"], ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "first"]]) execFileSync("git", args, { cwd: dir });
    const key = join(home, "me.env");
    writeFileSync(key, `MIRABASE_API_KEY=${AMY}\nMIRABASE_API_URL=${url}\nMIRABASE_SPACE=${SPACE}\n`);
    chmodSync(key, 0o600);
    const joined = await run([join(ROOT, "bin", "mirabase-team.mjs"), "join", "--key-file", key], { cwd: dir });
    assert.equal(joined.code, 0, joined.stderr);
    return { dir, who: { instance: JSON.parse(readFileSync(join(dir, ".mirabase", "agent.json"), "utf8")).instance, checkout: gitInfo(dir).checkout } };
  };
  ({ dir: web, who: mine } = await checkout("web"));
  ({ dir: gone, who: there } = await checkout("web-feature"));
  rmSync(gone, { recursive: true });
});
after(async () => {
  await fake.close();
  rmSync(work, { recursive: true, force: true });
});
beforeEach(() => {
  for (const path of kept()) fake.spaces.get(SPACE).files.delete(path);
  fake.log.length = 0;
});

test("old released leases go, five per session start, the oldest first, also those of a folder that is gone", async () => {
  const old = Array.from({ length: 6 }, (_, i) => lease(`src/${i}.js`, mine, 10 - i));
  const worktree = lease("src/feature.js", there, 2);
  assert.equal((await start()).code, 0);
  assert.deepEqual(kept(), [old[5], worktree].sort());
  assert.ok(deletes().every((l) => l.if_match !== undefined && l.status === 200));
  await start();
  assert.deepEqual(kept(), []);
});

test("what is not old, not released or not this computer's stays", async () => {
  const other = { instance: mine.instance, checkout: "0123456789ab" };
  lease("a.js", mine, 0.9);
  lease("b.js", mine, 3, { released: false });
  lease("c.js", { instance: "bo@1111.web", checkout: "0123456789ab" }, 3, {}, "prn_bo");
  // The same instance name on another computer, as two workers in folders of the same name have.
  lease("d.js", other, 3);
  // Not a lease this plugin wrote, under a name of its own.
  fake.put(SPACE, `/leases/${"a".repeat(24)}/${mine.instance}.json`, "{}");
  fake.spaces.get(SPACE).files.get(`/leases/${"a".repeat(24)}/${mine.instance}.json`).versions[0].created_at = new Date(Date.now() - 3 * DAY).toISOString();
  const before = kept();
  assert.equal(before.length, 5);
  await start();
  assert.deepEqual(kept(), before);
  assert.deepEqual(deletes(), []);
});

test("a server that refuses is asked once, and the session starts as always", async () => {
  for (let i = 0; i < 3; i += 1) lease(`r${i}.js`, mine, 3, {}, "prn_bo");
  keys[AMY].write_mode = "proposal";
  try {
    const started = await start();
    assert.equal(started.code, 0);
    assert.match(started.stdout, /Mirabase team: you are /u);
    assert.equal(started.stderr, "");
  } finally {
    delete keys[AMY].write_mode;
  }
  assert.deepEqual(deletes().map((l) => l.status), [403]);
  assert.equal(kept().length, 3);
});

test("a key that only reads removes nothing", async () => {
  lease("ro.js", mine, 3);
  keys[AMY].capabilities = ["knowledge:read"];
  try {
    await start();
  } finally {
    keys[AMY].capabilities = ["knowledge:read", "knowledge:write"];
  }
  assert.deepEqual(deletes(), []);
});

test("the session does not wait for it", async () => {
  lease("slow.js", mine, 3);
  fake.server.pauseDelete = 1_500;
  try {
    assert.match((await start({ MIRABASE_HOOK_FOREGROUND: "0" })).stdout, /Mirabase team: you are /u);
    assert.equal(kept().length, 1, "session start had answered before");
    for (let i = 0; i < 80 && kept().length > 0; i += 1) await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(kept(), []);
  } finally {
    fake.server.pauseDelete = undefined;
  }
});
