#!/usr/bin/env bash
# Phase 0 of InkOS with Mirabase, end to end, for one chapter. Nothing is installed into InkOS: the two meet only
# through the `inkos` command, the `mirabase` CLI and the book's files.
#
#   examples/inkos-with-mirabase/phase0-demo.sh <InkOS project> <book id> <author Space> <world Space> <book Space> \
#     "<task: the chapter in one or two sentences>" ["<the author's goal for the chapter>"]
#
#   1. Reads the author's and the world's canon from Mirabase within a token budget into a guidance file.
#   2. Has InkOS write the next chapter with it: inkos write next <book id> --context-file <file> --json.
#   3. Mirrors the book folder into the book Space with `mirabase sync`, on a branch, through a staging copy (the book
#      folder is only read), and prints the commands that show the diff and merge it with a change message.
#
# Environment: MIRABASE_API_KEY (an agent key: read on the three Spaces, write on the book Space) and MIRABASE_API_URL.
#   DEMO_BUDGET=2500      token budget of the context
#   DEMO_MESSAGE=...      the change message recorded on every merged version (default "next chapter by InkOS")
#   DEMO_MERGE=1          merge the branch at once instead of printing the commands
#   DEMO_SKIP_WRITE=1     skip steps 1 and 2 (no InkOS, or no model for it) and only mirror the book as it is
#   DEMO_SAMPLE=1         with DEMO_SKIP_WRITE=1, when the book does not exist, create a small sample book in InkOS 1.8's
#                         folder layout first: enough to mirror, not a book InkOS can open (no inkos.json, a short book.json)
set -euo pipefail

if [ "$#" -lt 6 ]; then
  awk 'NR > 1 && /^#/ { sub(/^# ?/, ""); print; next } NR > 1 { exit }' "$0"
  exit 2
fi
project=$1 book=$2 author=$3 world=$4 space=$5 task=$6 goal=${7:-}
if [ "${DEMO_SAMPLE:-}" = 1 ] && [ "${DEMO_SKIP_WRITE:-}" != 1 ]; then
  echo "DEMO_SAMPLE=1 needs DEMO_SKIP_WRITE=1: InkOS cannot write in the sample book; create a real one with inkos init and inkos book create" >&2
  exit 2
fi
script="$(cd "$(dirname "$0")/../.." && pwd)/skills/inkos-with-mirabase/scripts/inkos-mirabase.mjs"

: "${MIRABASE_API_KEY:?set MIRABASE_API_KEY to a key of the agent, never the root key}"
command -v node >/dev/null || { echo "Node 18 or newer is needed" >&2; exit 1; }
command -v mirabase >/dev/null || { echo "the mirabase CLI is needed: npm install -g @mirabase/cli (macOS and Linux)" >&2; exit 1; }
if [ "${DEMO_SKIP_WRITE:-}" != 1 ]; then
  command -v inkos >/dev/null || { echo "InkOS is needed: npm install -g @actalk/inkos (or set DEMO_SKIP_WRITE=1)" >&2; exit 1; }
fi

if [ "${DEMO_SAMPLE:-}" = 1 ] && [ ! -f "$project/books/$book/book.json" ] && [ ! -f "$project/works/$book/source/book.json" ]; then
  echo "== 0. a sample book in $project/books/$book"
  mkdir -p "$project/books/$book/story/roles/major" "$project/books/$book/chapters"
  printf '{"id":"%s","title":"Northbound","language":"en"}\n' "$book" > "$project/books/$book/book.json"
  printf '# Author intent\nA long novel about oaths kept and broken.\n' > "$project/books/$book/story/author_intent.md"
  printf '# Current focus\nLin Zhao travels north.\n' > "$project/books/$book/story/current_focus.md"
  printf '# Lin Zhao\nLeft-handed swordsman.\n' > "$project/books/$book/story/roles/major/lin-zhao.md"
  printf '# Chapter 1 Snow\nSnow fell on the northern road.\n' > "$project/books/$book/chapters/0001_Snow.md"
  printf '[{"number":1,"title":"Snow"}]\n' > "$project/books/$book/chapters/index.json"
fi

if [ "${DEMO_SKIP_WRITE:-}" != 1 ]; then
  guide=$(mktemp "${TMPDIR:-/tmp}/inkos-guidance.XXXXXX")
  trap 'rm -f "$guide"' EXIT

  echo "== 1. context from $author, $world and $space"
  goal_option=()
  [ -n "$goal" ] && goal_option=(--goal "$goal")
  node "$script" context --spaces "$author,$world,$space" --task "$task" --budget "${DEMO_BUDGET:-2500}" \
    ${goal_option[@]+"${goal_option[@]}"} --out "$guide"

  echo "== 2. InkOS writes the next chapter of $book"
  (cd "$project" && inkos write next "$book" --context-file "$guide" --json)
fi

echo "== 3. mirror $book into $space"
merge=()
[ "${DEMO_MERGE:-}" = 1 ] && merge=(--merge)
node "$script" mirror --project "$project" --book "$book" --space "$space" \
  --message "${DEMO_MESSAGE:-next chapter by InkOS}" ${merge[@]+"${merge[@]}"}
