#!/bin/sh
# Tests for .claude/hooks/review-gate.sh (DR-0005): the hook is fed Claude Code's PreToolUse JSON
# on stdin inside a temporary git repository whose scripts/review/ledger is a stub. Host tools
# only (git, awk, sed, POSIX sh).
set -eu

here=$(cd "$(dirname "$0")" && pwd -P)
# REVIEW_GATE_HOOK lets the tests run against another version of the hook (to show they fail).
hook=${REVIEW_GATE_HOOK:-"$here/../../../.claude/hooks/review-gate.sh"}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
failures=0

repo="$work/repo"
mkdir -p "$repo/scripts/review"
# The stub ledger logs the targets it was asked about and fails for a target when
# ledger-fail-<target> exists.
cat >"$repo/scripts/review/ledger" <<'STUB'
#!/bin/sh
root=$(cd "$(dirname "$0")/../.." && pwd -P)
[ "$1" = check ] || exit 2
printf '%s\n' "$2" >>"$root/ledger.log"
if [ -f "$root/ledger-fail-$2" ]; then
  printf 'stub ledger: no review record for %s\n' "$2"
  exit 1
fi
printf 'stub ledger: %s OK\n' "$2"
STUB
chmod +x "$repo/scripts/review/ledger"
git -C "$repo" init -q -b main
git -C "$repo" config core.hooksPath .githooks

# json <command> [cwd]: Claude Code's PreToolUse input for a Bash call, with the command
# JSON-escaped. With a cwd, the input carries it as Claude Code does (the directory Claude is
# working in, which need not be the hook process's directory).
json() {
  printf '%s' "$1" | awk -v cwd="${2:-}" '
    BEGIN { ORS = "" }
    { gsub(/\\/, "\\\\"); gsub(/"/, "\\\""); gsub(/\t/, "\\t"); lines[NR] = $0 }
    END {
      print "{\"session_id\":\"s\","
      if (cwd != "") print "\"cwd\":\"" cwd "\","
      print "\"tool_name\":\"Bash\",\"tool_input\":{\"command\":\""
      for (i = 1; i <= NR; i++) print (i > 1 ? "\\n" : "") lines[i]
      print "\",\"description\":\"test \\\"command\\\": \\\"git commit -n\\\"\"}}"
    }'
}

# run <raw-json>: runs the hook in the repository, sets $code and leaves stderr in $work/err.
run() {
  rm -f "$repo/ledger.log" "$work/wt/ledger.log"
  set +e
  # Claude Code sets CLAUDE_PROJECT_DIR for hooks; the project here is the test repository.
  printf '%s' "$1" | (cd "$repo" && CLAUDE_PROJECT_DIR="$repo" sh "$hook") >/dev/null 2>"$work/err"
  code=$?
  set -e
}

expect() {
  # $1 expected exit (0 allow, 2 block), $2 command, $3 case name
  run "$(json "$2")"
  if [ "$code" -eq "$1" ]; then
    printf 'PASS %s\n' "$3"
  else
    printf 'FAIL %s (exit %s, expected %s)\n' "$3" "$code" "$1"
    sed 's/^/    /' "$work/err"
    failures=$((failures + 1))
  fi
}

expect_ledger() {
  # $1 expected ledger.log contents (targets joined by spaces, or empty), $2 case name
  got=""
  [ ! -f "$repo/ledger.log" ] || got=$(tr '\n' ' ' <"$repo/ledger.log" | sed 's/ $//')
  if [ "$got" = "$1" ]; then
    printf 'PASS %s\n' "$2"
  else
    printf 'FAIL %s (ledger asked about "%s", expected "%s")\n' "$2" "$got" "$1"
    failures=$((failures + 1))
  fi
}

# --- non-target calls always pass ---------------------------------------------------------------
expect 0 "ls -la" "a non-git command passes"
expect_ledger "" "a non-git command does not consult the ledger"
expect 0 "git status && git log --oneline" "non-target git commands pass"
expect 0 "git log --grep commit -n 3" "git log with -n and the word commit passes"
expect_raw() {
  # $1 expected exit, $2 raw stdin, $3 case name
  run "$2"
  if [ "$code" -eq "$1" ]; then
    printf 'PASS %s\n' "$3"
  else
    printf 'FAIL %s (exit %s, expected %s)\n' "$3" "$code" "$1"
    failures=$((failures + 1))
  fi
}
expect_raw 0 "" "empty input passes"
expect_raw 0 "not json at all {" "malformed JSON passes"
expect_raw 0 '{"tool_input":{"command":"git commit -n' "an unterminated JSON string passes (no command)"
expect_raw 2 '{"tool_input":{"command":"git commit -m \"a\\u0020b\" --no-verify"}}' \
  "JSON escapes are decoded before inspection"

# --- quoted text is not a command ----------------------------------------------------------------
expect 0 "scripts/review/ledger finding --basis \"git commit --no-verify && rm\"" \
  "a quoted argument mentioning commit --no-verify passes"
expect 0 "echo 'git commit -n; git push --no-verify'" "single-quoted text is not a command"
expect 0 "grep -n \"git push --no-verify\" AGENTS.md" "double-quoted text is not a command"
expect_ledger "" "quoted text does not consult the ledger"

# --- every target is inspected ------------------------------------------------------------------
expect 0 "git commit -m x" "a reviewed commit passes"
expect_ledger "commit" "a commit consults the ledger for commit"
touch "$repo/ledger-fail-commit"
expect 2 "git commit -m x" "an unreviewed commit is blocked"
expect 2 "git status; git commit -m x" "an unreviewed commit in the second segment is blocked"
rm "$repo/ledger-fail-commit"
expect 0 "git commit -m x && git push" "commit and push in one call pass when both are reviewed"
expect_ledger "commit push" "commit and push in one call consult the ledger for both"
touch "$repo/ledger-fail-push"
expect 2 "git commit -m x && git push" "an unreviewed push after a reviewed commit is blocked"
rm "$repo/ledger-fail-push"
expect 0 "git push -n origin main" "git push -n (dry run) is allowed when reviewed"
expect 0 "git commit -m \"a b\" -m 'c; d'" "escaped quotes and quoted separators in a commit message"
expect_ledger "commit" "a quoted separator does not split the commit"
expect 0 "git commit -m nothing" "a message starting with n is not -n"
expect 0 "git commit -m -n" "the value of -m is not scanned as a flag"
expect 0 "git commit -mn" "an attached value of -m is not scanned as a flag"
expect 0 "git commit -m \"-n fix\"" "a quoted message starting with -n is not a flag"

# --- bypasses are blocked wherever they appear ------------------------------------------------------
expect 2 "git commit --no-verify -m x" "commit --no-verify is blocked"
expect 2 "git add a && git commit --no-verify -m x" "commit --no-verify in the second segment is blocked"
expect 2 "echo hi; git commit -n -m x" "commit -n after ; is blocked"
expect 2 "true || git commit -n -m x" "commit -n after || is blocked"
expect 2 "git status | git commit -n -m x" "commit -n after | is blocked"
expect 2 "git status & git commit -n -m x" "commit -n after & is blocked"
expect 2 "git status
git commit -n -m x" "commit -n on the next line is blocked"
expect 2 "(git commit -n -m x)" "commit -n in a subshell is blocked"
expect 2 "git commit -anm x" "commit -n in a short option cluster is blocked"
expect 2 "git commit --no-veri -m x" "an abbreviated --no-verify is blocked"
expect 2 "git commit -m x --no-verify" "--no-verify after the message is blocked"
expect 2 "git push --no-verify" "push --no-verify is blocked"
expect 2 "git push origin main --no-verify" "push --no-verify after the refspec is blocked"
expect 2 "FOO=1 git commit -n -m x" "commit -n after an environment assignment is blocked"
expect 2 "git -C . commit -n -m x" "commit -n after git -C is blocked"
expect 2 "/usr/bin/git commit -n -m x" "commit -n through a path to git is blocked"
expect 2 "g\"it\" commit -n -m x" "a partly quoted git is still git"
expect 2 "git -c core.hooksPath=/dev/null commit -m x" "git -c core.hooksPath is blocked"
expect 2 "git -c core.hookspath=/dev/null push" "git -c core.hooksPath is blocked case-insensitively"
expect 2 "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m x" \
  "GIT_CONFIG_* overrides on commit are blocked"
expect 2 "sh -c 'git commit -n -m x'" "commit -n inside sh -c is blocked"
expect 2 "bash -lc \"git status && git commit --no-verify\"" "commit --no-verify inside bash -lc is blocked"
expect 2 "eval git commit -n -m x" "commit -n through eval is blocked"
expect 2 "env FOO=1 git commit -n -m x" "commit -n through env is blocked"
expect 2 "nohup git push --no-verify" "push --no-verify through nohup is blocked"
expect 2 "git commit -m \"\$(cat msg)\" -n" "commit -n with command substitution is blocked"
expect 2 "echo \$(git commit -n -m x)" "git commit inside command substitution is blocked"
expect 0 "echo \$(date) && ls" "command substitution without git commit/push passes"

# --- what cannot be inspected is refused (F-0009) --------------------------------------------------
expect 2 "x=git; \$x commit -n -m y" "a command name from a variable with commit is blocked"
expect 0 "x=ls; \$x -la" "a command name from a variable without commit/push passes"
expect 2 "F=-n; git commit \$F -m y" "a variable in commit arguments is blocked"
expect 2 "git push origin \"\$branch\"" "a variable in push arguments is blocked"
expect 0 "git commit -m \"\$msg\"" "a variable inside the -m message is allowed"
expect 0 "echo '\$x commit'" "a single-quoted dollar is literal text"
expect 2 "git -c alias.ci='commit --no-verify' ci -m y" "an alias defined with -c is blocked"
expect 2 "echo commit -n -m y | xargs git" "xargs feeding git is blocked"
expect 2 "echo -n | xargs git commit -m y" "xargs appending to git commit is blocked"
expect 2 "sh -o pipefail -c 'git commit -n -m y'" "sh -o <option> -c is still inspected"
expect 2 "export GIT_CONFIG_COUNT=1; git commit -m y" "exporting GIT_CONFIG_* is blocked"
expect 2 "GIT_CONFIG_COUNT=1; git commit -m y" "assigning GIT_CONFIG_* is blocked"
expect 2 "git config --local core.hooksPath /dev/null; git commit -m y" "git config core.hooksPath is blocked"
expect 0 "git config --get core.hooksPath" "reading core.hooksPath passes"

# --- here-document bodies are not commands (F-0010) -------------------------------------------------
expect 0 "cat <<EOF
git commit -n
EOF" "a here-document body is not a command"
expect 0 "cat <<-'EOF'
	git push --no-verify
	EOF
ls" "a quoted, tab-stripped here-document body is not a command"
expect 2 "cat <<EOF
text
EOF
git commit -n -m x" "a command after the here-document is still inspected"
expect 2 "sh <<EOF
git commit -n -m y
EOF" "a here-document fed to a shell is inspected (F-0011)"
expect 2 "cat <<EOF | bash
git push --no-verify
EOF" "a here-document piped into a shell is inspected (F-0011)"
expect 2 "bash -s <<'EOF'
echo hi
git commit --no-verify -m y
EOF" "a here-document read by bash -s is inspected"
expect 2 ". /dev/stdin <<EOF
git commit -n -m y
EOF" "a here-document sourced from stdin is inspected"
expect 0 "bash <<EOF
echo done
git status
EOF" "a here-document fed to a shell passes when it has no bypass"
expect 2 "trap 'git commit -n -m y' EXIT" "the command of a trap is inspected"
expect 2 "((x = 1 << 2))
git commit -n -m y" "a shift in arithmetic is not a here-document"

# --- code this hook cannot read is refused when the call mentions git commit/push (F-0012) ------
expect 2 "echo git commit -n -m y | sh" "a script piped into sh is refused"
expect 2 "printf 'git push --no-verify' | bash" "a script piped into bash is refused"
expect 2 "bash <<< 'git commit -n -m y'" "a here-string fed to bash is refused"
expect 2 "sh ./tmp.sh; git commit -m y" "a shell running a script file alongside git commit is refused"
expect 2 ". ./tmp.sh && git push" "sourcing a file alongside git push is refused"
expect 2 "python3 -c 'import os; os.system(\"git commit -n -m y\")'" "python running git commit is refused"
expect 2 "awk 'BEGIN { system(\"git push --no-verify\") }'" "awk running git push is refused"
expect 2 "find . -name x -exec git commit -n -m y \\;" "find -exec running git commit is refused"
expect 2 "nohup sh -c 'git commit -n -m y'" "sh -c wrapped by nohup is inspected"
expect 2 "env bash -c 'git push --no-verify'" "bash -c wrapped by env is inspected"
expect 2 "env bash <<EOF
git commit -n -m y
EOF" "a here-document fed to a shell wrapped by env is inspected"
expect 2 "sudo sh <<EOF
git commit -n -m y
EOF" "a here-document fed to a shell wrapped by sudo is inspected"
expect 2 "timeout 10 git commit -n -m y" "a wrapper option value is skipped"
expect 2 "nice -n 5 env FOO=1 git push --no-verify" "nested wrappers are inspected"
expect 2 "trap -- 'git commit -n -m y' EXIT" "trap -- is inspected"
expect 0 "timeout 10 git commit -m y" "a reviewed commit through a wrapper passes"
expect_ledger "commit" "a commit through a wrapper consults the ledger"
expect 0 "sh scripts/review/tests/hook.sh" "running a test script passes"
expect 0 "./dev check push 2>&1 | sed -n '/==>/p'" "a pipeline mentioning push without git passes"
expect 0 "python3 -c 'print(1)'" "an interpreter without git commit/push passes"

# --- the work tree the command runs in is the one checked ------------------------------------------
# A linked worktree of the repository at $work/wt, with its own copy of the stub ledger. The hook
# process always starts in $repo (run), like a hook started in the project directory while Claude
# works in the worktree. $repo is made to fail every check, so a call passes only when the hook
# checked the worktree and nothing else.
printf 'ledger.log\nledger-fail-*\n' >"$repo/.gitignore"
git -C "$repo" add .gitignore scripts/review/ledger
git -C "$repo" -c user.name=test -c user.email=test@example.invalid -c commit.gpgsign=false \
  commit -q -m stub
git -C "$repo" worktree add -q -b wt "$work/wt"
wt="$work/wt"
touch "$repo/ledger-fail-commit" "$repo/ledger-fail-push"

# expect_in <expected exit> <command> <cwd or ""> <case name>
expect_in() {
  run "$(json "$2" "$3")"
  if [ "$code" -eq "$1" ]; then
    printf 'PASS %s\n' "$4"
  else
    printf 'FAIL %s (exit %s, expected %s)\n' "$4" "$code" "$1"
    sed 's/^/    /' "$work/err"
    failures=$((failures + 1))
  fi
}

# expect_logs <targets asked in $repo> <targets asked in $wt> <case name>
expect_logs() {
  got_repo=""
  got_wt=""
  [ ! -f "$repo/ledger.log" ] || got_repo=$(tr '\n' ' ' <"$repo/ledger.log" | sed 's/ $//')
  [ ! -f "$wt/ledger.log" ] || got_wt=$(tr '\n' ' ' <"$wt/ledger.log" | sed 's/ $//')
  if [ "$got_repo" = "$1" ] && [ "$got_wt" = "$2" ]; then
    printf 'PASS %s\n' "$3"
  else
    printf 'FAIL %s (repo asked "%s", worktree asked "%s"; expected "%s" and "%s")\n' \
      "$3" "$got_repo" "$got_wt" "$1" "$2"
    failures=$((failures + 1))
  fi
}

expect_in 0 "git commit -m x" "$wt" "a commit in the cwd of the input (a worktree) is checked there"
expect_logs "" "commit" "the cwd of the input decides the work tree, not the hook's directory"
touch "$wt/ledger-fail-commit"
expect_in 2 "git commit -m x" "$wt" "an unreviewed commit in the worktree is blocked"
rm "$wt/ledger-fail-commit"
expect_in 2 "git commit -m x" "$repo" "the cwd of the input pointing at the main checkout checks it"
expect_in 0 "cd ../wt && git commit -m x" "$repo" "cd in the same call moves the commit to the worktree"
expect_logs "" "commit" "after cd the worktree is asked, the main checkout is not"
expect_in 0 "cd $wt; git commit -m x" "" "cd to an absolute path then ; moves the commit"
expect_in 0 "git -C ../wt commit -m x" "$repo" "git -C moves the commit to the worktree"
expect_in 0 "git -C .. -C wt commit -m x" "$repo" "several git -C are applied in order"
expect_in 0 "git add a && cd ../wt && git commit -m x && git push" "$repo" \
  "commit and push after cd in one && chain are checked in the worktree"
expect_logs "" "commit push" "both targets are asked in the worktree"
expect_in 2 "(cd ../wt && git commit -m x); git push" "$repo" \
  "cd inside a subshell does not move a later push"
expect_logs "push" "commit" "the subshell's commit is asked in the worktree, the push in the main checkout"
expect_in 2 "sh -c 'cd ../wt'; git commit -m x" "$repo" "cd inside sh -c does not move a later commit"
expect_in 0 "sh -c 'cd ../wt && git commit -m x'" "$repo" "cd and commit inside sh -c are followed"
expect_in 2 "true || cd ../wt && git commit -m x" "$repo" \
  "a cd that may be skipped (after ||) checks both directories"
expect_in 2 "true && cd ../wt; git commit -m x" "$repo" \
  "a cd that may be skipped (after &&, then ;) checks both directories"
expect_in 2 "cd ../wt && false || git commit -m x" "$repo" \
  "|| after a cd checks the directory before the cd as well"
expect_in 2 "cd ../wt | true; git commit -m x" "$repo" "cd in a pipeline does not move the commit"
expect_in 2 "if true; then cd ../wt && :; fi; git commit -m x" "$repo" \
  "cd inside a compound command checks both directories"
expect_in 2 "cd \"\$WT\" && git commit -m x" "$repo" "cd to a computed path blocks a commit"
expect_in 2 "cd - && git commit -m x" "$repo" "cd - blocks a commit"
expect_in 2 "cd && git commit -m x" "$repo" "cd to the home directory blocks a commit"
expect_in 2 "cd ../missing && git commit -m x" "$repo" "cd to a directory that does not exist blocks a commit"
expect_in 0 "cd ../wt && git status" "$repo" "cd without commit or push passes"
expect_logs "" "" "cd without commit or push asks no ledger"
expect_in 2 "git --git-dir=../wt/.git commit -m x" "$wt" "git --git-dir on commit is blocked"
expect_in 2 "git --work-tree ../wt commit -m x" "$wt" "git --work-tree on commit is blocked"
expect_in 2 "GIT_INDEX_FILE=/tmp/i git commit -m x" "$wt" "GIT_INDEX_FILE on commit is blocked"
expect_in 2 "export GIT_DIR=../wt/.git; git push" "$wt" "exporting GIT_DIR before a push is blocked"
expect_in 2 "env GIT_WORK_TREE=. git commit -m x" "$wt" "GIT_WORK_TREE through env is blocked"
expect_in 0 "command cd ../wt && git commit -m x" "$repo" "command cd moves the commit like cd"
expect_logs "" "commit" "after command cd the worktree is asked"
expect_in 0 "builtin cd -P ../wt && git commit -m x" "$repo" "builtin cd with an option moves the commit"
expect_in 2 "nohup cd ../wt && git commit -m x" "$repo" "cd run by a wrapper in a child process does not move the commit"
expect_in 2 "command -v cd ../wt; git commit -m x" "$repo" "command -v cd only describes cd and does not move the commit"
expect_in 0 "command -p cd ../wt && git commit -m x" "$repo" "command -p cd moves the commit"

# Another repository (not a worktree of the project): its config is not touched, its scripts are
# not run, and the call is blocked.
other="$work/other"
mkdir -p "$other/scripts/review"
cp "$repo/scripts/review/ledger" "$other/scripts/review/ledger"
git -C "$other" init -q -b main
expect_in 2 "cd ../other && git commit -m x" "$wt" "a commit in another repository is blocked"
if [ -f "$other/ledger.log" ]; then
  printf 'FAIL the ledger script of another repository is not run\n'
  failures=$((failures + 1))
else
  printf 'PASS the ledger script of another repository is not run\n'
fi
if git -C "$other" config --local --get core.hooksPath >/dev/null; then
  printf 'FAIL the config of another repository is not changed\n'
  failures=$((failures + 1))
else
  printf 'PASS the config of another repository is not changed\n'
fi
expect_in 2 "git -C ../other push" "$wt" "a push in another repository through git -C is blocked"

mkdir -p "$work/plain"
expect_in 0 "cd ../plain && git commit -m x" "$repo" "a directory outside any git work tree asks no ledger"
expect_logs "" "" "nothing is asked outside a git work tree"

if [ "$failures" -ne 0 ]; then
  printf '\nreview-gate hook tests: %s failure(s)\n' "$failures"
  exit 1
fi
printf '\nreview-gate hook tests: all passed\n'
