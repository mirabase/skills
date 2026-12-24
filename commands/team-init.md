---
description: Set up several agents to share one Mirabase Space (one key per role) and join this checkout as lead
argument-hint: --space ext:<project> --admin-key-file <file with mode 600> [--require-if-match] [--roles lead,worker,reviewer,reader]
allowed-tools: Bash(node:*)
---

Set up a Mirabase team for this project with the plugin's setup command. Run it with the Bash tool, exactly as written, with the user's arguments:

```bash
node "${CLAUDE_PLUGIN_ROOT}/bin/mirabase-team.mjs" init $ARGUMENTS
```

- The arguments must include `--space` and `--admin-key-file`. If either is missing, ask the user for it and stop; do not guess a Space.
- The administrator key is read from that file (mode 600) and is not stored. Never ask the user to paste a key into the chat, never print, echo or read the key file yourself.
- Report what the command printed, in the user's language: the roles set up, where each role's key file is, and that this checkout is now `lead`. On an error, report its message and the roles set up so far; running the same command again reuses them.
- Then tell the user to run `/mirabase:team-assign --role worker --dir <other worktree>` in each other checkout, and to restart Claude Code here so the hooks pick up the team.
