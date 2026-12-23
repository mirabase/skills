---
name: mirabase-setup
description: Connect an agent to Mirabase and check the connection with mira.whoami. Covers MCP setup, the API key in the environment, capabilities, visible Spaces, and what a 401, 403, 404 or 429 means. Use when the user says “connect Mirabase to Claude Code / Codex / Cursor”, “is my Mirabase key working?”, “which Spaces can this key see?”, “why was this call refused?”, 「接入 Mirabase」「这个 Key 能做什么」「为什么报 403」「MCP 连不上」. Not for issuing keys to sub-agents or changing access (mirabase-access).
---

# Connect and check

**Toolsets:** `core`. Tools of other toolsets (`history`, `memory`, `answer`) appear below only as examples.

## Safety

- The key lives in `MIRABASE_API_KEY`. Never print, echo, paste, write, commit or remember it. To identify it, show `key.prefix` from `mira.whoami`.
- If the user pastes a key into the chat, do not repeat it. Ask them to set it in the environment and to replace it if the conversation may be stored or shared: in the console on Mirabase Cloud; on a self-hosted server by revoking it and issuing a new one with an administrator key (`mirabase-access`).

## Connect

MCP endpoint: `<API address>/mcp` (Streamable HTTP), header `Authorization: Bearer <key>`. The API address is `https://api.mirabase.io` on Mirabase Cloud; a self-hosted server has its own (`http://127.0.0.1:4010` for a local starter) and takes keys only this way: it has no OAuth sign-in. Mirabase Cloud also supports OAuth sign-in for MCP clients, but the plugin's hooks call the REST API, which needs a key. The skills assume you register it as `mirabase`; the server reports itself as `mirabase-developer`. Tool definitions cost context on every turn: `/mcp?toolsets=core,history` lists only those groups (`core`, `history`, `memory`, `ingest`, `answer`, and `knowledge` where the deployment has it; default all). Unlisted tools are not available to your agent unless it calls the server directly: hosts such as Claude Code and Codex call only the tools the server listed. Each skill names the toolsets it needs at its top; list all of them for the skills you use.

| Client | How |
| --- | --- |
| Claude Code with the Mirabase plugin | `export MIRABASE_API_KEY=...`, and for a self-hosted server `export MIRABASE_API_URL=<its address>`, then start Claude Code with the plugin. Its `.mcp.json` and hooks read both from the environment; without the address they talk to Mirabase Cloud. |
| Claude Code with the plugin, in a team | The person has a key file of their own (mode 600): `/mirabase:team-join --key-file <file>` in the project folder. Never read that file. Browser sign-in connects the tools only; the hooks need the key. |
| Claude Code without the plugin | A `.mcp.json` entry like the plugin's, with the header `"Authorization": "Bearer ${MIRABASE_API_KEY}"`: Claude Code fills it from the environment, so the key is never written to a file. |
| Codex | `codex mcp add mirabase --url <API address>/mcp --bearer-token-env-var MIRABASE_API_KEY` (reads the key from the environment), then paste the Mirabase section into the project's `AGENTS.md` |
| Other MCP clients | A Streamable HTTP server at the URL above with the `Authorization` header. Read the key from an environment variable; never put it in a config file that may be committed. |
| No MCP | REST with the same key (`mirabase` skill). |

`MIRABASE_API_URL` points the plugin, CLI and SDKs at a self-hosted or local deployment. Other MCP clients keep the URL you configured: change it to that deployment's `/mcp`, or the key goes to the hosted service. Give each agent its own key on an `agent` principal (`mirabase-access`), never the deployment's root key: if `principal.roles` in `mira.whoami` has `tenant_admin`, tell the user this key can issue keys and reach every Space, and ask for an agent key.

## Check

1. `mira.whoami` (REST `GET /v2/whoami`). Read:
   - `principal.kind`: `agent` or `human`. Agent memory needs an agent key.
   - `effective_capabilities`: what this key can do now.
   - `key.allowed_space_ids`: if present, the only Spaces it reaches. `GET /v2/spaces` lists them.
   - `key.metadata_scope`: if present, it sees only Entries with those labels, and only whoami, search, context and its feedback, answer, `mira.entries.read`, listing memories and the trash, and ingest work (not the file tools).
   - `key.expires_at`.
2. Tell the user in plain words who the key acts as, what it can and cannot do, and which Spaces it reaches.

| Capability | Allows |
| --- | --- |
| `knowledge:read` | Read files, search, context, list memories, trash, activity |
| `knowledge:answer` | `mira.answer` |
| `knowledge:write` | Write and edit files, trash, restore, ingest, agent memory, branches, snapshots |
| `knowledge:manage` | Create and delete Spaces, purge, empty the trash, webhooks |
| `memory:candidate` | Propose memories that wait for review |
| `memory:confirm` | Project and account memory; correct and review memories |

`tools/list` shows only the tools this key can call. A missing tool means a missing capability, or a deployment without that feature (`mira.memory.get` needs memory consolidation).

## When a call fails

The tool text ends with `(code: …; retryable: …; field: …; next: …)`; the envelope is in `_meta["dev.mirabase/error"]` (REST: the body's `error`), where `next` is `remediation.action`. Branch on `next`, then on `type`:

| `type` (HTTP) | Do |
| --- | --- |
| `authentication` (401) | Key missing, wrong, revoked or expired. Check `MIRABASE_API_KEY` is set where the client runs; otherwise ask for a new key. Do not retry. |
| `permission` (403) | `mira.whoami`, compare with what the call needs, tell the user what is missing. Do not retry. |
| `not_found` (404) | Check the path or id (`mira.files.list`, `mira.trash.list`). Outside your `read_root` also answers 404. |
| `conflict` (409, 412) | `precondition_failed`: read the new content, re-apply your change to it, then write with the new etag. `path_conflict`: choose another path or ask. `space_busy`: wait and retry once. |
| `rate_limit` (429) | Wait `Retry-After` seconds and retry once. `limit` names the bucket. |
| `invalid_request` (400, 413, 422) | Fix the named `field`. Do not resend unchanged. |
| `server` (5xx) | Retry later if `retryable`. `answer_not_configured`: use `mira.context` and answer yourself. |

Unknown codes: go by `type` and `retryable`. Report failures with what you tried, the `code` and the `request_id`, never the key.

| Symptom | Check |
| --- | --- |
| No `mira.*` tools | Wrong URL, or the key was not in the client's environment when it started. Restart the client after `export`. Tools named `mira_search`, `mira_save` mean the URL ends in `/mcp/lean`: these skills need `/mcp`. |
| 401 everywhere | `GET /v2/whoami` with curl shows why, without printing the key. A self-hosted key with no `MIRABASE_API_URL` set went to Mirabase Cloud. |
| 403 `account_pending_approval` | The developer account waits for approval; retrying does not help. |
| 403 `scoped_key_route_unavailable` | The key has a `metadata_scope`. Use an allowed tool; if the task needs more, tell the user, who can ask whoever issues keys for one without a scope. |
| 403 `identity_override` (`next: remove_identity_fields`) | A metadata key or argument uses a reserved name: `user_id`, `tenant_id`, `principal_id`, `roles`, `entitlements`, `capabilities`. Rename it (for one end user, `end_user`); do not retry unchanged. |
| Search finds nothing you know is there | Pass `space_ids`; a limited key sees less; text is searchable by meaning only after indexing; `pending_processing` in the result means some Entries are still being processed. |
| 422 on search with many Spaces | Over 200 readable Spaces: name them with `space_ids`. |

The server negotiates MCP protocol versions 2025-11-25, 2025-06-18, 2025-03-26 and 2024-11-05. A failed tool result never carries `structuredContent`.
