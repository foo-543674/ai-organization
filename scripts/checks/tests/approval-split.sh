#!/bin/sh
# Tests for scripts/checks/approval-split.sh (docs/remote-acceptance.md case 13, the push-gate
# side). Builds throwaway git repositories under a temporary directory. Needs git and awk.
set -eu

here=$(cd "$(dirname "$0")" && pwd -P)
split="$here/../approval-split.sh"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
failures=0
n=0

# new_repo: a repository whose main has a CODEOWNERS protecting AGENTS.md and scripts/, and a
# branch "topic" checked out from it.
new_repo() {
  n=$((n + 1))
  repo="$work/repo$n"
  mkdir -p "$repo/.github" "$repo/src" "$repo/scripts"
  git -C "$repo" init -q -b main
  git -C "$repo" config user.name test
  git -C "$repo" config user.email test@example.invalid
  git -C "$repo" config commit.gpgsign false
  printf '/AGENTS.md @owner\n/scripts/ @owner\n/.github/ @owner\n' >"$repo/.github/CODEOWNERS"
  printf 'rules\n' >"$repo/AGENTS.md"
  printf 'a\n' >"$repo/src/a.ts"
  printf 'echo\n' >"$repo/scripts/x.sh"
  git -C "$repo" add -A
  git -C "$repo" commit -q -m base
  git -C "$repo" checkout -q -b topic
}

commit_all() {
  git -C "$repo" add -A
  git -C "$repo" commit -q -m change
}

# check <name> <expected exit> <base ref> [text expected in the output]
check() {
  set +e
  (cd "$repo" && sh "$split" git "$3") >"$work/out" 2>&1
  code=$?
  set -e
  if [ "$code" -ne "$2" ]; then
    printf 'FAIL %s (exit %s, expected %s)\n' "$1" "$code" "$2"
    sed 's/^/    /' "$work/out"
    failures=$((failures + 1))
    return 0
  fi
  if [ -n "${4:-}" ] && ! grep -q -- "$4" "$work/out"; then
    printf 'FAIL %s (output lacks: %s)\n' "$1" "$4"
    sed 's/^/    /' "$work/out"
    failures=$((failures + 1))
    return 0
  fi
  printf 'PASS %s\n' "$1"
}

new_repo
printf 'b\n' >"$repo/src/b.ts"
commit_all
check "only unprotected paths => pass" 0 main "OK"

new_repo
printf 'more rules\n' >>"$repo/AGENTS.md"
printf 'echo 2\n' >"$repo/scripts/y.sh"
commit_all
check "only protected paths => pass" 0 main "OK"

new_repo
printf 'more rules\n' >>"$repo/AGENTS.md"
printf 'b\n' >>"$repo/src/a.ts"
commit_all
check "protected and unprotected paths => refused" 1 main "separate branch and PR"
check "the refusal lists the protected side" 1 main "^  AGENTS.md$"
check "the refusal lists the unprotected side" 1 main "^  src/a.ts$"

new_repo
git -C "$repo" mv scripts/x.sh src/x.sh
commit_all
check "renaming a protected file to an unprotected path => refused" 1 main "^  scripts/x.sh$"

# With the branch's own CODEOWNERS everything here would be protected (exit 0); with the
# base's, src/a.ts is not protected and the branch is mixed.
new_repo
printf 'b\n' >>"$repo/src/a.ts"
printf '/.github/ @owner\n/src/ @owner\n' >"$repo/.github/CODEOWNERS"
commit_all
check "the branch's own CODEOWNERS does not count, the base's does" 1 main "^  src/a.ts$"

new_repo
printf 'echo\n' >"$repo/scripts/日本.sh"
printf 'b\n' >>"$repo/src/a.ts"
commit_all
check "a protected path with non-ASCII characters is matched unquoted" 1 main "^  scripts/日本.sh$"

# git quotes a path with a double quote or a backslash even with core.quotePath=false.
new_repo
printf 'echo\n' >"$repo/scripts/a\"b.sh"
printf 'b\n' >>"$repo/src/a.ts"
commit_all
check "a protected path with a double quote is matched unquoted" 1 main "^  scripts/a\"b.sh$"

new_repo
printf 'echo\n' >"$repo/scripts/a\\b.sh"
printf 'b\n' >>"$repo/src/a.ts"
commit_all
check "a protected path with a backslash is matched unquoted" 1 main "^  scripts/a\\\\b.sh$"

new_repo
printf 'echo\n' >"$repo/scripts/a
b.sh"
commit_all
check "a path with a newline => error, not a pass" 2 main "newline"

new_repo
printf 'b\n' >>"$repo/src/a.ts"
commit_all
git -C "$repo" checkout -q main
printf 'later\n' >>"$repo/AGENTS.md"
commit_all
git -C "$repo" checkout -q topic
check "changes on the base after the branch point are not the branch's" 0 main "OK"

new_repo
check "an unresolvable base => error, not a pass" 2 origin/main "does not resolve"

new_repo
git -C "$repo" rm -q .github/CODEOWNERS
commit_all
git -C "$repo" branch -q nocodeowners
check "a base without CODEOWNERS => error, not a pass" 2 nocodeowners "has no .github/CODEOWNERS"

# files mode
printf '/AGENTS.md @owner\n' >"$work/codeowners"
: >"$work/empty"
set +e
sh "$split" files "$work/codeowners" "$work/empty" >"$work/out" 2>&1
code=$?
set -e
if [ "$code" -eq 0 ] && [ ! -s "$work/out" ]; then
  printf 'PASS files: an empty change list => pass\n'
else
  printf 'FAIL files: an empty change list (exit %s)\n' "$code"
  failures=$((failures + 1))
fi

printf 'AGENTS.md\n \n' >"$work/blank-name"
set +e
sh "$split" files "$work/codeowners" "$work/blank-name" >"$work/out" 2>&1
code=$?
set -e
if [ "$code" -eq 1 ] && grep -q "^unprotected$(printf '\t') $" "$work/out"; then
  printf 'PASS files: a path made of a space is classified, not dropped\n'
else
  printf 'FAIL files: a path made of a space (exit %s, expected 1)\n' "$code"
  sed 's/^/    /' "$work/out"
  failures=$((failures + 1))
fi

set +e
sh "$split" files "$work/codeowners" "$work/missing" >"$work/out" 2>&1
code=$?
set -e
if [ "$code" -eq 2 ]; then
  printf 'PASS files: a missing input => error\n'
else
  printf 'FAIL files: a missing input (exit %s, expected 2)\n' "$code"
  failures=$((failures + 1))
fi

set +e
sh "$split" files >"$work/out" 2>&1
code=$?
set -e
if [ "$code" -eq 2 ]; then
  printf 'PASS no arguments => usage error\n'
else
  printf 'FAIL no arguments (exit %s, expected 2)\n' "$code"
  failures=$((failures + 1))
fi

if [ "$failures" -ne 0 ]; then
  printf '\napproval-split tests: %s failure(s)\n' "$failures"
  exit 1
fi
printf '\napproval-split tests: all passed\n'
