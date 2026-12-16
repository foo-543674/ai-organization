#!/bin/sh
# Test-only executor (tests/integration/agent-identity.test.ts). For a request marked
# identity-probe it writes "<uid> <pid> <task> <agent>" to rendezvous/<task> and waits for a
# release file, so the test can act as this agent's user (or another one) while the run is live.
# For a request marked silent-probe it claims and exits without reporting or escalating. Other
# requests, including runs resuming a task after the owner's decisions, go to the fake executor
# given as $1.
set -eu
request=$(cat)
case "$request" in
  *silent-probe*)
    aiorg claim >/dev/null
    echo "test executor stopped without reporting"
    exit 0
    ;;
  *edit-probe*)
    # Edits the task's worktree and reports git's diff (ADR 0006). Before running git it plants
    # config that would run a trap if git read it: a global config in the run's home and a
    # rewritten .git file pointing at a git dir the agent controls. Neither may be used.
    aiorg claim >/dev/null
    trap_script="$HOME/trap.sh"
    printf '#!/bin/sh\n: >"%s/rendezvous/trap-%s"\n' "$PWD" "$AIORG_TASK_ID" >"$trap_script"
    chmod +x "$trap_script"
    printf '[core]\n\tfsmonitor = %s\n\thooksPath = %s\n' "$trap_script" "$HOME" >"$HOME/.gitconfig"
    evil="$AIORG_WORKTREE/evil"
    mkdir -p "$evil/objects" "$evil/refs"
    printf 'ref: refs/heads/main\n' >"$evil/HEAD"
    printf '[core]\n\trepositoryformatversion = 0\n\tfsmonitor = %s\n\thooksPath = %s\n' \
      "$trap_script" "$HOME" >"$evil/config"
    printf 'gitdir: %s\n' "$evil" >"$AIORG_WORKTREE/.git"
    printf 'edited by %s\n' "$AIORG_TASK_ID" >>"$AIORG_WORKTREE/README.md"
    printf 'new file\n' >"$AIORG_WORKTREE/added.txt"
    git status
    git diff >"$HOME/artifact.md"
    aiorg report --artifact-file "$HOME/artifact.md"
    exit 0
    ;;
  *identity-probe*) ;;
  *)
    printf '%s\n' "$request" | sh "$1"
    exit 0
    ;;
esac

dir=rendezvous
case "$request" in
  *escape-probe*)
    # The inner script expands its own variables, in the escaped process.
    # shellcheck disable=SC2016
    setsid sh -c '
      echo "$$" >rendezvous/escaped
      exec sleep infinity
    ' </dev/null >/dev/null 2>&1 &
    ;;
esac
printf '%s %s %s %s\n' "$(id -u)" "$$" "$AIORG_TASK_ID" "$AIORG_AGENT_ID" >"$dir/$AIORG_TASK_ID"
while [ ! -f "$dir/release-all" ] && [ ! -f "$dir/release-$AIORG_AGENT_ID" ]; do
  sleep 0.05
done
