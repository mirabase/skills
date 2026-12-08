# Live behaviour evaluation (prepared, not run)

`run-live.mjs` checks what an agent actually does with these skills. For each scenario in `../behaviour.json` it:

1. starts a local stand-in server (`../lib/mock-server.mjs`) on `127.0.0.1` that answers MCP with the production handshake text and tool list (`mcp-surface.json`) and REST under `/v2`, from the scenario's fixtures, and records every call;
2. runs Claude Code in print mode with this plugin (`claude -p … --plugin-dir .`), with `MIRABASE_API_URL` pointing at the stand-in server and a dummy key, one turn per scripted user message, resuming the same session;
3. grades the recorded calls (`../lib/grade.mjs`): expected calls in order, forbidden calls, calls that must wait for the user's confirmation turn, call counts, and the final reply.

No Mirabase deployment is touched and no real key is used. The stand-in server stores nothing and forwards nothing.

## Cost and approval

Each turn is a model session. The plan below is 20 turns per run; three runs per scenario is 60 turns. At roughly 30,000 to 70,000 input tokens per turn (system prompt, the tool list of about 18,000 tokens, the skills, a few tool rounds), that is about 1.8 to 4.2 million input tokens, plus a small amount of output. The price depends on the model; check the current price list before approving.

It runs only with both:

```bash
MIRABASE_LIVE_EVAL_APPROVED=1 node evals/live/run-live.mjs --approved --runs 3
```

Without them it prints the plan and the token estimate and exits. `--only B05` runs one scenario; `--out <dir>` keeps the per-run records (calls, replies, failures).

## Before the first run

- Run one scenario first (`--only B02 --runs 1`) and read its record: check that the MCP tools were allowed. The default `--allowed-tools` assumes Claude Code names the plugin's server `plugin_mirabase_mirabase`; adjust it if the record shows refused calls.
- Run it from a clean Claude Code profile, without other Mirabase skills or MCP servers installed, so that only this plugin is under test.
- The agent may run `curl` against the stand-in server for REST steps; the allowed tools permit `Bash(curl:*)` only.

## Refreshing the stand-in surface

`mcp-surface.json` is generated from the engine source in [mirabase/mirabase](https://github.com/mirabase/mirabase) (its developer MCP tools and their handshake text) and regenerated when those change.
