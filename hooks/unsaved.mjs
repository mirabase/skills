// What was said while nothing was being saved is never saved later, and everything else is. Imported by mirabase.mjs.
// No dependencies, Node 18+.
//
// "Nothing was being saved" is every time the person or the agent was told so: saving is off, others can read the Space,
// the key only reads it, is refused or missing, no Space is chosen. For each session with such a time there is one
// record, `unsaved/<session>.json`: when these times were, how far its transcript was read, and the ids of the lines
// said in them. A resumed session, a fork, a branch and a rewind repeat a line with its id, so those lines are left out
// wherever they turn up. The transcript is written after the hooks run, and a killed session runs none: whoever needs
// the ids next reads what has been added since. A record holds no text and no key.
import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync, unlinkSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

import { userRow } from "./experience.mjs";
import { whileLocked, writeAtomic } from "./team.mjs";

/** Longer than Claude Code keeps a transcript by default. Counted from the last time a transcript had one of the lines. */
const KEPT_MS = 60 * 24 * 3_600_000;
const DAY_MS = 24 * 3_600_000;

const folderOf = (config) => join(config.recordsDir, "unsaved");
const recordOf = (config, sessionId) => join(folderOf(config), `${sessionId.replace(/[^A-Za-z0-9._-]/gu, "_").slice(0, 120)}.json`);
const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 32);

/**
 * The lines of a transcript as `{ at, row, id, line }`; `id` is the same in every copy of the conversation. Codex gives
 * its lines no id, and a copy new times: there it is a digest of what the line says and of the two messages before it.
 * `last`, the digests of those two, goes on from an earlier part of the same file.
 */
function linesOf(text, last = []) {
  const lines = [];
  for (const [at, line] of text.split("\n").entries()) {
    if (line.trim() === "") continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (row === null || typeof row !== "object") continue;
    row = userRow(row);
    if (typeof row.uuid === "string") {
      lines.push({ at, row, id: row.uuid });
      continue;
    }
    const said = row.type === "response_item" ? row.payload : row.message;
    if (said === null || typeof said !== "object") continue;
    const message = said.role === "user" || said.role === "assistant";
    const what = digest(message ? [said.role, said.content] : said);
    lines.push({ at, row, id: digest([what, ...last]), line });
    if (message) last.splice(0, 2, what, ...last.slice(0, 1));
  }
  return lines;
}

let read = {};
/** The lines of a transcript, read once for each hook unless it grew; `[]` when it is not there (yet). */
export function transcriptLines(path) {
  try {
    const { size } = statSync(path);
    if (read.path !== path || read.size !== size) read = { path, size, lines: linesOf(readFileSync(path, "utf8")) };
    return read.lines;
  } catch {
    return [];
  }
}

function readRecord(file) {
  try {
    const { transcript, times, ids, read: upTo, last } = JSON.parse(readFileSync(file, "utf8"));
    return Array.isArray(times) && Array.isArray(ids) ? { transcript, times, ids, read: upTo ?? 0, last: last ?? [] } : undefined;
  } catch {
    return undefined;
  }
}

const sizeOf = (path) => {
  try {
    return statSync(path).size;
  } catch {
    return undefined;
  }
};

/**
 * The start of a time that no session start announced: just after the last reply before `seen`, the start of the first
 * hook that saw it. The message that this hook is about has an earlier time than the hook. While no reply is known,
 * everything counts as said while nothing was saved: the first message of a session has none before it, and the
 * transcript of a fork is not there yet. It is settled once there is a reply from after `seen`.
 */
function findStarts(record) {
  for (const time of record.times) {
    const seen = time[2];
    if (seen === undefined) continue;
    const replies = transcriptLines(record.transcript).filter(({ row }) => (row.payload ?? row.message)?.role === "assistant").map(({ row }) => Date.parse(row.timestamp));
    const before = replies.findLast((at) => at <= seen);
    time[0] = before === undefined ? 0 : before + 1;
    if (replies.some((at) => at > seen)) time.length = 2;
  }
}

/** Adds the ids of what the transcript got since it was last read. A line without a time counts as said while nothing was saved. */
function catchUp(record) {
  const size = record.transcript ? sizeOf(record.transcript) : undefined;
  if (size === undefined || size === record.read) return;
  if (size < record.read) Object.assign(record, { read: 0, last: [] });
  findStarts(record);
  const bytes = Buffer.alloc(size - record.read);
  const fd = openSync(record.transcript, "r");
  try {
    readSync(fd, bytes, 0, bytes.length, record.read);
  } finally {
    closeSync(fd);
  }
  // A line that is still being written is read next time.
  const whole = bytes.subarray(0, bytes.lastIndexOf(10) + 1);
  const ids = new Set(record.ids);
  for (const { row, id } of linesOf(whole.toString("utf8"), record.last)) {
    const at = Date.parse(row.timestamp);
    if (["user", "assistant", "response_item"].includes(row.type) && record.times.some(([from, to]) => !(at < from) && !(at >= (to ?? Infinity)))) ids.add(id);
  }
  record.read += whole.length;
  record.ids = [...ids];
}

function forgetOld(config) {
  for (const name of readdirSync(folderOf(config))) {
    const file = join(folderOf(config), name);
    if (Date.now() - statSync(file).mtimeMs > KEPT_MS) unlinkSync(file);
  }
}

/**
 * Keeps when nothing was being saved in this session, and which lines were said then. `told`: whether it was just said
 * that nothing is saved (true) or that it is (false); undefined in a hook that says neither. Returns whether nothing is
 * being saved now.
 */
export function followSaving(config, { sessionId, transcriptPath }, told) {
  const guess = told ?? !config.capture;
  if (!sessionId) return guess;
  const file = recordOf(config, sessionId);
  if (!guess && !existsSync(file)) return false;
  let silent = guess;
  try {
    whileLocked(file, () => {
      const record = readRecord(file) ?? { times: [], ids: [], read: 0, last: [] };
      const time = record.times.at(-1);
      const open = time !== undefined && time[1] === null;
      silent = told ?? (open || !config.capture);
      const now = Math.floor(performance.timeOrigin);
      if (transcriptPath && transcriptPath !== record.transcript) Object.assign(record, { transcript: transcriptPath, read: 0, last: [] });
      if (silent && !open) {
        // Nobody said so when saving was turned off in the settings, and this is the first hook to see it: see findStarts.
        record.times.push(told ? [now, null] : [0, null, now]);
      } else if (!silent && open) time[1] = now;
      catchUp(record);
      writeAtomic(file, record);
      forgetOld(config);
    });
  } catch {
    // Nowhere to keep it.
  }
  return silent;
}

/** What a session start says when nothing is saved, in 0.11.8 too. */
const SAYS_UNSAVED = /^Mirabase (?:plugin|team): .*(?:this conversation is not (?:being )?saved|saving conversations is turned off|nothing is saved)/mu;

/**
 * The lines that followed when a session start of 0.11.8 told the agent that nothing is saved, up to the next notice.
 * That version kept no record of it, but Claude Code keeps the notice in the transcript. It keeps the same notice only
 * once, so nothing can be told from one that falls into `times`, the times on record. Text from the Space does not count.
 */
function saidUnsaved(lines, times) {
  const ids = [];
  let silent = false;
  for (const { row, id } of lines) {
    const kept = row.type === "attachment" ? row.attachment : undefined;
    const text = kept?.hookEvent === "SessionStart" ? [kept.content].flat().join("\n").split("<mirabase-space-content>")[0] : "";
    const at = Date.parse(row.timestamp);
    if (/^Mirabase (?:plugin|team): /mu.test(text)) silent = SAYS_UNSAVED.test(text) && !times.some(([from, to]) => at >= from && at < (to ?? Infinity));
    else if (silent) ids.push(id);
  }
  return ids;
}

/** The ids of the lines of this transcript that were said while nothing was being saved, in whichever session. */
export function leftOut(config, transcriptPath) {
  const lines = transcriptLines(transcriptPath);
  const left = new Set();
  const here = new Set(lines.map((line) => line.id));
  if (here.size === 0) return left;
  let names = [];
  try {
    names = readdirSync(folderOf(config)).filter((name) => name.endsWith(".json"));
  } catch {
    // No record yet.
  }
  const times = [];
  for (const name of names) {
    const file = join(folderOf(config), name);
    try {
      let record = readRecord(file);
      if (record === undefined) continue;
      const size = record.transcript ? sizeOf(record.transcript) : undefined;
      if (size !== undefined && size !== record.read) {
        whileLocked(file, () => {
          record = readRecord(file) ?? record;
          catchUp(record);
          writeAtomic(file, record);
        });
      }
      const found = record.ids.filter((id) => here.has(id));
      // The times of another conversation say nothing about this one.
      if (found.length > 0 || record.transcript === transcriptPath) times.push(...record.times);
      for (const id of found) left.add(id);
      if (found.length > 0 && Date.now() - statSync(file).mtimeMs > DAY_MS) utimesSync(file, new Date(), new Date());
    } catch {
      // Removed meanwhile.
    }
  }
  for (const id of saidUnsaved(lines, times)) left.add(id);
  return left;
}
