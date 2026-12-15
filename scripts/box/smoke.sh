#!/bin/sh
set -eu

AIORG_BOX_CONFIG="$PWD/config/box-fake-agents.example.json"
AIORG_BOX_SECRETS=$(mktemp)
export AIORG_BOX_CONFIG AIORG_BOX_SECRETS
project="aiorg-smoke-$(basename "$AIORG_BOX_SECRETS" | tr -cd 'a-z0-9')-$$"

compose() {
  docker compose -f docker/box.compose.yaml -p "$project" "$@"
}

cleanup() {
  status=$?
  if [ "$status" -ne 0 ]; then
    compose logs box >&2 || true
  fi
  compose down -v || status=1
  rm -f "$AIORG_BOX_SECRETS"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 1' INT TERM HUP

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
