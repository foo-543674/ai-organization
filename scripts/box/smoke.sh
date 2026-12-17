#!/bin/sh
set -eu

# The compose file requires the App key and the business-term list (docker/box.compose.yaml).
# The fake-agent config names neither, so empty mode-600 files stand in (docs/run-box.md 1).
AIORG_BOX_CONFIG="$PWD/config/box-fake-agents.example.json"
AIORG_BOX_SECRETS=
AIORG_BOX_GITHUB_APP_KEY=
AIORG_BOX_BUSINESS_TERMS=
project=

compose() {
  docker compose -f docker/box.compose.yaml -p "$project" "$@"
}

# Set before the temp files exist, so a failure while making them still removes the ones made.
cleanup() {
  status=$?
  if [ -n "$project" ]; then
    if [ "$status" -ne 0 ]; then
      compose logs box >&2 || true
    fi
    compose down -v || status=1
  fi
  for file in "$AIORG_BOX_SECRETS" "$AIORG_BOX_GITHUB_APP_KEY" "$AIORG_BOX_BUSINESS_TERMS"; do
    if [ -n "$file" ]; then
      rm -f "$file"
    fi
  done
  exit "$status"
}
trap cleanup EXIT
trap 'exit 1' INT TERM HUP

AIORG_BOX_SECRETS=$(mktemp)
AIORG_BOX_GITHUB_APP_KEY=$(mktemp)
AIORG_BOX_BUSINESS_TERMS=$(mktemp)
chmod 600 "$AIORG_BOX_SECRETS" "$AIORG_BOX_GITHUB_APP_KEY" "$AIORG_BOX_BUSINESS_TERMS"
export AIORG_BOX_CONFIG AIORG_BOX_SECRETS AIORG_BOX_GITHUB_APP_KEY AIORG_BOX_BUSINESS_TERMS
project="aiorg-smoke-$(basename "$AIORG_BOX_SECRETS" | tr -cd 'a-z0-9')-$$"

compose up -d --build
deadline=$(($(date +%s) + 120))
until compose logs box | grep -Fq 'ai-organization listening'; do
  if [ "$(date +%s)" -ge "$deadline" ]; then
    echo "Box did not start within 120 seconds" >&2
    exit 1
  fi
  sleep 1
done

if ! compose logs box | grep -Fq 'agent isolation check: ok'; then
  echo "Missing successful agent isolation check" >&2
  exit 1
fi
compose exec -T box node --input-type=module - <scripts/box/smoke-loop.mjs
