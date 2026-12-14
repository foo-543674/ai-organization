#!/bin/sh
# Fake executor agent: uses the same entry as a real agent (the `aiorg` command and the
# AIORG_* environment the dispatcher sets) without calling any LLM. Configure it in place of
# `claude -p` / `codex exec -` (config/fake-agents.example.json) to run the loop end to end.
set -eu

# Read the assignment from stdin like a real agent CLI does, then ignore it.
cat >/dev/null

aiorg claim
aiorg report --artifact "fake executor finished: ${AIORG_TASK_ID}"
