#!/usr/bin/env node
// mirabase-team: connects this folder to a Mirabase Space that several people or agents share. No dependencies, Node 18+.
//
// One person, with the key file they were given:
//
//   mirabase-team join   --key-file <file with mode 600> [--space <Space>] [--name <short name>] [--dir <folder>]
//                        [--api-url <address>] [--hooks settings|plugin] [--no-codex]
//                        [--project <the session's project folder, from Claude Code>]
//   mirabase-team join   --no [--dir <folder>]     not the Space this repository suggests; not asked again here
//   mirabase-team status [--dir <folder>]          where this folder looks first, where it saves, who can read that
//   mirabase-team leave  [--dir <folder> | --all] [--delete-key [<key file>]]   takes the folder (or every folder on this computer)
//                        out again; the Space and what is in it stay
//
// Several agents in roles, set up by an administrator:
//
//   mirabase-team init   --space <Space id or ext:<your id>> --admin-key-file <file> [--roles lead,worker,reviewer,reader]
//                        [--api-url <address>] [--require-if-match] [--expires-days 90] [--assign lead | --no-assign]
//                        [assign options]
//   mirabase-team assign --role <role> [--space <Space>] [--dir <checkout>] [--name <instance>] [--api-url <address>]
//                        [--settings local|shared] [--hooks settings|plugin] [--mcp helper|env|none] [--codex]
//                        [--worktree-hook] [--worktree-role worker] [--key-file <your own key file, mode 600>]
//   mirabase-team key    --format header|env [--dir <checkout>]      for `.mcp.json`'s headersHelper, or `eval`
//   mirabase-team run    [--dir <checkout>] -- <command…>           starts a command with MIRABASE_API_KEY set
//   mirabase-team rotate --role <role> --admin-key-file <file> [--space <Space>]
//   mirabase-team revoke --role <role> --admin-key-file <file> [--space <Space>]
//
// `join` checks the key, the Space and one read before it writes anything, and puts everything back when a write fails.
//
// Keys: a person's in ~/.config/mirabase/team/<Space>/member.env, with the address and the Space; one per role, in ~/.config/mirabase/team/<Space>/<role>.env, mode 600. The administrator key is read from a file
// (or MIRABASE_ADMIN_KEY), used for the setup calls and never written anywhere. No key is printed, except by `key`, which
// exists to hand the key to the program that reads it and refuses to write to a terminal.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";

import { addressProblem, isMain, settings } from "../hooks/mirabase.mjs";
import {
  AGENT_FILE, DEFAULT_API_URL, MEMBER_ROLE, assignCheckout, checkoutsFile, checkoutsToChange, checkoutsUndo, excludeFile, fallbackPersonName, findAgent, hookShimFile, isJoined, joinedCheckout, joinedFolders,
  mainFolder, projectWithoutTools,
  keyFileProblem, oneLine, personFile, principalsFile, quoted, readKeyFile, roleKeyFile, savePersonName, savedPersonName, shortPersonName,
  nearestRecord, noteLeft, readCheckouts, releaseCheckout, refuseOwnServers, removeLeftovers, serverPlace, settingsWithHook, setupFiles, spaceFolder, spaceLabel, suggestedSpace, teamHome, teamRecordFile, teamSettings, trustedAgent, unassignCheckout, withTeam, writeWhole,
} from "../hooks/team.mjs";
import { declineSuggestion, findSpacesTyped, readersOf } from "../hooks/routing.mjs";
import { captureLine, findSpace, nameOf, placeOf } from "../hooks/spaces.mjs";

/**
 * The roles and what each gets. `worker` writes in proposal mode: files it creates it changes directly,
 * files others created it changes by proposal. Its handoffs and leases are files it creates, so they work without a
 * write root; `--worker-write-root` narrows it further.
 */
export const ROLES = {
  lead: { capabilities: ["knowledge:read", "knowledge:write", "memory:confirm"], member: { role: "editor", write_mode: "direct" } },
  worker: { capabilities: ["knowledge:read", "knowledge:write"], member: { role: "editor", write_mode: "proposal" } },
  reviewer: { capabilities: ["knowledge:read", "knowledge:write"], member: { role: "editor", write_mode: "direct" } },
  reader: { capabilities: ["knowledge:read"], member: { role: "viewer" } },
};

function parse(argv) {
  const opts = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--") {
      opts.rest = argv.slice(i + 1);
      break;
    }
    if (a.startsWith("--")) {
      const k = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) opts[k] = true;
      else {
        opts[k] = next;
        i += 1;
      }
    } else opts._.push(a);
  }
  return opts;
}

class Failure extends Error {}
const fail = (message) => {
  throw new Failure(message);
};
const say = (message) => process.stdout.write(`${message}\n`);
/** How this file is started, for the messages that name a command: the plugin puts nothing on PATH. */
const SELF = `node "${fileURLToPath(import.meta.url)}"`;
/** Runs `step`; what stops it is told as a sentence, without a stack trace. */
const orFail = (step) => {
  try {
    return step();
  } catch (error) {
    return fail(error instanceof Error ? error.message : "error");
  }
};
const warn = (message) => process.stderr.write(`mirabase-team: ${message}\n`);

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

/** Writes a secret file, mode 600 from the start and in one step. */
export function writeSecretFile(file, text) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeWhole(file, text, 0o600);
}

function writeRecord(file, value) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}

/** The administrator key: from `--admin-key-file` (mode 600) or MIRABASE_ADMIN_KEY. Kept in memory for this run only. */
function adminKey(opts) {
  if (typeof opts["admin-key-file"] === "string") {
    try {
      return readKeyFile(resolve(opts["admin-key-file"]));
    } catch (error) {
      fail(`--admin-key-file: ${error instanceof Error ? error.message : "cannot be read"}`);
    }
  }
  const env = (process.env.MIRABASE_ADMIN_KEY ?? "").trim();
  if (env !== "") return env;
  return fail("an administrator key is needed: --admin-key-file <file with mode 600> or MIRABASE_ADMIN_KEY");
}

/** The address: `--api-url`, else what a key file names (a key goes only where it belongs), else the environment. */
function apiUrlOf(opts, fallback, own) {
  const url = String((typeof opts["api-url"] === "string" ? opts["api-url"] : "") || own || process.env.MIRABASE_API_URL || fallback || DEFAULT_API_URL).replace(/(?<!\/)\/+$/u, "");
  const problem = addressProblem(url);
  if (problem !== undefined) fail(`the address ${problem}`);
  return url;
}

/** One request with a key; the key is only in the Authorization header. Errors carry the code, never the key. */
export async function api(apiUrl, key, method, path, body, extraHeaders = {}) {
  const headers = { Authorization: `Bearer ${key}`, "User-Agent": "mirabase-team", ...extraHeaders };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (method === "POST" && headers["Idempotency-Key"] === undefined) headers["Idempotency-Key"] = `mirabase-team-${randomUUID()}`;
  let response;
  try {
    response = await fetch(`${apiUrl}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(20_000) });
  } catch (error) {
    return { ok: false, status: 0, code: error instanceof Error ? error.name : "network_error" };
  }
  const text = await response.text();
  let json;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = undefined;
  }
  return { ok: response.ok, status: response.status, json, code: json?.error?.code, message: json?.error?.message };
}

const explain = (result) => `HTTP ${result.status}${result.code ? ` ${result.code}` : ""}${result.message ? `: ${String(result.message).slice(0, 200)}` : ""}`;

/** The Space reference the API takes: a Space id as given, anything else as `ext:<id>`. */
const spaceRef = (space) => (/^(ext:|default$|[a-z]{2,5}_[A-Za-z0-9]+$)/u.test(space) ? space : `ext:${space}`);

// ---------- init ----------

async function init(opts) {
  if (typeof opts.space !== "string") fail("--space <Space id or ext:<your id>> is required");
  const apiUrl = apiUrlOf(opts);
  // It ends with `assign`: what stops that one stops this before it creates keys.
  if (opts["no-assign"] !== true) orFail(() => refuseOwnServers(resolve(typeof opts.dir === "string" ? opts.dir : process.cwd()), [...(opts.mcp === "none" ? [] : ["mcp"]), ...(opts.codex === true ? ["codex"] : [])], false, [apiUrl]));
  const key = adminKey(opts);
  const roles = String(typeof opts.roles === "string" ? opts.roles : "lead,worker,reviewer,reader").split(",").map((r) => r.trim()).filter(Boolean);
  for (const role of roles) if (ROLES[role] === undefined) fail(`unknown role ${role}; the roles are ${Object.keys(ROLES).join(", ")}`);

  const who = await api(apiUrl, key, "GET", "/v2/whoami");
  if (!who.ok) fail(`the administrator key was refused (${explain(who)})`);
  if (!who.json?.principal?.roles?.includes("tenant_admin")) fail("the administrator key is not a tenant administrator's key; it cannot create principals and keys");
  // G1: an engine that names principals returns display_name on whoami; older engines reject the field on create.
  const namesPrincipals = Object.hasOwn(who.json.principal ?? {}, "display_name") || Object.hasOwn(who.json, "display_name");

  const ref = spaceRef(opts.space);
  let space;
  if (ref.startsWith("ext:")) {
    space = await api(apiUrl, key, "PUT", `/v2/spaces/${encodeURIComponent(ref)}`, { name: ref.slice(4) });
  } else {
    space = await api(apiUrl, key, "GET", `/v2/spaces/${encodeURIComponent(ref)}`);
  }
  if (!space.ok || typeof space.json?.id !== "string") fail(`the Space ${opts.space} could not be found or created (${explain(space)})`);
  const spaceId = space.json.id;
  const record = readJson(teamRecordFile(spaceId)) ?? { space: spaceId, api_url: apiUrl, roles: {} };
  const names = readJson(principalsFile(spaceId)) ?? {};
  const days = Number(opts["expires-days"] ?? 90);
  const expiresAt = Number.isFinite(days) && days > 0 ? new Date(Date.now() + days * 86_400_000).toISOString() : undefined;
  record.api_url = apiUrl;
  // The record is written after every role, so a failure part-way leaves a record of what exists (and the next `init`
  // reuses it instead of creating the principals and keys again).
  const save = () => {
    record.updated_at = new Date().toISOString();
    writeRecord(teamRecordFile(spaceId), record);
    writeRecord(principalsFile(spaceId), names);
  };
  const done = [];
  const failRole = (role, message) => {
    const dir = resolve(typeof opts.dir === "string" ? opts.dir : process.cwd());
    const stale = findAgent(dir);
    const staleNote = stale !== undefined && stale.agent.space !== spaceId ? ` ${stale.file} still names Space ${stale.agent.space}; it was not changed.` : "";
    fail(`${message}. Set up so far: ${done.length ? done.join(", ") : "no role"} (recorded in ${teamRecordFile(spaceId)}); no checkout was assigned.${staleNote} Fix the cause and run the same \`${SELF} init\` again: it reuses what was set up.`);
  };

  for (const role of roles) {
    const spec = ROLES[role];
    const label = `${role} (${spaceFolder(opts.space)})`.slice(0, 64);
    let principalId = record.roles[role]?.principal_id;
    if (principalId === undefined) {
      let created = await api(apiUrl, key, "POST", "/v2/principals", { kind: "agent", grant_capabilities: spec.capabilities, ...(namesPrincipals ? { display_name: role } : {}) });
      if (!created.ok && namesPrincipals && created.status === 422) created = await api(apiUrl, key, "POST", "/v2/principals", { kind: "agent", grant_capabilities: spec.capabilities });
      if (!created.ok || typeof created.json?.id !== "string") failRole(role, `could not create the ${role} principal (${explain(created)})`);
      principalId = created.json.id;
      record.roles[role] = { ...(record.roles[role] ?? {}), principal_id: principalId };
      names[principalId] = { role, display_name: role };
      save();
    } else if (namesPrincipals) {
      const named = await api(apiUrl, key, "PATCH", `/v2/principals/${encodeURIComponent(principalId)}`, { display_name: role });
      if (!named.ok) warn(`could not set the ${role} principal's display name (${explain(named)})`);
    }
    const member = { ...spec.member, ...(role === "worker" && typeof opts["worker-write-root"] === "string" ? { write_root: opts["worker-write-root"] } : {}) };
    const joined = await api(apiUrl, key, "PUT", `/v2/spaces/${encodeURIComponent(spaceId)}/members/${encodeURIComponent(principalId)}`, member);
    if (!joined.ok) failRole(role, `could not add the ${role} principal to the Space (${explain(joined)})`);
    const file = roleKeyFile(spaceId, role);
    let keyId = record.roles[role]?.key_id;
    // A key from an earlier run is reused only while the engine still takes it (it may have been revoked or expired
    // since); otherwise a new one is issued for the same principal.
    if (keyId !== undefined && existsSync(file) && !(await keyStillWorks(apiUrl, file))) {
      warn(`the ${role} key ${keyId} from an earlier run is no longer accepted; issuing a new one`);
      keyId = undefined;
    }
    if (keyId === undefined || !existsSync(file)) {
      const issued = await api(apiUrl, key, "POST", "/v2/api-keys", {
        actor_id: principalId, name: `mirabase-team ${label}`, grant_capabilities: spec.capabilities, allowed_space_ids: [spaceId], ...(expiresAt ? { expires_at: expiresAt } : {}),
      });
      if (!issued.ok || typeof issued.json?.token !== "string") failRole(role, `could not issue the ${role} key (${explain(issued)})`);
      writeSecretFile(file, `MIRABASE_API_KEY=${issued.json.token}\n`);
      keyId = issued.json.id;
    }
    record.roles[role] = { principal_id: principalId, key_id: keyId, key_file: file, ...(expiresAt ? { expires_at: expiresAt } : {}) };
    names[principalId] = { role, display_name: role };
    save();
    done.push(role);
    say(`${role}: principal ${principalId}, key ${keyId}, key file ${file}`);
  }
  save();

  if (opts["require-if-match"] === true) {
    const set = await api(apiUrl, key, "PATCH", `/v2/spaces/${encodeURIComponent(spaceId)}`, { require_if_match_for_agents: true });
    if (set.ok) say("Agents in this Space must now send If-Match to overwrite an existing file.");
    else warn(`could not turn on require_if_match_for_agents (${explain(set)}); this engine may not support it yet`);
  }
  if (!namesPrincipals) warn("this engine does not name principals yet: the hooks show roles from the local record instead");
  say(`Space ${spaceId} is ready for ${roles.join(", ")}.`);
  if (opts["no-assign"] !== true) {
    const role = typeof opts.assign === "string" ? opts.assign : roles.includes("lead") ? "lead" : roles[0];
    assign({ ...opts, role, space: spaceId, "api-url": apiUrl });
  }
}

/** Whether the key in a role's key file is still accepted (whoami). A file that cannot be read counts as not working. */
async function keyStillWorks(apiUrl, file) {
  let token;
  try {
    token = readKeyFile(file);
  } catch {
    return false;
  }
  const who = await api(apiUrl, token, "GET", "/v2/whoami");
  return who.ok || (who.status !== 401 && who.status !== 403);
}

// ---------- join ----------

/** The settings of a key file: `MIRABASE_API_KEY`, and optionally `MIRABASE_API_URL` and `MIRABASE_SPACE`. */
function readKeySettings(file) {
  let key;
  try {
    key = readKeyFile(file);
  } catch (error) {
    fail(`--key-file: ${error instanceof Error ? error.message : "cannot be read"}`);
  }
  if (key.startsWith("mb_manage_")) fail("this is a management key (mb_manage_…): it sets who can use a Space and cannot read one. Use an access key (mb_live_…)");
  const value = (name) => new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=\\s*["']?([^"'\\n]*)`, "mu").exec(readFileSync(file, "utf8"))?.[1].trim() || undefined;
  return { key, apiUrl: value("MIRABASE_API_URL"), space: value("MIRABASE_SPACE") };
}

const keyFilesOf = (name) => [MEMBER_ROLE, ...Object.keys(ROLES)].map((role) => join(teamHome(), name, `${role}.env`));

/** Every key file `init` and `join` made on this machine, of roles too. */
const madeKeyFiles = () => readdirIn(teamHome()).flatMap(keyFilesOf).filter((file) => existsSync(file));

/** Deletes the copies of keys that a killed command left behind. */
const removeOldKeyCopies = () => readdirIn(teamHome()).flatMap(keyFilesOf).forEach(removeLeftovers);

/** The key files of people who joined on this machine before. */
function storedKeyFiles() {
  const home = teamHome();
  if (!existsSync(home)) return [];
  return readdirSync(home).map((name) => join(home, name, `${MEMBER_ROLE}.env`)).filter((file) => existsSync(file));
}

async function pages(apiUrl, key, path) {
  const rows = [];
  let cursor;
  for (let page = 0; page < 10; page += 1) {
    const result = await api(apiUrl, key, "GET", `${path}?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
    if (!result.ok || !Array.isArray(result.json?.data)) return { error: result };
    rows.push(...result.json.data);
    cursor = result.json.next_cursor;
    if (!cursor) break;
  }
  return { rows };
}

const canAsk = () => process.stdin.isTTY === true && process.stdout.isTTY === true;
async function ask(question) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}

/** The Spaces of one key, each with how to connect to it. */
async function connect(settings, opts) {
  const apiUrl = apiUrlOf(opts, undefined, settings.apiUrl);
  const who = await api(apiUrl, settings.key, "GET", "/v2/whoami");
  if (who.status === 401) fail(`${apiUrl} refused the key: it is wrong, revoked or expired. Ask for a new key file`);
  if (!who.ok || typeof who.json?.principal?.id !== "string") fail(`${apiUrl} did not answer as Mirabase (${explain(who)})`);
  const listed = await pages(apiUrl, settings.key, "/v2/spaces");
  if (listed.error) fail(`the Spaces of this key could not be listed (${explain(listed.error)})`);
  return { ...settings, apiUrl, who: who.json, spaces: listed.rows.filter((s) => typeof s?.id === "string") };
}

const spaceName = (space) => oneLine(space.name ?? space.external_id ?? space.id, 60);
const spaceList = (spaces) => spaces.map((s) => `  ${spaceName(s)}  (${s.external_id ? `ext:${oneLine(s.external_id, 80)}` : s.id})`).join("\n");

/** The one Space this folder will use: named, or the only one. Never guessed. */
async function chooseSpace(found, opts, dir) {
  const seen = new Set();
  const all = found.flatMap((from) => from.spaces.map((space) => ({ space, from }))).filter(({ space, from }) => {
    const known = seen.has(`${from.apiUrl} ${space.id}`);
    seen.add(`${from.apiUrl} ${space.id}`);
    return !known;
  });
  if (all.length === 0) fail("this key reaches no Space yet. Ask the person who gave it to you to add you to one");
  const spaces = all.map((c) => c.space);
  const pick = (ref) => all.find((c) => c.space === findSpace(spaces, ref));
  const typed = (ref) => {
    const meant = findSpacesTyped(spaces, ref);
    if (meant.length > 1) fail(`${oneLine(ref, 80)} can mean ${meant.length} Spaces. Choose one:\n${spaceList(meant)}`);
    return all.find((c) => c.space === meant[0]);
  };
  const fromFile = found.length === 1 ? found[0].space : undefined;
  const suggested = suggestedSpace(dir);
  if (typeof opts.space === "string") return typed(opts.space) ?? fail(`this key does not reach a Space called ${oneLine(opts.space, 80)}. It reaches:\n${spaceList(spaces)}`);
  const named = fromFile === undefined ? undefined : pick(fromFile) ?? fail(`the key file names the Space ${oneLine(fromFile, 80)}, which this key does not reach. It reaches:\n${spaceList(spaces)}`);
  const proposed = suggested === undefined ? undefined : pick(suggested);
  if (named !== undefined && proposed !== undefined && named !== proposed) {
    fail(`the key file names ${nameOf(named.space)} and this repository suggests ${nameOf(proposed.space)}. Choose one with --space`);
  }
  if (named !== undefined) return named;
  if (all.length === 1) return all[0];
  if (!canAsk()) fail(`this key reaches ${all.length} Spaces. Choose the one for this folder with --space:\n${spaceList(spaces)}${proposed ? `\nThis repository suggests ${nameOf(proposed.space)}.` : ""}`);
  say(`Which Space should this folder use?\n${spaceList(spaces)}`);
  const answer = await ask(proposed ? `Space [${spaceName(proposed.space)}]: ` : "Space: ");
  return (answer === "" ? proposed : typed(answer)) ?? fail("no such Space; nothing was changed");
}

/** The person's short name: given, kept from before, their own when it fits, or asked for once. */
async function choosePerson(who, opts) {
  if (typeof opts.name === "string") return { person: shortPersonName(opts.name) ?? fail("--name takes a short name in letters and digits, such as amy") };
  const saved = savedPersonName(who.principal.id);
  if (saved !== undefined) return { person: saved };
  const display = who.principal.display_name ?? who.display_name;
  const own = shortPersonName(display);
  if (own !== undefined) return { person: own };
  if (canAsk()) {
    const answer = shortPersonName(await ask("A short name for you in letters and digits, shown to teammates (such as amy): "));
    if (answer !== undefined) return { person: answer };
  }
  return { person: fallbackPersonName(who.principal.id), unnamed: true };
}

/**
 * Remembers files as they are, so a join or a leave that fails half-way changes nothing. What it returns puts them back,
 * each one it can, and says how that went, as the end of a sentence.
 */
function snapshot(files) {
  // Other processes record their folders in this one at the same time: only what this command changed in it goes back.
  const undoRecord = checkoutsUndo();
  const before = files.filter((file) => file !== checkoutsFile()).map((file) => ({ file, text: existsSync(file) ? readFileSync(file) : undefined, mode: existsSync(file) ? statSync(file).mode & 0o777 : undefined }));
  const missing = new Set();
  for (const file of files) for (let dir = dirname(file); !existsSync(dir); dir = dirname(dir)) missing.add(dir);
  return () => {
    const failed = [];
    try {
      for (const at of undoRecord()) failed.push(`${checkoutsFile()} (another process changed the entry of ${at})`);
    } catch {
      failed.push(checkoutsFile());
    }
    for (const { file, text, mode } of before) {
      try {
        if (text === undefined) {
          if (existsSync(file)) unlinkSync(realpathSync(file));
        } else if (!existsSync(file) || !readFileSync(file).equals(text)) {
          mkdirSync(dirname(file), { recursive: true });
          writeWhole(file, text, mode);
        }
      } catch {
        failed.push(file);
      }
    }
    for (const dir of [...missing].sort((a, b) => b.length - a.length)) {
      try {
        rmdirSync(dir);
      } catch {
        // Never made, or something else is in it.
      }
    }
    return failed.length === 0 ? "so everything was put back" : `and these files could not be put back: ${failed.join(", ")}`;
  };
}

/** Runs `step`, which changes some of `files`. When it fails they are put back, and `what` says what could not be done. */
function orPutBack(files, what, step) {
  const restore = snapshot(files.filter(Boolean));
  try {
    return step();
  } catch (error) {
    return fail(`${what}, ${restore()}: ${error instanceof Error ? error.message : "error"}`);
  }
}

const codexInstalled = () => existsSync(join(process.env.CODEX_HOME || join(homedir(), ".codex"))) || (process.env.PATH ?? "").split(delimiter).some((dir) => dir !== "" && existsSync(join(dir, "codex")));

/** Connects this folder to one Space with a person's own key: checks first, then writes, then says who, where and what. */
async function joinTeam(opts) {
  const start = resolve(typeof opts.dir === "string" ? opts.dir : process.cwd());
  if (!existsSync(start)) fail(`${start} does not exist`);
  const top = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd: start, encoding: "utf8" }).stdout?.trim();
  const dir = resolve(top || start);
  if (dir === homedir()) fail("run this in a project folder, not in your home folder");
  if (opts.no === true) {
    const declined = declineSuggestion(start);
    say(declined === undefined ? "This folder suggests no Space. Nothing was changed." : `Noted: this folder does not use ${quoted(declined, 80)}. You are not asked again on this computer, unless the repository suggests another one.`);
    return;
  }

  const main = typeof opts.project === "string" && typeof opts.dir !== "string" ? projectWithoutTools(dir, opts.project) : undefined;
  if (main !== undefined) fail(`This session is in a worktree but reads its settings and tools from the main folder ${main}. Nothing was changed. Run the command again with \`--dir "${main}"\` to join the main folder. Its worktrees then join automatically.`);
  const codex = opts["no-codex"] !== true && codexInstalled();
  orFail(checkoutsToChange);
  const files = typeof opts["key-file"] === "string" ? [resolve(opts["key-file"])] : storedKeyFiles();
  if (files.length === 0) fail("--key-file <your key file> is needed: the file with MIRABASE_API_KEY=… that you were given (chmod 600)");
  const keys = files.map(readKeySettings);
  orFail(() => refuseOwnServers(dir, ["mcp", ...(codex ? ["codex"] : [])], true, keys.map((from) => apiUrlOf(opts, undefined, from.apiUrl))));
  removeOldKeyCopies();
  const found = [];
  for (const from of keys) found.push(await connect(from, opts));
  const { space, from } = await chooseSpace(found, opts, dir);
  const read = await api(from.apiUrl, from.key, "GET", `/v2/spaces/${encodeURIComponent(space.id)}/tree?path=%2F&limit=1`);
  if (!read.ok) fail(`${nameOf(space)} could not be read with this key (${explain(read)})`);
  const members = await pages(from.apiUrl, from.key, `/v2/spaces/${encodeURIComponent(space.id)}/members`);
  const { person, unnamed } = await choosePerson(from.who, opts);

  const keyFile = roleKeyFile(space.id, MEMBER_ROLE);
  const earlierKey = joinedCheckout(dir)?.record?.key_file;
  const result = orPutBack([...setupFiles(dir), excludeFile(dir), keyFile, personFile(), checkoutsFile(), hookShimFile()], "could not write the settings", () => {
    writeSecretFile(keyFile, `MIRABASE_API_KEY=${from.key}\nMIRABASE_API_URL=${from.apiUrl}\nMIRABASE_SPACE=${space.id}\n`);
    if (!unnamed) savePersonName(from.who.principal.id, person);
    return assignCheckout({ dir, space: space.id, spaceName: spaceName(space), role: MEMBER_ROLE, person, apiUrl: from.apiUrl, keyFile, hooks: opts.hooks === "plugin" ? "plugin" : "settings", mcp: "helper", codex });
  });

  const readers = members.rows?.length;
  // Such a member cannot write the notes that others look at: they lie outside the folder.
  const folder = typeof space.write_root === "string" ? space.write_root : undefined;
  const readOnly = space.access_role === "viewer" || !(from.who.effective_capabilities ?? []).includes("knowledge:write");
  say(`Joined: you are ${person} (${result.agent.instance}) in ${nameOf(space)}${readers ? `, ${readers} member${readers === 1 ? "" : "s"}` : ""}. On in this folder: shared memory, what others change${readOnly || !top ? "" : ", a warning when two people edit one file"}.`);
  if (!top) say("This folder is not in a git repository, so you are not warned when two people edit one file here. Files in the Space itself are still protected.");
  if (readOnly) say("This key can only read: your notes and edits are not shared.");
  else if (folder !== undefined) say(`You write only in ${folder}. You are warned about other people's edits, but they are not told which files you edit, and no note is left when a session ends: tell them yourself.`);
  else if (readers !== 1) say("Members can see your name here, the files you edit, and, for a session that edited files, a note naming those files. MIRABASE_HANDOFF=off leaves the note out. Your questions and answers are not shared unless you set MIRABASE_CAPTURE=on.");
  say(`Start a new session here. Accept the one-time prompt from Claude Code to use this folder's \`mirabase\` server.${codex ? ` Codex: start it with \`${SELF} run -- codex\`, and accept its hooks when it asks.` : ""}`);
  if (earlierKey !== undefined && madeKeyFiles().includes(earlierKey) && !keysInUse().has(earlierKey)) sayUnusedKey(earlierKey);
  if (unnamed) warn(`your name does not fit in letters and digits, so you are shown as ${person}. Run this again with --name <short name> to change it.`);
  if (Array.isArray(from.who.principal.roles) && from.who.principal.roles.includes("tenant_admin") && !Array.isArray(from.who.key?.allowed_space_ids)) warn("this key can do everything in the account. Ask for one limited to your Spaces.");
  for (const w of result.warnings) warn(w);
}

// ---------- leave ----------

/** One folder out: its files are put back when a write fails. `before` as in unassignCheckout. */
function leaveFolder(found, before) {
  // With --all, a worktree that left just before can have handed its lines of info/exclude to this one.
  const record = readCheckouts()[found.at] ?? found.record;
  return orPutBack([...setupFiles(found.root), ...Object.values(record.linked ?? {}), excludeFile(found.root), checkoutsFile()], `could not change the settings of ${found.root}`,
    () => unassignCheckout({ ...found, record }, process.env, before));
}

/**
 * Takes this folder out of its team, or with `--all` every folder this computer joined: the entries `join` and `assign`
 * wrote. The Space, its files and the key itself (on the server) stay. `--delete-key` also deletes this folder's key
 * file when this tool made it and no folder uses it any more, also when the folder left before; with `--all` those of
 * every role. `--delete-key <file>` deletes that one key file and nothing else.
 */
async function leave(opts) {
  const all = Object.entries(orFail(checkoutsToChange)).filter(([, r]) => isJoined(r));
  removeOldKeyCopies();
  if (typeof opts["delete-key"] === "string") {
    deleteNamedKey(resolve(opts["delete-key"]));
    return;
  }
  const deleting = opts["delete-key"] === true;
  let folders;
  if (opts.all === true) folders = all.map(([at, record]) => ({ root: at, at, record, agent: findAgent(at)?.agent }));
  else {
    const dir = resolve(typeof opts.dir === "string" ? opts.dir : process.cwd());
    const found = joinedCheckout(dir);
    if (found?.untrusted) {
      const tracked = spawnSync("git", ["ls-files", "--error-unmatch", AGENT_FILE], { cwd: found.root }).status === 0;
      fail(tracked ? `${found.file} was not made on this computer: it came with the repository and is already ignored. Nothing was changed`
        : `${found.file} was not created for this folder on this computer, so the hooks already ignore it. Nothing was changed. If this folder is a copy of a joined folder, its .mcp.json can still use that folder's key. To disconnect this copy, delete .mirabase/agent.json and remove the \`mirabase\` server from .mcp.json and .codex/config.toml.`);
    }
    if (found === undefined) {
      // The key this folder used, kept when it left.
      const kept = nearestRecord(dir)?.[1].left_key;
      const mine = deleting && storedKeyFiles().includes(kept) && !keysInUse().has(kept);
      say(`${dir} has not joined a Space.${mine ? "" : " Nothing was changed."}`);
      if (mine) deleteKey(kept);
      if (deleting) sayUnusedKeys();
      return;
    }
    folders = [found];
  }
  const before = joinedFolders();
  const keys = new Set();
  const left = [];
  const failed = [];
  let done = 0;
  for (const found of folders) {
    const { root: top, at, record } = found;
    if (typeof record.key_file === "string") keys.add(record.key_file);
    const there = existsSync(top);
    const joined = there ? teamSettings(top) : undefined;
    let result;
    try {
      result = leaveFolder(found, before);
    } catch (error) {
      if (opts.all !== true || !(error instanceof Failure)) throw error;
      warn(error.message);
      failed.push(top);
      continue;
    }
    const { changed, others, own, shared } = result;
    if (joined !== undefined) left.push(withTeam(settings(), joined));
    if (there) {
      done += 1;
      say(`Left ${record.space_name === undefined ? spaceLabel(record.space) : quoted(record.space_name, 60)} (${top}).${changed.length === 0 ? "" : ` Removed from ${changed.join(", ")}.`}`);
    } else say(`${top} is missing. Removed its entry from ${[checkoutsFile(), ...changed].join(" and ")}.`);
    for (const server of own) say(`${serverPlace(server.rel, server)} still has a \`mirabase\` server that this plugin did not write or that was edited afterward. It was left unchanged.`);
    // With --all that folder leaves in the same run and says so itself.
    if (opts.all !== true) for (const to of new Set(shared.map((s) => s.to))) {
      const rels = shared.filter((s) => s.to === to).map((s) => s.rel);
      say(rels.length === 1 ? `${rels[0]} is shared with ${to}, which is still joined. The Mirabase entry stays until you run \`leave\` there.` : `${rels.slice(0, -1).join(", ")} and ${rels.at(-1)} are shared with ${to}, which is still joined. The Mirabase entries stay until you run \`leave\` there.`);
    }
    if (opts.all !== true && others.length > 0) say(`Still joined, worktrees of the same repository:\n${others.map((o) => `  ${o}`).join("\n")}`);
    // Codex runs hooks in a worktree when that has a `.codex` folder, and takes them from the main folder.
    const noHooks = opts.all !== true && there && changed.includes(".codex/hooks.json") ? others.filter((o) => mainFolder(o) === realpathSync(top) && existsSync(join(o, ".codex"))) : [];
    if (noHooks.length > 0) say(`In a worktree, Codex runs only the main folder's hooks, so Mirabase hooks no longer run in Codex in these worktrees:\n${noHooks.map((o) => `  ${o}`).join("\n")}\nJoin the main folder again to restore them.`);
  }
  // Before the key goes: a session still open in the folder does not release what it was editing any more.
  const released = await Promise.all(left.map((config) => releaseCheckout({ ...config, deadline: Date.now() + RELEASE_MS }).catch(() => false)));
  const waiting = left.filter((config, i) => !released[i] && config.apiKey !== "");
  if (waiting.length > 0) say(`Could not notify the Space that you stopped editing here. For up to ${Math.max(...waiting.map((c) => Math.max(c.team.leaseMinutes, c.team.recentMinutes)))} minutes, others may still be warned about files you edited.`);
  if (opts.all === true) {
    // Read again: leaving a worktree while its main folder is still joined records that it stays out.
    for (const [top, record] of Object.entries(readCheckouts())) if (!isJoined(record)) orFail(() => noteLeft(top));
    if (folders.length === 0) {
      if (existsSync(hookShimFile())) unlinkSync(hookShimFile());
      say("No folder on this computer has joined a Space.");
    }
    // A key file can stay behind from a folder that left earlier, or from a role no folder took.
    for (const file of madeKeyFiles()) keys.add(file);
  }
  const used = keysInUse();
  // Only files this tool wrote: a key file the user named with `assign --key-file` is theirs.
  const made = madeKeyFiles();
  for (const file of [...keys].filter((key) => made.includes(key))) {
    if (used.has(file)) say(`Your key stays in ${file}: other folders use it.`);
    else if (deleting) deleteKey(file);
    else if (basename(file) === `${MEMBER_ROLE}.env`) {
      say(`Kept your key in ${file}. Run \`leave ${opts.all === true ? "--all " : ""}--delete-key\` to delete it.`);
      // Remembered for that command, which can come later.
      const root = opts.all === true ? "" : folders[0].root;
      if (existsSync(root)) orFail(() => noteLeft(root, file));
    } else say(`Kept the ${basename(file, ".env")} key in ${file} for \`assign\`.`);
  }
  sayUnusedKeys(keys);
  if (opts.all === true && deleting) {
    const records = readdirIn(teamHome()).map((name) => join(teamHome(), name, "team.json")).filter((file) => existsSync(file));
    for (const file of records) say(`Kept ${file}. It contains no keys; \`revoke\` reads it to know which keys to revoke.`);
  }
  if (done > 0) {
    say("Everything in the Space stays there. Open sessions keep their mira.* tools until closed.");
    if (opts.all === true && existsSync(hookShimFile())) say(`Open sessions may still start ${hookShimFile()}. Delete it after they close.`);
  }
  if (failed.length > 0) fail(`these folders have not left:\n${failed.map((top) => `  ${top}`).join("\n")}`);
}

/** How long `leave` tries to release what the folder was editing. */
const RELEASE_MS = 5_000;
/** The key files that joined folders use. */
const keysInUse = () => new Set(Object.values(readCheckouts()).filter(isJoined).map((r) => r.key_file));
const readdirIn = (dir) => (existsSync(dir) ? readdirSync(dir) : []);
function deleteKey(file) {
  unlinkSync(file);
  say(`Deleted ${file}. The key still works until revoked.`);
}
const sayUnusedKey = (file) => say(`${file} also holds one of your keys, and no folder uses it. To delete it, run \`leave --delete-key "${file}"\`.`);
/** Names the people's keys no folder uses, except those in `named`. */
function sayUnusedKeys(named = new Set()) {
  const used = keysInUse();
  for (const file of storedKeyFiles()) if (!used.has(file) && !named.has(file)) sayUnusedKey(file);
}
function deleteNamedKey(file) {
  if (!madeKeyFiles().includes(file)) fail(`${file} is not a key file created by \`join\` or \`init\`. Nothing was changed`);
  if (keysInUse().has(file)) fail(`folders on this computer still use ${file}. Nothing was changed`);
  deleteKey(file);
}

// ---------- assign ----------

/** The Space for `assign` without `--space`: the main checkout's agent.json, else the only Space set up on this machine. */
function defaultSpace(dir) {
  const found = trustedAgent(dir);
  if (found !== undefined && !found.untrusted) return { space: found.record.space, apiUrl: found.record.api_url };
  let common = "";
  try {
    common = spawnSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: dir, encoding: "utf8" }).stdout.trim();
  } catch {
    common = "";
  }
  if (common) {
    const main = trustedAgent(dirname(common));
    if (main !== undefined && !main.untrusted) return { space: main.record.space, apiUrl: main.record.api_url };
  }
  const home = teamHome();
  const spaces = existsSync(home) ? readdirSync(home).filter((name) => existsSync(join(home, name, "team.json"))) : [];
  if (spaces.length === 1) {
    const record = readJson(join(home, spaces[0], "team.json"));
    return { space: record.space, apiUrl: record.api_url };
  }
  return fail("--space is required (no team set up for this checkout, and not exactly one on this machine)");
}

function assign(opts) {
  const dir = resolve(typeof opts.dir === "string" ? opts.dir : process.cwd());
  const role = typeof opts.role === "string" ? opts.role : fail("--role is required");
  const known = typeof opts.space === "string" ? { space: opts.space, apiUrl: undefined } : defaultSpace(dir);
  const apiUrl = apiUrlOf(opts, known.apiUrl ?? readJson(teamRecordFile(known.space))?.api_url);
  const settingsMode = opts.settings === "shared" ? "shared" : "local";
  // A key file of your own instead of the one `init` issued; it must already be private to you.
  let keyFile;
  if (typeof opts["key-file"] === "string") {
    keyFile = resolve(opts["key-file"]);
    const problem = keyFileProblem(keyFile);
    if (problem !== undefined) fail(`--key-file: ${problem}`);
  }
  const usedKeyFile = keyFile ?? roleKeyFile(known.space, role);
  const missing = keyFileProblem(usedKeyFile);
  if (missing !== undefined) fail(`${role}: ${missing} (${usedKeyFile}); nothing was changed. Run \`${SELF} init\` or \`rotate --role ${role}\`, or \`${SELF} join --key-file <file>\` with a key of your own`);
  const before = trustedAgent(dir);
  const mcp = ["helper", "env", "none"].includes(opts.mcp) ? opts.mcp : "helper";
  orFail(() => refuseOwnServers(dir, [...(mcp === "none" ? [] : ["mcp"]), ...(opts.codex === true ? ["codex"] : [])], false, [apiUrl]));
  const top = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd: dir, encoding: "utf8" }).stdout?.trim() || dir;
  const result = orPutBack([...setupFiles(top), excludeFile(dir), checkoutsFile(), hookShimFile()], "could not write the settings", () => assignCheckout({
    dir, space: known.space, role, apiUrl,
    name: typeof opts.name === "string" ? opts.name : undefined,
    keyFile,
    hooks: opts.hooks === "plugin" ? "plugin" : "settings",
    settings: settingsMode,
    mcp,
    codex: opts.codex === true,
    worktreeHook: opts["worktree-hook"] === true,
    worktreeRole: typeof opts["worktree-role"] === "string" ? opts["worktree-role"] : undefined,
  }));
  if (before?.untrusted) warn(`${before.file} was not assigned on this machine (it may have come with the repository). It was replaced.`);
  say(`${result.top}: ${result.agent.instance} in Space ${result.agent.space}`);
  say(`wrote ${result.written.join(", ")}${result.excluded ? "; .mirabase/ is excluded from git on this machine" : ""}`);
  for (const w of result.warnings) warn(w);
  if (opts.codex === true) say(`Codex: start it with \`${SELF} run -- codex\` so its MCP server gets MIRABASE_API_KEY.`);
}

// ---------- key, run ----------

function checkoutKey(opts) {
  const dir = resolve(typeof opts.dir === "string" ? opts.dir : process.cwd());
  const found = trustedAgent(dir);
  if (found === undefined) fail(`${dir} has not joined a team (no ${AGENT_FILE}); run \`${SELF} join\` or \`assign\``);
  if (found.untrusted) fail(`${found.file} was not assigned on this machine; run \`${SELF} join\` or \`assign\` here first`);
  const file = typeof found.record.key_file === "string" ? found.record.key_file : roleKeyFile(found.record.space, found.record.role);
  try {
    return readKeyFile(file);
  } catch (error) {
    return fail(`${error instanceof Error ? error.message : "the key file cannot be read"} (${file})`);
  }
}

function key(opts) {
  const format = opts.format === "env" ? "env" : opts.format === "header" ? "header" : fail("--format header|env is required");
  // The key is for the program reading this output; a terminal is a person's screen and its scrollback.
  if (process.stdout.isTTY && opts.force !== true) fail(`refusing to print a key to a terminal; pipe it, or use \`eval "$(${SELF} key --format env)"\``);
  const value = checkoutKey(opts);
  if (format === "header") process.stdout.write(`${JSON.stringify({ Authorization: `Bearer ${value}` })}\n`);
  else process.stdout.write(`export MIRABASE_API_KEY='${value.replace(/'/gu, "")}'\n`);
}

function run(opts) {
  const command = opts.rest ?? [];
  if (command.length === 0) fail(`usage: ${SELF} run [--dir <checkout>] -- <command…>`);
  const value = checkoutKey(opts);
  const child = spawnSync(command[0], command.slice(1), { stdio: "inherit", env: { ...process.env, MIRABASE_API_KEY: value } });
  if (child.error) fail(`could not start ${oneLine(command[0], 80)} (${child.error.code ?? child.error.name})`);
  process.exitCode = child.status ?? 1;
}

// ---------- rotate, revoke ----------

function roleRecord(opts) {
  const role = typeof opts.role === "string" ? opts.role : fail("--role is required");
  const dir = resolve(typeof opts.dir === "string" ? opts.dir : process.cwd());
  const space = typeof opts.space === "string" ? opts.space : defaultSpace(dir).space;
  const record = readJson(teamRecordFile(space));
  const entry = record?.roles?.[role];
  if (entry === undefined) fail(`no ${role} key is recorded for Space ${space}; run \`${SELF} init\``);
  return { role, space, record, entry };
}

async function rotate(opts) {
  const { role, space, record, entry } = roleRecord(opts);
  const apiUrl = apiUrlOf(opts, record.api_url);
  const rotated = await api(apiUrl, adminKey(opts), "POST", `/v2/api-keys/${encodeURIComponent(entry.key_id)}/rotate`);
  if (!rotated.ok || typeof rotated.json?.token !== "string") fail(`could not rotate the ${role} key (${explain(rotated)})`);
  writeSecretFile(entry.key_file ?? roleKeyFile(space, role), `MIRABASE_API_KEY=${rotated.json.token}\n`);
  record.roles[role] = { ...entry, key_id: rotated.json.id ?? entry.key_id, rotated_at: new Date().toISOString() };
  writeRecord(teamRecordFile(space), record);
  say(`${role}: rotated; key ${record.roles[role].key_id}. Sessions pick up the new key at their next hook; restart them to reconnect their MCP server.`);
}

async function revoke(opts) {
  const { role, space, record, entry } = roleRecord(opts);
  const apiUrl = apiUrlOf(opts, record.api_url);
  const revoked = await api(apiUrl, adminKey(opts), "DELETE", `/v2/api-keys/${encodeURIComponent(entry.key_id)}`);
  if (!revoked.ok && revoked.status !== 404) fail(`could not revoke the ${role} key (${explain(revoked)})`);
  const file = entry.key_file ?? roleKeyFile(space, role);
  if (existsSync(file)) unlinkSync(file);
  record.roles[role] = { ...entry, key_id: undefined, revoked_at: new Date().toISOString() };
  delete record.roles[role].key_id;
  writeRecord(teamRecordFile(space), record);
  say(`${role}: key revoked and its file removed. Run \`${SELF} init --roles ${role}\` to issue a new one.`);
}

// ---------- status ----------

/** Where a session here looks first, where it saves, and who can read that. The same facts as session start uses. */
async function sayPlace(config, joined) {
  const place = await placeOf(config);
  if (place.spaces === undefined) {
    say("spaces: the list could not be read just now");
    return;
  }
  const shown = (space, readers) => `${nameOf(space)} (${readersOf(readers)})`;
  say(`reads: ${place.spaces.length === 1 ? "the one Space this key reaches" : `all ${place.spaces.length} Spaces this key reaches`}${place.current === undefined ? "" : `, ${shown(place.current, place.readers)} first`}`);
  const own = place.own === undefined ? "asks you where, because this key has no Space of your own" : shown(place.own, place.ownReaders);
  if (joined && place.current !== undefined) say(`saves: what is for the team to ${shown(place.current, place.readers)}; what is private or unclear: ${own}`);
  else if (place.spaces.length === 1 && place.current !== undefined) say(`saves: ${shown(place.current, place.readers)}`);
  else say(`saves: where you say, or where it clearly belongs; otherwise: ${own}`);
  say(captureLine(config, place).replace(/^Mirabase plugin: /u, "").replace(/ Do not send [^.]*\.conversation\.ingest\./u, ""));
}

async function status(opts) {
  const dir = resolve(typeof opts.dir === "string" ? opts.dir : process.cwd());
  const found = trustedAgent(dir);
  if (found === undefined) {
    say(`${dir}: not part of a team (no ${AGENT_FILE}).`);
    const config = settings();
    if (config.apiKey !== "" && config.apiProblem === undefined) await sayPlace(config, false);
    return;
  }
  if (found.untrusted) {
    say(`${found.file}: not assigned on this machine, so the hooks ignore it. Run \`${SELF} assign\` here to join the team.`);
    process.exitCode = 1;
    return;
  }
  const a = { ...found.agent, ...found.record };
  say(`checkout: ${found.root}`);
  say(`instance: ${a.instance} (role ${a.role}) in Space ${spaceLabel(a.space, a.space_name)} at ${a.api_url}`);
  const hooksIn = settingsWithHook(found.root, "session-start");
  say(`hooks: ${hooksIn === undefined ? "plugin" : `settings (${hooksIn.startsWith(join(found.root, sep)) ? relative(found.root, hooksIn) : hooksIn})`}; MCP: ${a.mcp ?? "helper"}${a.codex ? "; Codex files written" : ""}`);
  const file = a.key_file ?? roleKeyFile(a.space, a.role);
  const problem = keyFileProblem(file);
  say(`key file: ${file} (${problem ?? "ok, mode 600"})`);
  if (problem !== undefined) return;
  const who = await api(apiUrlOf(opts, a.api_url), readKeyFile(file), "GET", "/v2/whoami");
  if (!who.ok) {
    say(`whoami: refused or unreachable (${explain(who)})`);
    process.exitCode = 1;
    return;
  }
  const principal = who.json?.principal ?? {};
  const name = principal.display_name ?? who.json?.display_name;
  say(`whoami: principal ${principal.id}${name ? ` ("${name}")` : ""}, capabilities ${(who.json?.effective_capabilities ?? []).join(" ")}${who.json?.key?.expires_at ? `, key expires ${who.json.key.expires_at}` : ""}`);
  await sayPlace({ ...settings(), apiUrl: apiUrlOf(opts, a.api_url), apiKey: readKeyFile(file), space: a.space, apiProblem: undefined }, true);
}

const USAGE = `Usage: node mirabase-team.mjs <command> [options]

  join    --key-file <file>     connect this folder to a Space with your own key
  status                        what this folder is connected to, and who can read it
  leave   [--all]               take this folder, or every folder, out again

With an administrator key, for several agents in roles:
  init    --space <Space> --admin-key-file <file>
  assign  --role <role>         connect a checkout or worktree as that role
  rotate, revoke  --role <role> --admin-key-file <file>

For other programs:
  run     -- <command>          start a command with this folder's key
  key     --format header|env

Every option: https://github.com/mirabase/skills#a-team-in-one-space`;

const COMMANDS = { join: joinTeam, leave, init, assign, key, run, rotate, revoke, status, whoami: status };

export async function main(argv) {
  const [command, ...rest] = argv;
  const action = COMMANDS[command ?? ""];
  if (action === undefined) {
    if (command !== undefined && !["--help", "-h", "help"].includes(command)) warn(`there is no command ${oneLine(command, 40)}`);
    say(USAGE);
    process.exitCode = command === undefined || ["--help", "-h", "help"].includes(command) ? 0 : 2;
    return;
  }
  try {
    await action(parse(rest));
  } catch (error) {
    if (!(error instanceof Failure)) throw error;
    warn(error.message);
    process.exitCode = 1;
  }
}

if (isMain(import.meta.url)) {
  await main(process.argv.slice(2));
}
