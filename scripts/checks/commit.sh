#!/bin/sh
# Deterministic gate before a commit. Runs INSIDE the dev image (call it as `./dev check commit`).
# CI and git hooks call this file, not package.json scripts, so that package.json stays an
# ordinary (unprotected) file. See docs/remote-acceptance.md "保護する基準ファイル".
set -eu

step() {
  printf '\n==> %s\n' "$*"
}

# DO NOT REMOVE OR WEAKEN: formatting, lint and type checks are the commit gate (AGENTS.md "レビューゲート",
# .agents/rules/workflow.md).
step "format check (prettier)"
pnpm exec prettier --check .

step "lint (eslint)"
pnpm exec eslint .

step "type check (server)"
pnpm exec tsc -p tsconfig.server.json

step "type check (web)"
pnpm exec tsc -p tsconfig.web.json

step "type check (tool configs)"
pnpm exec tsc -p tsconfig.tools.json

printf '\ncommit gate: OK\n'
