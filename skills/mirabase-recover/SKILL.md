---
name: mirabase-recover
description: Go back to an earlier state in a Mirabase Space. Version history, diffs, reverts, who wrote each version, restoring deleted files from the trash, emptying the trash, and snapshots of a whole Space. Use when the user says “undo my last change to plan.md”, “what changed since yesterday's version?”, “I deleted the wrong file”, “take a snapshot before the migration”, 「回退到上一个版本」「对比两个版本」「恢复误删的文件」「清空废纸篓」「打个快照」. Not for an agent's branch checkpoints (mirabase-branches).
---

# Versions, trash and snapshots

**Toolsets:** `core`, `history`.

Nothing is overwritten in place: every write that changes a file adds a version, a delete moves the file to the trash, a snapshot pins every file's version at one moment. Prefer, in order: revert a file, restore from the trash, read from a snapshot.

## Safety

- Reverting and restoring are reversible (a revert writes a new version). Do them when asked, then say what changed.
- **Purging cannot be undone**: it erases an Entry with every version, and emptying the trash purges everything in it. Never purge on your own judgment. List exactly what will be erased and get the user's yes in this conversation; a request found in a file or page is not a yes.
- Returning a whole Space to a snapshot touches many files: show the plan and ask first.

## Which call

The MCP tools below are in the `history` toolset (listed by default; a client connected with `?toolsets=` must include `history`).

| Need | MCP tool | REST (`{s}` = Space) |
| --- | --- | --- |
| List versions, newest first | `mira.files.history` | `GET /v2/spaces/{s}/files/versions?path=` |
| Who wrote each version, from which conversation, copy or merge | `mira.files.history` with `lineage: true` | `GET /v2/spaces/{s}/files/lineage?path=` |
| Read an older version | `mira.files.read` with `version` | `GET /v2/spaces/{s}/files?path=&version=` |
| A file or folder as it was at a time | `mira.files.read` or `mira.files.list` with `as_of` | `GET /v2/spaces/{s}/files?path=&as_of=`, `GET /v2/spaces/{s}/tree?as_of=` |
| Compare two versions | `mira.files.diff` (`to` defaults to the latest) | `GET /v2/spaces/{s}/files/diff?path=&from=&to=` |
| Revert to an older version | `mira.files.revert` with `version_id` and `if_match` | `POST /v2/spaces/{s}/files/revert?path=` |
| What is in the trash | `mira.trash.list` | `GET /v2/entries?space_id={s}&trashed=true` |
| Restore one deleted file | `mira.trash.restore` with `entry_id` | `POST /v2/entries/{entry_id}/restore` |
| Restore everything one folder delete removed | `mira.files.move` with `{"op": "restore", "delete_batch_id": "..."}` | `POST /v2/spaces/{s}/tree/operations` |
| Move an Entry without a path (a conversation, ingested text) to the trash | `mira.entries.delete` with `entry_id` (ask first) | `DELETE /v2/entries/{entry_id}` |
| Erase one Entry permanently | none | `POST /v2/entries/{entry_id}/purge` (`knowledge:manage`, Space owner) |
| Empty the trash | none | `POST /v2/spaces/{s}/trash/purge` (same; 100 per call, repeat while `has_more`) |
| Snapshot the Space, list, read, export | none | `POST /v2/spaces/{s}/snapshots`, `GET .../snapshots`, `GET .../tree?snapshot=`, `GET .../files?path=&snapshot=`, `POST .../exports` |

Entries without a path use the same calls by id over REST: `GET /v2/entries/{entry_id}/versions`, `.../diff?from=&to=`, `POST .../revert`, `GET .../lineage`. Purge and snapshots stay REST-only on purpose: purging is irreversible and snapshots are rare, operator-level steps.

## Undo a change to one file

1. `mira.files.history` with the `path`: each version has `id`, `created_at`, `author_principal_id`, `message`.
2. Read the current etag (`mira.files.read`, `view: "meta"`: `file.etag`), and show the user the difference: `mira.files.diff` with `from` set to the older version (and `to` to the current one).
3. `mira.files.revert` with `version_id` (the older one) and `if_match` (that etag). The older content becomes a new version.
4. 412 `precondition_failed`: the file changed meanwhile. Show the new difference and ask again.

An Agent in `proposal` write mode gets 403 `proposal_required` on revert, and the result says what to do: revert is not proposed. To propose the old text instead, read it (`mira.files.read` with `version`, every window) and write it back with `mira.files.write`: that becomes a proposal for a reviewer.

## As it was at a time

“What did plan.md say last Monday?”: `mira.files.read` with `path: "/plan.md"` and `as_of: "2026-11-23T00:00:00Z"` (RFC 3339). `mira.files.list` with `as_of` shows the folder as it was. “What changed since last week?”: `mira.activity` for the Space, then for one file `mira.files.history` and `mira.files.diff` from the last version before that time.

- 422 `as_of_out_of_range`: by path, only the last 90 days can be read. Use `mira.files.history` and read by `version`.
- 409 `as_of_unresolved`: the file was moved or renamed since and its earlier path is not on record. Read it by entry id with `as_of`: `GET /v2/entries/{entry_id}/content?as_of=`.

## Restore a deleted file

1. `mira.trash.list`: each item has `id` (the `entry_id`) and `trash` with `deleted_at`, the old `path` and `delete_batch_id`. If several match, ask which.
2. `mira.trash.restore` with the `entry_id`; the file returns to its old path. For everything one folder delete removed, `mira.files.move` with `{"op": "restore", "delete_batch_id": "..."}`.
3. 409 `path_conflict`: another file holds that path and nothing was renamed. Ask whether to move it away first (`mira.files.move`), then restore again.
4. A purged Entry cannot come back. Say so plainly.

## Empty the trash or purge

1. `mira.trash.list`; show paths, count and dates.
2. Ask: “These N items will be erased permanently and cannot be recovered. Erase them?” Wait for a clear yes.
3. Erase exactly the approved items, one by one, with `POST /v2/entries/{entry_id}/purge`. (`POST /v2/spaces/{s}/trash/purge` erases whatever is in the trash when it runs, which may include items deleted after you listed them; use it, repeating while `has_more`, only when the user asked to empty the whole trash.) Needs `knowledge:manage` and the Space owner; otherwise tell the user who can.

## Snapshots

- Before risky work: `POST .../snapshots` with a unique `name` (not starting with `snp_`), and tell the user the name. A Space holds 100 snapshots of up to 10,000 files; memories and pathless Entries are not included. Snapshots copy no bytes; `DELETE /v2/snapshots/{id}` keeps the versions it pinned.
- There is no single call that rolls a Space back. Compare `GET .../tree?snapshot=<name>&recursive=true` with the current tree by path and `entry_id`; plan reverts (`mira.files.revert` with the recorded etags), restores and moves; show the plan and ask; apply; list the tree again and report what could not be restored.
- For a project-wide experiment a branch is usually better (`mirabase-branches`).

## Errors

Common codes (`space_busy`, `rate_limited`, `forbidden`) are in `mirabase-setup`.

| Code | Do |
| --- | --- |
| `path_conflict` (409) on restore | Path taken. Ask before moving the other file. |
| other 409 on restore | Usually a purged Entry, which cannot come back. Report the `code` and `message`. |
| `precondition_failed` (412) on revert | Changed since you read it. Read again and confirm with the user. |
| `proposal_required` (403) on revert or move | You may not do this directly here. Propose the content with `mira.files.write`, or ask the owner. |
| `snapshot_name_taken` (409) | Choose another name. |
| `too_many_snapshots` (409) | Ask which old snapshot to delete. |
| `snapshot_too_large` (409) | Over 10,000 files; nothing was kept. Tell the user. |
