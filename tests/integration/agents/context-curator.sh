#!/bin/sh
# Test-only context curator (tests/integration/agent-identity.test.ts): writes
# "<uid> <pid> <task> <agent> <escalation>" to rendezvous/<escalation> and waits for a release
# file, so the test can call the API as this curator's user while the run is live.
set -eu
grep -F identity-probe >/dev/null
printf '%s %s %s %s %s\n' "$(id -u)" "$$" "$AIORG_TASK_ID" "$AIORG_AGENT_ID" \
  "$AIORG_ESCALATION_ID" >"rendezvous/$AIORG_ESCALATION_ID"
while [ ! -f rendezvous/release-all ] && [ ! -f "rendezvous/release-$AIORG_AGENT_ID" ]; do
  sleep 0.05
done
