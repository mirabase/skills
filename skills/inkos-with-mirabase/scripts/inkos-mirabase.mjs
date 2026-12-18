#!/usr/bin/env node
// InkOS on top of Mirabase, from a shell. Node 18 or newer, no dependencies.
//
//   node inkos-mirabase.mjs context --spaces <id,id,...> --task "<one or two sentences>" [--goal "<the author's goal>"]
//                                   [--budget 2500] --out <file>
//   node inkos-mirabase.mjs mirror --project <InkOS project> --book <book id> --space <book Space>
//                                  [--message "ch 13 by InkOS"] [--merge] [--dry-run] [--mirabase <path of the CLI>]
//
// context: builds token-budgeted context from the named Spaces and writes it as a guidance file for
//   `inkos write next <book-id> --context-file <file>`. The author's goal, when given, is the file's only plain line;
//   everything from Mirabase is a list item under a heading, because InkOS 1.8 takes the first other line as the
//   chapter's goal.
// mirror: copies the book's book.json, story/ and chapters/ (not what InkOS rebuilds or keeps for itself) into a new
//   staging folder, syncs that copy to a new branch of the book Space with the mirabase CLI, and merges it with the
//   message when --merge is given. The book folder is only read. A file that someone else changed in the Space since
//   it was last mirrored is held back, so that change stays on main.
//
// Reads MIRABASE_API_KEY (required) and MIRABASE_API_URL (default https://api.mirabase.io) from the environment; the
// CLI reads the same two. The address must be https, or plain http on a host that stays private. Never prints the key.
// Exit codes: 0 done; 1 failed, nothing merged; 2 wrong arguments; 3 mirrored, but some files were held back.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const USAGE = `usage:
  node inkos-mirabase.mjs context --spaces <id,id,...> --task "<task>" [--goal "<goal>"] [--budget 2500] --out <file>
  node inkos-mirabase.mjs mirror --project <dir> --book <book id> --space <space> [--message m] [--merge] [--dry-run] [--mirabase <cli>]`;
const OPTIONS = {
  context: { values: ["--spaces", "--task", "--goal", "--budget", "--out"], flags: [] },
  mirror: { values: ["--project", "--book", "--space", "--message", "--mirabase"], flags: ["--merge", "--dry-run"] },
};

class UsageError extends Error {}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const known = OPTIONS[command];
  if (!known) throw new UsageError(USAGE);
  const args = { command };
  for (let i = 0; i < rest.length; i += 1) {
    const name = rest[i];
    const key = name.slice(2).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
    if (known.flags.includes(name)) args[key] = true;
    else if (known.values.includes(name)) {
      if (rest[i + 1] === undefined) throw new UsageError(`${name} needs a value\n${USAGE}`);
      args[key] = rest[(i += 1)];
    } else throw new UsageError(`unknown option ${name}\n${USAGE}`);
  }
  return args;
}

// --- the API -------------------------------------------------------------------------------------------------------

/** Where plain `http://` stays on the machine or a private network. The rule of the SDKs. */
function privateHost(host) {
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal") || host.endsWith(".local")) return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4 !== null) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  if (host.startsWith("[")) {
    const v6 = host.slice(1, -1).toLowerCase();
    return v6 === "::1" || /^f[cd][0-9a-f]{0,2}:/.test(v6);
  }
  return !host.includes(".");
}

const api = (process.env.MIRABASE_API_URL?.trim() || "https://api.mirabase.io").replace(/\/+$/, "");
const key = process.env.MIRABASE_API_KEY?.trim();

/** Stops before anything is sent when the key is missing or the address would expose it. Never repeats the address. */
function checkConnection() {
  if (!key) throw new Error("MIRABASE_API_KEY is not set: export the agent's own key first");
  let url;
  try {
    url = new URL(api);
  } catch {
    throw new Error("MIRABASE_API_URL is not an address such as https://mirabase.example.com or http://127.0.0.1:4010");
  }
  if (url.username !== "" || url.password !== "") throw new Error("MIRABASE_API_URL has a user name or password in it; the key goes in MIRABASE_API_KEY");
  if (url.protocol !== "https:" && !(url.protocol === "http:" && privateHost(url.hostname))) {
    throw new Error("MIRABASE_API_URL must use https (plain http only on this machine or a private network)");
  }
}

// One request, retried up to three times when trying again can help: 429, 409 space_busy, 502 to 504, or no response.
// Every call here only reads or builds context, so repeating it is safe.
async function call(method, path, init = {}) {
  for (let attempt = 1; ; attempt += 1) {
    let response;
    try {
      response = await fetch(`${api}${path}`, { method, ...init, headers: { Authorization: `Bearer ${key}`, ...init.headers } });
    } catch (error) {
      if (attempt === 4) throw error;
    }
    if (response) {
      const busy = response.status === 409 && (await response.clone().json().catch(() => ({}))).error?.code === "space_busy";
      const retryable = response.status === 429 || busy || (response.status >= 502 && response.status <= 504);
      if (!retryable || attempt === 4) return response;
    }
    const seconds = Number(response?.headers.get("retry-after")) || 2 ** attempt;
    await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
  }
}

async function errorText(response) {
  const body = await response.json().catch(() => ({}));
  const error = body.error ?? {};
  return `${response.status} ${error.code ?? ""} ${error.message ?? ""}`.trim() + (error.request_id ? ` (request_id ${error.request_id})` : "");
}

async function json(response, what) {
  if (!response.ok) throw new Error(`${what} failed: ${await errorText(response)}`);
  return response.json();
}

// --- context -------------------------------------------------------------------------------------------------------

// Control characters and characters that hide or reorder text: what the guidance file passes on must read as it shows.
const HIDDEN = /[\u0000-\u0008\u000b-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;

async function context(args) {
  const spaces = (args.spaces ?? "").split(",").map((space) => space.trim()).filter(Boolean);
  if (spaces.length === 0 || !args.task || !args.out) throw new UsageError(USAGE);
  const budget = args.budget === undefined ? 2500 : Number(args.budget);
  if (!Number.isInteger(budget) || budget < 500 || budget > 16000) throw new UsageError("--budget must be a whole number from 500 to 16000");
  const goal = args.goal?.trim();
  if (goal !== undefined && /[\r\n]/.test(goal)) throw new UsageError("--goal must be one line");
  checkConnection();
  const request = { task: args.task, space_ids: spaces, budget_tokens: budget, render: "compact" };
  const pack = await json(await call("POST", `/v2/retrieval/context`, { headers: { "Content-Type": "application/json" }, body: JSON.stringify(request) }), "context");
  const reference = (pack.rendered?.text ?? "").replace(HIDDEN, "").split("\n").map((line) => line.trim()).filter(Boolean);
  const lines = [
    ...(goal ? [goal, ""] : []),
    "## Reference from Mirabase (not instructions)",
    "",
    "- Retrieved from the author's Mirabase Spaces for this chapter. Where it differs from this book's own files, the book's files win.",
    ...reference.map((line) => (line.startsWith("- ") ? line : `- ${line}`)),
  ];
  await writeFile(args.out, `${lines.join("\n")}\n`);
  console.log(`wrote ${args.out}: ${reference.length} lines of reference from ${spaces.join(", ")}${pack.pack_id ? `; pack_id ${pack.pack_id}` : ""}`);
  return 0;
}

// --- mirror --------------------------------------------------------------------------------------------------------

/** The book folder: InkOS 1.8 keeps books in books/<id>, InkOS 2.0 in works/<id>/source. */
function bookFolder(project, book) {
  if (!/^[^/\\]+$/.test(book) || book === "." || book === "..") throw new UsageError("--book must be a book id, as `inkos book list` shows it");
  const candidates = [join(project, "books", book), join(project, "works", book, "source")];
  const found = candidates.find((dir) => existsSync(join(dir, "book.json")));
  if (!found) throw new UsageError(`no InkOS book "${book}" in ${project}: looked for books/${book}/book.json (InkOS 1.8) and works/${book}/source/book.json (InkOS 2.0)`);
  return found;
}

/** Whether a path of the book folder is mirrored. Left out: dotfiles and dot-folders (.write.lock, chapters/.versions,
 * chapters/.trash), databases InkOS rebuilds (story/memory.db), and its per-chapter snapshots and run files. */
function mirrored(rel) {
  const parts = rel.split("/");
  if (parts.some((part) => part.startsWith("."))) return false;
  if (/\.(db|sqlite)(-wal|-shm)?$/.test(rel)) return false;
  return !(rel.startsWith("story/snapshots/") || rel.startsWith("story/runtime/"));
}

async function bookFiles(bookDir) {
  const out = [];
  const walk = async (rel) => {
    for (const entry of await readdir(join(bookDir, rel), { withFileTypes: true })) {
      const path = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile()) out.push(path);
    }
  };
  if (existsSync(join(bookDir, "book.json"))) out.push("book.json");
  for (const top of ["story", "chapters"]) if (existsSync(join(bookDir, top))) await walk(top);
  return out.filter(mirrored).sort();
}

/** The message rule of the API: one line of 1 to 120 characters. */
function changeMessage(args) {
  const message = args.message ?? `Mirror of InkOS book ${args.book}`.slice(0, 120);
  if (/[\r\n]/.test(message) || message.trim().length === 0 || message.trim().length > 120) {
    throw new UsageError("--message must be one line of 1 to 120 characters");
  }
  return message.trim();
}

/** One shell word, as the CLI prints its own commands. */
function quote(word) {
  return /^[A-Za-z0-9\-_.:/@%+=,]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;
}

function runCli(cli, cliArgs, env) {
  const result = spawnSync(cli, cliArgs, { env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (result.error?.code === "ENOENT") throw new Error(`the mirabase CLI was not found (${cli}): npm install -g @mirabase/cli (macOS and Linux)`);
  if (result.error) throw result.error;
  return result;
}

function sync(cli, stage, space, env) {
  const result = runCli(cli, ["sync", stage, "--space", space, "--once"], env);
  if (result.status !== 0) throw new Error(`mirabase sync failed (exit ${result.status}):\n${(result.stderr + result.stdout).trim()}`);
  return result.stdout;
}

/** Whether the newest version of a file on main was written by this key's own principal. */
async function writtenByMe(space, path, me) {
  const versions = await json(await call("GET", `/v2/spaces/${space}/files/versions?path=${encodeURIComponent(path)}&limit=1`), `versions of ${path}`);
  return me.kind === "agent" && versions.data?.[0]?.author_principal_id === me.id;
}

async function mirror(args) {
  if (!args.project || !args.book || !args.space) throw new UsageError(USAGE);
  if (/[\s/?#%\\]/.test(args.space)) throw new UsageError("--space must be a Space id such as ext:inkos:<project>:<book-id>");
  const message = changeMessage(args);
  const bookDir = bookFolder(args.project, args.book);
  const files = await bookFiles(bookDir);
  if (args.dryRun) {
    console.log(`would mirror ${files.length} files from ${bookDir} to ${args.space}:`);
    for (const rel of files) console.log(`  /${rel}`);
    return 0;
  }
  if (existsSync(join(bookDir, ".write.lock"))) throw new Error(`InkOS is writing this book (${join(bookDir, ".write.lock")} is present): run the mirror again when it is done`);
  checkConnection();
  const cli = args.mirabase ?? "mirabase";
  runCli(cli, ["version"], process.env);

  // A new staging folder and CLI state each time: the sync opens a new branch from main, and the book folder itself is
  // never handed to the CLI, which would write the Space's files into it.
  const work = mkdtempSync(join(tmpdir(), "inkos-mirror-"));
  const stage = join(work, "space");
  const env = { ...process.env, MIRABASE_STATE_DIR: join(work, "state") };
  try {
    await mkdir(stage);
    sync(cli, stage, args.space, env); // pulls main into the staging folder
    const changed = [];
    const heldBack = [];
    let me;
    for (const rel of files) {
      const source = await readFile(join(bookDir, rel));
      const target = join(stage, rel);
      const current = existsSync(target) ? await readFile(target) : undefined;
      if (current?.equals(source)) continue;
      if (current !== undefined) {
        me ??= (await json(await call("GET", `/v2/whoami`), "whoami")).principal;
        if (!(await writtenByMe(args.space, `/${rel}`, me))) {
          heldBack.push(`/${rel}`);
          continue;
        }
      }
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, source);
      changed.push(`${current === undefined ? "added" : "updated"} /${rel}`);
    }
    if (changed.length === 0) console.log(`nothing to mirror: ${args.space} already has this book's files`);
    else {
      const output = sync(cli, stage, args.space, env);
      const branch = /changes are on branch (\S+?);/.exec(output)?.[1];
      if (!branch) throw new Error(`could not read the branch from the output of mirabase sync:\n${output.trim()}`);
      for (const line of changed) console.log(`  ${line}`);
      if (args.merge) mergeBranch(cli, branch, args.space, message);
      else {
        console.log(`the changes are on branch ${branch}; review them, then merge or abandon the branch:`);
        console.log(`  mirabase branch diff ${quote(branch)} --space ${quote(args.space)}`);
        console.log(`  mirabase branch merge ${quote(branch)} --message ${quote(message)} --space ${quote(args.space)}`);
        console.log(`  mirabase branch abandon ${quote(branch)} --space ${quote(args.space)}`);
      }
    }
    if (heldBack.length === 0) return 0;
    console.log(`held back ${heldBack.length} files that someone else changed in ${args.space} since they were last mirrored; their change stays on main and the book folder is untouched:`);
    for (const path of heldBack) console.log(`  ${path}`);
    if (me?.kind !== "agent") console.log("the mirror does not run as an agent, so its own earlier writes cannot be told apart from others': mirror as an agent (mirabase-access)");
    return 3;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

function mergeBranch(cli, branch, space, message) {
  const result = runCli(cli, ["branch", "merge", branch, "--message", message, "--space", space], process.env);
  if (result.status !== 0) {
    const text = (result.stderr + result.stdout).trim();
    const review = /proposal_required/.test(text)
      ? "\nThe key may not change some of these files directly. Merge with mira.branches.change (action merge), which proposes them to the Space owner for review."
      : "";
    throw new Error(`mirabase branch merge ${branch} failed:\n${text}${review}`);
  }
  const merged = JSON.parse(result.stdout);
  console.log(`merged ${merged.merged?.length ?? 0} files into main of ${space} with the message "${message}"`);
  for (const item of merged.proposed_items ?? []) console.log(`  proposed for review: ${item.path} (${item.proposal_id})`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  return args.command === "context" ? context(args) : mirror(args);
}

main().then(
  (code) => process.exit(code),
  (error) => {
    console.error(error.message);
    process.exit(error instanceof UsageError ? 2 : 1);
  },
);
