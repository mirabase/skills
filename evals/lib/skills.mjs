// Reading the skills: the frontmatter an agent sees before it loads a skill, and the names of tools and routes in the
// body, so the checks can compare them with the catalog.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const SKILLS_DIR = fileURLToPath(new URL("../../skills/", import.meta.url));

/** A minimal reader for the two frontmatter keys skills use: `name` and `description`, each on one line. */
export function parseSkill(text, file = "SKILL.md") {
  const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text);
  if (!match) throw new Error(`${file}: no frontmatter`);
  const fields = {};
  for (const line of match[1].split("\n")) {
    const field = /^([a-z_-]+):\s?(.*)$/.exec(line);
    if (!field) throw new Error(`${file}: frontmatter line is not "key: value": ${line}`);
    fields[field[1]] = field[2];
  }
  return { fields, name: fields.name, description: fields.description ?? "", body: match[2] };
}

/** Every `skills/<dir>/SKILL.md`, plus the other Markdown files in the same folder. */
export function loadSkills(dir = SKILLS_DIR) {
  return readdirSync(dir)
    .filter((entry) => statSync(join(dir, entry)).isDirectory())
    .sort()
    .map((entry) => {
      const file = join(dir, entry, "SKILL.md");
      const skill = parseSkill(readFileSync(file, "utf8"), file);
      const extras = readdirSync(join(dir, entry))
        .filter((name) => name.endsWith(".md") && name !== "SKILL.md")
        .map((name) => ({ name, text: readFileSync(join(dir, entry, name), "utf8") }));
      return { ...skill, dir: entry, file, extras };
    });
}

/** The full text of a skill: body plus the files beside it. */
export function skillText(skill) {
  return [skill.body, ...skill.extras.map((extra) => extra.text)].join("\n");
}

/** `mira.*` tool names a text mentions. `mira.*` itself, written as a family, is left out. */
export function toolMentions(text) {
  return [...new Set([...text.matchAll(/\bmira\.[a-z]+(?:\.[a-z_]+)*/g)].map((match) => match[0]))].sort();
}

/**
 * REST calls a text names: `GET /v2/...`, `POST .../branches/<b>/merge`, and `curl -X PUT "$API/v2/..."`.
 * Returns `{ method, path }` as written.
 */
export function routeMentions(text) {
  const out = [];
  const pattern = /\b(GET|PUT|POST|PATCH|DELETE)\s+"?((?:\$\{[^}]*\}|\$[A-Z_]+|\.\.\.|…)?\/?[^\s`"|)]*)/g;
  for (const match of text.matchAll(pattern)) {
    const path = match[2];
    if (!/\/v2\/|^(\.\.\.|…)\//.test(path)) continue;
    out.push({ method: match[1], path });
  }
  return out;
}

/** Example phrases in a description: the quoted user requests, in either quotation style. */
export function examplePhrases(description) {
  const phrases = [];
  for (const [open, close] of [["“", "”"], ["「", "」"]]) {
    let at = description.indexOf(open);
    while (at >= 0) {
      const end = description.indexOf(close, at + 1);
      if (end < 0) break;
      if (end > at + 1) phrases.push({ at, text: description.slice(at + 1, end).trim() });
      at = description.indexOf(open, end + 1);
    }
  }
  return phrases.sort((left, right) => left.at - right.at).map((phrase) => phrase.text);
}

/** The part of a description that says when to use the skill: everything before "Not for". */
export function positivePart(description) {
  const cut = description.search(/\bNot for\b/);
  return cut < 0 ? description : description.slice(0, cut);
}

/** The skill names a description's "Not for" clause sends the reader to. */
export function boundaryTargets(description) {
  const cut = description.search(/\bNot for\b/);
  if (cut < 0) return [];
  return [...new Set([...description.slice(cut).matchAll(/\bmirabase(?:-[a-z]+)*\b/g)].map((match) => match[0]))];
}
