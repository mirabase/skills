#!/usr/bin/env node
// Offline evaluation of the skills. No model, no network.
//
//   node evals/run.mjs                    trigger accuracy, overlap and static checks
//   node evals/run.mjs --json             the same, as JSON
//   node evals/run.mjs --refresh-catalog  rebuild evals/catalog.json from an engine checkout
//                                                              (MIRABASE_CHECKOUT, see lib/catalog.mjs)
//
// For your own skills (see template/README.md): --skills <folder of skill folders> adds them to the official ones,
// and --triggers <file> scores your trigger prompts too, so you see whether your descriptions take requests meant for
// another skill. The official prompts are always scored.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { CHECKOUT_HINT, engineCheckout, loadCatalog, matchRoute, refreshCatalog, toolNames } from "./lib/catalog.mjs";
import { scenarioSteps } from "./lib/grade.mjs";
import { buildRouter, evaluateTriggers, overlapReport } from "./lib/router.mjs";
import { loadSkills, routeMentions, skillText, toolMentions } from "./lib/skills.mjs";

const here = (name) => fileURLToPath(new URL(name, import.meta.url));

/** Tools and routes each skill names that the catalog does not have. */
export function staticFindings(skills, catalog) {
  const tools = toolNames(catalog);
  const findings = [];
  for (const skill of skills) {
    const text = skillText(skill);
    for (const tool of toolMentions(text)) if (!tools.has(tool)) findings.push(`${skill.name}: unknown tool ${tool}`);
    for (const { method, path } of routeMentions(text)) {
      if (matchRoute(catalog, method, path) === undefined) findings.push(`${skill.name}: unknown route ${method} ${path}`);
    }
  }
  return findings;
}

/**
 * Scenario steps that name a tool or route the catalog lacks, and expected calls (sequence and confirmation steps, not
 * forbidden ones) that none of the scenario's skills describes.
 */
export function scenarioFindings(scenarios, skills, catalog) {
  const tools = toolNames(catalog);
  const byName = new Map(skills.map((skill) => [skill.name, skill]));
  const findings = [];
  for (const scenario of scenarios) {
    const texts = scenario.skills.map((name) => {
      if (!byName.has(name)) findings.push(`${scenario.id}: unknown skill ${name}`);
      return byName.has(name) ? skillText(byName.get(name)) : "";
    });
    const mentioned = new Set(texts.flatMap(toolMentions));
    const routes = new Set(texts.flatMap((text) => routeMentions(text).map(({ method, path }) => matchRoute(catalog, method, path))));
    const described = new Set(scenarioSteps({ sequence: scenario.expect.sequence, confirm_before: scenario.expect.confirm_before }));
    for (const step of scenarioSteps(scenario.expect)) {
      if (step.tool && !tools.has(step.tool)) findings.push(`${scenario.id}: unknown tool ${step.tool}`);
      if (step.tool && described.has(step) && !mentioned.has(step.tool)) findings.push(`${scenario.id}: ${step.tool} is not in skills ${scenario.skills.join(", ")}`);
      if (step.rest) {
        const [method, path] = step.rest.split(" ");
        if (!catalog.rest_routes.includes(step.rest) || matchRoute(catalog, method, path) !== step.rest) findings.push(`${scenario.id}: unknown route ${step.rest}`);
        else if (described.has(step) && !routes.has(step.rest)) findings.push(`${scenario.id}: ${step.rest} is not in skills ${scenario.skills.join(", ")}`);
      }
    }
    for (const key of Object.keys(scenario.fixtures ?? {})) {
      if (key.includes(" ") ? !catalog.rest_routes.includes(key) : !tools.has(key)) findings.push(`${scenario.id}: fixture for unknown ${key}`);
    }
  }
  return findings;
}

/**
 * Hits on the everyday requests (everyday.json), by kind and by half: `{ read: { tuned: [2, 8], held: [1, 8] }, … }`.
 * Kept apart from the trigger accuracy: these do not name Mirabase, and a router that only compares words cannot tell
 * most of them from any other question.
 */
export function everydayHits(router) {
  const hits = {};
  for (const item of JSON.parse(readFileSync(here("everyday.json"), "utf8")).prompts) {
    const half = item.held_back ? "held" : "tuned";
    hits[item.group] ??= { tuned: [0, 0], held: [0, 0] };
    hits[item.group][half][1] += 1;
    if (router.route(item.prompt) === item.expect) hits[item.group][half][0] += 1;
  }
  return hits;
}

export function report({ extraSkills, extraTriggers } = {}) {
  const skills = [...loadSkills(), ...(extraSkills ? loadSkills(extraSkills) : [])];
  const names = new Set();
  for (const skill of skills) {
    if (names.has(skill.name)) throw new Error(`two skills are named ${skill.name}`);
    names.add(skill.name);
  }
  const catalog = loadCatalog();
  const router = buildRouter(skills);
  const triggers = [
    ...JSON.parse(readFileSync(here("triggers.json"), "utf8")).prompts,
    ...(extraTriggers ? JSON.parse(readFileSync(extraTriggers, "utf8")).prompts : []),
  ];
  const scenarios = JSON.parse(readFileSync(here("behaviour.json"), "utf8")).scenarios;
  return {
    skills: skills.map((skill) => ({ name: skill.name, description_chars: skill.description.length })),
    triggers: evaluateTriggers(router, triggers),
    everyday: everydayHits(router),
    overlap: overlapReport(router, skills),
    static: staticFindings(skills, catalog),
    scenarios: { count: scenarios.length, findings: scenarioFindings(scenarios, skills, catalog) },
  };
}

function percent(value) {
  return `${(value * 100).toFixed(1)}%`;
}

function main() {
  if (process.argv.includes("--refresh-catalog")) {
    if (engineCheckout() === undefined) throw new Error(`no engine checkout to rebuild the catalog from: ${CHECKOUT_HINT}`);
    refreshCatalog();
    console.log("evals/catalog.json rebuilt");
    return;
  }
  const option = (flag) => {
    const at = process.argv.indexOf(flag);
    return at < 0 ? undefined : resolve(process.argv[at + 1]);
  };
  const result = report({ extraSkills: option("--skills"), extraTriggers: option("--triggers") });
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  const { triggers, overlap } = result;
  console.log(`Skills: ${result.skills.map((skill) => `${skill.name} (${skill.description_chars})`).join(", ")}`);
  console.log(`\nTriggers: ${triggers.total} prompts. Top-1 ${percent(triggers.top1)}, top-2 ${percent(triggers.top2)}, no-skill prompts ${percent(triggers.noneCorrect)}. en ${percent(triggers.byLanguage.en)}, zh ${percent(triggers.byLanguage.zh)}.`);
  for (const miss of triggers.misses) {
    console.log(`  miss ${miss.id}: expected ${miss.expect}, got ${miss.chosen} [${miss.ranked.map((entry) => `${entry.skill} ${entry.score.toFixed(3)}`).join(", ")}] ${miss.prompt}`);
  }
  console.log("  narrowest correct margins:");
  for (const item of triggers.narrow) console.log(`    ${item.id} ${item.margin.toFixed(3)} ${item.prompt}`);
  console.log("\nEveryday requests that do not name Mirabase (hits, tuned half + held-back half):");
  for (const [group, { tuned, held }] of Object.entries(result.everyday)) console.log(`  ${group}: ${tuned.join("/")} + ${held.join("/")}`);
  console.log("\nDescription overlap (cosine, highest first):");
  for (const pair of overlap.pairs.slice(0, 5)) console.log(`  ${pair.pair.join(" ~ ")}: ${pair.similarity.toFixed(3)}`);
  console.log(`  example phrases shared by two skills: ${overlap.sharedPhrases.length}`);
  console.log(`\nStatic check (tools and routes named in skills): ${result.static.length === 0 ? "all exist" : ""}`);
  for (const finding of result.static) console.log(`  ${finding}`);
  console.log(`\nBehaviour scenarios: ${result.scenarios.count}. ${result.scenarios.findings.length === 0 ? "Every step names a real tool or route that its skills describe." : ""}`);
  for (const finding of result.scenarios.findings) console.log(`  ${finding}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
