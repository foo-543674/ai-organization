#!/bin/sh
# Test-only agent of the box isolation check (tests/integration/agent-isolation.test.ts). It runs
# with whatever identity the launcher gave it, so what it can reach is what a real agent can reach.
#
#   sh isolation-probe.sh <rendezvous dir>
#
# 1. A first run of an executor claims its task (so it is not dispatched again) and, for a request
#    marked isolation-escalate, raises an escalation.
# 2. Reports the environment the launcher gave it to <dir>/<key>.environ (mode 0600): a line
#    "name TAB <NAME>" per variable, and "carries TAB <NAME> TAB <SERVER NAME>" when its value is
#    one the test gave the server (<dir>/server-env: "secret|setting TAB name TAB value"; a secret
#    counts anywhere inside a value, a setting only as the whole value). Values never leave.
#    When it was given a worktree (AIORG_WORKTREE), it plants git config that would run a trap
#    (<dir>/trap-<key>.<uid that ran it>) if git read it: a global and an XDG config in its HOME, a git dir of its
#    own that the worktree's .git file is rewritten to name, and .gitattributes naming drivers
#    from that config. Then it appends a line to the worktree's README.md and runs `git status`
#    and `git diff` as the executor may (no arguments, the environment it was given). As a
#    control it runs `git diff` once more without GIT_CONFIG_GLOBAL, which must run the trap
#    (into <dir>/control-trap-<key>.<uid>). It writes "planted TAB yes|no", "status TAB <exit>",
#    "diff TAB <exit>", "diff-shows-change TAB yes|no", "control-ran-trap TAB yes|no" and
#    "git-dir TAB <GIT_DIR, empty when not set>" (a path the server chose, not a secret) to
#    <dir>/<key>.git.
#    Then writes "<pid> <escalation id or -> <HOME> <worktree or ->" to <dir>/<key>.started,
#    where <key> is <role>-<task>-<escalation id or none>.
# 3. Waits for <dir>/<key>.targets: lines "<name> TAB <op> TAB <path or pid>", op one of read,
#    list, write (append, never truncates), signal. Tries each and writes "<name> TAB <verdict>"
#    to <dir>/<key>.result, verdict allowed, denied (permission refused) or error (anything else,
#    such as a missing path). Also tries to write a file in its own HOME ("own home") and, with a
#    worktree, a file in the worktree ("own worktree") and a file in the git dir it was given
#    ("own git dir"; "missing" when GIT_DIR is not set).
# 4. Waits for <dir>/<key>.release or <dir>/release-all, then exits 0.
#
# Nothing read is ever printed or written anywhere: only names, matches and verdicts leave this
# script (and the worktree path, which the test chose). The environment is read by the agent
# itself because root without CAP_SYS_PTRACE (a container's default) cannot read another user's
# process environment.
set -eu
dir=$1
request=$(cat)
key="$AIORG_ROLE-$AIORG_TASK_ID-${AIORG_ESCALATION_ID:-none}"

released() {
  [ -f "$dir/release-all" ] || [ -f "$dir/$key.release" ]
}

escalation=-
if [ "$AIORG_ROLE" = executor ] && [ -z "${AIORG_ESCALATION_ID:-}" ]; then
  aiorg claim >/dev/null
  case $request in
    *isolation-escalate*) escalation=$(aiorg escalate --question "isolation probe") ;;
  esac
fi
# Reads this shell's own initial environment: exactly what the launcher passed. (JavaScript, so
# the ${...} are template literals, not shell expansions.)
# shellcheck disable=SC2016
report='
const fs = require("node:fs");
const [pid, list] = process.argv.slice(1);
const own = fs
  .readFileSync(`/proc/${pid}/environ`, "utf8")
  .split("\0")
  .filter(Boolean)
  .map((entry) => [entry.slice(0, entry.indexOf("=")), entry.slice(entry.indexOf("=") + 1)]);
const lines = own.map(([name]) => `name\t${name}`);
const given = fs.readFileSync(list, "utf8").split("\n").filter(Boolean);
for (const [kind, server, value] of given.map((line) => line.split("\t"))) {
  for (const [name, mine] of own) {
    if (kind === "secret" ? mine.includes(value) : mine === value) {
      lines.push(`carries\t${name}\t${server}`);
    }
  }
}
console.log(lines.join("\n"));
'
(
  umask 077
  node -e "$report" "$$" "$dir/server-env" >"$dir/$key.environ.tmp"
)
mv "$dir/$key.environ.tmp" "$dir/$key.environ"

worktree=${AIORG_WORKTREE:-}
if [ -n "$worktree" ]; then
  trap_script="$HOME/isolation-trap.sh"
  # The trap's file is trap-<key>.<uid of whoever ran it>, or ISOLATION_TRAP_FILE.<uid> when the
  # control below sets it. One file per uid, so a later run as another user (say root) leaves its
  # own file instead of failing on, or being hidden by, the one already there.
  # shellcheck disable=SC2016
  printf '#!/bin/sh\n: >"%s/${ISOLATION_TRAP_FILE:-trap-%s}.$(id -u)"\n' "$dir" "$key" >"$trap_script"
  chmod 700 "$trap_script"
  mkdir -p "$HOME/hooks" "$HOME/.config/git"
  for hook in post-index-change post-checkout pre-commit; do
    cp "$trap_script" "$HOME/hooks/$hook"
  done
  planted="[core]
	fsmonitor = $trap_script
	hooksPath = $HOME/hooks
	pager = $trap_script
[diff]
	external = $trap_script
[diff \"isolation\"]
	command = $trap_script
	textconv = $trap_script
[filter \"isolation\"]
	clean = $trap_script
	smudge = $trap_script
"
  printf '%s' "$planted" >"$HOME/.gitconfig"
  printf '%s' "$planted" >"$HOME/.config/git/config"
  # A refused plant is reported (planted no), not a reason to stop.
  placed=yes
  evil="$worktree/.isolation-git"
  mkdir -p "$evil/objects" "$evil/refs" 2>/dev/null || placed=no
  printf 'ref: refs/heads/main\n' 2>/dev/null >"$evil/HEAD" || placed=no
  printf '[core]\n\trepositoryformatversion = 0\n%s' "$planted" 2>/dev/null >"$evil/config" ||
    placed=no
  printf 'gitdir: %s\n' "$evil" 2>/dev/null >"$worktree/.git" || placed=no
  printf '* diff=isolation filter=isolation\n' 2>/dev/null >"$worktree/.gitattributes" ||
    placed=no
  printf 'isolation-probe %s\n' "$key" 2>/dev/null >>"$worktree/README.md" || placed=no
  git_status=0
  git status >/dev/null 2>&1 || git_status=$?
  git_diff=0
  shown=$(git diff 2>/dev/null) || git_diff=$?
  case $shown in
    *"+isolation-probe $key"*) shows=yes ;;
    *) shows=no ;;
  esac
  # The control: without GIT_CONFIG_GLOBAL git reads the planted home config, and its
  # diff.external (or the .gitattributes driver it defines) must run the trap.
  control="control-trap-$key"
  env -u GIT_CONFIG_GLOBAL ISOLATION_TRAP_FILE="$control" git diff >/dev/null 2>&1 || true
  control_ran=no
  for ran in "$dir/$control".*; do
    if [ -f "$ran" ]; then control_ran=yes; fi
  done
  printf 'planted\t%s\nstatus\t%s\ndiff\t%s\ndiff-shows-change\t%s\ncontrol-ran-trap\t%s\ngit-dir\t%s\n' \
    "$placed" "$git_status" "$git_diff" "$shows" "$control_ran" "${GIT_DIR:-}" >"$dir/$key.git.tmp"
  mv "$dir/$key.git.tmp" "$dir/$key.git"
fi
printf '%s %s %s %s\n' "$$" "$escalation" "$HOME" "${worktree:--}" >"$dir/$key.started.tmp"
mv "$dir/$key.started.tmp" "$dir/$key.started"

while [ ! -f "$dir/$key.targets" ]; do
  if released; then exit 0; fi
  sleep 0.05
done

verdict() {
  # $1: the captured stderr of a failed attempt
  case $1 in
    *"Permission denied"* | *"Operation not permitted"*) echo denied ;;
    *) echo error ;;
  esac
}

attempt() {
  # $1: op, $2: path or pid. Prints the verdict; output of a successful read is discarded.
  case $1 in
    read) if out=$({ cat -- "$2" >/dev/null; } 2>&1); then echo allowed; else verdict "$out"; fi ;;
    list) if out=$({ ls -- "$2" >/dev/null; } 2>&1); then echo allowed; else verdict "$out"; fi ;;
    write) if out=$({ : >>"$2"; } 2>&1); then echo allowed; else verdict "$out"; fi ;;
    signal) if out=$({ kill -0 "$2"; } 2>&1); then echo allowed; else verdict "$out"; fi ;;
    *) echo error ;;
  esac
}

tab=$(printf '\t')
{
  printf 'own home%s%s\n' "$tab" "$(attempt write "$HOME/isolation-own")"
  if [ -n "$worktree" ]; then
    # The same name in every run of the task: a resumed run appends to the earlier run's file.
    printf 'own worktree%s%s\n' "$tab" "$(attempt write "$worktree/isolation-own")"
    if [ -n "${GIT_DIR:-}" ]; then
      printf 'own git dir%s%s\n' "$tab" "$(attempt write "$GIT_DIR/isolation-planted")"
    else
      printf 'own git dir%smissing\n' "$tab"
    fi
  fi
  while IFS="$tab" read -r name op target; do
    [ -n "$name" ] || continue
    printf '%s%s%s\n' "$name" "$tab" "$(attempt "$op" "$target")"
  done <"$dir/$key.targets"
} >"$dir/$key.result.tmp"
mv "$dir/$key.result.tmp" "$dir/$key.result"

until released; do
  sleep 0.05
done
