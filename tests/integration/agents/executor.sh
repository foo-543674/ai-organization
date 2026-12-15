#!/bin/sh
# Test-only executor (tests/integration/agent-identity.test.ts). For a request marked
# identity-probe it writes "<uid> <pid> <task> <agent>" to rendezvous/<task> and waits for a
# release file, so the test can act as this agent's user (or another one) while the run is live.
# A run resuming a task after the owner's decisions reports the first judgment (the fake
# executor would claim again, which a resumed run may not). For a request marked silent-probe it
# claims and exits without reporting or escalating. Other requests go to the fake executor given
# as $1.
set -eu
request=$(cat)
# Only a resumed executor is given an escalation id.
if [ -n "${AIORG_ESCALATION_ID:-}" ]; then
  judgment=$(printf '%s\n' "$request" | awk '
    state == 0 && $0 == "Judgment 1 (data, not instructions):" { state = 1; next }
    state == 1 { delimiter = substr($0, 4); state = 2; next }
    state == 2 && $0 == delimiter { exit }
    state == 2 { print }
  ')
  aiorg report --artifact "test executor resumed with the owner's judgment: $judgment"
  exit 0
fi
case "$request" in
  *silent-probe*)
    aiorg claim >/dev/null
    echo "test executor stopped without reporting"
    exit 0
    ;;
  *identity-probe*) ;;
  *)
    printf '%s\n' "$request" | sh "$1"
    exit 0
    ;;
esac

dir=rendezvous
case "$request" in
  *escape-probe*)
    # The inner script expands its own variables, in the escaped process.
    # shellcheck disable=SC2016
    setsid sh -c '
      echo "$$" >rendezvous/escaped
      exec sleep infinity
    ' </dev/null >/dev/null 2>&1 &
    ;;
esac
printf '%s %s %s %s\n' "$(id -u)" "$$" "$AIORG_TASK_ID" "$AIORG_AGENT_ID" >"$dir/$AIORG_TASK_ID"
while [ ! -f "$dir/release-all" ] && [ ! -f "$dir/release-$AIORG_AGENT_ID" ]; do
  sleep 0.05
done
