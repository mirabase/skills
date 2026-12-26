// The lock around the files that several hooks and commands change at the same time (whileLocked in hooks/team.mjs):
// nothing recorded is lost, a lock left by a killed process is taken over, and nobody waits for ever. The other
// processes here are real ones; they say in a file how far they are, so no test depends on how fast the computer is.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import * as team from "../hooks/team.mjs";
import { followSaving, leftOut } from "../hooks/unsaved.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TEAM = JSON.stringify(pathToFileURL(join(ROOT, "hooks", "team.mjs")).href);
const { recordCheckout, whileLocked } = team;

let work;
let home;
let env;
let file;
let n = 0;
const children = new Set();

before(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "mirabase-lock-test-")));
});
beforeEach(() => {
  home = join(work, `home${(n += 1)}`);
  env = { ...process.env, MIRABASE_TEAM_HOME: join(home, "team") };
  file = team.checkoutsFile(env);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  team.limitLockWait?.(Infinity);
});
after(() => {
  for (const child of children) child.kill("SIGKILL");
  rmSync(work, { recursive: true, force: true });
});

function start(code, ...args) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", code, ...args], { env, stdio: ["ignore", "ignore", "inherit"] });
  children.add(child);
  child.done = new Promise((done) => child.on("close", (status) => {
    children.delete(child);
    done(status);
  }));
  return child;
}
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
/** Waits without letting this process do anything else: it is used in the middle of a step of the code under test. */
function until(what, ready) {
  for (let i = 0; !ready(); i += 1) {
    if (i > 3_000) throw new Error(`waited too long for ${what}`);
    pause(10);
  }
}
const read = (at = file) => JSON.parse(readFileSync(at, "utf8"));
const names = () => Object.keys(read()).map((at) => basename(at)).sort();
const folder = (name) => join(home, name);
const RECORD = `import { recordCheckout } from ${TEAM}; recordCheckout(process.argv[1], JSON.parse(process.argv[2] ?? '{ "space": "col_x" }'));`;
const record = (name) => start(RECORD, folder(name));
/** The same, done before this process goes on. */
const recordNow = (name, entry) => assert.equal(spawnSync(process.execPath, ["--input-type=module", "-e", RECORD, folder(name), ...(entry === undefined ? [] : [JSON.stringify(entry)])], { env, stdio: "inherit" }).status, 0);
/** Runs `step` while functions of node:fs are replaced, also for the code under test. */
function withFs(replaced, step) {
  const real = Object.fromEntries(Object.keys(replaced).map((name) => [name, fs[name]]));
  const set = (functions) => {
    Object.assign(fs, functions);
    syncBuiltinESMExports();
  };
  set(replaced);
  try {
    return step();
  } finally {
    set(real);
  }
}

/** A process that has read `file`, holds its lock for `ms`, then writes what it read with `folder` in it. */
const HOLD = `import { existsSync, readFileSync, writeFileSync } from "node:fs";
  import { whileLocked } from ${TEAM};
  const [file, mark, folder, ms] = process.argv.slice(1);
  whileLocked(file, () => {
    const all = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
    writeFileSync(mark, "");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(ms));
    writeFileSync(file, JSON.stringify({ ...all, [folder]: { space: "col_x" } }), { mode: 0o600 });
  });`;
function holder(name, ms, at = file) {
  const mark = join(home, `${name}.has-it`);
  const child = start(HOLD, at, mark, folder(name), String(ms));
  until(`${name} to hold the lock`, () => existsSync(mark));
  return child;
}

/** The lock of a process that was killed while it held it, `age` ms ago. */
async function leftBehind(age) {
  const killed = holder("killed", 60_000);
  killed.kill("SIGKILL");
  await killed.done;
  const lock = `${file}.lock`;
  const then = new Date(Date.now() - age);
  utimesSync(lock, then, then);
  return lock;
}

test("a record waits for a process that holds the lock longer than half a second", async () => {
  const slow = holder("slow", 1_500);
  recordCheckout(folder("waited"), { space: "col_x" }, env);
  await slow.done;
  assert.deepEqual(names(), ["slow", "waited"]);
  assert.deepEqual(readdirSync(dirname(file)), ["checkouts.json"]);
});

test("a lock left by a killed process: of two that wait, the second does not take the lock of the first", async () => {
  await leftBehind(30_000);
  // This process is stopped between seeing that the lock is left behind and removing it. Meanwhile another takes it over.
  const code = `import fs from "node:fs";
    import { spawn } from "node:child_process";
    import { syncBuiltinESMExports } from "node:module";
    const [file, folder, other, mark, holder] = process.argv.slice(1);
    const unlink = fs.unlinkSync;
    fs.unlinkSync = (path) => {
      if (String(path).startsWith(file + ".lock") && !String(path).includes(String(process.pid))) {
        fs.unlinkSync = unlink;
        syncBuiltinESMExports();
        spawn(process.execPath, ["--input-type=module", "-e", holder, file, mark, other, "1500"], { stdio: "ignore" });
        while (!fs.existsSync(mark)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
      return unlink(path);
    };
    syncBuiltinESMExports();
    const { recordCheckout } = await import(${TEAM});
    recordCheckout(folder, { space: "col_x" });`;
  assert.equal(await start(code, file, folder("slower"), folder("faster"), join(home, "taken"), HOLD).done, 0);
  assert.deepEqual(names(), ["faster", "slower"]);
});

test("twelve processes that find a lock left behind are all recorded", async () => {
  await leftBehind(0);
  const all = Array.from({ length: 12 }, (_, i) => `w${String(i).padStart(2, "0")}`);
  assert.deepEqual(await Promise.all(all.map((name) => record(name).done)), all.map(() => 0));
  assert.deepEqual(names(), all);
  assert.deepEqual(readdirSync(dirname(file)), ["checkouts.json"]);
});

test("a process whose lock was taken over leaves the lock of the next one alone, and starts again", async () => {
  let next;
  let runs = 0;
  whileLocked(file, (stillSame) => {
    runs += 1;
    const all = existsSync(file) ? read() : {};
    if (runs === 1) {
      // As if this process had slept: its lock is gone, and another has it.
      rmSync(`${file}.lock`, { recursive: true });
      next = holder("next", 1_000);
    }
    stillSame?.();
    writeFileSync(file, JSON.stringify({ ...all, [folder("slept")]: { space: "col_x" } }), { mode: 0o600 });
  });
  await next.done;
  assert.deepEqual(names(), ["next", "slept"]);
  assert.equal(runs, 2);
});

test("a write without the lock, as 0.12.0 does after half a second, is not undone", () => {
  let runs = 0;
  whileLocked(file, (stillSame) => {
    const all = existsSync(file) ? read() : {};
    if ((runs += 1) === 1) writeFileSync(file, JSON.stringify({ old: { space: "col_x" } }));
    stillSame();
    writeFileSync(file, JSON.stringify({ ...all, new: { space: "col_x" } }));
  });
  assert.deepEqual(names(), ["new", "old"]);
});

test("a lock file of 0.12.0 is waited for, and taken over when it was left behind", () => {
  const lock = `${file}.lock`;
  writeFileSync(lock, "");
  team.limitLockWait(600);
  assert.throws(() => recordCheckout(folder("a"), { space: "col_x" }, env), /was not changed/u);
  const then = new Date(Date.now() - 6_000);
  utimesSync(lock, then, then);
  team.limitLockWait(5_000);
  recordCheckout(folder("a"), { space: "col_x" }, env);
  assert.deepEqual(names(), ["a"]);
  assert.deepEqual(readdirSync(dirname(file)), ["checkouts.json"]);
});

test("a lock is not taken from a process that runs, unless it is very old", async () => {
  const slow = holder("slow", 60_000);
  const lock = `${file}.lock`;
  team.limitLockWait(1_000);
  const t0 = Date.now();
  assert.throws(() => recordCheckout(folder("a"), { space: "col_x" }, env), /checkouts\.json was not changed/u);
  assert.ok(Date.now() - t0 < 5_000);
  assert.ok(!existsSync(file));
  // The wait is spent: the next one is told at once.
  assert.throws(() => team.forgetCheckout(folder("a"), env), /was not changed/u);
  assert.deepEqual(readdirSync(dirname(file)), [basename(lock)]);
  // The number of a killed process can belong to another one by now.
  const then = new Date(Date.now() - 120_000);
  utimesSync(join(lock, readdirSync(lock)[0]), then, then);
  team.limitLockWait(5_000);
  recordCheckout(folder("a"), { space: "col_x" }, env);
  assert.deepEqual(names(), ["a"]);
  slow.kill("SIGKILL");
  await slow.done;
});

test("what a process left that was killed while it waited is removed", async () => {
  const slow = holder("slow", 60_000);
  const waiting = record("waiting");
  const litter = () => readdirSync(dirname(file)).filter((name) => name.startsWith("checkouts.json.lock."));
  until("the second to wait", () => litter().length === 1);
  waiting.kill("SIGKILL");
  slow.kill("SIGKILL");
  await Promise.all([waiting.done, slow.done]);
  const then = new Date(Date.now() - 2 * 3_600_000);
  for (const name of litter()) utimesSync(join(dirname(file), name), then, then);
  recordCheckout(folder("a"), { space: "col_x" }, env);
  assert.deepEqual(readdirSync(dirname(file)), ["checkouts.json"]);
});

test("a process that slept until the last moment before the write starts again", () => {
  const chmod = fs.chmodSync;
  let slept = false;
  withFs({
    chmodSync: (path, mode) => {
      chmod(path, mode);
      if (slept || !String(path).endsWith(`.${process.pid}.tmp`)) return;
      slept = true;
      rmSync(`${file}.lock`, { recursive: true });
      recordNow("meanwhile");
    },
  }, () => recordCheckout(folder("slept"), { space: "col_x" }, env));
  assert.ok(slept);
  assert.deepEqual(names(), ["meanwhile", "slept"]);
});

test("a process that waits goes on waiting when its folder was taken for litter", async () => {
  const slow = holder("slow", 60_000);
  const waiting = record("waiting");
  const litter = () => readdirSync(dirname(file)).filter((name) => name.startsWith("checkouts.json.lock."));
  until("the second to wait", () => litter().length === 1);
  rmSync(join(dirname(file), litter()[0]), { recursive: true });
  slow.kill("SIGKILL");
  assert.equal(await waiting.done, 0);
  assert.deepEqual(names(), ["waiting"]);
  assert.deepEqual(readdirSync(dirname(file)), ["checkouts.json"]);
});

test("a lock this user may not look into is named, so that it can be deleted", { skip: process.platform === "win32" || process.getuid() === 0 }, () => {
  const lock = `${file}.lock`;
  mkdirSync(lock, { mode: 0o000 });
  team.limitLockWait(200);
  try {
    assert.throws(() => recordCheckout(folder("a"), { space: "col_x" }, env), (error) => error.message.includes(`${lock} belongs to another user or cannot be read`) && /delete that folder/u.test(error.message));
  } finally {
    chmodSync(lock, 0o700);
  }
  assert.deepEqual(readdirSync(dirname(file)), [basename(lock)]);
});

test("on a full disk, what was said while nothing was saved still counts as that", () => {
  const config = { dataDir: join(home, "data"), recordsDir: join(home, "data"), capture: true };
  const transcript = join(home, "t.jsonl");
  const line = (uuid) => `${JSON.stringify({ type: "user", uuid, timestamp: new Date().toISOString(), message: { role: "user", content: uuid } })}\n`;
  writeFileSync(transcript, line("one"));
  const session = { sessionId: "s1", transcriptPath: transcript };
  assert.equal(followSaving(config, session, true), true);
  writeFileSync(transcript, line("one") + line("two"));
  const full = () => {
    throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
  };
  const mkdir = fs.mkdirSync;
  const noFolder = { mkdirSync: (path, ...more) => (String(path).includes(".lock") ? full() : mkdir(path, ...more)) };
  for (const replaced of [{ ...noFolder, writeFileSync: full }, noFolder]) {
    withFs(replaced, () => {
      assert.equal(followSaving(config, session), true);
      assert.deepEqual([...leftOut(config, transcript)], ["one", "two"]);
    });
  }
  assert.match(readFileSync(join(config.dataDir, "hook.log"), "utf8"), /s1\.json is written without its lock: it cannot be made \(ENOSPC\)/u);
  // The record of joined folders is not written without its lock.
  withFs(noFolder, () => assert.throws(() => recordCheckout(folder("a"), { space: "col_x" }, env), /ENOSPC/u));
  assert.ok(!existsSync(file));
});

test("a session's files are written when another process keeps the lock, and hook.log says so", async () => {
  const config = { dataDir: join(home, "data"), recordsDir: join(home, "data"), capture: false };
  const session = { sessionId: "s1", transcriptPath: "" };
  const at = [join(config.dataDir, "team", "sessions", "s1.json"), join(config.dataDir, "team", "ended.json"), join(config.recordsDir, "unsaved", "s1.json")];
  const slow = [];
  for (const [i, path] of at.entries()) {
    mkdirSync(dirname(path), { recursive: true });
    slow.push(holder(`slow${i}`, 60_000, path));
  }
  team.limitLockWait(500);
  const t0 = Date.now();
  team.saveState(config, "s1", { ...team.loadState(config, "s1"), prompted: true });
  team.noteEnded(config, "s1");
  assert.equal(followSaving(config, session), true);
  assert.ok(Date.now() - t0 < 5_000);
  assert.equal(team.loadState(config, "s1").prompted, true);
  assert.deepEqual(Object.keys(read(at[1])), ["s1"]);
  assert.equal(read(at[2]).times.length, 1);
  assert.equal(leftOut(config, "").size, 0);
  assert.equal(readFileSync(join(config.dataDir, "hook.log"), "utf8").match(/written without its lock/gu).length, 3);
  for (const child of slow) child.kill("SIGKILL");
  await Promise.all(slow.map((child) => child.done));
});

test("a command that fails takes back its own changes of the record, not those of others", async () => {
  recordCheckout(folder("stays"), { space: "col_x" }, env);
  const undo = team.checkoutsUndo(env);
  recordCheckout(folder("new"), { space: "col_y" }, env);
  recordCheckout(folder("stays"), { space: "col_y" }, env);
  recordCheckout(folder("stays"), { space: "col_z" }, env);
  assert.equal(await record("other").done, 0);
  assert.deepEqual(undo(), []);
  assert.deepEqual(names(), ["other", "stays"]);
  assert.equal(read()[folder("stays")].space, "col_x");
});

test("a command that fails puts a folder back although a session noted something in its entry", () => {
  const joined = (space) => ({ space, instance: "amy@web", key_file: `/keys/${space}` });
  const was = { ...joined("col_x"), untold: [] };
  recordCheckout(folder("a"), was, env);
  const undo = team.checkoutsUndo(env);
  recordCheckout(folder("a"), { ...joined("col_y"), untold: [] }, env);
  recordNow("a", { ...joined("col_y"), told_main: true });
  assert.deepEqual(undo(), []);
  const { recorded_at: when, ...entry } = read()[folder("a")];
  assert.deepEqual(entry, { ...joined("col_x"), told_main: true });
});

test("a command that fails leaves what others recorded for the same folder, and names it", () => {
  recordCheckout(folder("before"), { space: "col_x" }, env);
  recordCheckout(folder("between"), { space: "col_x" }, env);
  const undo = team.checkoutsUndo(env);
  recordCheckout(folder("before"), { space: "col_y" }, env);
  recordNow("before", { space: "col_z" });
  recordCheckout(folder("between"), { space: "col_y" }, env);
  recordNow("between", { space: "col_z" });
  recordCheckout(folder("between"), (now) => ({ ...now, excluded: [] }), env);
  assert.deepEqual(undo(), [folder("before")]);
  assert.deepEqual(names(), ["before", "between"]);
  const { recorded_at: when, ...between } = read()[folder("between")];
  assert.deepEqual([read()[folder("before")].space, between], ["col_z", { space: "col_z" }]);
});

test("a change of what is recorded starts from what is there then, and does not bring a folder back", () => {
  recordCheckout(folder("a"), { space: "col_x", untold: [] }, env);
  recordCheckout(folder("a"), ({ untold, ...rest }) => ({ ...rest, told_main: true }), env);
  const { recorded_at: when, ...entry } = read()[folder("a")];
  assert.deepEqual(entry, { space: "col_x", told_main: true });
  assert.equal(team.forgetCheckout(folder("a"), env).told_main, true);
  recordCheckout(folder("a"), (now) => ({ ...now, told_main: true }), env);
  assert.deepEqual(names(), []);
});

test("the locks and requests of a hook fit in the time the host gives it", () => {
  const { hooks } = JSON.parse(readFileSync(join(ROOT, "hooks", "hooks.json"), "utf8"));
  const given = Object.values(hooks).flat().flatMap((group) => group.hooks).map(({ command, timeout }) => [command.split(" ").at(-1), timeout * 1_000]);
  assert.deepEqual(given.map(([event]) => event).sort(), Object.keys(team.HOOK_LOCK_MS).sort());
  for (const [event, timeout] of given) assert.ok(team.HOOK_LOCK_MS[event] + team.HOOK_BUDGET_MS[event] < timeout, event);
});
