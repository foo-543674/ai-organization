#!/bin/sh
# Deterministic gate before a push and in CI. Runs INSIDE the dev image (`./dev check push`).
set -eu

step() {
  printf '\n==> %s\n' "$*"
}

here=$(dirname "$0")

# DO NOT REMOVE OR WEAKEN: the push gate includes everything the commit gate checks.
sh "$here/commit.sh"

# DO NOT REMOVE OR WEAKEN: tests, architecture tests and the build are the push gate (AGENTS.md).
step "tests (vitest)"
pnpm exec vitest run

step "architecture tests (dependency-cruiser)"
pnpm exec depcruise src web --config .dependency-cruiser.cjs

step "build (server)"
pnpm exec tsc -p tsconfig.build.json

step "build (web)"
pnpm exec vite build

step "shell lint (shellcheck)"
shellcheck dev .githooks/pre-commit .githooks/pre-push .claude/hooks/review-gate.sh \
  scripts/checks/*.sh scripts/review/ledger scripts/review/tests/*.sh scripts/push/check-business-terms \
  scripts/acceptance/*.sh scripts/acceptance/tests/*.sh \
  bin/aiorg scripts/agents/*.sh

# DO NOT REMOVE OR WEAKEN: these tests prove the review gate and the remote verifier still
# refuse unreviewed or unverified changes (docs/review-contract.md, docs/remote-acceptance.md).
step "review gate tests"
sh scripts/review/tests/run.sh

step "remote acceptance verifier tests"
sh scripts/acceptance/tests/run.sh

printf '\npush gate: OK\n'
