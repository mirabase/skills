---
name: mirabase-sync
description: Keep a local folder and a Mirabase Space synchronized with the mirabase CLI (sync, mount, drain, git save and restore), or follow changes without it through the change feed and webhooks. Use when the user says “sync this folder with Mirabase”, “mount the Space as a drive”, “save my repo state to Mirabase”, “watch for changes”, “notify my server when files change”, 「把本地目录和空间同步」「挂载成本地盘」「监听变更」「配一个 webhook」. Not for single files through the API (mirabase-files) or loading documents for cited answers (mirabase-knowledge-base).
---

# Sync, mount and change feeds

**Toolsets:** `core`.

Tools that only understand a local folder (compilers, test runners, editors) can work on a Space through the `mirabase` CLI. Programs that react to changes use the change feed or webhooks.

## Is the CLI available?

```bash
command -v mirabase && mirabase help
```

The CLI is for macOS and Linux (x64 and arm64) and runs as `mirabase`. Each release publishes it on npm (`npm install -g @mirabase/cli` installs it with the binary for the platform), in Homebrew (`brew tap mirabase/tap && brew trust --tap mirabase/tap && brew install mirabase/tap/mirabase`) and as archives on the [GitHub release](https://github.com/mirabase/mirabase/releases), checked against `mirabase_<version>_SHA256SUMS`. There is no Windows build; on Windows it runs in WSL 2 (the Linux build). If it is not on `PATH`, tell the user one of those commands and install it only if they agree; never download a binary from anywhere else, and use the fallbacks below until it is installed. It reads `MIRABASE_API_KEY` (required), `MIRABASE_API_URL`, `MIRABASE_SPACE` and `MIRABASE_STATE_DIR` from the environment; never pass the key on the command line.

| Situation | Command |
| --- | --- |
| Any machine | `mirabase sync <dir> --space <s>` (pull, watch, push); `--once` pushes and exits |
| Linux with FUSE (`fuse3`), macOS with macFUSE (not FUSE-T; mounting is not yet tested on macOS) | `mirabase mount <dir> --space <s>` (`--read-only`), `mirabase unmount <dir>` |
| Before you stop or report work as saved | `mirabase drain <dir> --timeout 5m` |
| Save or restore a git repository with uncommitted changes | `mirabase git save --space <s> [--name n]`, `mirabase git restore <checkpoint> <dir> --space <s>` |
| Branches from the shell | `mirabase branch create|list|get|rename|extend|diff|checkpoint|checkpoints|rollback|merge|abandon` |

`sync` and `mount` work on a branch (they open one without `--branch`), so local changes reach main only through a merge: `mirabase branch diff`, then `mirabase branch merge` after the user approves (`mirabase-branches`).

## Work on a Space from a local folder

1. Agree with the user on the folder, the Space, and that the folder holds no secrets: everything in it is uploaded. Then `mirabase sync ./work --space <s>` (or `mount`). Note the branch it reports.
2. Work in the folder.
3. Before finishing: `mirabase drain ./work --timeout 5m`. Exit `0` all uploaded; `1` writes abandoned or key refused; `2` timed out; `3` uploaded but another machine overwrote one of your writes. Report any non-zero code with the printed report (kept until `mirabase drain --ack`).
4. Show the branch diff and merge after approval.

`mirabase git save` uploads HEAD, the commit history and uncommitted changes as a checkpoint and prints its id; tell the user that the history goes too, look at the commits and uncommitted changes for credentials before every save, and get their yes. Untracked `.env` and ignored files in the working tree are skipped unless `--include-ignored` (do not add it when they may hold secrets); anything committed, in any commit of the history, is uploaded. `git restore` rebuilds the repository; staged changes come back unstaged.

## Follow changes without the CLI

**Change feed**: start from the `changes_cursor` of `GET /v2/spaces/{s}/tree` (or a snapshot); without `cursor` the feed starts now. Long-poll `GET /v2/spaces/{s}/changes?cursor=<c>&wait=30`, apply the events, store the returned `cursor`, repeat. A page can be short or empty while `has_more` is true. A key holds 4 long polls; a fifth is 429 `too_many_waiters`. Events are kept 90 days; 410 `cursor_expired` means changes were missed: list the whole `tree` again (`recursive=true`, every page), reconcile your copy with it once you have all pages, deletions included, then continue from its `changes_cursor`. For a quick summary, `mira.activity` is enough.

**Webhooks**: confirm the receiving URL with the user first: it will receive Space activity. `POST /v2/spaces/{s}/webhooks` with `{"url": "https://...", "ops": ["create", "update", "move", "delete", "restore"], "description": "..."}` (any subset of those `ops`) (public HTTPS on 443; `knowledge:manage` and the Space owner). The response holds the signing `secret` once: write it to a new private file (`f=$(mktemp)`; `curl ... -o "$f"`) rather than printing it, move the secret into the user's secret store, `rm -f "$f"`; a lost secret is rotated with `POST /v2/webhooks/{id}/rotate-secret` (ask first: the receiver must switch to the new secret; capture that response the same way). On the receiver, verify `Mirabase-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "t.body">`, reject a `t` more than five minutes old, and process each `delivery_id` once (a delivery can arrive twice). List them with `GET /v2/spaces/{s}/webhooks`; deliveries: `GET /v2/webhooks/{id}/deliveries`. Remove with `DELETE /v2/webhooks/{id}` after the user agrees.

## Without the CLI

| Need | Fallback |
| --- | --- |
| Files onto disk once | `mira.files.list` (`recursive: true`, following `cursor`) and `mira.files.read` per text file, every window until `content_window.truncated` is false; binaries via `GET .../files/content-url?path=`. Whole Space: `POST /v2/spaces/{s}/exports`, then `GET /v2/jobs/{job_id}/content-url`. |
| Push local text files | `mira.files.write` per file, or `POST .../files/batch` (50 files, 1 MiB), with the etag you last read as `if_match`. |
| Push a tar archive | Upload it as a file, then `POST /v2/spaces/{s}/imports` with `{"source_entry_id": "..."}` (`path` sets the folder; existing paths are skipped unless `on_conflict` is `overwrite`). |
| Review before main changes | Write to a branch with REST (`mirabase-branches`). |

## Errors

| Code | Do |
| --- | --- |
| Mount fails without `/dev/fuse` | Use `mirabase sync`. |
| `cursor_expired` (410) | Resync from `tree`. |
| `too_many_waiters` (429) | Close other long polls or wait. |
| `invalid_webhook_url` (422) | Not public HTTPS on 443. Ask for another URL. |
| `webhooks_unavailable` (503) | Not enabled on this deployment. Poll the feed. |
| `merge_conflict` after sync | See `mirabase-branches`. |
