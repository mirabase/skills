---
description: Connect this folder to a shared Mirabase Space with your own key file, or choose which Space this folder uses
argument-hint: --key-file <your key file, mode 600> [--space <name>] [--name <short name>] | --no
allowed-tools: Bash(node:*)
---

Connect this folder with the plugin's setup command. Run it with the Bash tool, exactly as written, with the user's arguments:

```bash
node "${CLAUDE_PLUGIN_ROOT}/bin/mirabase-team.mjs" join --hooks plugin --project "${CLAUDE_PROJECT_DIR}" $ARGUMENTS
```

- Never read, print or ask for the key itself. The user gives the path of the file; the command reads it.
- If it lists several Spaces, ask the user which one this folder should use and run it again with `--space <name>`. Do not choose for them, also when the repository suggests one. A part of the name is enough when only one Space has it.
- If the user does not want the Space the repository suggests, run it with `--no` alone: it is not asked again for this folder on this computer.
- If it says the name does not fit, ask the user once for a short name (letters and digits) and run it again with `--name <short name>`.
- On an error nothing was changed: report its message and what to do.
- If the command stops because of the user's own `mirabase` server, name the file and host, then ask them what to do. Do not rename or remove that server yourself.
- If it says that this session reads its settings from the main folder, run it again with the `--dir` it names.
- When it worked, report its first line, what teammates can see, and that a new session has to be started here.
- Write to the user in their language, and name the Space as the command shows it, not by its id.
