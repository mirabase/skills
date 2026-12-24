---
description: Show which Mirabase team, role and instance this checkout runs as, and whether its key file is in place
argument-hint: [--dir <checkout>]
allowed-tools: Bash(node:*)
---

Run the plugin's setup command with the Bash tool, exactly as written:

```bash
node "${CLAUDE_PLUGIN_ROOT}/bin/mirabase-team.mjs" status $ARGUMENTS
```

Report what it printed in a few lines, in the user's language and with the Space's name, not its id: the Space, role and instance, what is read, where saves and this conversation go and who can read them, the address, and any problem it names (no assignment, a key file that is missing or readable by others). It never prints a key; do not read the key file yourself.
