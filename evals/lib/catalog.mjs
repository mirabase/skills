// The MCP tools and REST routes the skills may name. `evals/catalog.json` is a snapshot, so the checks also run where
// the plugin is copied without the engine; `refreshCatalog()` rebuilds it from the engine source and the public
// developer spec of a checkout of the engine, and the plugin tests fail when the snapshot and that checkout disagree.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = new URL("../", import.meta.url);
export const CATALOG_FILE = fileURLToPath(new URL("catalog.json", HERE));
const PLUGIN = new URL("../", HERE);
export const TOOLS_SOURCE = "apps/mirabase-engine/src/cloud-api/mcp/developer-tools.ts";
const SPEC = "schema/tsp-output/developer/openapi.public.yaml";
/** Where to look for the engine, for the messages that say there is none. */
export const CHECKOUT_HINT = "set MIRABASE_CHECKOUT to a clone of github.com/mirabase/mirabase, or clone it next to the plugin's folder as mirabase/";

/**
 * Features only Mirabase Cloud serves. The open-source engine's public document leaves their operations out (the
 * `dropFeatures` of its `schema/open-build.json`), and a self-hosted server answers them with 404, so the catalog
 * leaves them out too.
 */
export const HOSTED_ONLY_FEATURES = new Set(["billing", "mcp-oauth"]);

export function loadCatalog() {
  return JSON.parse(readFileSync(CATALOG_FILE, "utf8"));
}

/**
 * The engine checkout the catalog is built from: the folder in `MIRABASE_CHECKOUT` when it is set (an error when it
 * holds no engine); otherwise the repository the plugin's folder is part of, or a `mirabase` checkout next to the
 * plugin's folder. Undefined when neither holds the engine source and the spec.
 */
export function engineCheckout() {
  const holdsEngine = (root) => existsSync(join(root, TOOLS_SOURCE)) && existsSync(join(root, SPEC));
  const named = process.env.MIRABASE_CHECKOUT;
  if (named) {
    if (holdsEngine(resolve(named))) return resolve(named);
    throw new Error(`MIRABASE_CHECKOUT=${named} holds no ${TOOLS_SOURCE} and ${SPEC}: point it at a clone of github.com/mirabase/mirabase`);
  }
  return [fileURLToPath(new URL("../../", PLUGIN)), fileURLToPath(new URL("../mirabase/", PLUGIN))].find(holdsEngine);
}

function stringList(source, constant) {
  const declared = source.indexOf(`export const ${constant}`);
  if (declared < 0) throw new Error(`${constant} not found in developer-tools.ts`);
  const start = source.indexOf("= [", declared);
  const end = source.indexOf("]", start);
  return [...source.slice(start, end).matchAll(/"(mira\.[a-z.]+)"/g)].map((match) => match[1]);
}

/** The JavaScript string literal that starts at `start` (a double quote), decoded. */
function stringLiteralAt(source, start) {
  let end = start + 1;
  while (end < source.length && source[end] !== '"') end += source[end] === "\\" ? 2 : 1;
  return JSON.parse(source.slice(start, end + 1));
}

/** Tool name → title and description, read from the `tool({ name: ..., title: ..., description: "..." })` blocks. */
function toolDescriptions(source) {
  const out = {};
  for (const block of source.split("tool({").slice(1)) {
    const name = block.indexOf('name: "');
    const title = block.indexOf('title: "');
    const description = block.indexOf('description: "');
    if (name < 0 || title < 0 || description < 0) continue;
    out[stringLiteralAt(block, name + 6)] = { title: stringLiteralAt(block, title + 7), description: stringLiteralAt(block, description + 13) };
  }
  return out;
}

/**
 * `METHOD /path` for every operation of the public developer spec, except those of a hosted-only feature
 * (`x-mirabase-feature`). A plain reader: the file is generated and regular.
 */
export function specRoutes(text) {
  const routes = [];
  const hosted = new Set();
  let inPaths = false;
  let path;
  let operation;
  for (const line of text.split("\n")) {
    if (/^paths:\s*$/.test(line)) {
      inPaths = true;
      continue;
    }
    if (inPaths && /^\S/.test(line)) inPaths = false;
    if (!inPaths) continue;
    const pathMatch = /^ {2}(\/\S*):\s*$/.exec(line);
    if (pathMatch) {
      path = pathMatch[1].replace(/^'|'$/g, "");
      operation = undefined;
      continue;
    }
    if (/^ {4}\S/.test(line)) {
      const method = /^ {4}(get|put|post|patch|delete|head):\s*$/.exec(line);
      operation = method && path ? `${method[1].toUpperCase()} ${path}` : undefined;
      if (operation) routes.push(operation);
      continue;
    }
    const feature = /^ {6}x-mirabase-feature:\s*["']?([\w-]+)["']?\s*$/.exec(line);
    if (feature && operation && HOSTED_ONLY_FEATURES.has(feature[1])) hosted.add(operation);
  }
  return [...new Set(routes)].filter((route) => !hosted.has(route)).sort();
}

/** Tools listed only when a deployment switch is on, with the switch named for the skills' reader. */
const OPTIONAL_TOOL_LISTS = [
  ["DREAMING_MCP_TOOL_NAMES", "Only on deployments with memory consolidation (dreaming) enabled."],
  ["LINKING_MCP_TOOL_NAMES", "Only on deployments with memory linking enabled."],
  ["PROFILE_MCP_TOOL_NAMES", "Only on deployments with memory profiles enabled."],
  ["KNOWLEDGE_MCP_TOOL_NAMES", "Only on deployments with the knowledge layer enabled (toolset knowledge)."],
];

export function buildCatalog() {
  const checkout = engineCheckout();
  if (checkout === undefined) throw new Error(`no engine checkout to build the catalog from: ${CHECKOUT_HINT}`);
  const source = readFileSync(join(checkout, TOOLS_SOURCE), "utf8");
  const descriptions = toolDescriptions(source);
  const tools = stringList(source, "DEVELOPER_MCP_TOOL_NAMES");
  const optional = OPTIONAL_TOOL_LISTS.flatMap(([constant, note]) => stringList(source, constant).map((name) => ({ name, ...descriptions[name], note })));
  const scoped = stringList(source, "METADATA_SCOPE_MCP_TOOLS");
  return {
    about: "Generated by `node evals/run.mjs --refresh-catalog`. Do not edit by hand.",
    mcp_tools: tools.map((name) => ({ name, ...descriptions[name] })),
    mcp_optional_tools: optional,
    metadata_scope_tools: scoped,
    rest_routes: specRoutes(readFileSync(join(checkout, SPEC), "utf8")),
  };
}

export function refreshCatalog() {
  writeFileSync(CATALOG_FILE, `${JSON.stringify(buildCatalog(), null, 2)}\n`);
}

/** Every tool name the skills may use. */
export function toolNames(catalog) {
  return new Set([...catalog.mcp_tools, ...catalog.mcp_optional_tools].map((tool) => tool.name));
}

/** `text` without any of `leading` at its start or any of `trailing` at its end. */
function trimChars(text, leading, trailing) {
  let start = 0;
  let end = text.length;
  while (start < end && leading.includes(text[start])) start += 1;
  while (end > start && trailing.includes(text[end - 1])) end -= 1;
  return text.slice(start, end);
}

/** Path segments, with every parameter as `{}`. */
function templateSegments(path) {
  return path.split("/").filter(Boolean).map((segment) => (segment.startsWith("{") ? "{}" : segment));
}

/**
 * Match a route as a skill writes it (`POST .../branches/<b>/merge`, `GET /v2/spaces/{s}/tree?path=`,
 * `PUT /v2/spaces/ext:<your id>`) to the spec's template. In what a skill writes, a parameter is a segment with `{`,
 * `<` or `$`, or `default`, or `ext:…`; a plain word must match the template's word. With `{ request: true }` the path
 * is a real request (`/v2/spaces/spc_1/files`), where any segment may fill a parameter. Returns the template, or
 * undefined; when several fit, the one with the most matching words.
 */
export function matchRoute(catalog, method, written, { request = false } = {}) {
  let path = trimChars(written, "\"'`", "\"'`,;)");
  const v2 = path.indexOf("/v2/");
  const relative = !request && (path.startsWith(".../") || path.startsWith("…/"));
  if (v2 >= 0) path = path.slice(v2);
  else if (relative) path = path.replace(/^(\.\.\.|…)/, "");
  else if (!path.startsWith("/")) return undefined;
  path = trimChars(path.split("?")[0], "", "/");
  const segments = path.split("/").filter(Boolean);
  const isParam = (segment) => request || /[{<$]/.test(segment) || segment === "default" || segment.startsWith("ext:");
  let best;
  let bestWords = -1;
  for (const route of catalog.rest_routes) {
    const [routeMethod, routePath] = route.split(" ");
    if (routeMethod !== method) continue;
    const template = templateSegments(routePath);
    if (relative ? template.length < segments.length : template.length !== segments.length) continue;
    const tail = template.slice(template.length - segments.length);
    let words = 0;
    const fits = segments.every((segment, index) => {
      if (tail[index] === "{}") return isParam(segment);
      if (tail[index] !== segment) return false;
      words += 1;
      return true;
    });
    if (fits && words > bestWords) {
      best = route;
      bestWords = words;
    }
  }
  return best;
}
