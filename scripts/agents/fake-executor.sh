#!/bin/sh
# Fake executor agent: uses the same entry as a real agent (the `aiorg` command and the
# AIORG_* environment the dispatcher sets) without calling any LLM. Configure it in place of
# `claude -p` / `codex exec -` (config/fake-agents.example.json) to run the loop end to end.
set -eu

# Preserve backslashes, whitespace and embedded newlines in the quoted request.
cr=$(printf '\r')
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
        request="$request$separator${line%"$cr"}"
        separator='
'
    fi
done

aiorg claim
case "$request" in
    *判断:*)
        flat=$(printf '%s' "$request" | tr '\r\n' '  ')
        for file in "$AIORG_CONTEXT_ORGANIZATION_DIR"/*.md; do
            [ -f "$file" ] || continue
            if grep -Fxq -e "- 依頼: $flat" "$file"; then
                aiorg report --artifact "fake executor decided from context without escalating: ${file##*/}"
                exit 0
            fi
        done
        aiorg escalate --question "この依頼をどう進めるかの判断 (仮の遂行役)"
        ;;
    *) aiorg report --artifact "fake executor finished: ${AIORG_TASK_ID}" ;;
esac
