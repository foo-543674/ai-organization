#!/bin/sh
# Static checks of .github/workflows/acceptance.yml (docs/remote-acceptance.md "判定の発行元"):
# the verdict status is written only with the acceptance App's token, whose key comes from the
# environment limited to main. Each check is also run against a broken copy to prove it fails.
# Needs awk, grep and sed (all in the dev image). Reads the workflow as text, not as YAML, so it
# relies on the file's layout (two-space indents, steps starting with "      - name:").

# shellcheck disable=SC2016 # ${{ ... }} are GitHub Actions expressions matched literally, not shell expansions
set -eu

here=$(cd "$(dirname "$0")" && pwd -P)
workflow="$here/../../../.github/workflows/acceptance.yml"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
failures=0

# step_blocks <file>: prints the steps from the first one on, each preceded by a marker line
# "=== step", so a check can look at one step at a time.
step_blocks() {
  awk '/^      - name:/ { print "=== step" } /^      - name:/, 0 { print }' "$1"
}

# check_workflow <file>: prints the first broken rule and returns 1, or returns 0.
check_workflow() {
  f=$1
  # GITHUB_TOKEN must not be able to write statuses anywhere in the workflow.
  if grep -Eq '^[[:space:]]*statuses:[[:space:]]*write' "$f"; then
    echo "GITHUB_TOKEN is given statuses: write"
    return 1
  fi
  # GITHUB_TOKEN's permissions are set once, at the top, to these three reads exactly. Any other
  # permissions key (job level, flow style, write-all) or no key at all (repository default) fails.
  if [ "$(grep -Ec '^[[:space:]]*permissions[[:space:]]*:' "$f")" -ne 1 ] || ! grep -qx 'permissions:' "$f"; then
    echo "GITHUB_TOKEN permissions are not the single top-level block"
    return 1
  fi
  perms=$(awk '/^permissions:$/ { inblock = 1; next }
    inblock && /^[^[:space:]#]/ { inblock = 0 }
    inblock && /^[[:space:]]+[^[:space:]#]/ { sub(/^[[:space:]]+/, ""); sub(/[[:space:]]+$/, ""); print }' "$f" | sort)
  if [ "$perms" != "$(printf 'actions: read\ncontents: read\npull-requests: read')" ]; then
    echo "GITHUB_TOKEN permissions are not exactly contents, pull-requests and actions read"
    return 1
  fi
  # Actions run in the job that holds the App key, so each must be pinned to a commit.
  if grep -E '^[[:space:]]*(-[[:space:]]+)?uses:' "$f" | grep -Evq '@[0-9a-f]{40}([[:space:]]+#.*)?[[:space:]]*$'; then
    echo "an action is not pinned to a commit SHA"
    return 1
  fi
  if ! grep -Eq '^    environment: acceptance[[:space:]]*$' "$f"; then
    echo "the verdict job does not use the environment acceptance"
    return 1
  fi
  uses=$(grep -E '^[[:space:]]*uses:[[:space:]]*actions/create-github-app-token@' "$f" || true)
  if [ -z "$uses" ]; then
    echo "no step creates the acceptance App token"
    return 1
  fi
  token_step=$(step_blocks "$f" | awk '/^=== step/ { if (s ~ /create-github-app-token@/) print s; s = ""; next }
    { s = s $0 "\n" } END { if (s ~ /create-github-app-token@/) print s }')
  for want in \
    'id: app-token' \
    'app-id: ${{ vars.ACCEPTANCE_APP_ID }}' \
    'private-key: ${{ secrets.ACCEPTANCE_APP_PRIVATE_KEY }}' \
    'repositories: ${{ github.event.repository.name }}' \
    'permission-statuses: write'; do
    if ! printf '%s\n' "$token_step" | grep -Fq "$want"; then
      echo "the token step lacks: $want"
      return 1
    fi
  done
  # With an owner and empty repositories the token would cover every repository of the owner.
  if printf '%s\n' "$token_step" | grep -Eq '^[[:space:]]*owner:'; then
    echo "the token step sets owner"
    return 1
  fi
  # The key is used by the token step only.
  if [ "$(grep -Fc 'secrets.ACCEPTANCE_APP_PRIVATE_KEY' "$f")" -ne 1 ]; then
    echo "the App key is referenced outside the token step"
    return 1
  fi
  # Every step that writes a status authenticates with the App token, never GITHUB_TOKEN.
  status_steps=$(step_blocks "$f" | awk '/^=== step/ { if (s ~ /\/statuses\//) print s "=== end"; s = ""; next }
    { s = s $0 "\n" } END { if (s ~ /\/statuses\//) print s "=== end" }')
  if [ -z "$status_steps" ]; then
    echo "no step writes the commit status"
    return 1
  fi
  bad=$(printf '%s\n' "$status_steps" | awk '
    /^=== end/ { if (!ok) n++; ok = 0; next }
    /GH_TOKEN: \$\{\{ steps\.app-token\.outputs\.token \}\}[[:space:]]*$/ { ok = 1 }
    /github\.token|secrets\.GITHUB_TOKEN/ { ok = 0; poisoned = 1 }
    END { print n + 0 + (poisoned ? 1 : 0) }')
  if [ "$bad" -ne 0 ]; then
    echo "a step writes the commit status without the App token"
    return 1
  fi
  return 0
}

[ -f "$workflow" ] || {
  printf 'FAIL the workflow is missing: %s\n' "$workflow"
  exit 1
}

# expect_pass <name> <file>
expect_pass() {
  if out=$(check_workflow "$2"); then
    printf 'ok   %s\n' "$1"
  else
    printf 'FAIL %s (expected to pass: %s)\n' "$1" "$out"
    failures=$((failures + 1))
  fi
}

# expect_broken <name> <reason> <sed-expression>: a copy of the workflow with one rule broken
# must fail for that reason, so a mutation that broke something else does not count.
expect_broken() {
  copy="$work/case.yml"
  sed "$3" "$workflow" >"$copy"
  if cmp -s "$workflow" "$copy"; then
    printf 'FAIL %s (the mutation did not change the workflow)\n' "$1"
    failures=$((failures + 1))
    return 0
  fi
  if out=$(check_workflow "$copy"); then
    printf 'FAIL %s (expected to fail with "%s", but passed)\n' "$1" "$2"
    failures=$((failures + 1))
  elif [ "$out" = "$2" ]; then
    printf 'ok   %s\n' "$1"
  else
    printf 'FAIL %s (expected "%s", got "%s")\n' "$1" "$2" "$out"
    failures=$((failures + 1))
  fi
}

expect_pass "the acceptance workflow writes the status only with the App token" "$workflow"
expect_broken "statuses: write given back to GITHUB_TOKEN" "GITHUB_TOKEN is given statuses: write" \
  's/^  actions: read$/  actions: read\n  statuses: write/'
expect_broken "the environment removed" "the verdict job does not use the environment acceptance" \
  '/^    environment: acceptance$/d'
expect_broken "write-all given to the job" "GITHUB_TOKEN permissions are not the single top-level block" \
  's/^    environment: acceptance$/    environment: acceptance\n    permissions: write-all/'
expect_broken "statuses given to the job in flow style" "GITHUB_TOKEN permissions are not the single top-level block" \
  's/^    environment: acceptance$/    environment: acceptance\n    permissions: { contents: read, statuses: write }/'
expect_broken "the top-level permissions removed (repository default)" \
  "GITHUB_TOKEN permissions are not the single top-level block" '/^permissions:$/,/^  actions: read$/d'
expect_broken "another read added to GITHUB_TOKEN" \
  "GITHUB_TOKEN permissions are not exactly contents, pull-requests and actions read" \
  's/^  actions: read$/  actions: read\n  issues: write/'
expect_broken "the token action pinned to a tag" "an action is not pinned to a commit SHA" \
  's/create-github-app-token@[0-9a-f]*/create-github-app-token@v3/'
expect_broken "checkout pinned to a tag" "an action is not pinned to a commit SHA" \
  's/actions\/checkout@[0-9a-f]*/actions\/checkout@v4/'
expect_broken "the token widened by an owner" "the token step sets owner" \
  's/^          repositories: /          owner: ${{ github.repository_owner }}\n          repositories: /'
expect_broken "the token not limited to statuses" "the token step lacks: permission-statuses: write" \
  '/permission-statuses: write/d'
expect_broken "the token not limited to this repository" \
  'the token step lacks: repositories: ${{ github.event.repository.name }}' '/repositories: /d'
expect_broken "the status written with GITHUB_TOKEN" "a step writes the commit status without the App token" \
  's/GH_TOKEN: \${{ steps.app-token.outputs.token }}/GH_TOKEN: ${{ github.token }}/'
expect_broken "the key passed to another step" "the App key is referenced outside the token step" \
  's/^          GH_TOKEN: \${{ github.token }}$/          GH_TOKEN: ${{ github.token }}\n          KEY: ${{ secrets.ACCEPTANCE_APP_PRIVATE_KEY }}/'

if [ "$failures" -ne 0 ]; then
  printf '\nacceptance workflow checks: %s failure(s)\n' "$failures"
  exit 1
fi
printf '\nacceptance workflow checks: all passed\n'
