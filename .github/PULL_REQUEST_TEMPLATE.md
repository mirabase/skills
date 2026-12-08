<!-- Read CONTRIBUTING.md before opening a pull request. -->

## What and why

<!-- The problem this solves, and the issue it closes (Closes #123). -->

## How it was tested

<!-- The commands you ran and their result. For a skill or a description, also what you tried in a real agent. -->

## Checklist

- [ ] `node --test "test/*.test.mjs"`, `node evals/run.mjs` and `claude plugin validate .` pass
- [ ] A new skill or a changed description comes with cases in `evals/triggers.json`, in English and Chinese, including requests that should not load it
- [ ] Skills name only MCP tools and routes in `evals/catalog.json`; anything new in the engine starts in mirabase/mirabase
- [ ] A change to what the hooks send updates "What the hooks send, and what they do not" in README.md
- [ ] Destructive actions keep their confirmation rule
- [ ] No secrets, personal data, or third-party content without a compatible license
- [ ] Every commit is signed off (`git commit -s`, Developer Certificate of Origin), as described in CONTRIBUTING.md
