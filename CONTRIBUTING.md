# Contributing

Thank you for improving the Mirabase plugin. The rules of the main repository apply here too: its
[contributing guide](https://github.com/mirabase/mirabase/blob/main/CONTRIBUTING.md) and
[code of conduct](https://github.com/mirabase/mirabase/blob/main/CODE_OF_CONDUCT.md). In particular, **sign off every
commit** with `git commit -s` (Developer Certificate of Origin); the `DCO` check on each pull request reports commits
without a sign-off. This page covers what is specific to the plugin.

## Before you open a pull request

```bash
node --test "test/*.test.mjs"   # Node 22 or newer
node evals/run.mjs              # trigger accuracy, overlap and static checks; no model, no network
claude plugin validate .        # the plugin and marketplace manifests
```

- A skill names only MCP tools and REST routes that exist. The static checks compare every name with
  `evals/catalog.json`, a snapshot of the engine's MCP tools and public API document.
- A new skill or a changed description comes with cases in `evals/triggers.json`: realistic requests, in English and
  Chinese, that should load it, and some that should not.
- The hooks never fail or delay a session, and send nothing beyond what the README lists under "What the hooks send,
  and what they do not". A change to what leaves the machine changes that section in the same pull request.
- Destructive actions (purging, forgetting a memory, deleting a key, deleting a branch) keep their confirmation rule;
  the tests check each pair.

## Changes that need the engine

A new tool, a changed tool description or a new route starts in
[mirabase/mirabase](https://github.com/mirabase/mirabase). The snapshots here (`evals/catalog.json` and
`evals/live/mcp-surface.json`) are generated from the engine source there. With a clone of it next to this repository
(`../mirabase`) or named in `MIRABASE_CHECKOUT`, `node evals/run.mjs --refresh-catalog` rebuilds `evals/catalog.json`
from that clone, and the tests compare the two.

## Security

Report vulnerabilities privately, as [SECURITY.md](SECURITY.md) describes, never in an issue.
