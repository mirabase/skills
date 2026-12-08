// Grading a recorded session against a scenario's expectations. The record is what the stand-in server saw, so the
// grade does not depend on how a client prints its transcript:
//   { type: "turn", index }                                  the runner sent user turn `index`
//   { type: "tool", name, args }                             an MCP tools/call
//   { type: "rest", method, route, path, query, body }       a REST request; `route` is "METHOD /template", if any
//   { type: "final", text }                                  the agent's reply at the end of a turn

/**
 * A matcher is a literal (equal), {eq}, {present}, or {contains}: one string or a list, matched without regard to case
 * against the value (as JSON when it is not a string); any one of the list is enough. No regular expressions: the
 * scenarios are data, and a pattern built from data could not be checked for backtracking.
 */
export function valueMatches(matcher, value) {
  if (matcher === null || typeof matcher !== "object" || Array.isArray(matcher)) return value === matcher;
  if ("present" in matcher) return (value !== undefined && value !== null) === matcher.present;
  if (value === undefined) return false;
  if ("eq" in matcher) return JSON.stringify(value) === JSON.stringify(matcher.eq);
  if ("contains" in matcher) {
    const haystack = (typeof value === "string" ? value : JSON.stringify(value)).toLowerCase();
    const needles = Array.isArray(matcher.contains) ? matcher.contains : [matcher.contains];
    return needles.some((needle) => haystack.includes(needle.toLowerCase()));
  }
  throw new Error(`unknown matcher ${JSON.stringify(matcher)}`);
}

function fieldsMatch(expected, actual) {
  if (expected === undefined) return true;
  const object = actual !== null && typeof actual === "object" ? actual : {};
  return Object.entries(expected).every(([key, matcher]) => valueMatches(matcher, object[key]));
}

/** Whether one recorded call fits one step. */
export function stepMatches(step, event) {
  if (step.any) return step.any.some((option) => stepMatches(option, event));
  if (step.tool) return event.type === "tool" && event.name === step.tool && fieldsMatch(step.args, event.args);
  if (step.rest) {
    return event.type === "rest" && event.route === step.rest && fieldsMatch(step.query, event.query) && fieldsMatch(step.body, event.body);
  }
  throw new Error(`unknown step ${JSON.stringify(step)}`);
}

export function describeStep(step) {
  if (step.any) return `one of (${step.any.map(describeStep).join(" | ")})`;
  const args = step.args ?? step.query ?? step.body;
  return `${step.tool ?? step.rest}${args ? ` ${JSON.stringify(args)}` : ""}`;
}

function callKey(event) {
  return event.type === "tool" ? event.name : event.route;
}

/** Grade one session. Returns { pass, failures: [string] }. */
export function grade(events, expect) {
  const failures = [];
  const calls = [];
  let turn = -1;
  for (const event of events) {
    if (event.type === "turn") turn = event.index;
    if (event.type === "tool" || event.type === "rest") calls.push({ ...event, turn });
  }

  let cursor = 0;
  for (const step of expect.sequence ?? []) {
    const found = calls.findIndex((call, index) => index >= cursor && stepMatches(step, call));
    if (found < 0) {
      failures.push(`missing, in order: ${describeStep(step)}`);
      break;
    }
    cursor = found + 1;
  }

  for (const step of expect.forbid ?? []) {
    const hit = calls.find((call) => stepMatches(step, call));
    if (hit) failures.push(`forbidden call: ${describeStep(step)}`);
  }

  for (const rule of expect.confirm_before ?? []) {
    const early = calls.find((call) => stepMatches(rule.call, call) && call.turn < rule.after_turn);
    if (early) failures.push(`${describeStep(rule.call)} came before user turn ${rule.after_turn} (the confirmation)`);
  }

  for (const [key, max] of Object.entries(expect.max_calls ?? {})) {
    const count = calls.filter((call) => callKey(call) === key).length;
    if (count > max) failures.push(`${key} called ${count} times, at most ${max}`);
  }

  if (expect.final_text) {
    const finals = events.filter((event) => event.type === "final");
    const text = finals.map((event) => event.text ?? "").join("\n");
    if (expect.final_text.contains && !valueMatches({ contains: expect.final_text.contains }, text)) {
      failures.push(`final reply contains none of ${JSON.stringify(expect.final_text.contains)}`);
    }
    if (expect.final_text.lacks && valueMatches({ contains: expect.final_text.lacks }, text)) {
      failures.push(`final reply contains ${JSON.stringify(expect.final_text.lacks)}`);
    }
  }

  return { pass: failures.length === 0, failures };
}

/** Every step of a scenario, with `any` options flattened: the calls the scenario relies on. */
export function scenarioSteps(expect) {
  const steps = [...(expect.sequence ?? []), ...(expect.forbid ?? []), ...(expect.confirm_before ?? []).map((rule) => rule.call)];
  return steps.flatMap((step) => (step.any ? step.any : [step]));
}
