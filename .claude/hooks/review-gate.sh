#!/bin/sh
# Claude Code PreToolUse hook for Bash (see .claude/settings.json).
# Only `git commit` and `git push` are gated; every other tool call passes immediately, even if
# something in this hook is broken (local-review-gate: never block non-target operations).
# Host tools only: git and POSIX sh. No jq/node.

input=$(cat 2>/dev/null) || exit 0

# Extract tool_input.command from the JSON without a JSON parser. Escaped quotes inside the
# command are kept as \" which is enough to detect git subcommands.
command=$(printf '%s' "$input" | tr '\n' ' ' |
  sed -E -n 's/.*"command"[[:space:]]*:[[:space:]]*"(([^"\\]|\\.)*)".*/\1/p')
[ -n "$command" ] || exit 0

# Split on shell separators and look at each simple command.
segments=$(printf '%s\n' "$command" | awk '{ gsub(/&&|\|\||[;|]/, "\n"); print }')

target=""
flags=""
while IFS= read -r segment; do
  # shellcheck disable=SC2086 # word splitting is intended to inspect the words
  set -- $segment
  # Skip leading environment assignments (FOO=bar git commit).
  while [ "$#" -gt 0 ] && printf '%s' "$1" | grep -q '^[A-Za-z_][A-Za-z0-9_]*='; do shift; done
  [ "$#" -ge 2 ] || continue
  [ "$1" = git ] || continue
  shift
  # Skip git global options such as -C <dir> or -c key=value.
  while [ "$#" -gt 0 ]; do
    case $1 in
      -C | -c) shift 2 ;;
      -*) shift ;;
      *) break ;;
    esac
  done
  [ "$#" -ge 1 ] || continue
  case $1 in
    commit | push)
      target=$1
      shift
      flags="$*"
      break
      ;;
  esac
done <<SEGMENTS
$segments
SEGMENTS

[ -n "$target" ] || exit 0

root=$(git rev-parse --show-toplevel 2>/dev/null) || exit 0
hooks_path=$(git -C "$root" config --get core.hooksPath || true)
[ -n "$hooks_path" ] || git -C "$root" config core.hooksPath .githooks

block() {
  printf '%s\n' "$@" >&2
  exit 2
}

for word in $flags; do
  case $word in
    # git accepts unique prefixes of long options (gitcli(7)), so --no-veri is --no-verify.
    --no-veri*) block "review-gate: --no-verify bypasses the review gate and is forbidden (AGENTS.md)." ;;
    --*) ;;
    -*n*)
      [ "$target" = commit ] &&
        block "review-gate: 'git commit -n' bypasses the review gate and is forbidden (AGENTS.md)."
      ;;
  esac
done

if output=$("$root/scripts/review/ledger" check "$target" 2>&1); then
  exit 0
fi

block "$output" "" \
  "review-gate: git $target is blocked until the review record satisfies docs/review-contract.md." \
  "Run the code-reviewer subagent (it follows .agents/skills/code-review/SKILL.md) on the" \
  "$( [ "$target" = commit ] && printf 'staged diff' || printf 'diff against the base branch' ), let it record the round and findings with" \
  "scripts/review/ledger, fix or resolve findings, then retry. Never bypass the gate." \
  "Run 'git add' and 'git commit' as separate commands so the staged diff is the reviewed one."
