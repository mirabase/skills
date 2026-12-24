// Two people who joined a Space on servers that lack newer fields and routes: the hosted service answers like this until
// it is updated. The real command and hooks against the fake API; nothing leaves 127.0.0.1.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import { gitInfo, leaseFile, leaseScope } from "../hooks/team.mjs";
import { createFakeMirabase } from "./team-fake-server.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SPACE = "col_design";
const old = { g1: false, g2: false, g4: false, memoryEvents: false };
const servers = {
  "no display names, no filters": old,
  "and no list of members": { ...old, members: false },
  "and Spaces with an id and a name only": { ...old, members: false, spaceFields: false },
};
let work;
before(() => (work = realpathSync(mkdtempSync(join(tmpdir(), "mirabase-old-server-test-")))));
after(() => rmSync(work, { recursive: true, force: true }));

const run = (who, args, input) => new Promise((done) => {
  const child = spawn(process.execPath, args, { cwd: who.dir, stdio: ["pipe", "pipe", "pipe"], env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: who.home, CLAUDE_PLUGIN_DATA: join(who.home, "data"), MIRABASE_HOOK_FOREGROUND: "1" } });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d) => (stdout += d));
  child.stderr.on("data", (d) => (stderr += d));
  child.on("close", (code) => done({ code, stdout, stderr }));
  child.stdin.end(input === undefined ? "" : JSON.stringify(input));
});
const hook = async (who, event, input = {}) => {
  const r = await run(who, [join(ROOT, "hooks", "mirabase.mjs"), event, "--via", "settings"], { session_id: `sess${who.name}`, cwd: who.dir, ...input });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stderr, "", event);
  return r.stdout;
};
const edit = (who, event) => ({ hook_event_name: event, tool_name: "Edit", tool_input: { file_path: join(who.dir, "app.js"), old_string: "a", new_string: "b" } });

for (const [name, features] of Object.entries(servers)) {
  test(`an older server, ${name}: join, start, a warning, a note without words, old leases`, async () => {
    const keys = {};
    for (const p of ["amy", "bo"]) keys[`mb_test_old_${p}`] = { principal_id: `prn_${p}`, kind: "agent", capabilities: ["knowledge:read", "knowledge:write"], allowed_space_ids: [SPACE] };
    const fake = createFakeMirabase({ keys, features });
    const url = await fake.listen();
    try {
      fake.describe(SPACE, { name: "Mirabase 设计", members: { prn_amy: { role: "editor" }, prn_bo: { role: "editor" } } });
      const people = [];
      for (const p of ["amy", "bo"]) {
        const home = join(work, String(Object.keys(servers).indexOf(name)), p);
        const dir = join(home, "web");
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "app.js"), "a\n");
        const git = (...args) => execFileSync("git", args, { cwd: dir, env: { ...process.env, GIT_AUTHOR_DATE: "2026-12-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-12-01T00:00:00Z" } });
        git("init", "-q", "-b", "main");
        git("add", ".");
        git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "first");
        const file = join(home, "me.env");
        writeFileSync(file, `MIRABASE_API_KEY=mb_test_old_${p}\nMIRABASE_API_URL=${url}\n`);
        chmodSync(file, 0o600);
        const who = { name: p, home, dir };
        const joined = await run(who, [join(ROOT, "bin", "mirabase-team.mjs"), "join", "--key-file", file, "--name", p]);
        assert.equal(joined.code, 0, joined.stderr);
        assert.match(joined.stdout, new RegExp(`^Joined: you are ${p} \\([^)]*\\) in "Mirabase 设计"`, "u"));
        people.push(who);
      }
      const [amy, bo] = people;
      const start = await hook(amy, "session-start", { source: "startup" });
      assert.match(start, /Mirabase team: you are amy@[0-9a-f]{4}\.web in Space "Mirabase 设计" \(col_design\)/u);
      assert.match(start, /this conversation is not saved/u);

      const secret = "the salary of Tom is wrong";
      assert.doesNotMatch(await hook(amy, "user-prompt", { hook_event_name: "UserPromptSubmit", prompt: secret }), /not connected/u);
      assert.equal(await hook(amy, "pre-tool", edit(amy, "PreToolUse")), "");
      writeFileSync(join(amy.dir, "app.js"), "b\n");
      await hook(amy, "post-tool", edit(amy, "PostToolUse"));
      assert.match(await hook(bo, "pre-tool", edit(bo, "PreToolUse")), /amy@[0-9a-f]{4}\.web/u);

      const transcript = join(amy.home, "t.jsonl");
      writeFileSync(transcript, [["user", secret], ["assistant", `I noted that ${secret}`]].map(([role, content], i) => JSON.stringify({ type: role, uuid: `u${i}`, message: { role, content } })).join("\n"));
      await hook(amy, "stop", { transcript_path: transcript, last_assistant_message: `I noted that ${secret}` });
      await hook(amy, "session-end", { transcript_path: transcript, reason: "other" });
      const files = [...fake.spaces.get(SPACE).files.entries()];
      const note = files.find(([p]) => p.startsWith("/handoffs/amy@"));
      assert.ok(note, files.map(([p]) => p).join(" "));
      assert.match(fake.read(SPACE, note[0]).text, /app\.js/u);
      for (const [p] of files) assert.ok(!fake.read(SPACE, p).text.includes("salary"), p);
      assert.equal(fake.ingested.length, 0);

      // The lease the session released, two days later.
      const g = gitInfo(amy.dir);
      const mine = files.map(([p]) => p).find((p) => p.startsWith(`${dirname(leaseFile(leaseScope(g.branch, g.checkout), "app.js", "x"))}/amy@`));
      const entry = fake.spaces.get(SPACE).files.get(mine);
      const at = new Date(Date.now() - 2 * 24 * 3_600_000).toISOString();
      const lease = JSON.parse(fake.read(SPACE, mine).text);
      assert.equal(lease.released, true);
      fake.put(SPACE, mine, JSON.stringify({ ...lease, since: at, last_edit_at: at, expires: at }), "prn_amy");
      entry.versions.at(-1).created_at = at;
      await hook(amy, "session-start", { session_id: "sessnext", source: "startup" });
      assert.ok(!fake.spaces.get(SPACE).files.has(mine));
    } finally {
      await fake.close();
    }
  });
}
