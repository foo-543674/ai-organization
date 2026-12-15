#!/bin/sh
# This provisional fake context curator uses the same entry point as a real agent
# (the `aiorg` command and the AIORG_* environment set by the dispatcher).
# It writes fixed texts without calling any LLM. See config/fake-agents.example.json
# for its configuration.
set -eu

cat >/dev/null
aiorg context add --layer purpose-context --text "仮のコンテキスト管理役: この判断に従う (判断と理由は上の出典)"
aiorg context add --layer universal-way-of-thinking --text "仮のコンテキスト管理役: 理由を一般の形にした考え方 (仮)"
