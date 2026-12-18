#!/bin/sh
# Tests for scripts/review/ledger: the cases of docs/review-contract.md
# "生成した仕組みが満たすべきケース" plus input validation. Host tools only (git + POSIX sh).
set -eu

here=$(cd "$(dirname "$0")" && pwd -P)
ledger_src="$here/../ledger"
hooks_src="$here/../../../.githooks"
push_src="$here/../../push"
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
  mkdir -p "$repo/scripts/push"
  cp "$push_src/check-business-terms" "$repo/scripts/push/"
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
  (cd "$repo" && unset GH_APP_ID AIORG_ROLE AIORG_BUSINESS_TERMS_FILE && sh .githooks/pre-push origin url >/dev/null 2>&1); then
  pass "pre-push allows the reviewed HEAD"
else fail "pre-push allows the reviewed HEAD"; fi
if printf 'refs/heads/feature %s refs/heads/feature %s\nrefs/heads/main %s refs/heads/main %s\n' \
  "$head" "$zero" "$other" "$zero" |
  (cd "$repo" && unset GH_APP_ID AIORG_ROLE AIORG_BUSINESS_TERMS_FILE && sh .githooks/pre-push origin url >/dev/null 2>&1); then
  fail "pre-push checks every ref, not only the first (stdin is not consumed by ./dev)"
else pass "pre-push checks every ref, not only the first (stdin is not consumed by ./dev)"; fi

# --- business-term check in pre-push (AGENTS.md "push と PR の受け入れ") ------------------------
# The terms are fictitious. The tests run in the dev image, where /run/ai-box-secrets and the
# /etc/aiorg directory (made only by the box image) do not exist, so GH_APP_ID and AIORG_ROLE alone
# decide "inside a box" here. The /etc/aiorg fallback is not tested: making it needs root.
terms="$work/terms.txt"
printf '# fictitious terms\n\n  zorblax  \r\n\nquuxfrobnicator\n' >"$terms"

# Fresh repository with hooks, on a new feature branch.
term_repo() {
  new_repo
  with_hooks
  git -C "$repo" -c core.hooksPath=/dev/null commit -q -m "change"
  git -C "$repo" checkout -q -b feature
  push_remote=origin
  push_ref=refs/heads/feature
  push_remote_sha=$zero
}
term_commit() {
  # $1: file, $2: content, $3: message
  printf '%s' "$2" >"$repo/$1"
  git -C "$repo" add -A
  git -C "$repo" -c core.hooksPath=/dev/null commit -q -m "$3"
}
# $@: env assignments; GH_APP_ID, AIORG_ROLE and AIORG_BUSINESS_TERMS_FILE are unset unless given.
# push_remote / push_ref / push_remote_sha describe the push (reset by term_repo). Output in $work/out.
term_push() {
  L round push completed --reviewer test >/dev/null
  printf 'refs/heads/feature %s %s %s\n' "$(git -C "$repo" rev-parse HEAD)" "$push_ref" "$push_remote_sha" |
    (cd "$repo" && unset GH_APP_ID AIORG_ROLE AIORG_BUSINESS_TERMS_FILE &&
      env "$@" sh .githooks/pre-push "$push_remote" url >"$work/out" 2>&1)
}
# $1: test name. Expects the push to be blocked with a line matching $2 in the output.
expect_term_blocked() {
  if term_push AIORG_BUSINESS_TERMS_FILE="$terms"; then
    fail "$1"
  elif grep -q -e "$2" "$work/out"; then
    pass "$1"
  else
    fail "$1"
    sed 's/^/    /' "$work/out"
  fi
}
expect_term_allowed() {
  if term_push AIORG_BUSINESS_TERMS_FILE="$terms"; then pass "$1"; else
    fail "$1"
    sed 's/^/    /' "$work/out"
  fi
}

term_repo
term_commit f.txt 'plain line
a ZORBLAX here
' "add f"
if term_push AIORG_BUSINESS_TERMS_FILE="$terms"; then
  fail "pre-push blocks a business term (case-insensitive) and names the term, file and line"
elif grep -q '"zorblax" found in [0-9a-f]* f.txt:2$' "$work/out"; then
  pass "pre-push blocks a business term (case-insensitive) and names the term, file and line"
else
  fail "pre-push blocks a business term (case-insensitive) and names the term, file and line"
  sed 's/^/    /' "$work/out"
fi

term_repo
term_commit f.txt 'nothing to see
' "add f"
if term_push AIORG_BUSINESS_TERMS_FILE="$terms"; then
  pass "pre-push allows a push without business terms (blank lines in the list match nothing)"
else
  fail "pre-push allows a push without business terms (blank lines in the list match nothing)"
  sed 's/^/    /' "$work/out"
fi

if term_push GH_APP_ID=123; then
  fail "pre-push inside ai-box blocks when no term list is configured"
elif grep -q 'AIORG_BUSINESS_TERMS_FILE' "$work/out"; then
  pass "pre-push inside ai-box blocks when no term list is configured"
else
  fail "pre-push inside ai-box blocks when no term list is configured"
  sed 's/^/    /' "$work/out"
fi

if term_push AIORG_ROLE=executor; then
  fail "pre-push inside an Organization's box (an agent's AIORG_ROLE) blocks when no term list is configured"
elif grep -q 'AIORG_BUSINESS_TERMS_FILE' "$work/out"; then
  pass "pre-push inside an Organization's box (an agent's AIORG_ROLE) blocks when no term list is configured"
else
  fail "pre-push inside an Organization's box (an agent's AIORG_ROLE) blocks when no term list is configured"
  sed 's/^/    /' "$work/out"
fi

if term_push GH_APP_ID=123 AIORG_BUSINESS_TERMS_FILE="$work/missing.txt"; then
  fail "pre-push inside ai-box blocks when the term list cannot be read"
else pass "pre-push inside ai-box blocks when the term list cannot be read"; fi

if term_push; then
  pass "pre-push on the host without a term list skips the check"
else
  fail "pre-push on the host without a term list skips the check"
  sed 's/^/    /' "$work/out"
fi

term_repo
term_commit "spaced name.txt" 'quuxfrobnicator
' "add"
term_commit "spaced name.txt" 'clean
' "remove it again"
if term_push AIORG_BUSINESS_TERMS_FILE="$terms"; then
  fail "pre-push blocks a term added and removed again in the pushed commits"
elif grep -q '"quuxfrobnicator" found in [0-9a-f]* spaced name.txt:1$' "$work/out"; then
  pass "pre-push blocks a term added and removed again in the pushed commits"
else
  fail "pre-push blocks a term added and removed again in the pushed commits"
  sed 's/^/    /' "$work/out"
fi

term_repo
term_commit g.txt 'clean
' "mention Zorblax in the message"
if term_push AIORG_BUSINESS_TERMS_FILE="$terms"; then
  fail "pre-push blocks a business term in a commit message"
elif grep -q '"zorblax" found in [0-9a-f]* commit message:1$' "$work/out"; then
  pass "pre-push blocks a business term in a commit message"
else
  fail "pre-push blocks a business term in a commit message"
  sed 's/^/    /' "$work/out"
fi

printf '\n' >"$work/empty-terms.txt"
if term_push AIORG_BUSINESS_TERMS_FILE="$work/empty-terms.txt"; then
  fail "pre-push blocks when a configured term list has no terms"
else pass "pre-push blocks when a configured term list has no terms"; fi

if term_push AIORG_BUSINESS_TERMS_FILE="$work/missing.txt"; then
  fail "pre-push on the host blocks when a configured term list cannot be read"
else pass "pre-push on the host blocks when a configured term list cannot be read"; fi

# Type change: a symlink replaced by a regular file is status T, not A/M.
term_repo
ln -s target "$repo/t.txt"
git -C "$repo" add -A
git -C "$repo" -c core.hooksPath=/dev/null commit -q -m "link"
rm "$repo/t.txt"
term_commit t.txt 'zorblax
' "typechange"
expect_term_blocked "pre-push checks a file whose type changed" '"zorblax" found in [0-9a-f]* t.txt:1$'

term_repo
printf 'clean\n' >"$repo/a.txt"
git -C "$repo" add -A
git -C "$repo" -c core.hooksPath=/dev/null -c user.email=dev@zorblax.example commit -q -m "by email"
expect_term_blocked "pre-push checks author and committer email" '"zorblax" found in [0-9a-f]* author/committer:1$'

term_repo
term_commit a.txt 'clean
' "clean"
push_ref=refs/heads/zorblax-feature
expect_term_blocked "pre-push checks the remote ref name" '"zorblax" found in remote ref refs/heads/zorblax-feature$'

# Range: commits the remote already has are not checked again; unknown remote shas check everything.
term_repo
term_commit a.txt 'zorblax
' "already public"
public=$(git -C "$repo" rev-parse HEAD)
term_commit a.txt 'clean
' "new"
push_remote_sha=$public
expect_term_allowed "pre-push checks only the commits after the remote sha"
push_remote_sha=1111111111111111111111111111111111111111
expect_term_blocked "pre-push checks every reachable commit when the remote sha is not known locally" \
  '"zorblax" found in [0-9a-f]* a.txt:1$'

# Remote-tracking refs: only the destination's refs count as public.
push_remote_sha=$zero
git -C "$repo" remote add origin "$work/nowhere-origin"
git -C "$repo" remote add other "$work/nowhere-other"
git -C "$repo" update-ref refs/remotes/other/main "$public"
expect_term_blocked "pre-push ignores remote-tracking refs of another remote" '"zorblax" found in [0-9a-f]* a.txt:1$'
git -C "$repo" update-ref refs/remotes/origin/main "$public"
expect_term_allowed "pre-push treats the destination's remote-tracking refs as already public"
git -C "$repo" update-ref -d refs/remotes/origin/main
# `git remote add` refuses nested names, but a hand-edited config can still have one.
git -C "$repo" config remote.origin/nested.url "$work/nowhere-nested"
git -C "$repo" update-ref refs/remotes/origin/nested/main "$public"
expect_term_blocked "pre-push ignores remote-tracking refs of a remote nested under the destination name" \
  '"zorblax" found in [0-9a-f]* a.txt:1$'
push_remote="$work/nowhere-origin"
expect_term_blocked "pre-push pushing to a URL excludes nothing" '"zorblax" found in [0-9a-f]* a.txt:1$'

if [ "$failures" -ne 0 ]; then
  printf '\nreview ledger tests: %s failure(s)\n' "$failures"
  exit 1
fi
printf '\nreview ledger tests: all passed\n\n'

# DO NOT REMOVE OR WEAKEN: the Claude Code hook tests run wherever the ledger tests run
# (./dev check push), so the hook cannot silently stop refusing bypasses (DR-0005).
sh "$here/hook.sh"
