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
#    Then writes "<pid> <escalation id or -> <HOME>" to <dir>/<key>.started, where <key> is
#    <role>-<task>-<escalation id or none>.
# 3. Waits for <dir>/<key>.targets: lines "<name> TAB <op> TAB <path or pid>", op one of read,
#    list, write (append, never truncates), signal. Tries each and writes "<name> TAB <verdict>"
#    to <dir>/<key>.result, verdict allowed, denied (permission refused) or error (anything else,
#    such as a missing path). Also tries to write a file in its own HOME ("own home").
# 4. Waits for <dir>/<key>.release or <dir>/release-all, then exits 0.
#
# Nothing read is ever printed or written anywhere: only names, matches and verdicts leave this
# script. The environment is read by the agent itself because root without CAP_SYS_PTRACE (a
# container's default) cannot read another user's process environment.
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
printf '%s %s %s\n' "$$" "$escalation" "$HOME" >"$dir/$key.started.tmp"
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
  while IFS="$tab" read -r name op target; do
    [ -n "$name" ] || continue
    printf '%s%s%s\n' "$name" "$tab" "$(attempt "$op" "$target")"
  done <"$dir/$key.targets"
} >"$dir/$key.result.tmp"
mv "$dir/$key.result.tmp" "$dir/$key.result"

until released; do
  sleep 0.05
done
