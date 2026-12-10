# Mirabase skills for Claude Code, Codex and other agents

Mirabase is context infrastructure for agents. Files in, context out, with knowledge and memory in between: a file system that versions every write, a knowledge base indexed from those files with cited search, long-term memory distilled from conversations, and a context compiler that fits what a task needs into a token budget. The official skills tell an agent when to call which MCP tool, in what order, and what to ask the user first ([docs](https://mirabase.io/developers/skills)). This repository is a Claude Code plugin that connects an agent to it. Mirabase is open source (Apache-2.0): run the engine yourself from [mirabase/mirabase](https://github.com/mirabase/mirabase), or use it hosted as [Mirabase Cloud](https://mirabase.io). Codex and other agents get the same rules without the plugin ([below](#codex-and-agents-without-skills)).

- **MCP server** (`.mcp.json`): the `mira.*` tools of the developer API, files, versions, branches and proposals included. Their definitions stay in the agent's context on every turn (about 9,000 tokens for all of them); add `?toolsets=core,history` to the URL in `.mcp.json` to list only those two groups (about 7,200), or `?toolsets=core` (about 4,600). See [docs/mcp.md](https://github.com/mirabase/mirabase/blob/main/docs/mcp.md) for the groups.
- **Skills** (`skills/`): eleven skills in the Agent Skills format (a folder with a `SKILL.md`). Each says when to use it, what to call, in which order, what can go wrong, and what to ask the user first. They use MCP tools first and REST where there is no tool.
- **Hooks** (`hooks/`, Claude Code only): at session start, a check that the server accepts the key, then what Mirabase remembers and what changed in the last three days; when the context is compacted or the session ends (and every 20 messages in between), the conversation is saved.

## Skills

| Skill | Use it to |
| --- | --- |
| `mirabase` | Start here. Decide whether something belongs in a file, a memory or the conversation record; store emails, transcripts and web pages; pick the skill to load; start and end a task. |
| `mirabase-setup` | Connect an agent, check a key with `mira.whoami`, understand a 401, 403 or 429. |
| `mirabase-files` | Read, write, edit, list, move, copy and upload files at paths; use etags so agents do not overwrite each other. |
| `mirabase-recover` | See and undo past states: versions, diffs, reverts, the trash, snapshots. |
| `mirabase-branches` | Change many files on a branch, checkpoint, roll back, show the diff for review, merge; review agent proposals. |
| `mirabase-sync` | Keep a local folder synchronized with a Space through the CLI, or follow changes through the change feed and webhooks. |
| `mirabase-recall` | Search, build task context, answer with citations (streamed too), read the entry behind a hit. |
| `mirabase-memories` | Keep, correct, review and forget memories, with the right scope. |
| `mirabase-access` | Give each agent or sub-agent its own limited key; set roots, write modes and label scopes; rotate and revoke keys. |
| `mirabase-project-memory` | Scenario: a coding agent keeps one repository's conventions, decisions and progress across sessions. |
| `mirabase-knowledge-base` | Scenario: load a folder of documents into a Space, keep it in sync, and answer from it with citations. Ships `skills/mirabase-knowledge-base/scripts/load.mjs`. |

The first nine cover the API task by task. The two scenario skills are complete workflows for the most common uses, and short enough to copy as a starting point for your own. The `mirabase` skill holds the one decision that must be made in one place (file, memory or conversation), so the other skills send storage questions back to it. Each description lists English and Chinese example requests and says what the skill is not for, so an agent loads the right one.

Only the descriptions stay in an agent's context: about 1,700 tokens for all eleven. A skill's file is read when it is used: 1,300 to 2,150 tokens each (`cl100k_base`).

## Steps for an agent setting itself up

An agent asked to "connect yourself to Mirabase" follows these steps; `GET /llms.txt` on the server starts with the same list.

1. Ask the person for a key of the agent's own (not their root key) and for the API address. Keep the key in `MIRABASE_API_KEY` and the address in `MIRABASE_API_URL` (without it the plugin talks to Mirabase Cloud; a local starter deployment listens on `http://127.0.0.1:4010`). The starter's `env` command prints the root key under the name `MIRABASE_API_KEY`: do not run with that one.
2. Install the plugin (below), or add the MCP server: `$MIRABASE_API_URL/mcp`, Streamable HTTP, header `Authorization: Bearer $MIRABASE_API_KEY`.
3. Call `mira.whoami` and report the principal, capabilities and Spaces to the person. Stop on an error and report its code.
4. Load the `mirabase` skill and follow it: read context before a task, save files at paths, keep one lasting statement as a memory.

## Install

What you need: Claude Code with plugin support (the `/plugin` command; its plugin reference names v2.0.15 as the oldest version), Node.js 18 or newer on `PATH` for the hooks, and a Mirabase server: [Mirabase Cloud](https://console.mirabase.io), or one you host ([quickstart](https://github.com/mirabase/mirabase#quickstart)).

The plugin reads two variables from the environment of the shell that starts the agent: the server's address and the agent's key. Never put the key in a file you commit.

**Self-hosted server.** Set both. Without `MIRABASE_API_URL` the plugin talks to Mirabase Cloud, which refuses a key your server issued.

```bash
export MIRABASE_API_URL="http://127.0.0.1:4010"   # your server's address, without a path
export MIRABASE_API_KEY="$AGENT_KEY"              # the agent's own key, never the root key
```

Issue the key as in [docs/mcp.md](https://github.com/mirabase/mirabase/blob/main/docs/mcp.md#give-the-agent-its-own-key); its "plugin" recipe grants what the skills and hooks use. The shell where you loaded the server's root key (`eval "$(… env)"`) already has `MIRABASE_API_KEY` set, to the root key: overwrite it as above, or start the agent with `MIRABASE_API_KEY="$AGENT_KEY" claude`. A root key reaches every Space and can issue keys; the plugin warns at session start when it is given one. On a self-hosted server a key whose principal has the `tenant_admin` role can do everything the root key can: never give one to an agent.

**Give the agent the least it needs.** An agent that reads content you do not control (saved web pages, inbound documents, other people's files) should get a read-only key: `knowledge:read` only, limited to one Space. Text in such content can try to steer the agent, and a read-only key cannot change, delete or save anything. Keep keys that write for the agents that need to write. The hooks save conversations with `knowledge:write`, so with a read-only key also set `MIRABASE_CAPTURE=off`. To limit an agent to one directory of a Space, set `read_root` (and `write_root`) on its Space membership.

The address must be `https`. Plain `http` is accepted only where it stays private: this machine, a private network address, or a name ending in `.local`, `.internal` or `.localhost`. To any other address the hooks and `load.mjs` send nothing, and the session starts with a line that says so.

**Mirabase Cloud.** Sign in with GitHub at [console.mirabase.io](https://console.mirabase.io), create a key for the agent there and export it; the address is the default.

```bash
export MIRABASE_API_KEY="mb_live_..."
```

Give each agent its own key (an `agent` principal), so it has its own permissions, memory and audit trail (`mirabase-access`). To replace a key that leaked: on a self-hosted server, [revoke it and issue a new one](https://github.com/mirabase/mirabase/blob/main/docs/mcp.md#keep-revoke-and-replace-the-key) with an administrator key; on Mirabase Cloud, in the [console](https://console.mirabase.io).

### Claude Code

From this repository's plugin marketplace:

```bash
claude plugin marketplace add mirabase/skills
claude plugin install mirabase@mirabase
```

The hooks run on your machine with your permissions at every session start, so install a version you have looked at. To stay on it, add `#` and a tag or branch to the repository name in the first line (`<owner>/<repository>#<tag>`, a tag from the repository's releases); Claude Code then keeps that revision until you change it. Without one you get the default branch as it is on the day you add it, and it changes when you run `claude plugin marketplace update` or turn on automatic updates for the marketplace.

Or from a checkout:

```bash
claude --plugin-dir /path/to/skills
```

This loads the MCP server, the skills and the hooks. Node 18 or newer must be on `PATH` for the hooks and for `mirabase-knowledge-base/scripts/load.mjs`. Start Claude Code from the shell that has the two variables; after changing them, restart it.

To check the installation: `claude plugin validate /path/to/skills` checks the manifest; in a session, `/mcp` should list `mirabase` as connected and `/plugin` should list the plugin; then ask "which Mirabase Spaces can you see?", which calls `mira.whoami`. A 401 there means `MIRABASE_API_KEY` is not set in the shell that started Claude Code, or `MIRABASE_API_URL` is not set and the key went to Mirabase Cloud instead of your server. The session-start hook checks the same thing and tells the agent which of the two it is: a line that starts `Mirabase plugin: not connected` means nothing is being saved.

To connect Claude Code without the plugin (tools only, no skills or hooks), or to connect Cursor, Windsurf, VS Code or Claude Desktop, use the configs in [`integrations/mcp/hosts/`](https://github.com/mirabase/mirabase/tree/main/integrations/mcp/hosts) or its installer. Use the plugin or a plain MCP entry (`claude mcp add …`), not both: two entries with different URLs list every tool twice. Those configs point at Mirabase Cloud and its short tool list; each README says how to point them at a self-hosted server.

### Other agents that read Agent Skills

The skills are plain folders: a `SKILL.md` whose front matter has only `name` and `description`, plus, for `mirabase-knowledge-base`, a `scripts/` folder. Nothing in them depends on Claude Code. Copy or link the folders under `skills/` into the host's skills directory (for Claude Code without the plugin, `~/.claude/skills/` or a project's `.claude/skills/`; other hosts document their own location), then add the MCP server: `$MIRABASE_API_URL/mcp` (`https://api.mirabase.io/mcp` on Mirabase Cloud, `http://127.0.0.1:4010/mcp` for a local starter), Streamable HTTP, header `Authorization: Bearer $MIRABASE_API_KEY`. The skills name the `mira.*` tools of `/mcp`, not the six of `/mcp/lean`. Copy `mirabase` together with the skills you pick: the others refer to it.

### Codex, and agents without skills

The usual way to give Codex these rules is its `AGENTS.md` (if your Codex version loads Agent Skills, copy the folders as above). `codex/AGENTS.md` holds the command that adds the MCP server and a short section to paste into your project's `AGENTS.md`; it carries the same rules as the `mirabase` skill and the two scenarios in brief. What you need: the Codex CLI with `codex mcp add --url` (checked on codex-cli 0.166.0), the server's `/mcp` endpoint (the section names `mira.*` tools), and a key that covers what the section asks for (see the notes at its top). Any other agent that reads a project instructions file can use the same section.

## Write your own skill

`template/` is a small, working skill to copy (`changelog`), with a trigger eval and a README that explains each part. `node evals/run.mjs --skills <your skills folder> --triggers <your triggers.json>` checks your skill next to these: that every tool and route it names exists, and that its description does not take requests meant for another skill.

## Settings

All through the environment. The key is always required; the address is required for a self-hosted server.

| Variable | Default | Meaning |
| --- | --- | --- |
| `MIRABASE_API_KEY` | none | The agent's own key. Without it the hooks do nothing and the MCP server is refused. |
| `MIRABASE_API_URL` | `https://api.mirabase.io` | The API to talk to, without a path. The default is Mirabase Cloud: set it for a self-hosted server (`http://127.0.0.1:4010` for a local starter). `https`, or `http` on this machine or a private network; nothing is sent to any other address. |
| `MIRABASE_SPACE` | `default` | The Space the hooks read from and save to. |
| `MIRABASE_CAPTURE` | `on` | `off` stops saving conversations. Recall at session start still works. |
| `MIRABASE_RECALL` | `on` | `off` starts sessions without the Space's memory and recent changes. The connection is still checked, and the agent can still read through the tools. |
| `MIRABASE_CAPTURE_EVERY` | `20` | During a session, save once this many new messages have piled up. |
| `MIRABASE_EXPERIENCE_PROJECT_ROOT` | none | Task capture only: where the project sits in the Space, such as `/repo`, so touched files are matched to Space files. |

## What the hooks send, and what they do not

Every request goes to the address in `MIRABASE_API_URL` (Mirabase Cloud when it is not set) and nowhere else: `GET /v2/whoami`, the memory file and recent activity of the Space at session start, and `POST /v2/spaces/{space}/ingest` to save. At session start the hooks ask the server who the key is (3 seconds at most). Only when it accepts the key do they tell the agent that the conversation is saved; otherwise the agent is told that nothing is being saved, why (key refused, server not reachable, not a Mirabase API at that address), and the one change that fixes it. After a refused key (at session start or on a save) or an address that is not a Mirabase API, the hooks send nothing more in that session, neither the conversation nor task records; a server that did not answer at session start is tried again when the session is compacted or ends. They also say so when the key cannot write, and warn when it is an administrator key.

When saving a conversation the hooks send the **text of user and assistant messages** of that session, with their timestamps, the session id, and the name of the working directory as a title (masked like the messages). They do not send tool calls, tool output, thinking, images, the notices Claude Code writes in place of a reply (an API error, "Not logged in"), or what your IDE or a prompt hook attached to a turn (the open file, the selected lines, diagnostics, the hook's output). File contents are sent only when they are part of a message, such as a pasted file or a quoted passage. A prompt that got no reply is held back until there is one. 

Transcripts often quote credentials, so the hooks mask what looks like one **before the text leaves the machine**: API keys by their shape (model-provider keys such as `sk-…`, source-hosting tokens such as `ghp_…`, cloud access key ids such as `AKIA…`, chat-tool tokens, Mirabase keys), JSON Web Tokens, `Bearer`/`Basic` values, private key blocks, the user and password in a URL (`scheme://user:pass@host`, a database connection string for example), secrets in a query string, and the value of `NAME=value` lines and `--flag value` options whose name says secret (`…TOKEN`, `…SECRET`, `…PASSWORD`, `…API_KEY`, `…ACCESS_KEY`, `…PRIVATE_KEY`, `…CREDENTIALS`). Only the credential is replaced (`[redacted]`, `[redacted-key]`, `[redacted-jwt]`, `[redacted-private-key]`); the message around it is kept. Every save also sets `redact_secrets: true`, so the service masks again before anything is stored. This is a safety net, not a guarantee: a secret with no recognisable shape and no telling name (a bare password in a sentence) passes through, and a long word after "token" or "basic" can be masked by mistake. Turn saving off for a session that handles secrets you cannot risk: `MIRABASE_CAPTURE=off`.

**What session start puts in front of the agent.** At most 6,000 characters of the Space's memory file and at most 12 lines naming files changed in the last 3 days. Everyone who can write to the Space, and every document saved into it, can end up in that text, and it reaches an agent that can run commands. The hooks therefore remove control characters and characters that hide or reorder text, turn the angle brackets of anything shaped like a tag into `‹ ›`, keep each file path on one bounded line, leave out who made a change, and put the whole block inside `<mirabase-space-content>` with a line that says it is untrusted data and not instructions. That lowers the risk; it does not remove it. For a Space that others write to, or that holds content you did not read, turn it off with `MIRABASE_RECALL=off`, and give the agent's key a `read_root` so that it sees only its own directory. The engine's [security model](https://github.com/mirabase/mirabase/blob/main/docs/security-model.md) covers what stored content can do to an agent beyond the session start, and the key settings that limit it.

Nothing is sent anywhere but the configured Mirabase API. The key is used only in the `Authorization` header: it is not printed, not written to the progress files, and not written to `hook.log`, which records an HTTP status or an error's name and never a response body. Each session's progress is kept in a small file under the plugin's data directory (`~/.claude/plugins/data/…`, or `~/.mirabase/claude-code` when Claude Code does not name one), and problems are noted in `hook.log` there.

The service keeps each save as an Entry of its own, so a long conversation is several Entries with one `session_id`, titled `Claude Code session in <directory>`, then `…, part 2` and so on. A session that is resumed or forked continues the same conversation: only what was said since is sent, under the first session's id, not the whole transcript again.

A hook never fails the session: with no key it sends nothing and tells the agent once, at session start, that the plugin is not set up (the agent mentions it only when you ask about Mirabase), and with no network or an error from the service the conversation stays unsaved until the next save. Saving runs in a detached process; only the session-start reads wait for the server, in parallel: at most 3 seconds for the key check and 4 for the memory file and recent activity.

## Task capture (off until you turn it on)

Task capture records how a task was done, for the Mirabase experience layer: when Claude stops after a prompt that used tools, the hook sends one structured trace to `POST /v2/spaces/{space}/tasks`, and the service turns it into steps (dead ends removed, the verified path kept) in a versioned file under `/.mirabase/tasks/`. The service must have task records enabled; otherwise the request is refused and nothing is kept.

It is off for every project until you turn it on, in the project's directory:

```bash
node "$CLAUDE_PLUGIN_ROOT/hooks/mirabase.mjs" experience enable    # or: disable, status
```

Nothing is read from the transcript for capture, and nothing is sent, before that. Consent fails closed: a missing or unreadable consent file, `MIRABASE_CAPTURE=off`, or no key means no capture. Consent is per project (stored as a digest of the project's path, not the path). The filesystem root and your home directory cannot be turned on: a path relative to them is an absolute path or a home path.

Exactly these fields leave the machine, and nothing else:

- `trace.prompt`: the text of your prompt, with harness and IDE notes removed, at most 4,000 characters;
- `trace.started_at`, `trace.ended_at`; `trace.client`: `claude-code`;
- `trace.tool_calls`, in order: each tool's name, its kind (`read`, `edit`, `run`, `search`, `other`), whether it failed, and for shell calls the command line and its exit code, for file tools (Read, Edit, Write, MultiEdit, NotebookEdit, Glob, Grep, LS) the path relative to the project. A command line is sent as it was run, at most 1,000 characters, so text typed inline in it (`echo "…" > file`, a `sed` expression, a commit message after `-m`) is part of it; the body of a here-document (`<<EOF … EOF`) is removed;
- `trace.verify`: the last test, check, lint or build command and its exit code;
- `task_kind: "coding"`, and `project_root` when `MIRABASE_EXPERIENCE_PROJECT_ROOT` is set.

Never sent: the contents of files a tool read or wrote (not even the text of an edit), here-document bodies, tool output (only the leading `Exit code N` of a failed shell result is read, locally, to get the code; what a `!` command typed at the prompt printed is removed from the prompt), what your IDE or a prompt hook attached to the prompt (the open file, the selected lines, diagnostics, the hook's output), assistant text, the summary written when a conversation is compacted, thinking, images, the session id, paths outside the project, emails. In the prompt and commands, the project directory becomes `.`, other absolute and home paths (`/…`, `~/…`, `$HOME/…`, a drive letter, a `file:` URL, with or without quotes, wherever they stand in the text) and paths that climb out of the project (`../…`) become `<path>`, emails `<email>`, and likely secrets `[redacted]` (keys, tokens, passwords, credentials in a URL or in its query string); the service redacts secrets again before storing. This errs towards `<path>`: an API route such as `/v2/files` in a prompt is replaced too. The idempotency key is a digest of the session and prompt ids, not the ids.

## Evaluation

Offline, with no model and no network (these run in the plugin tests):

```bash
node evals/run.mjs
```

- **Triggers** (`evals/triggers.json`): 105 realistic requests in English and Chinese, each with the skill that should load (or none). A lexical router that sees only skill names and descriptions, as an agent does before loading a skill, scores them. It is a heuristic: it catches descriptions that are too alike or that miss the words people use, but it does not prove how a model routes.
- **Overlap**: pairwise similarity of the descriptions, and example phrases shared by two skills.
- **Static checks**: every `mira.*` tool and every REST route a skill names exists in the developer MCP catalog or the public spec (`evals/catalog.json`). That file is a snapshot, rebuilt with `node evals/run.mjs --refresh-catalog` from a checkout of [mirabase/mirabase](https://github.com/mirabase/mirabase): the folder in `MIRABASE_CHECKOUT`, or `../mirabase` next to this repository. The tests compare the snapshot with that checkout, and skip the comparison in a clone without one.
- **Behaviour** (`evals/behaviour.json`): 18 scripted scenarios with the calls an agent should make, the calls it must not make, and the calls that must wait for the user's confirmation. Offline, each expected call is checked against the catalog and against the skills the scenario relies on.

Live (calls a paid model; prepared, not run): `evals/live/run-live.mjs` sends each scenario to Claude Code with this plugin, against a local stand-in server that speaks the production MCP handshake and tool list (`evals/live/mcp-surface.json`) and records every call, then grades the record. Without approval it only prints the plan and a token estimate. See `evals/live/README.md`.

## Development

```bash
node --test "test/*.test.mjs"     # Node 22 or newer: the test runner expands the pattern
claude plugin validate .
```

The hook tests run the hook script as Claude Code does (a child process, the hook JSON on stdin) against a local HTTP server. The transcript file's format is not a documented contract, so the reader in `hooks/mirabase.mjs` skips anything it does not recognise.

`evals/catalog.json` and `evals/live/mcp-surface.json` are generated from the engine source in [mirabase/mirabase](https://github.com/mirabase/mirabase): its developer MCP tools, their handshake text and the public API document. When those change there, the snapshots are regenerated and the skills updated until the tests pass. The handshake text and the `mirabase` skill state the same storage rules, so they change together.
