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

# json <command>: Claude Code's PreToolUse input for a Bash call, with the command JSON-escaped.
json() {
  printf '%s' "$1" | awk '
    BEGIN { ORS = "" }
    { gsub(/\\/, "\\\\"); gsub(/"/, "\\\""); gsub(/\t/, "\\t"); lines[NR] = $0 }
    END {
      print "{\"session_id\":\"s\",\"tool_name\":\"Bash\",\"tool_input\":{\"command\":\""
      for (i = 1; i <= NR; i++) print (i > 1 ? "\\n" : "") lines[i]
      print "\",\"description\":\"test \\\"command\\\": \\\"git commit -n\\\"\"}}"
    }'
}

# run <raw-json>: runs the hook in the repository, sets $code and leaves stderr in $work/err.
run() {
  rm -f "$repo/ledger.log"
  set +e
  printf '%s' "$1" | (cd "$repo" && sh "$hook") >/dev/null 2>"$work/err"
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

if [ "$failures" -ne 0 ]; then
  printf '\nreview-gate hook tests: %s failure(s)\n' "$failures"
  exit 1
fi
printf '\nreview-gate hook tests: all passed\n'
