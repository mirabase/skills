---
description: Disconnect this folder, or every folder on this computer, from its Mirabase Space
argument-hint: [--all] [--delete-key]
allowed-tools: Bash(node:*)
---

Run the plugin's setup command with the Bash tool, exactly as written, with the user's arguments:

```bash
node "${CLAUDE_PLUGIN_ROOT}/bin/mirabase-team.mjs" leave $ARGUMENTS
```

- Without arguments it disconnects this folder only. Add `--all` or `--delete-key` only when the user asked for that.
- It deletes nothing in the Space. Do not delete anything there on your own.
- Report what it printed in a few lines, in the user's language: the Space by its name, and where the key file is. If it says a server named `mirabase` was restored, or that others may still be warned about files, pass that on.
