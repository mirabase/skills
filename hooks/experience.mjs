// Task capture for the Mirabase experience layer. No dependencies, Node 18+. Imported by mirabase.mjs.
//
//   node mirabase.mjs experience enable    opt this project in (run it in the project directory)
//   node mirabase.mjs experience disable   opt this project out
//   node mirabase.mjs experience status    say whether this project is opted in, and what would be sent
//
// Rules this file keeps:
// - Nothing is read or sent before an explicit `experience enable` for the project. Consent fails closed: a missing,
//   unreadable or unrecognized consent file, `MIRABASE_CAPTURE=off`, or no API key means no capture.
// - Only an allow-list leaves the machine (`SENT_FIELDS`): the prompt, tool names in order with their kind and success,
//   the command line of a shell call, project-relative paths of file tools, the verify command with its exit code, the
//   start and end time and the client's name. Never the contents of files a tool read or wrote, here-document bodies,
//   tool output, what the IDE attached to the prompt, the session id, absolute or home paths, or emails. Paths outside
//   the project are dropped; absolute paths, `../` paths and emails inside text are replaced; likely secrets are
//   redacted here, and again by the service.
// - A project is a directory of its own: the filesystem root and the home directory cannot be opted in, because a path
//   relative to them is an absolute or a home path.
// - One record per prompt, sent when Claude stops after a prompt that used tools.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";

export const CONSENT_VERSION = 1;

/** What leaves the machine, word for word as shown by `experience status` and in the README. */
export const SENT_FIELDS = [
  "trace.prompt: the text of your prompt (harness and IDE notes removed; secrets, emails, absolute paths and paths that leave the project replaced), at most 4,000 characters",
  "trace.started_at, trace.ended_at: when the prompt was sent and when the last step ended",
  "trace.client: \"claude-code\"",
  "trace.tool_calls[]: for each tool call, in order: the tool's name, its kind (read, edit, run, search, other), whether it failed, and",
  "  - for shell calls: the command line as it was run, with any text typed inline in it (secrets, emails, absolute paths and paths that leave the project replaced, here-document bodies removed, at most 1,000 characters), and its exit code",
  "  - for file tools (Read, Edit, Write, MultiEdit, NotebookEdit, Glob, Grep, LS): the path relative to the project; paths outside the project are left out",
  "trace.verify: the last test, check, lint or build command and its exit code",
  "task_kind: \"coding\"; project_root: MIRABASE_EXPERIENCE_PROJECT_ROOT when you set it",
];

/** What never leaves: listed so the status output says it as plainly as the list above. */
export const NEVER_SENT = "Never sent: the contents of files a tool read or wrote (not even the text of an edit), here-document bodies, tool output, what your IDE attached to the prompt (the open file, the selection, diagnostics), assistant text, thinking, images, the session id, absolute or home paths, `../` paths that leave the project, emails.";

const MAX_PROMPT = 4_000;
const MAX_COMMAND = 1_000;
const MAX_CALLS = 500;

const KINDS = {
  Read: ["read", "file_path"], NotebookRead: ["read", "notebook_path"],
  Edit: ["edit", "file_path"], MultiEdit: ["edit", "file_path"], Write: ["edit", "file_path"], NotebookEdit: ["edit", "notebook_path"],
  Glob: ["search", "path"], Grep: ["search", "path"], LS: ["search", "path"],
  Bash: ["run", "command"],
};

/** Commands that check the work. The last such shell call of a task is its verify step. */
const VERIFY = /(?:^|[\s;&|(])(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|check|lint|typecheck|build|verify)\b|(?:npx\s+)?(?:vitest|jest|mocha|tsc|eslint)\b|pytest\b|python3?\s+-m\s+(?:pytest|unittest)\b|go\s+(?:test|vet|build)\b|cargo\s+(?:test|check|clippy|build)\b|make\s+(?:test|check|lint)\b|ctest\b|rspec\b|phpunit\b|(?:\.\/)?gradlew?\s+(?:test|check|build)\b|mvn\s+(?:test|verify)\b|swift\s+(?:test|build)\b|dotnet\s+test\b|node\s+--test\b)/u;

const SECRET_RULES = [
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/gu, "[redacted-jwt]"],
  [/\b(Bearer|Basic|token)\s+[A-Za-z0-9._~+/=-]{16,}/giu, "$1 [redacted]"],
  [/\b(?:sk|pk|rk)-(?:(?:live|test|proj|ant)-)?[A-Za-z0-9_-]{16,}/gu, "[redacted-key]"],
  [/\b(?:ghp|gho|ghu|ghs|ghr|github_pat|glpat)[_-][A-Za-z0-9_-]{20,}/gu, "[redacted-key]"],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/gu, "[redacted-key]"],
  [/\bA[KS]IA[0-9A-Z]{16}\b/gu, "[redacted-key]"],
  [/\bAIza[0-9A-Za-z_-]{35}\b/gu, "[redacted-key]"],
  [/\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/gu, "[redacted-key]"],
  // Mirabase keys and sign-in tokens, and the keys a server is set up with that the engine masks too. A handoff is
  // written as a file, which the server stores as it is, so this list has to know all of them.
  [/\b(?:mb_live|mb_test|mb_manage|mbat|mbrt)_[A-Za-z0-9_-]{12,}/gu, "[redacted-key]"],
  // Names such as `jina_embeddings_v3` begin like these keys: a key has no `_` for 20 characters, or is longer.
  [/\b(?:cfut|jina|ntn)_(?:[A-Za-z0-9]{20}|[A-Za-z0-9_-]{36})[A-Za-z0-9_-]*/gu, "[redacted-key]"],
  // Some webhook secrets are standard base64, with `+`, `/` and `=`.
  [/\bwhsec_[A-Za-z0-9_+/=-]{12,}/gu, "[redacted-key]"],
  // Every other Mirabase token is 43 characters after its prefix. Names are shorter. At that length a token is also
  // known after `_` and after the `\n` of quoted JSON, where `\b` sees no start of a word.
  [/(?:\b|(?<=_|\\[nrt]))(?:mb_live|mb_test|mb_manage|mb[a-z]{1,4}|whsec)_[A-Za-z0-9_-]{40,}/gu, "[redacted-key]"],
  // `GITHUB_TOKEN=…`, `export DB_PASSWORD=…`, `--api-key …`: the value goes, the name stays. Upper-case names only:
  // prose such as "the password reset flow" is left alone.
  [/\b([A-Z_][A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|SECRET_?KEY|SEAL_?KEYS?|CREDENTIALS?))=(?!\[redacted)("[^"]*"|'[^']*'|[^\s"';&|]+)/gu, "$1=[redacted]"],
  [/(--?(?:password|passwd|token|secret|api-?key|auth)(?:=|\s+))(?!\[redacted)[^\s"';&|]+/giu, "$1[redacted]"],
  // The same names in YAML, JSON and TOML: `POSTGRES_PASSWORD: …`, `"MIRABASE_API_KEY": "…"`.
  [/\b([A-Z_][A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|SECRET_?KEY|SEAL_?KEYS?|CREDENTIALS?))(["']?[ \t]{0,20}[:=][ \t]{0,20}["']?)(?!\[redacted)[^\s"'&;]{6,}/gu, "$1$2[redacted]"],
  [/\b(api[_-]?key|apikey|access[_-]?token|auth[_-]?token|secret[_-]?key|client[_-]?secret|password|passwd)(["']?\s*[:=]\s*["']?)(?!\[redacted)[^\s"'&,;]{6,}/giu, "$1$2[redacted]"],
  // At the end of a longer lower-case name the value must hold a digit, so code such as `user_password: string` is kept.
  [/(?<=_)(api[_-]?key|apikey|access[_-]?token|auth[_-]?token|secret[_-]?key|client[_-]?secret|password|passwd)(["']?\s*[:=]\s*["']?)(?!\[redacted)(?=[^\s"'&,;0-9]{0,200}[0-9])[^\s"'&,;]{6,}/giu, "$1$2[redacted]"],
  // `密码：…`, `口令是 …`, `password is …`. After a word instead of a colon the value must hold a digit, so prose is kept.
  [/((?:密码|口令|密钥|令牌)["'”」]?\s{0,3}[:：=]\s{0,3}["'“「]?)(?!\[redacted)[!-~]{6,200}/gu, "$1[redacted]"],
  [/((?:密码|口令|密钥|令牌|\bpassword|\bpasswd)\s{0,3}(?:是|为|改成|改为|is)\s{0,3}["'“「]?)(?!\[redacted)(?=[!-/:-~]{0,200}[0-9])[!-~]{6,200}/giu, "$1[redacted]"],
  // Credentials in a URL: `https://user:pass@host`. The scheme is bounded so a long run such as `a.a.a.…` (every dot a
  // place a scheme could start) is read once, not once per dot.
  [/(\b[a-z][a-z0-9+.-]{0,31}:\/\/)[^\s/:@]+:[^\s/@]+@/giu, "$1[redacted]@"],
  // And in its query string: `?token=…`, `&sig=…`. Only after `?` or `&`, so `token = next()` in prose is left alone.
  [/([?&](?:token|key|sig|signature|secret|code|auth|session|jwt)=)(?!\[redacted)[^\s&#"'`<>]{6,}/giu, "$1[redacted]"],
];

// The part before `@` is at most 64 characters in a real address; the bound also keeps the scan linear on a long run of
// letters with no `@` in it.
const EMAIL = /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/gu;

// Absolute and home paths inside free text. One pass, leftmost match first, so a URL is seen whole before the `/` in it:
// 1. `file`: a `file:` URL is a local path;
// 2. `url`: any other URL is kept;
// 3. `quoted`: a quoted string that starts like an absolute path goes whole, so a path with spaces does not leave its
//    tail; so does one that starts with `../`;
// 4. `bare`: a path that starts with `/`, `\`, `~/`, `~name/`, `$HOME/`, `../` (it leaves the project) or a drive letter, wherever a relative path
//    could not continue: after anything but a letter, a digit or one of `._~*?/\-`, which covers backticks, brackets,
//    `=`, `:`, `@` and text in a script without spaces between words; and straight after a one-letter option such as
//    `-I`. It runs to the next space (a backslash keeps the space), quote, shell operator, `)`, `]` or full-width
//    punctuation mark.
// Erring towards `<path>` is intended: an API route such as `/v2/files` is replaced too. The standard streams and
// `/dev/null` name nothing on the machine and are kept, so a redirection reads as it was typed.
// One literal, so `scripts/quality/regex-redos.mjs` reads it; the home names are spelled out in each place for that.
const LOCAL_PATHS = /(?<file>\bfile:\/[^\s"'`<>]*)|(?<url>\b[A-Za-z][A-Za-z0-9+.-]{0,31}:\/\/[^\s"'`<>]*)|(?<quoted>"(?:~[A-Za-z0-9._-]{0,64}|\$HOME|\$\{HOME\}|%USERPROFILE%|[A-Za-z]:|\.\.)?[\/\\][^"\n]*"|'(?:~[A-Za-z0-9._-]{0,64}|\$HOME|\$\{HOME\}|%USERPROFILE%|[A-Za-z]:|\.\.)?[\/\\][^'\n]*'|`(?:~[A-Za-z0-9._-]{0,64}|\$HOME|\$\{HOME\}|%USERPROFILE%|[A-Za-z]:|\.\.)?[\/\\][^`\n]*`)|(?<bare>(?:(?<![A-Za-z0-9._~*?\/\\-])|(?<=(?:^|\s)-[A-Za-z]))(?:(?:~[A-Za-z0-9._-]{0,64}|\$HOME|\$\{HOME\}|%USERPROFILE%|\.\.)?[\/\\]|(?<![A-Za-z0-9])[A-Za-z]:[\/\\])(?:\\[^\n]|[^\s"'`;|&)<>\]\\、。，；：！？（）「」《》])*)/gu;

const DEVICE = /^\/dev\/(?:null|stdin|stdout|stderr)$/u;

function withoutLocalPaths(text) {
  return text.replace(LOCAL_PATHS, (match, ...rest) => {
    const groups = rest.at(-1);
    if (groups.url !== undefined || DEVICE.test(match)) return match;
    if (groups.quoted !== undefined) return `${match[0]}<path>${match[0]}`;
    return "<path>";
  });
}

const PRIVATE_KEY_OPEN = /-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----/gu;
const PRIVATE_KEY_CLOSE = /-----END [A-Z ]{0,40}PRIVATE KEY-----/gu;

/**
 * Private key blocks, read once from left to right. A block that never closes (a key cut short) is redacted to the
 * end of the text: what follows the opener is key material either way.
 */
function withoutPrivateKeys(text) {
  let out = "";
  let cursor = 0;
  for (;;) {
    PRIVATE_KEY_OPEN.lastIndex = cursor;
    const open = PRIVATE_KEY_OPEN.exec(text);
    if (open === null) return out + text.slice(cursor);
    out += `${text.slice(cursor, open.index)}[redacted-private-key]`;
    PRIVATE_KEY_CLOSE.lastIndex = open.index + open[0].length;
    const close = PRIVATE_KEY_CLOSE.exec(text);
    if (close === null) return out;
    cursor = close.index + close[0].length;
  }
}

export function redactSecrets(text) {
  return SECRET_RULES.reduce((current, [pattern, replacement]) => current.replace(pattern, replacement), withoutPrivateKeys(text));
}

const escaped = (text) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

/**
 * The project directory where it is a whole path: `/a/proj/x` becomes `x` and `/a/proj` becomes `.`, while
 * `/a/proj-old/x` and `/backup/a/proj/x` are other places and are left for the path rule.
 */
function relativeToProject(text, cwd) {
  // A root or empty directory would match every path: only a real directory is replaced.
  if (!cwd || cwd.length <= 1) return text;
  const inside = `${escaped(sep)}(?=[A-Za-z0-9._@+~-])`;
  return text.replace(new RegExp(`(?<![A-Za-z0-9._-])${escaped(cwd)}(?:${inside}|(?![A-Za-z0-9._-]))`, "gu"), (match) => (match.length > cwd.length ? "" : "."));
}

/** Far more than any field keeps (4,000 characters at most), so scrubbing a pasted megabyte costs no more than this. */
const SCRUB_CHARS = 32_000;

/**
 * At most `SCRUB_CHARS`, cut at the last white space before the limit: a secret or a path is never cut in two, where
 * the half that is left would no longer look like one.
 */
function bounded(text) {
  if (text.length <= SCRUB_CHARS) return text;
  const head = text.slice(0, SCRUB_CHARS);
  const last = Math.max(head.lastIndexOf(" "), head.lastIndexOf("\n"), head.lastIndexOf("\t"));
  return `${head.slice(0, Math.max(last, 0))}…`;
}

/**
 * Text that may name local paths or people: the project root becomes relative, every other absolute or home path
 * becomes `<path>`, emails `<email>`, secrets `[redacted…]`. Secrets go first so a token is not split by a later rule.
 * Last, the project and home directories are replaced wherever their spelling is still there (inside a URL, or glued
 * to other text), so the user's name in them does not leave whatever surrounds it.
 */
export function scrub(text, { cwd, home }) {
  let out = withoutLocalPaths(relativeToProject(redactSecrets(bounded(text)), cwd).replace(EMAIL, "<email>"));
  for (const directory of [cwd, home]) {
    if (directory && directory.length > 1) out = out.split(directory).join("<path>");
  }
  return out;
}

/**
 * A command without its here-document bodies: the lines between `<<TAG` and `TAG` are text written to a file or fed to
 * a program, not the command line. The opening line and what follows the closing tag are kept. A body whose tag never
 * closes runs to the end and goes whole. `<<<` (a here-string) is one line of the command and is not touched here.
 */
export function withoutHereDocuments(command) {
  const lines = command.split("\n");
  const kept = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    kept.push(line);
    for (const opener of line.matchAll(/(?<!<)<<(?!<)-?[ \t]*(?:"([^"\n]+)"|'([^'\n]+)'|\\?([A-Za-z_][A-Za-z0-9_]*))/gu)) {
      const tag = opener[1] ?? opener[2] ?? opener[3];
      // The closing line is the tag alone; `<<-` allows tabs before it.
      const closes = (text) => (opener[0].startsWith("<<-") ? text.replace(/^\t+/u, "") : text).replace(/\r$/u, "") === tag;
      let close = index + 1;
      while (close < lines.length && !closes(lines[close])) close += 1;
      if (close > index + 1 || close === lines.length) kept.push("[here-document omitted]");
      index = close;
    }
  }
  return kept.join("\n");
}

function cap(text, limit) {
  const points = [...text];
  return points.length <= limit ? text : `${points.slice(0, limit - 1).join("")}…`;
}

/** A file tool's path relative to the project, or undefined when it is outside or cannot be told. */
export function projectPath(raw, cwd) {
  // Relative to the filesystem root, every absolute path would pass as a project path.
  if (typeof raw !== "string" || raw.trim() === "" || !cwd || dirname(cwd) === cwd) return undefined;
  if (raw.startsWith("~") || /^[A-Za-z]:[\\/]/u.test(raw) || raw.includes("\\")) return undefined;
  const rel = isAbsolute(raw) ? relative(cwd, raw) : raw;
  const parts = rel.split("/").filter((part) => part !== "" && part !== ".");
  if (parts.length === 0 || parts.includes("..") || isAbsolute(rel)) return undefined;
  const path = parts.join("/");
  return path.length > 1024 ? undefined : path;
}

const safeTool = (name) => (typeof name === "string" && name !== "" ? name.replace(/[^A-Za-z0-9_.:-]/gu, "_").slice(0, 64) : "unknown");

function promptText(content, strip) {
  if (typeof content === "string") return strip(content).trim();
  if (!Array.isArray(content)) return "";
  if (content.some((block) => block?.type === "tool_result")) return "";
  return strip(content.filter((block) => block?.type === "text" && typeof block.text === "string").map((block) => block.text).join("\n\n")).trim();
}

function resultText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((block) => block?.type === "text" && typeof block.text === "string").map((block) => block.text).join("\n");
}

/**
 * A message typed while Claude is working is an attachment in the transcript: here it is the user line it would have
 * been. What came from elsewhere (a background task, another agent) names another origin. Any other row stays as it is.
 */
export function userRow(row) {
  const sent = row.type === "attachment" ? row.attachment : undefined;
  if (sent?.type !== "queued_command" || sent.commandMode !== "prompt" || sent.isMeta === true || (sent.origin?.kind ?? "human") !== "human") return row;
  return { ...row, type: "user", message: { role: "user", content: sent.prompt } };
}

/**
 * A user line that a person typed. Not typed: sub-agent and meta lines, the summary Claude Code writes in the user's
 * place when it compacts a conversation (it holds assistant text and excerpts of files), and the note it leaves when a
 * request is interrupted.
 */
function typedPrompt(row, strip) {
  if (row.type !== "user" || row.isSidechain === true || row.isMeta === true || row.message === null || typeof row.message !== "object") return "";
  if (row.isCompactSummary === true || row.isVisibleInTranscriptOnly === true) return "";
  const text = promptText(row.message.content, strip);
  return text.startsWith("[Request interrupted by user") ? "" : text;
}

/**
 * The last task of a transcript: the last prompt a person typed, with what they added while Claude was working on it
 * (`ids` are the lines of both), and every tool call after it with whether it failed.
 * Only the leading `Exit code N` of a failed shell result is read, to get the exit code; the rest of any tool output is
 * not kept. Sidechain (sub-agent) lines are skipped. The format is not a documented contract: unknown lines are
 * skipped.
 */
export function lastTask(path, strip) {
  let raw;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
  const rows = [];
  for (const line of raw.split("\n")) {
    if (line.trim() === "") continue;
    try {
      const row = JSON.parse(line);
      if (row !== null && typeof row === "object" && !Array.isArray(row)) rows.push(userRow(row));
    } catch {
      // Not ours to understand.
    }
  }
  let start = -1;
  let prompt = "";
  let ids = [];
  rows.forEach((row, index) => {
    const text = typedPrompt(row, strip);
    if (text === "") return;
    if (row.attachment !== undefined && start >= 0) {
      prompt += `\n\n${text}`;
      ids.push(row.uuid);
      return;
    }
    start = index;
    prompt = text;
    ids = [row.uuid];
  });
  if (start < 0) return undefined;
  const calls = [];
  const results = new Map();
  let endedAt;
  for (const row of rows.slice(start)) {
    if (row.isSidechain === true) continue;
    if (typeof row.timestamp === "string" && !Number.isNaN(Date.parse(row.timestamp))) endedAt = row.timestamp;
    const content = row.message?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (row.type === "assistant" && block?.type === "tool_use") calls.push({ id: block.id, name: block.name, input: block.input ?? {} });
      if (row.type === "user" && block?.type === "tool_result" && typeof block.tool_use_id === "string") {
        const failed = block.is_error === true;
        const code = failed ? /^\s*Exit code (\d{1,3})\b/u.exec(resultText(block.content))?.[1] : undefined;
        results.set(block.tool_use_id, { failed, exitCode: code === undefined ? undefined : Number(code) });
      }
    }
  }
  const first = rows[start];
  return {
    promptId: typeof first.uuid === "string" ? first.uuid : `line-${start}`,
    ids,
    prompt,
    startedAt: typeof first.timestamp === "string" && !Number.isNaN(Date.parse(first.timestamp)) ? first.timestamp : undefined,
    endedAt,
    calls: calls.map((call) => ({ ...call, result: results.get(call.id) })),
  };
}

/** The request body for `POST /v2/spaces/{space}/tasks`: only the allow-listed fields, already scrubbed. */
export function traceBody(task, { cwd, home, projectRoot, now = new Date() }) {
  const where = { cwd, home };
  const calls = task.calls.slice(-MAX_CALLS).map((call) => {
    // Own keys only: a tool named like an object method (`constructor`, `toString`) is an unknown tool.
    const [kind, field] = typeof call.name === "string" && Object.hasOwn(KINDS, call.name) ? KINDS[call.name] : ["other", undefined];
    const failed = call.result?.failed === true;
    const base = { tool: safeTool(call.name), kind, ...(failed ? { ok: false } : {}) };
    if (kind === "run") {
      const command = typeof call.input?.command === "string" ? cap(scrub(withoutHereDocuments(call.input.command), where).trim(), MAX_COMMAND) : "";
      if (command === "") return { tool: base.tool, kind: "other", ...(failed ? { ok: false } : {}) };
      const exit = failed ? (call.result?.exitCode ?? 1) : 0;
      return { ...base, command, exit_code: Math.min(255, Math.max(0, exit)) };
    }
    if (field === undefined) return base;
    const path = projectPath(call.input?.[field], cwd);
    return path === undefined ? base : { ...base, path: cap(scrub(path, where), 1024) };
  });
  const verify = calls.filter((call) => call.kind === "run" && VERIFY.test(call.command)).at(-1);
  const end = task.endedAt ?? now.toISOString();
  const start = task.startedAt !== undefined && Date.parse(task.startedAt) <= Date.parse(end) ? task.startedAt : end;
  return {
    trace: {
      prompt: cap(scrub(task.prompt, where), MAX_PROMPT),
      started_at: new Date(start).toISOString(),
      ended_at: new Date(end).toISOString(),
      client: "claude-code",
      tool_calls: calls,
      ...(verify === undefined ? {} : { verify: { command: verify.command, exit_code: verify.exit_code } }),
    },
    task_kind: "coding",
    ...(projectRoot ? { project_root: projectRoot } : {}),
  };
}

// --- Consent ------------------------------------------------------------------------------------------------------

/** A project is named by a digest of its real path: the consent file holds no path. */
export function projectKey(cwd) {
  let real = cwd;
  try {
    real = realpathSync(cwd);
  } catch {
    // A directory that is gone keeps the key of its spelling.
  }
  return createHash("sha256").update(real, "utf8").digest("hex").slice(0, 32);
}

const consentFile = (config) => join(config.dataDir, "experience-consent.json");

/** The consent file, or undefined when it is missing or not exactly what `enable` writes. */
export function readConsent(config) {
  try {
    const consent = JSON.parse(readFileSync(consentFile(config), "utf8"));
    if (consent === null || typeof consent !== "object" || consent.version !== CONSENT_VERSION || !Array.isArray(consent.projects)) return undefined;
    if (!consent.projects.every((key) => typeof key === "string" && /^[0-9a-f]{32}$/u.test(key))) return undefined;
    return consent;
  } catch {
    return undefined;
  }
}

function realPath(path) {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/**
 * Whether `cwd` can be a project. The filesystem root and the home directory cannot: paths relative to them are
 * absolute paths and home paths, which never leave.
 */
export function isProjectDirectory(cwd, home = homedir()) {
  if (typeof cwd !== "string" || !isAbsolute(cwd)) return false;
  const real = realPath(cwd);
  return dirname(real) !== real && real !== realPath(home);
}

/** Fail closed: every condition must hold. */
export function captureAllowed(config, cwd) {
  if (config.apiKey === "" || !config.capture || !cwd || !isProjectDirectory(cwd)) return false;
  const consent = readConsent(config);
  return consent !== undefined && consent.projects.includes(projectKey(cwd));
}

function writeConsent(config, projects) {
  mkdirSync(config.dataDir, { recursive: true });
  writeFileSync(consentFile(config), `${JSON.stringify({ version: CONSENT_VERSION, projects: [...new Set(projects)].sort(), fields: SENT_FIELDS }, null, 2)}\n`, { mode: 0o600 });
}

/** `experience enable|disable|status` for the project at `cwd`. Returns what to print. */
export function consentCommand(config, action, cwd) {
  const key = projectKey(cwd);
  const current = readConsent(config)?.projects ?? [];
  const fields = ["What is sent at the end of each task:", ...SENT_FIELDS.map((field) => `  ${field}`), NEVER_SENT].join("\n");
  if (!isProjectDirectory(cwd) && action !== "disable") {
    return "Task capture is off here: it is per project, and the filesystem root and your home directory are not projects. Run this in a project's directory.";
  }
  if (action === "enable") {
    writeConsent(config, [...current, key]);
    return `Task capture is on for this project. Space: ${config.space}.\n${fields}\nTurn it off with: node mirabase.mjs experience disable`;
  }
  if (action === "disable") {
    writeConsent(config, current.filter((project) => project !== key));
    return "Task capture is off for this project. Nothing more is sent.";
  }
  const on = current.includes(key) && config.capture && config.apiKey !== "";
  return `Task capture is ${on ? "on" : "off"} for this project.${on ? "" : " Turn it on with: node mirabase.mjs experience enable"}\n${fields}`;
}

// --- Sending ------------------------------------------------------------------------------------------------------

const safeName = (value) => value.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120);
const cursorOf = (config, sessionId) => join(config.dataDir, "experience", `${safeName(sessionId)}.json`);

function captured(config, sessionId) {
  try {
    return JSON.parse(readFileSync(cursorOf(config, sessionId), "utf8"))?.prompt_id;
  } catch {
    return undefined;
  }
}

/** Whether the last prompt of the session is a task to send now: consented, used tools, not sent yet, not in `left` (unsaved.mjs). */
export function pendingTask(config, { sessionId, transcriptPath, cwd, left }, strip) {
  if (!sessionId || !transcriptPath || !captureAllowed(config, cwd)) return undefined;
  const task = lastTask(transcriptPath, strip);
  if (task === undefined || task.calls.length === 0 || captured(config, sessionId) === task.promptId || task.ids.some((id) => left?.has(id))) return undefined;
  return task;
}

/**
 * Sends the last task. The idempotency key is a digest of the session and prompt ids: retries land on the same record,
 * and neither id is sent. The prompt is marked as handled after any answer from the service (a 4xx would not change on
 * retry); a network failure leaves it for the next stop.
 */
export async function sendTask(config, session, { call, note, strip, env = process.env }) {
  const task = pendingTask(config, session, strip);
  if (task === undefined) return { sent: false };
  const body = traceBody(task, {
    cwd: session.cwd, home: env.HOME || homedir(), projectRoot: (env.MIRABASE_EXPERIENCE_PROJECT_ROOT ?? "").trim() || undefined,
  });
  const key = createHash("sha256").update(JSON.stringify([session.sessionId, task.promptId])).digest("hex").slice(0, 48);
  let result;
  try {
    result = await call(config, "POST", `/v2/spaces/${encodeURIComponent(config.space)}/tasks`, {
      body, timeoutMs: 15_000, headers: { "Idempotency-Key": `claude-code-task-${key}` },
    });
  } catch (error) {
    note(config, `task capture failed: ${error instanceof Error ? error.name : "error"}`);
    return { sent: false };
  }
  mkdirSync(join(config.dataDir, "experience"), { recursive: true });
  writeFileSync(cursorOf(config, session.sessionId), JSON.stringify({ prompt_id: task.promptId, status: result.status }));
  if (!result.ok) note(config, `task capture refused with HTTP ${result.status}`);
  return { sent: result.ok, status: result.status };
}
