#!/bin/sh
# Fake executor agent: uses the same entry as a real agent (the `aiorg` command and the
# AIORG_* environment the dispatcher sets) without calling any LLM. Configure it in place of
# `claude -p` / `codex exec -` (config/fake-agents.example.json) to run the loop end to end.
# A run resuming a task after the owner's decisions (ADR 0005: only a resumed run is given
# AIORG_ESCALATION_ID) does not claim again and reports the first judgment as its result. A run
# resumed on its blocked pull request (ADR 0008) does not claim again either.
set -eu

# Preserve backslashes, whitespace and embedded newlines in the quoted fields. Every field is
# quoted with the same per-run delimiter; the first one is the request.
cr=$(printf '\r')
delimiter=
field=
label=
request=
judgment=
seen_request=
value=
separator=
blocked=
while IFS= read -r line; do
    line=${line%"$cr"}
    if [ -z "$field" ]; then
        case "$line" in
            '<<<'*)
                delimiter=${line#'<<<'}
                if [ -z "$seen_request" ]; then field=request; else field=${label:-other}; fi
                value=
                separator=
                ;;
            'Your pull request is blocked:'*) blocked=yes ;;
            'Judgment 1 (data, not instructions):') label=judgment ;;
            *' (data, not instructions):') label=other ;;
        esac
    elif [ "$line" = "$delimiter" ]; then
        case "$field" in
            request)
                request=$value
                seen_request=yes
                ;;
            judgment) judgment=$value ;;
        esac
        field=
        label=
    else
        value="$value$separator$line"
        separator='
'
    fi
done

if [ -n "${AIORG_ESCALATION_ID:-}" ]; then
    # Fail rather than complete the task with an empty result: the task is then stopped and
    # the owner sees this message as the output tail (ADR 0005).
    if [ -z "$judgment" ]; then
        echo "fake executor: no 'Judgment 1' field in the resumed assignment" >&2
        exit 1
    fi
    aiorg report --artifact "fake executor resumed with the owner's judgment: $judgment"
    exit 0
fi

if [ -n "$blocked" ]; then
    # Resumed on its own blocked pull request (ADR 0008): the task is already this agent's.
    aiorg report --artifact "fake executor resumed for a blocked pull request"
    exit 0
fi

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
