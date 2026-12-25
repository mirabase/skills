// The text of session start and of the prompts stays the same while nothing changes, so a host's prompt cache can use it
// again: the real hooks against the fake API (test/team-fake-server.mjs), the second time with the clock a minute later.
// Nothing leaves 127.0.0.1.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { fitBlocks, gitInfo, leaseFile, leaseScope } from "../hooks/team.mjs";
import { createFakeMirabase, splitNotice } from "./team-fake-server.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const AMY = "mb_test_stable_amy";
const DESIGN = "col_design";
let work;
let fake;
let home;
let web;
let later;
let api;

const run = (args, { input, env = {} } = {}) => new Promise((done) => {
  const child = spawn(process.execPath, args, { cwd: web, stdio: ["pipe", "pipe", "pipe"], env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: home, CLAUDE_PLUGIN_DATA: join(home, "data"), MIRABASE_HOOK_FOREGROUND: "1", ...env } });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d) => (stdout += d));
  child.stderr.on("data", (d) => (stderr += d));
  child.on("close", (code) => done({ code, ...splitNotice(stdout), stderr }));
  child.stdin.end(input === undefined ? "" : JSON.stringify(input));
});
const hook = (event, input, { minutesLater = 0, env = {}, args = ["--via", "settings"] } = {}) =>
  run([join(ROOT, "hooks", "mirabase.mjs"), event, ...args], { input: { session_id: "stableAA", cwd: web, ...input }, env: { ...(minutesLater > 0 ? { NODE_OPTIONS: `--import=${pathToFileURL(later).href}`, TEST_CLOCK_MS: String(minutesLater * 60_000) } : {}), ...env } });

before(async () => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "mirabase-stable-test-")));
  home = join(work, "amy");
  web = join(home, "web");
  mkdirSync(web, { recursive: true });
  // The hook's own clock, moved forward.
  later = join(work, "later.mjs");
  writeFileSync(later, `const Real = Date; const by = Number(process.env.TEST_CLOCK_MS);
globalThis.Date = class extends Real { constructor(...a) { super(...(a.length ? a : [Real.now() + by])); } static now() { return Real.now() + by; } };\n`);
  for (const args of [["init", "-q", "-b", "main"], ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "first"]]) execFileSync("git", args, { cwd: web });
  fake = createFakeMirabase({ keys: { [AMY]: { principal_id: "prn_amy", kind: "agent", display_name: "Amy", capabilities: ["knowledge:read", "knowledge:write"] } } });
  api = await fake.listen();
  fake.describe(DESIGN, { name: "Design", members: { prn_bo: { role: "owner" }, prn_amy: { role: "editor" } } });
  fake.describe("col_amy", { name: "Amy", default_of: "prn_amy", members: { prn_amy: { role: "owner" } } });
  const key = join(home, "me.env");
  writeFileSync(key, `MIRABASE_API_KEY=${AMY}\nMIRABASE_API_URL=${api}\nMIRABASE_SPACE=${DESIGN}\n`);
  chmodSync(key, 0o600);
  const joined = await run([join(ROOT, "bin", "mirabase-team.mjs"), "join", "--key-file", key]);
  assert.equal(joined.code, 0, joined.stderr);

  const g = gitInfo(web);
  const at = (minutes) => new Date(Date.now() + minutes * 60_000).toISOString();
  const lease = (path, extra) => fake.put(DESIGN, leaseFile(leaseScope(g.branch, g.checkout), path, "bo@1111.web"), JSON.stringify({ type: "lease", path, instance: "bo@1111.web", session: "bosess01", branch: g.branch, checkout: "", since: at(-9), last_edit_at: at(-5), expires: at(10), released: false, ...extra }), "prn_bo");
  lease("done.js", { released: true, expires: at(-5) });
  lease("open.js", {});
  fake.put(DESIGN, "/.mirabase/memory/MEMORY.md", `# Memory\n\n- (decision) The launch date is 21 January\n${"- (fact) One more thing the team knows.\n".repeat(120)}`);
  fake.put(DESIGN, "/handoffs/bo@1111.web/2026-12-24-bosess00.md", "## Files edited\n- done.js (edited 1 time)\n", "prn_bo");
  fake.put(DESIGN, "/docs/plan.md", "The plan for the web work on main.", "prn_bo");
  fake.put("col_amy", "/.mirabase/memory/MEMORY.md", "# Memory\n\n- (preference) Short answers\n");
});
after(async () => {
  await fake.close();
  rmSync(work, { recursive: true, force: true });
});

const start = { hook_event_name: "SessionStart", source: "startup" };

test("in a folder that joined a team, a minute later the session start is the same to the byte", async () => {
  const first = (await hook("session-start", start)).stdout;
  assert.match(first, /done\.js was edited at \d{4}-\d\d-\d\d \d\d:\d\d UTC by bo@1111\.web/u);
  assert.match(first, /open\.js is being edited by bo@1111\.web/u);
  assert.match(first, /## Related context/u);
  assert.equal((await hook("session-start", start, { minutesLater: 1 })).stdout, first);
});

test("another session differs in the last line only", async () => {
  const [one, two] = [(await hook("session-start", start)).stdout, (await hook("session-start", { ...start, session_id: "stableBB" })).stdout].map((t) => t.trimEnd().split("\n"));
  assert.equal(one.pop(), "Mirabase team: this is session stableAA, branch main.");
  assert.equal(two.pop(), "Mirabase team: this is session stableBB, branch main.");
  assert.deepEqual(one, two);
});

test("what changes least comes first, and who is editing what gets in even where little fits", async () => {
  const inCodex = () => hook("session-start", start, { args: ["--via", "settings", "--host", "codex"] });
  // The first one also tells the person where conversations are saved.
  await inCodex();
  const codex = JSON.parse((await inCodex()).stdout).hookSpecificOutput.additionalContext;
  const claude = (await hook("session-start", start)).stdout;
  for (const text of [codex, claude]) {
    const order = ["## The Spaces this key reaches", "## What Mirabase remembers", "## Files other sessions on your checkout"].map((h) => text.indexOf(h));
    assert.ok(order.every((at, i) => at > (order[i - 1] ?? 0)), JSON.stringify(order));
    assert.match(text, /The launch date is 21 January/u);
    assert.match(text, /open\.js is being edited/u);
  }
  assert.ok(codex.length <= 6_000, String(codex.length));
  assert.ok(claude.length <= 9_000, String(claude.length));
  assert.match(codex, /\[truncated: mira\.memory\.list has every memory\]/u);
});

test("without a team, a minute later and in another session the session start is the same to the byte", async () => {
  const env = { MIRABASE_API_KEY: AMY, MIRABASE_API_URL: api };
  const plain = join(home, "plain");
  mkdirSync(plain, { recursive: true });
  const first = (await hook("session-start", { ...start, cwd: plain }, { env, args: [] })).stdout;
  assert.match(first, /Short answers/u);
  assert.equal((await hook("session-start", { ...start, cwd: plain, session_id: "stableCC" }, { env, args: [], minutesLater: 1 })).stdout, first);
});

test("after the first prompt, a prompt adds nothing while nothing is new", async () => {
  await hook("session-start", start);
  const prompt = { hook_event_name: "UserPromptSubmit", prompt: "What is the plan for the web work?" };
  const first = (await hook("user-prompt", prompt)).stdout;
  assert.match(first, /The plan for the web work/u);
  assert.doesNotMatch(first, /\d+ tokens/u);
  for (const minutesLater of [1, 2]) assert.equal((await hook("user-prompt", prompt, { minutesLater })).stdout, "");
});

test("blocks go in by importance, stand by `at`, and only one with `cut` is shortened", () => {
  const long = "x".repeat(2_000);
  assert.equal(fitBlocks([{ at: 2, text: "leases" }, "note", { at: 0, text: "memory" }], 1_000), "memory\n\nnote\n\nleases");
  const cut = fitBlocks([{ at: 2, text: "leases" }, { at: 0, cut: true, text: long }], 1_000);
  assert.ok(cut.length <= 1_000 && cut.startsWith("xxx") && cut.endsWith("leases"), String(cut.length));
  assert.match(fitBlocks([long, "short"], 1_000), /^short\n\n\[More did not fit/u);
  assert.match(fitBlocks([{ cut: true, text: long }], 400), /^\[More did not fit/u);
});
