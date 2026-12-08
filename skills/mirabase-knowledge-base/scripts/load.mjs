#!/usr/bin/env node
// Load a folder of documents into a Mirabase Space, or bring it up to date. Node 18 or newer, no dependencies.
//
//   node load.mjs <folder> --space <space id> [--prefix /kb] [--wait]
//
// Reads MIRABASE_API_KEY (required) and MIRABASE_API_URL (default https://api.mirabase.io) from the environment.
// The address must be https, or plain http on a host that stays private (this machine, a private network).
// Prints one line per file and never prints the key. Safe to run again: unchanged files create no new version.
import { lstat, readFile, readdir, stat } from "node:fs/promises";
import { extname, join, relative, resolve, sep } from "node:path";

// The types Mirabase parses. Anything else is skipped and listed, so nothing is uploaded by surprise.
const TYPES = {
  ".md": "text/markdown", ".markdown": "text/markdown", ".txt": "text/plain", ".csv": "text/csv",
  ".html": "text/html", ".htm": "text/html", ".pdf": "application/pdf",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};
const MAX_BYTES = 16 * 1024 * 1024; // one PUT; larger files need the multipart upload API

const USAGE = "usage: node load.mjs <folder> --space <space id> [--prefix /kb] [--wait]";

function parseArgs(argv) {
  const args = { prefix: "/kb", wait: false };
  const rest = [];
  const value = (i) => {
    if (argv[i + 1] === undefined || argv[i + 1].startsWith("--")) throw new Error(`${argv[i]} needs a value\n${USAGE}`);
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--space") args.space = value(i++);
    else if (argv[i] === "--prefix") args.prefix = value(i++);
    else if (argv[i] === "--wait") args.wait = true;
    else if (argv[i].startsWith("-")) throw new Error(`unknown option ${argv[i]}\n${USAGE}`);
    else rest.push(argv[i]);
  }
  if (rest.length !== 1 || !args.space) throw new Error(USAGE);
  args.folder = rest[0];
  // A folder of its own ("/kb", "kb/" or "/docs/handbook"): the listing of what is no longer local covers that folder.
  const trimmed = args.prefix.replace(/^\/+|\/+$/g, "");
  if (trimmed === "") throw new Error("--prefix must name a folder, such as /kb");
  args.prefix = `/${trimmed}`;
  return args;
}

// Every file under the folder, skipping dotfiles and dot-folders (.env, .git) and node_modules: they are where
// secrets and build output live, and neither belongs in a knowledge base. Symbolic links are listed, not followed:
// they can point outside the folder.
async function* walk(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(path);
    else if (entry.isFile() || entry.isSymbolicLink()) yield { path, link: entry.isSymbolicLink() };
  }
}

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
  // One label, such as a service name on a container network.
  return !host.includes(".");
}

/** Why the key and the files must not be sent to this address, or undefined. The message never repeats the address. */
function addressProblem(address) {
  let url;
  try {
    url = new URL(address);
  } catch {
    return "is not an address such as https://mirabase.example.com or http://127.0.0.1:4010";
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return "must start with https:// or http://";
  if (url.username !== "" || url.password !== "") return "has a user name or password in it; the key goes in MIRABASE_API_KEY";
  if (url.protocol === "http:" && !privateHost(url.hostname)) return "uses plain http on a public host, which would send the key and the files unencrypted; use https";
  return undefined;
}

const api = (process.env.MIRABASE_API_URL?.trim() || "https://api.mirabase.io").replace(/\/+$/, "");
const key = process.env.MIRABASE_API_KEY?.trim();
const auth = { Authorization: `Bearer ${key}` };

// One request, retried up to three times when trying again can help: 429, 409 space_busy, 502 to 504, or no response.
// Every call here is safe to repeat (a PUT of the same bytes changes nothing).
async function call(method, path, init = {}) {
  for (let attempt = 1; ; attempt += 1) {
    let response;
    try {
      response = await fetch(`${api}${path}`, { method, ...init, headers: { ...auth, ...init.headers } });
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

async function processingCounts(space) {
  const response = await call("GET", `/v2/spaces/${space}/processing`);
  if (!response.ok) throw new Error(`processing status failed: ${await errorText(response)}`);
  return (await response.json()).counts;
}

async function errorText(response) {
  const body = await response.json().catch(() => ({}));
  return `${response.status} ${body.error?.code ?? ""} ${body.error?.message ?? ""} (request ${body.error?.request_id ?? "?"})`.trim();
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!key) throw new Error("set MIRABASE_API_KEY in the environment");
  const problem = addressProblem(api);
  if (problem !== undefined) throw new Error(`MIRABASE_API_URL ${problem}`);
  // The folder itself must be a real directory: a symbolic link could point anywhere. resolve() drops a trailing "/"
  // or "/.", which would otherwise make lstat look through the link.
  args.folder = resolve(args.folder);
  const root = await lstat(args.folder).catch(() => undefined);
  if (!root?.isDirectory()) throw new Error(`${args.folder} is not a directory (symbolic links are not followed)`);
  const space = encodeURIComponent(args.space);
  const counts = { created: 0, updated: 0, unchanged: 0, skipped: 0, failed: 0 };
  const local = new Set(); // every file in the folder, uploaded or not, so a skipped file is never reported as gone
  const skipped = new Set();
  const loaded = new Map(); // path -> entry id of every file in the Space after this run, to check with --wait

  for await (const { path: file, link } of walk(args.folder)) {
    const target = `${args.prefix}/${relative(args.folder, file).split(sep).join("/")}`;
    local.add(target);
    const type = TYPES[extname(file).toLowerCase()];
    const reason = link ? "a symbolic link" : !type ? "not a document type this loader uploads"
      : (await stat(file)).size > MAX_BYTES ? "over 16 MiB: use the upload API" : undefined;
    if (reason) {
      counts.skipped += 1;
      skipped.add(target);
      console.log(`skipped    ${target} (${reason})`);
      continue;
    }
    // memory_exclude=true: reference documents are searched and cited as they are; distilling them into memories
    // would spend model tokens and mix document facts into the memory meant for preferences and decisions.
    const query = new URLSearchParams({ path: target, memory_exclude: "true" });
    const response = await call("PUT", `/v2/spaces/${space}/files?${query}`, {
      headers: { "Content-Type": type },
      body: await readFile(file),
    });
    if (!response.ok) {
      counts.failed += 1;
      console.log(`failed     ${target}: ${await errorText(response)}`);
      continue;
    }
    // 201 is a new file; 200 with version_created false means the same bytes were already there.
    const result = await response.json();
    loaded.set(target, result.entry.id);
    const outcome = response.status === 201 ? "created" : result.version_created ? "updated" : "unchanged";
    counts[outcome] += 1;
    console.log(`${outcome.padEnd(10)} ${target}`);
  }

  // Files under the prefix that are no longer in the folder. Listed, never deleted: deleting is the user's call.
  const gone = [];
  for (let cursor = ""; ; ) {
    const query = new URLSearchParams({ path: args.prefix, recursive: "true", ...(cursor ? { cursor } : {}) });
    const response = await call("GET", `/v2/spaces/${space}/tree?${query}`);
    if (response.status === 404) break; // the prefix does not exist yet
    if (!response.ok) throw new Error(`listing ${args.prefix} failed: ${await errorText(response)}`);
    const page = await response.json();
    for (const node of page.data) {
      if (node.kind !== "file") continue;
      if (!local.has(node.path)) gone.push(node.path);
      // A file that was loaded before and is skipped now keeps answering from its old copy.
      else if (skipped.has(node.path)) console.log(`stale      ${node.path} (skipped now; the Space still holds an older copy)`);
    }
    if (!page.next_cursor) break;
    cursor = page.next_cursor;
  }
  for (const path of gone) console.log(`not local  ${path} (still in the Space; move it to the trash only if the user agrees)`);

  console.log(`\n${Object.entries(counts).map(([name, n]) => `${n} ${name}`).join(", ")}`);
  let incomplete = false;

  // Optionally wait until every loaded file is processed. The Space's counts say when the queue is empty; then each
  // file's own state says whether it made it (an older failure elsewhere in the Space does not count).
  if (args.wait && loaded.size > 0) {
    const deadline = Date.now() + 15 * 60 * 1000;
    for (;;) {
      const queue = await processingCounts(space);
      if (queue.queued + queue.processing === 0 || Date.now() > deadline) break;
      await new Promise((resolve) => setTimeout(resolve, 3000));
    }
    const timedOut = Date.now() > deadline;
    let ready = 0;
    for (const [path, entryId] of loaded) {
      const response = await call("GET", `/v2/entries/${encodeURIComponent(entryId)}`);
      if (!response.ok) throw new Error(`reading ${path} failed: ${await errorText(response)}`);
      const state = (await response.json()).knowledge?.state;
      if (state === "indexed") ready += 1;
      else {
        incomplete = true;
        const why = state === "failed" ? `failed: see GET /v2/entries/${entryId}/processing`
          : timedOut ? "not finished after 15 minutes" : `still ${state ?? "unknown"}`;
        console.log(`${state === "failed" ? "failed " : "pending"}    ${path} (processing ${why})`);
      }
    }
    console.log(`processed: ${ready} of ${loaded.size} files ready`);
  }
  // 0: everything uploaded (and, with --wait, searchable); 1: an upload failed, processing failed or timed out.
  process.exitCode = counts.failed > 0 || incomplete ? 1 : 0;
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 2;
});
