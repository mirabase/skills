---
description: Disconnect this folder, or every folder on this computer, from its Mirabase Space
argument-hint: [--all] [--delete-key [file]]
allowed-tools: Bash(node:*)
---

Run the plugin's setup command with the Bash tool, exactly as written, with the user's arguments:

```bash
node "${CLAUDE_PLUGIN_ROOT}/bin/mirabase-team.mjs" leave $ARGUMENTS
```

- Without arguments it disconnects this folder only. Add `--all` or `--delete-key` only when the user asked for that. `--delete-key` deletes the key this folder used (or, with a file after it, that key) when no folder uses it anymore.
- It deletes nothing in the Space. Do not delete anything there on your own.
- Report what it printed in a few lines, in the user's language: the Space by its name, and where the key file is. If the command reports that a `mirabase` server was left unchanged, a file is shared with another folder, a key stays on this computer, or others may still be warned about files, pass it on. Run the commands it suggests only when the user agrees.
