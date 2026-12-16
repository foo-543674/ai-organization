#!/bin/sh
# Deterministic gate before a push and in CI. Runs INSIDE the dev image (`./dev check push`).
set -eu

step() {
  printf '\n==> %s\n' "$*"
}

here=$(dirname "$0")

as_caller() {
  if [ -n "${AIORG_CALLER:-}" ] && [ "$(id -u)" = 0 ]; then
    setpriv --reuid="${AIORG_CALLER%:*}" --regid="${AIORG_CALLER#*:}" --clear-groups "$@"
  else
    "$@"
  fi
}

# DO NOT REMOVE OR WEAKEN: the push gate includes everything the commit gate checks.
as_caller sh "$here/commit.sh"

# DO NOT REMOVE OR WEAKEN: CI must never skip agent-user integration tests.
AIORG_AGENT_USERS=$(sh "$here/agent-users.sh")
case $AIORG_AGENT_USERS in
  available) ;;
  unavailable)
    if [ -n "${CI:-}" ]; then
      echo "CI requires root with CAP_SETUID, CAP_SETGID, CAP_KILL and uids 61000-61003 mapped" >&2
      exit 1
    fi
    printf '\n*** SKIPPED: agent-user integration tests (need root with CAP_SETUID/SETGID and uids 61000-61003 mapped); CI runs them ***\n\n' >&2
    ;;
  *) echo "Invalid agent-user availability result" >&2; exit 1 ;;
esac
export AIORG_AGENT_USERS

# DO NOT REMOVE OR WEAKEN: tests, architecture tests and the build are the push gate (AGENTS.md "レビューゲート",
# .agents/rules/workflow.md).
step "tests (vitest)"
as_caller pnpm exec vitest run --exclude 'tests/integration/**'

step "agent-user integration tests (vitest)"
as_caller mkdir -p .cache
if [ "$AIORG_AGENT_USERS" = available ]; then
  pnpm exec vitest run tests/integration --no-cache --no-fs-module-cache
else
  as_caller pnpm exec vitest run tests/integration
fi

step "architecture tests (dependency-cruiser)"
as_caller pnpm exec depcruise src web --config .dependency-cruiser.cjs

step "build (server)"
as_caller pnpm exec tsc -p tsconfig.build.json

step "build (web)"
as_caller pnpm exec vite build

step "shell lint (shellcheck)"
as_caller shellcheck dev .githooks/pre-commit .githooks/pre-push .claude/hooks/review-gate.sh \
  scripts/checks/*.sh scripts/checks/tests/*.sh scripts/review/ledger scripts/review/tests/*.sh scripts/push/check-business-terms \
  scripts/acceptance/*.sh scripts/acceptance/tests/*.sh scripts/box/*.sh \
  bin/aiorg bin/aiorg-check-isolation scripts/agents/*.sh tests/integration/agents/*.sh

# DO NOT REMOVE OR WEAKEN: these tests prove the review gate and the remote verifier still
# refuse unreviewed or unverified changes (docs/review-contract.md, docs/remote-acceptance.md).
step "review gate tests"
as_caller sh scripts/review/tests/run.sh

step "remote acceptance verifier tests"
as_caller sh scripts/acceptance/tests/run.sh

# DO NOT REMOVE OR WEAKEN: the verdict status must come only from the acceptance App's token,
# whose key is limited to main (docs/remote-acceptance.md "判定の発行元").
step "remote acceptance workflow checks"
as_caller sh scripts/acceptance/tests/workflow.sh

step "approval split tests"
as_caller sh scripts/checks/tests/approval-split.sh

# DO NOT REMOVE OR WEAKEN: protected paths (CODEOWNERS) and other paths must not be pushed in one
# branch, or the whole PR waits for the owner's approval (AGENTS.md "人間の承認なしでマージして
# よい変更"). The same check fails the remote acceptance verdict.
step "protected and other paths are not mixed (against origin/main)"
as_caller sh scripts/checks/approval-split.sh git origin/main

printf '\npush gate: OK\n'
