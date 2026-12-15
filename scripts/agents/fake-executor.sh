#!/bin/sh
# Fake executor agent: uses the same entry as a real agent (the `aiorg` command and the
# AIORG_* environment the dispatcher sets) without calling any LLM. Configure it in place of
# `claude -p` / `codex exec -` (config/fake-agents.example.json) to run the loop end to end.
set -eu

# Preserve backslashes, whitespace and embedded newlines in the quoted request.
delimiter=
request=
separator=
while IFS= read -r line; do
    if [ -z "$delimiter" ]; then
        case "$line" in
            '<<<'*) delimiter=${line#'<<<'} ;;
        esac
    elif [ "$line" = "$delimiter" ]; then
        break
    else
        request="$request$separator$line"
        separator='
'
    fi
done

aiorg claim
case "$request" in
    *判断:*) aiorg escalate --question "依頼「$request」をどう進めるかの判断" ;;
    *) aiorg report --artifact "fake executor finished: ${AIORG_TASK_ID}" ;;
esac
