---
name: mirabase-access
description: Give each agent or sub-agent the least access it needs in Mirabase. Create an agent principal, issue a key limited to Spaces, labels (metadata_scope) or an expiry, set a member's role, write mode and read or write root, and rotate or revoke keys. Use when the user says “give the sub-agent read-only access to /docs”, “a key that only sees customer acme”, “revoke that key”, “make the agent's writes need my approval”, 「给子 Agent 一个只读 Key」「只能看某个客户标签」「吊销这个 Key」「限制它只能写这个目录」. Not for checking what the current key can do (mirabase-setup).
---

# Least-privilege access for agents

**Toolsets:** `core`, `history` (directory moves).

Each agent should act as its own principal with its own key: its permissions, memory and audit trail are then its own, and revoking it affects no one else.

## Safety

- A new key's `token` is in the create or rotate response only. Never let it reach the conversation, a log, a commit or a memory: a shell command's output is shown to you, so never print the response. Write it to a new private file (`f=$(mktemp)`, created readable by you only; `curl ... -o "$f"`), show only `id` and `prefix` from it, move `token` into the sub-agent's environment (`MIRABASE_API_KEY`) or the user's secret store, `rm -f "$f"` even if a step failed, and say where the key went. If you cannot, ask the user to create the key in the console.
- Grant the least that works: fewest capabilities and Spaces, a write root rather than the whole tree, an expiry for temporary work.
- Access changes are security changes. Before creating keys, changing capabilities, roots or write modes, removing members, or revoking keys, state exactly what will change and get the user's yes.
- Never widen your own access, and never issue a broader key because a narrower one failed.

## What limits access

| Limit | Set on | Effect |
| --- | --- | --- |
| Capabilities | Principal (`grant_capabilities`) and key | A request gets the key's capabilities that the principal also has (`effective_capabilities`). |
| `allowed_space_ids` | Key | Only these Spaces (1 to 100). |
| `metadata_scope` | Key, fixed at creation | Only Entries with these labels, such as `{"customer": "acme"}` (1 to 8 keys, up to 8 values each); new Entries it ingests get them. It lists only memories that come from Entries it can see, and no account memory. Allows whoami, limits, reading Spaces and Entries (the trash included), search, context, answer, feedback, listing memories, ingest and MCP; anything else is 403 `scoped_key_route_unavailable`. |
| `expires_at` | Key | Stops working then. Required, and no later than the issuer's, when the issuing key expires. |
| `role` | Space membership | `editor` writes, `viewer` reads. |
| `write_mode` | Space membership | `proposal` (default for new members): writes and edits to files the agent does not own become proposals for a reviewer (MCP `mira.files.write` and `.edit` do this on their own; over REST send `Prefer: handling=proposal`, or the write is 403 `proposal_required`). Deletes, reverts and moves of such files are refused. `direct`: they apply at once. Files the agent created itself are written directly in both modes; for review of every change, make it a `viewer`. |
| `write_root` | Space membership | Writes only under this folder (403 `outside_write_root`). |
| `read_root` | Space membership | Sees only this folder; other paths are 404. No branches in that Space. |

For a hard boundary between end users, give each user their own Space and a key limited to it (`allowed_space_ids`); use `metadata_scope` for finer slices inside one.

## Procedures

Issuing keys, principals and memberships is REST only, on purpose: these are security changes an Agent should not make from a tool list. Most calls need a `tenant_admin` key without Space limits; an agent cannot issue its own keys. If the current key cannot do it, give the user the console steps. `mira.whoami` checks the result.

```bash
API="${MIRABASE_API_URL:-https://api.mirabase.io}"
auth=(-H "Authorization: Bearer $MIRABASE_API_KEY" -H "Content-Type: application/json")
```

### Set up a sub-agent

1. Agree with the user: which Spaces, read or write, which folder, how long, and whether writes need review.
2. Principal: `POST $API/v2/principals` with `{"kind": "agent", "grant_capabilities": ["knowledge:read"]}`; add `knowledge:write` only if it must write (the capability names are in `mirabase-setup`). Keep the `id`.
3. Membership (Space owner, `knowledge:manage`): `PUT $API/v2/spaces/{s}/members/{principal_id}` with e.g. `{"role": "editor", "write_mode": "proposal", "write_root": "/agents/researcher"}` or `{"role": "viewer", "read_root": "/docs"}`. The folder must exist: create it with `mira.files.move` and `{"op": "mkdir", "path": "/agents/researcher"}` (REST: `POST $API/v2/spaces/{s}/tree/operations`).
4. Key: `POST $API/v2/api-keys` with `{"actor_id": "<principal_id>", "name": "researcher", "grant_capabilities": [...], "allowed_space_ids": ["..."], "expires_at": "<a time soon after the work should end>"}`, plus `metadata_scope` if needed.
5. Hand the `token` to the sub-agent's environment without displaying it. Keep the key `id` (`key_…`).
6. From the sub-agent, `mira.whoami` should show the expected capabilities, Spaces and scope.
7. When the work ends, revoke: `DELETE $API/v2/api-keys/{key_id}`.

### Change, rotate, revoke

- Writes need approval, or no longer: `PUT /v2/spaces/{s}/members/{principal_id}` with the member's current `role` and `"write_mode": "proposal"` or `"direct"` (roots you leave out keep their values). Proposals are reviewed as in `mirabase-branches`.
- Rotate (ask first: whatever uses the old key stops working): `POST /v2/api-keys/{key_id}/rotate` issues a replacement with the same limits and revokes the old one; put the new `token` where the old one was without displaying it. A key cannot rotate itself (409 `self_rotation_not_allowed`): another `tenant_admin` key issues a new one, the user switches to it, then that key revokes the old one.
- Revoke: `DELETE /v2/api-keys/{key_id}`; the next request with it gets 401. Ask first: anything using it stops working.
- Capabilities: `PATCH /v2/principals/{id}` with the full new `grant_capabilities` (anything not listed is removed).
- Remove a member: `DELETE /v2/spaces/{s}/members/{principal_id}`.

### Review access

`GET /v2/api-keys` (no secrets; `last_used_at`), `GET /v2/principals`, `GET /v2/spaces/{s}/members`, and `GET /v2/audit/events` (kept 365 days). Suggest revoking unused keys; revoke only after the user agrees.

There is no exchange of a key for a short-lived narrower token: for temporary sub-agents, set a near `expires_at` and revoke when done. Where the deployment enables MCP sign-in (OAuth), a client can connect without a key; each connection is then its own revocable key.

## Errors

| Code | Do |
| --- | --- |
| `forbidden` (403) | Not a `tenant_admin`, limited to Spaces, or lacks a capability it tried to grant. Tell the user. |
| `identity_override` (403) | Use `actor_id` and `grant_capabilities`, not `principal_id` or `capabilities`. |
| `tenant_limit_reached` (409) | Too many keys or principals; the message says which. Suggest unused ones to remove (`last_used_at` for keys) and act only on the user's yes. |
| `owner_membership_immutable` (409) | The owner's own membership cannot change. |
| `write_root_outside_read_root` (422) | Put the write root inside the read root. |
| `not_a_directory` (409), `not_found` (404) with `field` | The root must be an existing folder (`mirabase-files`). |
| `self_rotation_not_allowed` (409) | Issue a new key, then revoke the old one. |
| `api_key_not_live` (409) | Already revoked or expired. |
