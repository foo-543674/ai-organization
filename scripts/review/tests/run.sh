#!/bin/sh
# Tests for scripts/review/ledger: the cases of docs/review-contract.md
# "生成した仕組みが満たすべきケース" plus input validation. Host tools only (git + POSIX sh).
set -eu

here=$(cd "$(dirname "$0")" && pwd -P)
ledger_src="$here/../ledger"
hooks_src="$here/../../../.githooks"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
failures=0
case_no=0

pass() { printf 'PASS %s\n' "$1"; }
fail() {
  printf 'FAIL %s\n' "$1"
  failures=$((failures + 1))
}

# Fresh repository with one staged change. The ledger lives in .git, so each case is isolated.
new_repo() {
  case_no=$((case_no + 1))
  repo="$work/repo$case_no"
  mkdir -p "$repo/scripts/review" "$repo/.contexts" "$repo/docs"
  cp "$ledger_src" "$repo/scripts/review/ledger"
  printf 'contract\n' >"$repo/docs/review-contract.md"
  git -C "$repo" init -q -b main
  git -C "$repo" config user.name "ledger test"
  git -C "$repo" config user.email "ledger-test@example.invalid"
  git -C "$repo" add -A
  git -C "$repo" -c core.hooksPath=/dev/null commit -q -m "init"
  printf 'change\n' >"$repo/file.txt"
  git -C "$repo" add file.txt
}

L() { (cd "$repo" && sh scripts/review/ledger "$@"); }

expect_blocked() {
  if L check commit >"$work/out" 2>&1; then fail "$1 (expected blocked)"; else pass "$1"; fi
}
expect_allowed() {
  if L check commit >"$work/out" 2>&1; then pass "$1"; else
    fail "$1 (expected allowed)"
    sed 's/^/    /' "$work/out"
  fi
}

decision() {
  # $1: id, $2: state
  printf '# 判断依頼\n\n## %s: test decision\n\n- 状態: %s\n- 問い: test\n' "$1" "$2" \
    >"$repo/.contexts/decision-requests.md"
}

# --- case 5: no review output ---------------------------------------------------------------
new_repo
expect_blocked "case 5a: no review round at all blocks"
L round commit failed --reviewer test >/dev/null
expect_blocked "case 5b: only a failed round (no reviewer output) blocks"
r=$(L round commit completed --reviewer test)
expect_allowed "a completed round with no findings allows"

# --- diff changed after review ----------------------------------------------------------------
printf 'more\n' >>"$repo/file.txt"
git -C "$repo" add file.txt
expect_blocked "changing the staged diff after review blocks"

# --- case 1: critical not reported again is still open ----------------------------------------
new_repo
r1=$(L round commit completed --reviewer test)
f=$(L finding --round "$r1" --id new --severity critical --state open --target file.txt:1 --basis "spec")
L round commit completed --reviewer test >/dev/null # second round reports nothing
expect_blocked "case 1: a critical missing from the next round still blocks"
r3=$(L round commit completed --reviewer test)
L finding --round "$r3" --id "$f" --severity critical --state fixed-unconfirmed --target file.txt:1 --basis "spec" --disposition "test added" >/dev/null
expect_blocked "a critical that is fixed but unconfirmed blocks"
L finding --round "$r3" --id "$f" --severity critical --state resolved --target file.txt:1 --basis "spec" --disposition "reviewer ran the test" >/dev/null
expect_allowed "a resolved critical allows"

# --- case 3: resolved critical reopened ---------------------------------------------------------
L finding --round "$r3" --id "$f" --severity critical --state open --target file.txt:1 --basis "new evidence: regression" >/dev/null
expect_blocked "case 3: a resolved critical reopened with new evidence blocks"

# --- case 2: rejected important with evidence ---------------------------------------------------
new_repo
r=$(L round commit completed --reviewer test)
f=$(L finding --round "$r" --id new --severity important --state open --target a:1 --basis "naming")
expect_blocked "an open important blocks"
L finding --round "$r" --id "$f" --severity important --state rejected --target a:1 --basis "naming" --disposition "spec section X allows it" >/dev/null
expect_allowed "case 2: an important rejected with evidence allows"
f2=$(L finding --round "$r" --id new --severity minor --state open --target b:1 --basis "style")
[ -n "$f2" ]
expect_allowed "an open minor allows"

# --- case 4: escalated critical -----------------------------------------------------------------
new_repo
r=$(L round commit completed --reviewer test)
L finding --round "$r" --id new --severity critical --state escalated --target a:1 --basis "intent conflict" --escalation DR-0007 >/dev/null
expect_blocked "case 4a: an escalated critical without a decision request blocks"
decision DR-0007 open
expect_allowed "case 4b: an escalated critical with an open decision request allows commit"
decision DR-0007 answered
expect_blocked "case 4c: an escalated critical whose decision was answered blocks until re-reviewed"
decision DR-00071 open
expect_blocked "case 4d: a decision request with a longer id does not match"

# --- validation -----------------------------------------------------------------------------------
new_repo
r=$(L round commit completed --reviewer test)
if L finding --round "$r" --id new --severity critical --state deferred --target a:1 --basis b --disposition d >/dev/null 2>&1; then
  fail "deferring a critical is rejected"
else pass "deferring a critical is rejected"; fi
if L finding --round "$r" --id new --severity important --state rejected --target a:1 --basis b >/dev/null 2>&1; then
  fail "rejecting without a disposition is rejected"
else pass "rejecting without a disposition is rejected"; fi
if L finding --round R-9999 --id new --severity minor --state open --target a:1 --basis b >/dev/null 2>&1; then
  fail "an unknown round is rejected"
else pass "an unknown round is rejected"; fi
if L finding --round "$r" --id F-0042 --severity minor --state open --target a:1 --basis b >/dev/null 2>&1; then
  fail "an unknown finding id is rejected"
else pass "an unknown finding id is rejected"; fi
f=$(L finding --round "$r" --id new --severity important --state open --target "a	tab:1" --basis "multi
line")
if L show | grep -q "^$f	$r	important	open	a tab:1	multi line	-	unknown	-	"; then
  pass "tabs and newlines in values are flattened and empty values stored as -"
else
  fail "tabs and newlines in values are flattened and empty values stored as -"
  L show | sed 's/^/    /'
fi

# --- push scope and snapshot ------------------------------------------------------------------------
new_repo
git -C "$repo" -c core.hooksPath=/dev/null commit -q -m "change"
git -C "$repo" checkout -q -b feature
printf 'feature\n' >"$repo/feature.txt"
git -C "$repo" add feature.txt
git -C "$repo" -c core.hooksPath=/dev/null commit -q -m "feature"
if L check push >/dev/null 2>&1; then fail "push without review blocks"; else pass "push without review blocks"; fi
r=$(L round push completed --reviewer test)
if L check push >"$work/out" 2>&1; then pass "push with a completed push round allows"; else
  fail "push with a completed push round allows"
  sed 's/^/    /' "$work/out"
fi
L snapshot --decisions "DR-0001" >"$work/snapshot"
body_hash=$(sed -n '/^--- rounds$/,/^<!-- \/aiorg-review-snapshot -->$/p' "$work/snapshot" |
  sed '$d' | git hash-object --stdin)
claimed=$(sed -n 's/^content_hash: //p' "$work/snapshot")
if [ "$body_hash" = "$claimed" ]; then pass "snapshot content_hash matches its body"; else fail "snapshot content_hash matches its body"; fi
if grep -q "^head: $(git -C "$repo" rev-parse HEAD)$" "$work/snapshot" &&
  grep -q "^base: $(git -C "$repo" rev-parse main)$" "$work/snapshot" &&
  grep -q "^decisions: DR-0001$" "$work/snapshot" &&
  grep -q "^$r	push	" "$work/snapshot"; then
  pass "snapshot names head, base, decisions and the push round"
else
  fail "snapshot names head, base, decisions and the push round"
  sed 's/^/    /' "$work/snapshot"
fi

# --- git hooks ------------------------------------------------------------------------------------
# ./dev is replaced by a stub that succeeds and, like `docker run -i`, reads all of stdin.
with_hooks() {
  mkdir -p "$repo/.githooks"
  cp "$hooks_src/pre-commit" "$hooks_src/pre-push" "$repo/.githooks/"
  printf '#!/bin/sh\ncat >/dev/null\nexit 0\n' >"$repo/dev"
  chmod +x "$repo/dev"
  git -C "$repo" add -A
}

new_repo
with_hooks
L round commit completed --reviewer test >/dev/null
if (cd "$repo" && sh .githooks/pre-commit >/dev/null 2>&1); then
  pass "pre-commit allows a reviewed staged diff with a clean working tree"
else fail "pre-commit allows a reviewed staged diff with a clean working tree"; fi
printf 'scratch\n' >"$repo/untracked.txt"
if (cd "$repo" && sh .githooks/pre-commit >/dev/null 2>&1); then
  fail "pre-commit blocks when untracked files would be checked but not committed"
else pass "pre-commit blocks when untracked files would be checked but not committed"; fi
rm "$repo/untracked.txt"
printf 'unstaged\n' >>"$repo/file.txt"
if (cd "$repo" && sh .githooks/pre-commit >/dev/null 2>&1); then
  fail "pre-commit blocks when unstaged edits differ from what is committed"
else pass "pre-commit blocks when unstaged edits differ from what is committed"; fi

new_repo
with_hooks
git -C "$repo" -c core.hooksPath=/dev/null commit -q -m "change"
git -C "$repo" checkout -q -b feature
printf 'f\n' >"$repo/f.txt"
git -C "$repo" add f.txt
git -C "$repo" -c core.hooksPath=/dev/null commit -q -m "feature"
L round push completed --reviewer test >/dev/null
head=$(git -C "$repo" rev-parse HEAD)
other=$(git -C "$repo" rev-parse main)
zero=0000000000000000000000000000000000000000
if printf 'refs/heads/feature %s refs/heads/feature %s\n' "$head" "$zero" |
  (cd "$repo" && sh .githooks/pre-push origin url >/dev/null 2>&1); then
  pass "pre-push allows the reviewed HEAD"
else fail "pre-push allows the reviewed HEAD"; fi
if printf 'refs/heads/feature %s refs/heads/feature %s\nrefs/heads/main %s refs/heads/main %s\n' \
  "$head" "$zero" "$other" "$zero" | (cd "$repo" && sh .githooks/pre-push origin url >/dev/null 2>&1); then
  fail "pre-push checks every ref, not only the first (stdin is not consumed by ./dev)"
else pass "pre-push checks every ref, not only the first (stdin is not consumed by ./dev)"; fi

if [ "$failures" -ne 0 ]; then
  printf '\nreview ledger tests: %s failure(s)\n' "$failures"
  exit 1
fi
printf '\nreview ledger tests: all passed\n\n'

# DO NOT REMOVE OR WEAKEN: the Claude Code hook tests run wherever the ledger tests run
# (./dev check push), so the hook cannot silently stop refusing bypasses (DR-0005).
sh "$here/hook.sh"
