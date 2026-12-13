#!/usr/bin/env node
// mirabase-team: sets up several agents to work on one project through one Mirabase Space. No dependencies, Node 18+.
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
//   mirabase-team status [--dir <checkout>]
//
// Keys: one per role, in ~/.config/mirabase/team/<Space>/<role>.env, mode 600. The administrator key is read from a file
// (or MIRABASE_ADMIN_KEY), used for the setup calls and never written anywhere. No key is printed, except by `key`, which
// exists to hand the key to the program that reads it and refuses to write to a terminal.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import {
  addressProblem,
} from "../hooks/mirabase.mjs";
import {
  AGENT_FILE, DEFAULT_API_URL, assignCheckout, findAgent, keyFileProblem, principalsFile, readKeyFile, roleKeyFile,
  spaceFolder, teamHome, teamRecordFile, trustedAgent,
} from "../hooks/team.mjs";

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
const warn = (message) => process.stderr.write(`mirabase-team: ${message}\n`);

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

/** Writes a secret file: created with mode 600 under a temporary name, then renamed over the old one. */
export function writeSecretFile(file, text) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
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

function apiUrlOf(opts, fallback) {
  const url = String((typeof opts["api-url"] === "string" ? opts["api-url"] : "") || process.env.MIRABASE_API_URL || fallback || DEFAULT_API_URL).replace(/(?<!\/)\/+$/u, "");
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
    fail(`${message}. Set up so far: ${done.length ? done.join(", ") : "no role"} (recorded in ${teamRecordFile(spaceId)}); no checkout was assigned.${staleNote} Fix the cause and run the same \`mirabase-team init\` again: it reuses what was set up.`);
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
  const before = trustedAgent(dir);
  if (before?.untrusted) warn(`${before.file} was not assigned on this machine (it may have come with the repository); it is replaced.`);
  const result = assignCheckout({
    dir, space: known.space, role, apiUrl,
    name: typeof opts.name === "string" ? opts.name : undefined,
    keyFile,
    hooks: opts.hooks === "plugin" ? "plugin" : "settings",
    settings: settingsMode,
    mcp: ["helper", "env", "none"].includes(opts.mcp) ? opts.mcp : "helper",
    codex: opts.codex === true,
    worktreeHook: opts["worktree-hook"] === true,
    worktreeRole: typeof opts["worktree-role"] === "string" ? opts["worktree-role"] : undefined,
  });
  say(`${result.top}: ${result.agent.instance} in Space ${result.agent.space}`);
  say(`wrote ${result.written.join(", ")}${result.excluded ? "; .mirabase/ is excluded from git on this machine" : ""}`);
  const problem = keyFileProblem(result.agent.key_file);
  if (problem !== undefined) warn(`${role}: ${problem} (${result.agent.key_file}); run \`mirabase-team init\` or \`rotate --role ${role}\``);
  for (const w of result.warnings) warn(w);
  if (opts.codex === true) say("Codex: start it with `mirabase-team run -- codex` so its MCP server gets MIRABASE_API_KEY.");
}

// ---------- key, run ----------

function checkoutKey(opts) {
  const dir = resolve(typeof opts.dir === "string" ? opts.dir : process.cwd());
  const found = trustedAgent(dir);
  if (found === undefined) fail(`${dir} has not joined a team (no ${AGENT_FILE}); run \`mirabase-team assign\``);
  if (found.untrusted) fail(`${found.file} was not assigned on this machine; run \`mirabase-team assign\` here first`);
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
  if (process.stdout.isTTY && opts.force !== true) fail("refusing to print a key to a terminal; pipe it, or use `eval \"$(mirabase-team key --format env)\"`");
  const value = checkoutKey(opts);
  if (format === "header") process.stdout.write(`${JSON.stringify({ Authorization: `Bearer ${value}` })}\n`);
  else process.stdout.write(`export MIRABASE_API_KEY='${value.replace(/'/gu, "")}'\n`);
}

function run(opts) {
  const command = opts.rest ?? [];
  if (command.length === 0) fail("usage: mirabase-team run [--dir <checkout>] -- <command…>");
  const value = checkoutKey(opts);
  const child = spawnSync(command[0], command.slice(1), { stdio: "inherit", env: { ...process.env, MIRABASE_API_KEY: value } });
  process.exitCode = child.status ?? 1;
}

// ---------- rotate, revoke ----------

function roleRecord(opts) {
  const role = typeof opts.role === "string" ? opts.role : fail("--role is required");
  const dir = resolve(typeof opts.dir === "string" ? opts.dir : process.cwd());
  const space = typeof opts.space === "string" ? opts.space : defaultSpace(dir).space;
  const record = readJson(teamRecordFile(space));
  const entry = record?.roles?.[role];
  if (entry === undefined) fail(`no ${role} key is recorded for Space ${space}; run \`mirabase-team init\``);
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
  say(`${role}: key revoked and its file removed. Run \`mirabase-team init --roles ${role}\` to issue a new one.`);
}

// ---------- status ----------

async function status(opts) {
  const dir = resolve(typeof opts.dir === "string" ? opts.dir : process.cwd());
  const found = trustedAgent(dir);
  if (found === undefined) {
    say(`${dir}: not part of a team (no ${AGENT_FILE}).`);
    return;
  }
  if (found.untrusted) {
    say(`${found.file}: not assigned on this machine, so the hooks ignore it. Run \`mirabase-team assign\` here to join the team.`);
    process.exitCode = 1;
    return;
  }
  const a = { ...found.agent, ...found.record };
  say(`checkout: ${found.root}`);
  say(`instance: ${a.instance} (role ${a.role}) in Space ${a.space} at ${a.api_url}`);
  say(`hooks: ${a.hooks ?? "settings"}${a.settings_file ? ` (.claude/${a.settings_file})` : ""}; MCP: ${a.mcp ?? "helper"}${a.codex ? "; Codex files written" : ""}`);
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
}

const COMMANDS = { init, assign, key, run, rotate, revoke, status, whoami: status };

export async function main(argv) {
  const [command, ...rest] = argv;
  const action = COMMANDS[command ?? ""];
  if (action === undefined) {
    say("usage: mirabase-team init|assign|key|run|rotate|revoke|status [options]  (see the top of this file)");
    process.exitCode = command === undefined || command === "--help" || command === "-h" ? 0 : 2;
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

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname)) {
  await main(process.argv.slice(2));
}
