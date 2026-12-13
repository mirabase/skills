// The handoff a team session leaves when it stops: where its open items come from when the last reply names none (the
// session's last TodoWrite in a Claude Code transcript, or update_plan in a Codex rollout), and the order of its sections.
// Unit tests on temporary files; nothing leaves the machine.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { handoffMarkdown, handoffSection, NO_OPEN_ITEMS, PLAN_DONE, planOpenItems } from "../hooks/team.mjs";

const work = mkdtempSync(join(tmpdir(), "mirabase-handoff-"));
after(() => rmSync(work, { recursive: true, force: true }));

let n = 0;
const transcript = (rows) => {
  n += 1;
  const path = join(work, `t${n}.jsonl`);
  writeFileSync(path, `${rows.map((r) => (typeof r === "string" ? r : JSON.stringify(r))).join("\n")}\n`);
  return path;
};

const todoWrite = (todos, extra = {}) => ({
  type: "assistant",
  uuid: `u${n}-${todos.length}`,
  ...extra,
  message: { role: "assistant", content: [{ type: "text", text: "Updating the plan." }, { type: "tool_use", id: "toolu_1", name: "TodoWrite", input: { todos } }] },
});
const updatePlan = (plan) => ({
  timestamp: new Date().toISOString(),
  type: "response_item",
  payload: { type: "function_call", name: "update_plan", call_id: "call_1", arguments: JSON.stringify({ explanation: "plan", plan }) },
});
const say = (role, text) => ({ type: role, message: { role, content: [{ type: "text", text }] } });

test("Claude Code: the last TodoWrite gives the open items, without completed steps", () => {
  const path = transcript([
    say("user", "Do steps 1 to 3, stop after step 2."),
    todoWrite([{ content: "Step 1", status: "pending", activeForm: "Doing step 1" }]),
    todoWrite([
      { content: "Step 1: parser", status: "completed", activeForm: "x" },
      { content: "Step 2: tests", status: "in_progress", activeForm: "x" },
      { content: "Step 3:\n docs", status: "pending", activeForm: "x" },
    ]),
    say("assistant", "Stopped."),
  ]);
  assert.deepEqual(planOpenItems(path), ["- [ ] Step 2: tests (in progress)", "- [ ] Step 3: docs"]);
});

test("Claude Code: a sub-agent's TodoWrite (sidechain) is not the session's plan", () => {
  const path = transcript([
    todoWrite([{ content: "Main step", status: "pending" }]),
    todoWrite([{ content: "Sub-agent step", status: "pending" }], { isSidechain: true }),
  ]);
  assert.deepEqual(planOpenItems(path), ["- [ ] Main step"]);
});

test("Codex: the last update_plan gives the open items", () => {
  const path = transcript([
    { type: "session_meta", payload: { id: "codex-1" } },
    updatePlan([{ step: "Read the parser", status: "in_progress" }]),
    updatePlan([
      { step: "Read the parser", status: "completed" },
      { step: "Fix the off-by-one", status: "completed" },
      { step: "Rerun the parser tests", status: "pending" },
    ]),
    { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Stopped." }] } },
  ]);
  assert.deepEqual(planOpenItems(path), ["- [ ] Rerun the parser tests"]);
});

test("no plan, an unreadable file, a broken line: undefined; a plan with every step done: []", () => {
  assert.equal(planOpenItems(transcript([say("user", "hi"), say("assistant", "Stopped.")])), undefined);
  assert.equal(planOpenItems(join(work, "missing.jsonl")), undefined);
  assert.equal(planOpenItems(""), undefined);
  assert.equal(planOpenItems(transcript(['{"type":"assistant","TodoWrite": oops'])), undefined);
  assert.deepEqual(planOpenItems(transcript([updatePlan([{ step: "Only step", status: "completed" }])])), []);
});

test("credentials in a plan step are masked, and long steps are cut", () => {
  const fake = ["mb", "live", "y".repeat(24)].join("_");
  const [item] = planOpenItems(transcript([todoWrite([{ content: `Rotate ${fake} then ${"x".repeat(400)}`, status: "pending" }])]));
  assert.ok(!item.includes(fake) && item.includes("[redacted-key]"), item);
  assert.ok(item.length < 260, String(item.length));
});

// handoffMarkdown outside a git repository: no branch, no uncommitted changes.
const config = () => ({ team: { instance: "worker@demo", role: "worker", root: work } });
const state = { touched: { "src/parser.ts": { edits: 2 } } };

test("the open items come before the task, and the task is a quote", () => {
  const text = handoffMarkdown(config(), "sessHAND-1", state, { task: "Fix the parser.\n\nOnly steps 1 and 2, then stop.", lastMessage: "Stopped.", planItems: ["- [ ] Step 3: docs"] });
  assert.ok(text.indexOf("## Open items") < text.indexOf("## Task"), text);
  assert.equal(handoffSection(text, "Open items"), "- [ ] Step 3: docs");
  assert.match(text, /## Task\n[^\n]+\n\n> Fix the parser\.\n>\n> Only steps 1 and 2, then stop\.\n/u);
});

test("the last reply's next steps win over the plan", () => {
  const text = handoffMarkdown(config(), "sessHAND-2", state, { lastMessage: "Half done.\nNext step: run the tests.", planItems: ["- [ ] Old plan step"] });
  assert.equal(handoffSection(text, "Open items"), "Next step: run the tests.");
});

test("with no next steps and no plan, a generated line says so", () => {
  assert.equal(handoffSection(handoffMarkdown(config(), "sessHAND-3", state, { task: "Fix it", lastMessage: "Stopped." }), "Open items"), NO_OPEN_ITEMS);
  assert.equal(handoffSection(handoffMarkdown(config(), "sessHAND-4", state, { lastMessage: "Stopped.", planItems: [] }), "Open items"), PLAN_DONE);
});

test("handoffSection stops at the next heading and is undefined without the heading", () => {
  assert.equal(handoffSection("## A\none\n\n## B\ntwo\n", "A"), "one");
  assert.equal(handoffSection("## B\ntwo\n", "B"), "two");
  assert.equal(handoffSection("nothing", "A"), undefined);
});
