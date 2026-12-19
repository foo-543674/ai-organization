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
  *publish-probe*)
    # Publishes through the server (ADR 0007): a commit with a business term is refused at push
    # and replaced, CI fails on "BROKEN" and the fix passes. The report quotes what aiorg said.
    aiorg claim >/dev/null
    out="$HOME/publish.txt"
    readme="$AIORG_WORKTREE/README.md"
    printf 'Add a line to the README\n\nFirst try.\n' >"$HOME/commit-message.md"
    printf 'The %s is here\n' "$(printf 'zorblax unit')" >>"$readme"
    aiorg commit --message-file "$HOME/commit-message.md" >>"$out"
    if aiorg push >>"$out" 2>&1; then echo "push-was-not-refused" >>"$out"; fi
    printf '# fixture\nBROKEN\n' >"$readme"
    aiorg commit --message-file "$HOME/commit-message.md" --replace-unpushed >>"$out"
    aiorg push >>"$out"
    printf 'TODO\n' >"$HOME/pull-request.md"
    aiorg pr --title 'Add a line to the README' --body-file "$HOME/pull-request.md" >>"$out"
    aiorg checks >>"$out"
    aiorg pr --show >>"$out"
    printf 'The %s is here\n' "$(printf 'zorblax unit')" >"$HOME/pull-request.md"
    if aiorg pr --update --title 'Add a line to the README' --body-file "$HOME/pull-request.md" >>"$out" 2>&1; then
      echo "update-was-not-refused" >>"$out"
    fi
    printf 'Adds a line.\n' >"$HOME/pull-request.md"
    aiorg pr --update --title 'Add a line to the README' --body-file "$HOME/pull-request.md" >>"$out"
    aiorg pr --show >>"$out"
    printf '# fixture\nfixed\n' >"$readme"
    printf 'Fix the README\n' >"$HOME/commit-message.md"
    aiorg commit --message-file "$HOME/commit-message.md" >>"$out"
    aiorg push >>"$out"
    aiorg checks >>"$out"
    aiorg pr --title 'Add a line to the README' --body-file "$HOME/pull-request.md" >>"$out"
    env >"$HOME/env.txt"
    if grep -q 'ghs_' "$HOME/env.txt"; then echo "token-in-environment" >>"$out"; fi
    aiorg report --artifact-file "$out"
    exit 0
    ;;
  *lifecycle-probe*)
    # Owns its pull request until it is merged (ADR 0008). The first run reports with CI about
    # to fail; the run resumed on the blocked pull request fixes it, pushes and reports again.
    out="$HOME/lifecycle.txt"
    readme="$AIORG_WORKTREE/README.md"
    case "$request" in
      *'Your pull request is blocked:'*)
        printf 'resumed by %s on: %s\n' "$AIORG_AGENT_ID" \
          "$(printf '%s\n' "$request" | grep -A 2 '^Checks that did not pass' | tail -n 1)" >"$out"
        printf '# fixture\nfixed\n' >"$readme"
        printf 'Fix the README\n' >"$HOME/commit-message.md"
        aiorg commit --message-file "$HOME/commit-message.md" >>"$out"
        aiorg push >>"$out"
        aiorg report --artifact-file "$out"
        exit 0
        ;;
    esac
    aiorg claim >/dev/null
    printf '# fixture\nBROKEN\n' >"$readme"
    printf 'Break the README\n' >"$HOME/commit-message.md"
    aiorg commit --message-file "$HOME/commit-message.md" >"$out"
    aiorg push >>"$out"
    printf 'Changes the README.\n' >"$HOME/pull-request.md"
    aiorg pr --auto-merge --title 'Change the README' --body-file "$HOME/pull-request.md" >>"$out"
    aiorg report --artifact-file "$out"
    exit 0
    ;;
  *comment-probe*)
    # Answers the listed authors' feedback on its pull request (ADR 0008 decision 11). The first
    # run opens a pull request the fake GitHub seeds with feedback; the run resumed on it says
    # whether a stranger's text reached it, fixes the README, replies to the thread (resolving it)
    # and to the comment, and reports again.
    out="$HOME/comment.txt"
    readme="$AIORG_WORKTREE/README.md"
    case "$request" in
      *'Your pull request is blocked:'*)
        printf 'resumed by %s\n' "$AIORG_AGENT_ID" >"$out"
        case "$request" in
          *STRANGER-TEXT*) echo "stranger-text-reached-the-executor" >>"$out" ;;
        esac
        thread=$(printf '%s\n' "$request" | sed -n 's/^Review thread \(PRRT_[A-Za-z0-9_]*\).*/\1/p' | head -n 1)
        comment=$(printf '%s\n' "$request" | sed -n 's/^Comment \(comment-[0-9]*\) by .*/\1/p' | head -n 1)
        printf 'thread %s comment %s\n' "$thread" "$comment" >>"$out"
        printf '# fixture\nreviewed\n' >"$readme"
        printf 'Say reviewed in the README\n' >"$HOME/commit-message.md"
        aiorg commit --message-file "$HOME/commit-message.md" >>"$out"
        aiorg push >>"$out"
        printf 'Done: the README says reviewed now.\n' >"$HOME/reply.md"
        aiorg reply --to "$thread" --body-file "$HOME/reply.md" --resolve >>"$out"
        printf 'Thanks for the review.\n' >"$HOME/reply.md"
        aiorg reply --to "$comment" --body-file "$HOME/reply.md" >>"$out"
        if aiorg reply --to "$comment" --body-file "$HOME/reply.md" --resolve >>"$out" 2>&1; then
          echo "resolving-a-comment-was-not-refused" >>"$out"
        fi
        aiorg report --artifact-file "$out"
        exit 0
        ;;
    esac
    aiorg claim >/dev/null
    printf '# fixture\nto be reviewed\n' >"$readme"
    printf 'Change the README\n' >"$HOME/commit-message.md"
    aiorg commit --message-file "$HOME/commit-message.md" >"$out"
    aiorg push >>"$out"
    printf 'comment-probe: changes the README.\n' >"$HOME/pull-request.md"
    aiorg pr --auto-merge --title 'Change the README' --body-file "$HOME/pull-request.md" >>"$out"
    aiorg report --artifact-file "$out"
    exit 0
    ;;
  *workflow-probe*)
    # Adds a workflow through the server (ADR 0007). One that reads a secret is held for the
    # owner's approval: the push prints the escalation and the agent goes on. With "moves-on" it
    # commits again after the hold; with "reads-nothing" the workflow reads no secret. With
    # "other-job" it changes only the gates job of the fixture's ci.yml, beside the release job
    # that gets secrets (DR-0022 B: pushed without asking).
    aiorg claim >/dev/null
    out="$HOME/publish.txt"
    case "$request" in
      *other-job*)
        ci="$AIORG_WORKTREE/.github/workflows/ci.yml"
        sed 's|\./dev check push$|./dev check push --fast|' "$ci" >"$HOME/ci.yml"
        cat "$HOME/ci.yml" >"$ci"
        printf 'Speed up the gates\n' >"$HOME/commit-message.md"
        aiorg commit --message-file "$HOME/commit-message.md" >>"$out"
        aiorg push >>"$out" 2>&1
        aiorg report --artifact-file "$out"
        exit 0
        ;;
    esac
    mkdir -p "$AIORG_WORKTREE/.github/workflows"
    # The expression is the workflow's text, not shell.
    # shellcheck disable=SC2016
    step='echo "${{ secrets.DEPLOY_TOKEN }}"'
    case "$request" in
      *reads-nothing*) step='./dev check push' ;;
    esac
    printf 'on: push\njobs:\n  deploy:\n    runs-on: ubuntu-latest\n    steps:\n      - run: %s\n' \
      "$step" >"$AIORG_WORKTREE/.github/workflows/deploy.yml"
    printf 'Add the deploy workflow\n' >"$HOME/commit-message.md"
    aiorg commit --message-file "$HOME/commit-message.md" >>"$out"
    aiorg push >>"$out" 2>&1
    case "$request" in
      *moves-on*)
        printf 'moved on\n' >>"$AIORG_WORKTREE/README.md"
        printf 'Move on\n' >"$HOME/commit-message.md"
        aiorg commit --message-file "$HOME/commit-message.md" >>"$out"
        ;;
    esac
    aiorg report --artifact-file "$out"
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
