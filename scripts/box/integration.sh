#!/bin/sh
set -eu

if ! availability=$(sh scripts/checks/agent-users.sh) || [ "$availability" != available ]; then
  echo "Box integration requires root, default capabilities and mapped UIDs 61000-61003" >&2
  exit 1
fi
export AIORG_AGENT_USERS=available
exec pnpm exec vitest run tests/integration --no-cache --no-fs-module-cache
