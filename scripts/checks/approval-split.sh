#!/bin/sh
# Refuses a change that mixes protected paths (the base branch's .github/CODEOWNERS) with other
# paths (AGENTS.md "人間の承認なしでマージしてよい変更", docs/remote-acceptance.md). A protected
# change needs the owner's approval; mixed into one PR it holds back everything else with it.
# Called by the push gate (scripts/checks/push.sh) and the acceptance verifier
# (scripts/acceptance/verify.sh). Needs git and awk.
#
# usage: approval-split.sh files <codeowners-file> <changed-files-file>
#          Classifies each path (one per line; a rename lists both paths). Prints
#          "protected<TAB>path" or "unprotected<TAB>path" per path.
#        approval-split.sh git <base-ref>
#          Checks the diff <base-ref>...HEAD against <base-ref>:.github/CODEOWNERS.
# exit:  0 not mixed, 1 mixed, 2 usage or input error (never a pass)
#
# DO NOT REMOVE OR WEAKEN: there is deliberately no option or variable that skips this check.
set -eu

usage() {
  printf 'usage: approval-split.sh files <codeowners-file> <changed-files-file>\n' >&2
  printf '       approval-split.sh git <base-ref>\n' >&2
  exit 2
}

classify() {
  # $1 codeowners file, $2 changed files. A path is protected when any CODEOWNERS pattern
  # matches it.
  awk '
    function glob_to_regex(p,   r, anchored, dir) {
      anchored = (substr(p, 1, 1) == "/")
      if (anchored) p = substr(p, 2)
      dir = (substr(p, length(p), 1) == "/")
      r = p
      gsub(/[.+?(){}|^$]/, "\\\\&", r)
      gsub(/\*\*/, "\001", r)
      gsub(/\*/, "[^/]*", r)
      gsub(/\001/, ".*", r)
      if (dir) r = r ".*"
      if (anchored || index(p, "/") > 0) return "^" r "$"
      return "(^|/)" r "$"
    }
    FNR == NR {
      sub(/#.*/, "")
      if (NF == 0) next
      patterns[++n] = glob_to_regex($1)
      next
    }
    # Every non-empty line is a path, even one made only of blanks (NF would be 0 for it).
    length($0) > 0 {
      side = "unprotected"
      for (i = 1; i <= n; i++) if ($0 ~ patterns[i]) { side = "protected"; break }
      printf "%s\t%s\n", side, $0
    }' "$1" "$2"
}

# $1 classification: succeeds when both sides are present.
is_mixed() {
  grep -q "^protected$TAB" "$1" && grep -q "^unprotected$TAB" "$1"
}

TAB=$(printf '\t')

[ "$#" -ge 1 ] || usage
mode=$1
shift
case $mode in
  files)
    [ "$#" -eq 2 ] || usage
    [ -f "$1" ] || { printf 'approval-split: no such file: %s\n' "$1" >&2; exit 2; }
    [ -f "$2" ] || { printf 'approval-split: no such file: %s\n' "$2" >&2; exit 2; }
    out=$(mktemp)
    trap 'rm -f "$out"' EXIT
    classify "$1" "$2" >"$out" || { printf 'approval-split: classifying failed\n' >&2; exit 2; }
    cat "$out"
    if is_mixed "$out"; then exit 1; fi
    exit 0
    ;;
  git)
    [ "$#" -eq 1 ] || usage
    base=$1
    work=$(mktemp -d)
    trap 'rm -rf "$work"' EXIT
    # The repository itself must be readable first, or every later failure would be misreported
    # (in a linked worktree, .git points to a host path that ./dev does not mount).
    if ! git rev-parse --git-dir >/dev/null 2>"$work/err"; then
      printf 'approval-split: the git repository cannot be read here (a linked worktree run through ./dev cannot reach its git directory):\n' >&2
      cat "$work/err" >&2
      exit 2
    fi
    if ! git rev-parse --verify --quiet "$base^{commit}" >/dev/null; then
      printf 'approval-split: the base %s does not resolve. Fetch it (git fetch origin main) and run again.\n' "$base" >&2
      exit 2
    fi
    if ! git cat-file -e "$base:.github/CODEOWNERS" 2>/dev/null; then
      printf 'approval-split: %s has no .github/CODEOWNERS.\n' "$base" >&2
      exit 2
    fi
    if ! git show "$base:.github/CODEOWNERS" >"$work/codeowners" 2>"$work/err"; then
      printf 'approval-split: reading %s:.github/CODEOWNERS failed:\n' "$base" >&2
      cat "$work/err" >&2
      exit 2
    fi
    # --no-renames: a rename is listed as its deleted old path and its added new path, so
    # renaming a protected file away counts as changing it. -z: paths are printed verbatim, never
    # quoted (core.quotePath only stops quoting bytes >= 0x80; a double quote, a backslash or a
    # control character is quoted regardless, git-config(1)), so the patterns can match them.
    if ! git diff -z --name-only --no-renames "$base...HEAD" >"$work/changed0" 2>"$work/err"; then
      printf 'approval-split: diffing %s...HEAD failed:\n' "$base" >&2
      cat "$work/err" >&2
      exit 2
    fi
    # One path per line. A newline inside a path would split it, so such a path stops the check
    # (it is marked with \001 first) instead of being classified piece by piece.
    tr '\n\000' '\001\n' <"$work/changed0" >"$work/changed"
    if grep -q "$(printf '\001')" "$work/changed"; then
      printf 'approval-split: a changed path contains a newline and cannot be classified. Rename it.\n' >&2
      exit 2
    fi
    classify "$work/codeowners" "$work/changed" >"$work/sides" ||
      { printf 'approval-split: classifying failed\n' >&2; exit 2; }
    if is_mixed "$work/sides"; then
      {
        printf 'approval-split: this branch mixes protected paths (CODEOWNERS of %s) with other paths.\n' "$base"
        printf 'Move the protected-path changes to a separate branch and PR, so the rest can merge without\n'
        printf 'the owner'\''s approval (AGENTS.md "人間の承認なしでマージしてよい変更").\n\n'
        printf 'protected (needs the owner'\''s approval):\n'
        sed -n "s/^protected$TAB/  /p" "$work/sides"
        printf 'not protected (can merge without approval):\n'
        sed -n "s/^unprotected$TAB/  /p" "$work/sides"
      } >&2
      exit 1
    fi
    printf 'approval-split: OK (protected and unprotected paths are not mixed against %s)\n' "$base"
    exit 0
    ;;
  *) usage ;;
esac
