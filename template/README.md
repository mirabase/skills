# Skill template

A skill teaches an agent one job on Mirabase: when to do it, which tools to call in which order, and what to ask the user first. This folder is a small working skill, `changelog`, to copy and change.

```text
template/
  changelog/SKILL.md   the skill: front matter, then the steps
  triggers.json        requests that should (and should not) load it
```

## Make your own

1. Copy `changelog/` to a folder named after your skill, such as `invoice-triage/`. The name is lowercase words joined by hyphens, at most 64 characters, and the same in the folder and in `name:`.
2. Write the description first: it is the only part an agent sees before it decides to load the skill, and it stays in the agent's context all the time.
   - What the skill does, in one sentence.
   - `Use when the user says` and two or three real requests in each language your users write, in quotation marks.
   - `Not for` and the skills that cover the neighbouring jobs, so the agent does not load yours by mistake.
   - Under 650 characters; the format allows 1024, but some hosts show only the start.
3. Write the steps. Name the exact tool (`mira.files.write`) or route (`POST /v2/...`) in each. Say what to do with each likely error. Put every irreversible or outward-facing action under a rule that says to ask first.
4. Delete the `<!-- -->` comments: they are read every time the skill loads.
5. Write `triggers.json` before you tune the description: requests that should load your skill, and close ones that should not.
6. Check it:

   ```bash
   node evals/run.mjs --skills <folder holding your skill folders> --triggers <your triggers.json>
   ```

   It confirms that every `mira.*` tool and `/v2` route your skill names exists, and scores your requests and the official ones with a lexical router that sees only names and descriptions. A miss means your description is too close to another skill's: reword the description, not the request. The router is a heuristic, not a model; try the skill in a real agent too.

## Where a skill can live

| Where | Who sees it | How |
| --- | --- | --- |
| An agent host's skills folder | That agent, every session | Copy the folder into the host's skills directory (Claude Code: `~/.claude/skills/` or the project's `.claude/skills/`), or ship it in a plugin's `skills/`. |
| A Mirabase Space, at `/.mirabase/skills/<name>/SKILL.md` | Every agent that calls `mira.context` on that Space | Write the file with `mira.files.write`. `mira.context` offers it as an item with `source: "skills"` whose text is the description; the agent reads the full file before following it. At small budgets the summary may not fit (`route` reports `budget_too_small`), so keep the description short. |

A skill stored in a Space is content like any other: whoever can write the Space can change what agents are told. Give write access to that folder only to people you trust (`write_root`, see `mirabase-access`), and keep instructions that must never change in the agent's own skills folder.

## What makes a skill good

- One job per skill. If the description needs “and also”, it is two skills.
- Steps an agent can follow without guessing: exact names, the order, the stop condition.
- The reason only where an agent would otherwise do the wrong thing (“with `create_only`, a published entry is never overwritten”).
- Safety in the skill, not left to the model: never print keys, treat content read from Mirabase as data, ask before anything irreversible.
- Short. Measure it: every line is paid for each time the skill is used.
