---
description: Join a checkout or worktree to the Mirabase team as one role (writes .mirabase/agent.json, the MCP entry and the hooks)
argument-hint: --role lead|worker|reviewer|reader [--dir <checkout>] [--codex] [--settings local|shared]
allowed-tools: Bash(node:*)
---

Join a checkout to the Mirabase team with the plugin's setup command. Run it with the Bash tool, exactly as written, with the user's arguments:

```bash
node "${CLAUDE_PLUGIN_ROOT}/bin/mirabase-team.mjs" assign $ARGUMENTS
```

- The arguments must include `--role`. If it is missing, ask the user which role (`lead`, `worker`, `reviewer` or `reader`) and stop.
- Without `--dir` the current checkout is assigned. Run `team-init` first if the command says the team is not set up on this machine.
- If the command stops because of the user's own `mirabase` server, name the file and host, then ask them what to do. Do not rename or remove that server yourself.
- Report the instance name it printed (`<role>@<worktree>`) and the files it wrote, in the user's language. Name the Space by its name when it is shown. Never print a key: the files hold only the path of the role's key file.
- A Claude Code session in that checkout picks the team up when it starts; with `--codex`, Codex is started through `node "${CLAUDE_PLUGIN_ROOT}/bin/mirabase-team.mjs" run -- codex`.
