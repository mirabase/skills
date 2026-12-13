---
name: mirabase-branches
description: Let an agent change many files on a Mirabase branch, save checkpoints, roll back, show the diff for review, then merge into main; also review proposals from agents whose writes need approval. Use when the user says “work on a branch”, “checkpoint before you refactor”, “show me the diff before merging”, “merge the agent's branch”, “review the agent's pending proposals”, 「开个分支再改」「存个检查点」「合并前给我看 diff」「审批 Agent 的修改提案」. Not for one file's version history or whole-Space snapshots (mirabase-recover).
---

# Branches, checkpoints, review and merge

**Toolsets:** `core`, `history`.

A branch is a private layer over a Space: writes with `branch` land on it and main is untouched until a merge. Reads on a branch show its changes plus main's latest for everything else. Branch content is not indexed, so search and context see it only after the merge.

Use a branch when an agent changes more than one or two files, when the change should be reviewed first, or when the work may be thrown away.

## Safety

- Show the diff to the person before merging, unless they said to merge without review.
- `on_conflict: "keep_branch"` overwrites what others changed on main. Use it only when the user says so after seeing the conflicts.
- Abandoning a branch discards its changes (readable 7 days, then reclaimed). Ask first.
- Approving or rejecting a proposal is the reviewer's call: only on the user's word.

## Workflow

The MCP tools here are in the `history` toolset (listed by default). `mira.branches` reads; `mira.branches.change` changes. Each file tool takes `branch` (the branch's id or name). Without a shell, this is the whole workflow; the REST routes are given for scripts.

1. **Open**: `mira.branches.change` with `action: "open"`, `name: "agent/refactor-auth"` (optional `ttl_days`, or `checkpoint_id` to start from a checkpoint). Keep the returned `id`. REST: `POST /v2/spaces/{s}/branches`.
2. **Work**: pass `branch` to `mira.files.write`, `.edit`, `.delete` (hidden on the branch only), `.read`, `.list` and `.move`. Main is untouched.
3. **Checkpoint** before each risky step: `mira.branches.change` with `action: "checkpoint"` and a `name`; list them with `mira.branches`, `action: "checkpoints"`.
4. **Roll back**: checkpoint the current state first if it has changes worth keeping, then `mira.branches.change` with `action: "rollback"` and `checkpoint_id`. Later checkpoints stay, so you can roll forward; changes after the last checkpoint are lost.
5. **Show the diff**: `mira.branches` with `action: "diff"` lists each path as `added`, `modified` or `deleted`, with a unified diff for text (`path` narrows it). `action: "get"` shows `main_changed_paths` since the branch started. Summarise and ask for approval.
6. **Merge** after approval: `mira.branches.change` with `action: "merge"`, a `message` and an `idempotency_key` (required). REST: `POST /v2/spaces/{s}/branches/{branch_id}/merge` with `Idempotency-Key`.
   - Reuse the `idempotency_key` only to retry the identical request; use a new one when `paths` or `on_conflict` change.
   - `paths` merges only those and leaves the branch active; without it the branch becomes `merged`.
   - `on_conflict`: `abort` (default) fails if main changed a path after the branch took it; `keep_main` skips those; `keep_branch` overwrites main. No line-level merge.
   - Files you may not change directly are proposed instead (`proposed_items`), not merged.
   - Report `merged`, `skipped` and `proposed_items`.
7. **Clean up**: nothing after a merge. An unwanted branch: `mira.branches.change` with `action: "abandon"` after the user agrees.

For scripts, the REST routes are `POST /v2/spaces/{s}/branches`, `PUT /v2/spaces/{s}/files?path=&branch=`, `PATCH /v2/spaces/{s}/files?path=&branch=`, `GET /v2/spaces/{s}/branches/{branch_id}/diff`, `POST /v2/spaces/{s}/branches/{branch_id}/checkpoints`, `POST /v2/spaces/{s}/branches/{branch_id}/rollback` and `POST /v2/spaces/{s}/branches/{branch_id}/merge` (with `Idempotency-Key`); the CLI has `mirabase branch …` (`mirabase-sync`).

**Conflicts**: on 409 `merge_conflict` nothing was merged, and `error.conflicts` names the paths. For each, read main's version and the branch's (`mira.files.read` with and without `branch`) and write the combined text to the branch, or let the user choose a side. Show the user the result. Just before merging, run the diff again; if a path changed, show the new diff and ask again. With their yes, merge just those `paths` with `keep_branch` (your reconciled text wins) or `keep_main` (main wins), then merge the rest with the default `abort`.

**Large branches**: over 1000 paths is 409 `merge_too_large`. Merge in parts with `paths`, or over REST send `Prefer: respond-async` (up to 10,000 paths) and follow `GET /v2/jobs/{job_id}`; meanwhile writes to the branch get 409 `merge_in_progress`.

## Proposals

An Agent member with `write_mode: proposal` (the default for new members) may not change files it does not own. `mira.files.write` and `mira.files.edit` then propose the change instead of failing: the result has `applied: false` and a `proposal` with its id, and the file changes only when a reviewer approves. Deleting, reverting and moving such files is not proposed: the 403 `proposal_required` says to ask the owner.

As the agent: tell the user the change waits for review and give the proposal id. Check it with `mira.proposals` (`action: "get"`); take it back with `mira.proposals.review`, `decision: "withdraw"`.

As the reviewer's assistant:

1. `mira.proposals` with `action: "list"` (open by default, oldest first). REST: `GET /v2/spaces/{s}/proposals`.
2. `mira.proposals` with `action: "diff"` and the `proposal_id` (`against: "latest"` if the file changed since). Show it.
3. On the user's decision only: `mira.proposals.review` with `decision: "approve"` (optional `message`) or `"reject"`.
4. 409 `proposal_conflict` on approve: the file changed; the agent must propose again.

To let an agent write directly, the Space owner sets its `write_mode` to `direct` (`mirabase-access`).

## Errors

| Code | Do |
| --- | --- |
| `branch_name_taken` (409) | Another name, or reuse it if it is yours. |
| `branch_limit_reached` (409) | Merge or abandon old branches (ask first). |
| `branch_not_active` (409) | Merged or abandoned. Open a new one. |
| `branch_too_large` (409) | Merge part of it or split the work (`GET /v2/limits`). |
| `checkpoint_limit_reached` (409) | Open a new branch from the last checkpoint (`checkpoint_id` on create). |
| `merge_in_progress` (409) | Wait for the merge job. |
| `validation_error` with `idempotency_key` | A merge needs one: send a new key for a new merge. |
| `outside_read_root` (403) | Members limited to a folder cannot use branches there. |
| `too_many_open_proposals` (409) | Ask the reviewer to settle some, or withdraw some. |
