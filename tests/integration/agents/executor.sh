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
    aiorg pr --title 'Change the README' --body-file "$HOME/pull-request.md" >>"$out"
    aiorg report --artifact-file "$out"
    exit 0
    ;;
  *comments-probe*)
    # Comments on its pull request (ADR 0008 decision 7). The first run opens the pull request
    # (the server reserves auto-merge), titled after the variant so the fake GitHub seeds its
    # discussion. The run
    # resumed on the comments fixes the README, pushes and answers every item it was given with
    # the aiorg reply command the description names. It notes whether a passer-by's text reached it.
    out="$HOME/comments.txt"
    readme="$AIORG_WORKTREE/README.md"
    case "$request" in
      *'Your pull request is blocked: the owner or reviewers'*)
        printf 'resumed by %s on comments\n' "$AIORG_AGENT_ID" >"$out"
        printf 'passer-by text seen: %s\n' \
          "$(printf '%s\n' "$request" | grep -c 'PASSERBY-MARKER' || true)" >>"$out"
        printf '# fixture\nrenamed\n' >"$readme"
        printf 'Rename as asked\n' >"$HOME/commit-message.md"
        aiorg commit --message-file "$HOME/commit-message.md" >>"$out"
        aiorg push >>"$out"
        printf '%s\n' "$request" | sed -n "s/.*aiorg reply --to '\([^']*\)'.*/\1/p" >"$HOME/targets.txt"
        while read -r to; do
          printf 'Renamed it in the latest commit.\n' >"$HOME/reply.md"
          aiorg reply --to "$to" --body-file "$HOME/reply.md" </dev/null >>"$out"
        done <"$HOME/targets.txt"
        aiorg report --artifact-file "$out"
        exit 0
        ;;
    esac
    aiorg claim >/dev/null
    variant=listed
    case "$request" in
      *'comments-probe writer'*) variant=writer ;;
    esac
    printf '# fixture\nfirst try\n' >"$readme"
    printf 'Change the README\n' >"$HOME/commit-message.md"
    aiorg commit --message-file "$HOME/commit-message.md" >"$out"
    aiorg push >>"$out"
    printf 'Changes the README.\n' >"$HOME/pull-request.md"
    aiorg pr --title "Comment probe $variant" --body-file "$HOME/pull-request.md" >>"$out"
    aiorg report --artifact-file "$out"
    exit 0
    ;;
  *merge-probe*)
    # Takes its pull request to the merge the repository's own rules lead to (ADR 0008 decisions
    # 25-27, ADR 0009). The first run opens it titled after the variant ("codeowners" makes the
    # fake GitHub wait for a code owner; a test may do so for another title). With "empty", the
    # run resumed on a conflict merges main and resolves the README to main's text, so nothing of
    # the change is left; it says so and pushes.
    out="$HOME/merge.txt"
    readme="$AIORG_WORKTREE/README.md"
    case "$request" in
      *'Your pull request is blocked: it conflicts'*)
        printf 'resumed by %s on a conflict\n' "$AIORG_AGENT_ID" >"$out"
        aiorg update-branch >>"$out"
        printf '# fixture\nalready in main\n' >"$readme"
        printf 'Take main as it is\n' >"$HOME/commit-message.md"
        aiorg commit --message-file "$HOME/commit-message.md" >>"$out"
        aiorg push >>"$out"
        printf 'Nothing of the change is left after merging main.\n' >>"$out"
        aiorg report --artifact-file "$out"
        exit 0
        ;;
    esac
    aiorg claim >/dev/null
    variant=outside
    case "$request" in
      *'merge-probe codeowners'*) variant=codeowners ;;
      *'merge-probe empty'*) variant=empty ;;
      *'merge-probe late'*) variant=late ;;
    esac
    printf '# fixture\nfrom the %s probe\n' "$variant" >"$readme"
    printf 'Change the README\n' >"$HOME/commit-message.md"
    aiorg commit --message-file "$HOME/commit-message.md" >"$out"
    aiorg push >>"$out"
    printf 'Changes the README.\n' >"$HOME/pull-request.md"
    aiorg pr --title "Merge probe $variant" --body-file "$HOME/pull-request.md" >>"$out"
    aiorg report --artifact-file "$out"
    exit 0
    ;;
  *adopt-probe*)
    # A task of before ADR 0008 (its pull request opened outside the server's record, the test
    # opens it): the first run pushes and reports without aiorg pr, so the task completes. After
    # the server adopts the pull request and main moves on, the run resumed on the conflict
    # merges main with aiorg update-branch, resolves the README and pushes.
    out="$HOME/adopt.txt"
    readme="$AIORG_WORKTREE/README.md"
    case "$request" in
      *'Your pull request is blocked: it conflicts'*)
        printf 'resumed by %s on a conflict\n' "$AIORG_AGENT_ID" >"$out"
        aiorg update-branch >>"$out"
        grep -c '^<<<<<<< ' "$readme" | sed 's/^/conflict markers: /' >>"$out"
        printf '# fixture\nresolved\n' >"$readme"
        printf 'Resolve the README\n' >"$HOME/commit-message.md"
        aiorg commit --message-file "$HOME/commit-message.md" >>"$out"
        aiorg push >>"$out"
        aiorg report --artifact-file "$out"
        exit 0
        ;;
    esac
    aiorg claim >/dev/null
    printf '# fixture\nfrom the task\n' >"$readme"
    printf 'Change the README\n' >"$HOME/commit-message.md"
    aiorg commit --message-file "$HOME/commit-message.md" >"$out"
    aiorg push >>"$out"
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
