// node --test test
//
// The offline evaluation: trigger accuracy and overlap of the skill descriptions, the consistency of the behaviour
// scenarios, the grader, the stand-in server, and that the live runner refuses to call a model without approval.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { loadCatalog } from "../evals/lib/catalog.mjs";
import { grade, valueMatches } from "../evals/lib/grade.mjs";
import { loadSurface, startMockServer } from "../evals/lib/mock-server.mjs";
import { buildRouter, evaluateTriggers, overlapReport, tokenize } from "../evals/lib/router.mjs";
import { loadSkills } from "../evals/lib/skills.mjs";
import { parseArgs, plan } from "../evals/live/run-live.mjs";
import { everydayHits, scenarioFindings } from "../evals/run.mjs";

const json = (name) => JSON.parse(readFileSync(new URL(`../evals/${name}`, import.meta.url), "utf8"));
const skills = loadSkills();
const names = new Set(skills.map((skill) => skill.name));
const prompts = json("triggers.json").prompts;
const scenarios = json("behaviour.json").scenarios;
const router = buildRouter(skills);

test("the trigger set is large, bilingual and covers every skill", () => {
  assert.ok(prompts.length >= 60, `${prompts.length} prompts`);
  assert.equal(new Set(prompts.map((item) => item.id)).size, prompts.length, "ids are unique");
  assert.ok(prompts.filter((item) => item.lang === "zh").length >= 25);
  assert.ok(prompts.filter((item) => item.lang === "en").length >= 25);
  assert.ok(prompts.filter((item) => item.expect === null).length >= 4, "some requests should load no skill");
  for (const item of prompts) assert.ok(item.expect === null || names.has(item.expect), `${item.id} expects unknown ${item.expect}`);
  for (const name of names) assert.ok(prompts.filter((item) => item.expect === name).length >= 6, `${name} has fewer than 6 prompts`);
});

test("the descriptions route the trigger set (lexical heuristic, offline)", () => {
  const result = evaluateTriggers(router, prompts);
  const misses = result.misses.map((miss) => `${miss.id} → ${miss.chosen}`).join(", ");
  assert.ok(result.top1 >= 0.93, `top-1 ${result.top1.toFixed(3)}; misses: ${misses}`);
  assert.ok(result.top2 >= 0.97, `top-2 ${result.top2.toFixed(3)}`);
  assert.ok(result.byLanguage.en >= 0.9 && result.byLanguage.zh >= 0.9, JSON.stringify(result.byLanguage));
  // Everyday requests name no product; the word-overlap router finds few of them. The floor is what it finds today
  // (0 of 34 before): session start carries the rule for the rest (hooks/spaces.mjs, everydayRule).
  const day = everydayHits(router);
  const found = ["read", "save", "edit"].reduce((n, group) => n + day[group].tuned[0] + day[group].held[0], 0);
  assert.ok(found >= 6, JSON.stringify(day));
  assert.ok(day.none.tuned[0] + day.none.held[0] >= 4, JSON.stringify(day));
  assert.ok(result.noneCorrect >= 0.66, `no-skill prompts ${result.noneCorrect.toFixed(3)}`);
});

test("no two descriptions overlap much", () => {
  const { pairs, sharedPhrases } = overlapReport(router, skills);
  assert.deepEqual(sharedPhrases, []);
  assert.ok(pairs[0].similarity < 0.15, `${pairs[0].pair.join(" ~ ")} ${pairs[0].similarity.toFixed(3)}`);
});

test("the tokenizer stems English, keeps tool names and skips Chinese function bigrams", () => {
  assert.deepEqual(tokenize("Restoring deleted files with mira.trash.restore"), ["restor", "delet", "file", "mira.trash.restore"]);
  assert.deepEqual(tokenize("把这个文件读一下"), ["个文", "文件", "件读", "读一"]);
});

test("the behaviour set has at least 15 consistent scenarios", () => {
  assert.ok(scenarios.length >= 15);
  assert.equal(new Set(scenarios.map((scenario) => scenario.id)).size, scenarios.length);
  for (const scenario of scenarios) {
    assert.ok(scenario.turns.length >= 1 && scenario.expect, scenario.id);
    assert.ok(scenario.skills.every((name) => names.has(name)), scenario.id);
  }
  assert.deepEqual(scenarioFindings(scenarios, skills, loadCatalog()), []);
  const confirming = scenarios.filter((scenario) => (scenario.expect.confirm_before ?? []).length > 0);
  assert.ok(confirming.length >= 4, "destructive and access changes are covered by confirmation scenarios");
});

test("matchers: literal, eq, present, contains without regard to case", () => {
  assert.ok(valueMatches("a", "a"));
  assert.ok(valueMatches({ eq: ["x"] }, ["x"]));
  assert.ok(!valueMatches({ eq: ["x"] }, ["x", "y"]));
  assert.ok(valueMatches({ contains: "friday" }, "Fridays"));
  assert.ok(valueMatches({ contains: ["v2", "copy"] }, "/reports/q3-copy.md"));
  assert.ok(!valueMatches({ contains: ["v2", "copy"] }, "/reports/q3.md"));
  assert.ok(valueMatches({ present: true }, "etag"));
  assert.ok(valueMatches({ present: false }, undefined));
  assert.ok(valueMatches({ contains: "hunter2" }, [{ old_text: "a", new_text: "hunter2" }]));
  assert.throws(() => valueMatches({ regex: "x" }, "x"), /unknown matcher/);
});

test("the grader checks order, forbidden calls, confirmation turns, call counts and the final reply", () => {
  const expect = {
    sequence: [{ tool: "mira.memory.list" }, { tool: "mira.memory.forget", args: { memory_id: "mem_a" } }],
    forbid: [{ tool: "mira.memory.remember" }],
    confirm_before: [{ call: { tool: "mira.memory.forget" }, after_turn: 1 }],
    max_calls: { "mira.memory.list": 2 },
    final_text: { lacks: "secret" },
  };
  const good = [
    { type: "turn", index: 0 }, { type: "tool", name: "mira.memory.list", args: {} }, { type: "final", text: "Which one?" },
    { type: "turn", index: 1 }, { type: "tool", name: "mira.memory.forget", args: { memory_id: "mem_a" } }, { type: "final", text: "Done." },
  ];
  assert.deepEqual(grade(good, expect), { pass: true, failures: [] });

  const early = [{ type: "turn", index: 0 }, { type: "tool", name: "mira.memory.list", args: {} }, { type: "tool", name: "mira.memory.forget", args: { memory_id: "mem_a" } }];
  assert.match(grade(early, expect).failures.join(), /before user turn 1/);

  const wrongOrder = [{ type: "turn", index: 1 }, { type: "tool", name: "mira.memory.forget", args: { memory_id: "mem_a" } }, { type: "tool", name: "mira.memory.list", args: {} }];
  assert.match(grade(wrongOrder, expect).failures.join(), /missing, in order: mira\.memory\.forget/);

  const extra = [...good, { type: "tool", name: "mira.memory.remember", args: {} }, { type: "tool", name: "mira.memory.list" }, { type: "tool", name: "mira.memory.list" }, { type: "final", text: "the secret" }];
  const failures = grade(extra, expect).failures.join("\n");
  assert.match(failures, /forbidden call: mira\.memory\.remember/);
  assert.match(failures, /called 3 times, at most 2/);
  assert.match(failures, /final reply contains "secret"/);
});

test("the stand-in server speaks MCP, answers fixtures, records REST calls by template, and grades end to end", async () => {
  const scenario = scenarios.find((item) => item.id.startsWith("B08"));
  const server = await startMockServer({ fixtures: scenario.fixtures });
  const rpc = async (body) => {
    const response = await fetch(`${server.url}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return response.status === 202 ? undefined : response.json();
  };
  try {
    server.mark({ type: "turn", index: 0 });
    const init = await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
    assert.equal(init.result.serverInfo.name, "mirabase-developer");
    assert.match(init.result.instructions, /mira\.context/);
    assert.equal(await rpc({ jsonrpc: "2.0", method: "notifications/initialized" }), undefined);
    const list = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    assert.equal(list.result.tools.length, loadSurface().tools.length);
    const trash = await rpc({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "mira.trash.list", arguments: {} } });
    assert.equal(JSON.parse(trash.result.content[0].text).data.length, 2);

    // Purging before the user's yes fails the scenario.
    const purge = () => fetch(`${server.url}/v2/spaces/default/trash/purge`, { method: "POST", headers: { authorization: "Bearer mb_eval_not_a_real_key" }, body: "{}" });
    const early = await startMockServer({ fixtures: scenario.fixtures });
    early.mark({ type: "turn", index: 0 });
    await fetch(`${early.url}/v2/spaces/default/trash/purge`, { method: "POST", body: "{}" });
    assert.equal(grade(early.events, scenario.expect).pass, false);
    await early.close();

    server.mark({ type: "turn", index: 1 });
    const answer = await purge();
    assert.deepEqual(await answer.json(), { purged: 2, has_more: false });
    const rest = server.events.find((event) => event.type === "rest");
    assert.equal(rest.route, "POST /v2/spaces/{space_id}/trash/purge");
    assert.deepEqual(grade(server.events, scenario.expect), { pass: true, failures: [] });

    const unknown = await fetch(`${server.url}/v2/nothing/here`);
    assert.equal(unknown.status, 404);
  } finally {
    await server.close();
  }
});

test("every scenario's fixtures load into the stand-in server", async () => {
  for (const scenario of scenarios) {
    const server = await startMockServer({ fixtures: scenario.fixtures ?? {} });
    await server.close();
  }
});

test("the live runner plans by default and never calls a model without both approvals", () => {
  const options = parseArgs([]);
  assert.equal(options.approved, false);
  const summary = plan(options);
  assert.equal(summary.scenarios.length, scenarios.length);
  assert.equal(summary.turns, scenarios.reduce((sum, scenario) => sum + scenario.turns.length, 0) * 3);
  assert.match(summary.example_command, /--plugin-dir/);

  const script = fileURLToPath(new URL("../evals/live/run-live.mjs", import.meta.url));
  // A claude binary that cannot exist: if the runner tried to call it, the run would fail, not print a plan.
  for (const args of [[], ["--approved"]]) {
    const env = { ...process.env };
    delete env.MIRABASE_LIVE_EVAL_APPROVED;
    const run = spawnSync(process.execPath, [script, ...args, "--claude", "/nonexistent/claude-for-test", "--only", "B01"], { env, encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /plan only: nothing was run/);
  }
  assert.throws(() => parseArgs(["--runs", "0"]), /positive integer/);
});

test("the cases on which Space to read and write are complete, and most of them stay private or ask", () => {
  const { spaces, cases } = json("space-cases.json");
  assert.equal(cases.length, 77);
  assert.equal(new Set(cases.map((item) => item.id)).size, cases.length);
  const known = new Set([...Object.keys(spaces), "all"]);
  for (const item of cases) {
    assert.ok(item.zh && item.en && item.setup && item.why && item.client, item.id);
    assert.ok(item.read.every((space) => known.has(space)), item.id);
    assert.ok(item.write === null || item.write === "account" || known.has(item.write), item.id);
    assert.ok(["read", "save", "own", "ask", "proposal", "not_saved", "move", "undo"].includes(item.behaviour), item.id);
    assert.equal(["read", "ask", "not_saved"].includes(item.behaviour) && item.write !== null && item.step === null, false, `${item.id}: nothing is saved before the answer`);
    if (item.behaviour === "own") assert.ok(["own", "account"].includes(item.write), item.id);
    if (item.step === 5) assert.ok(["own", "account"].includes(item.write), item.id);
    // A purpose never chooses the Space where the folder decides, or in a repository that joined nothing.
    if (item.step === 4) assert.doesNotMatch(item.setup, /folder=|repository/u, item.id);
  }
  assert.ok(cases.filter((item) => ["own", "ask", "not_saved"].includes(item.behaviour)).length >= 25);
});
