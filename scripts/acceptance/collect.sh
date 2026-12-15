#!/bin/sh
# Collects the inputs of verify.sh from the GitHub API (docs/remote-acceptance.md).
# Runs in the privileged acceptance workflow, which checks out the DEFAULT branch only and never
# executes code from the pull request. Needs gh (authenticated via GH_TOKEN), jq and git.
#
# usage: collect.sh <owner/repo> <pr-number> <out-dir>
# exit:  0 collected, 2 the GitHub API or the checkout could not be read
set -eu

[ "$#" -eq 3 ] || {
  printf 'usage: collect.sh <owner/repo> <pr-number> <out-dir>\n' >&2
  exit 2
}
repo=$1
pr=$2
out=$3
mkdir -p "$out"

fail() {
  printf 'collect: %s\n' "$*" >&2
  exit 2
}

gh api "repos/$repo/pulls/$pr" \
  --jq '{number: .number, head_sha: .head.sha, base_ref: .base.ref, author: .user.login}' \
  >"$out/.pr.json" || fail "reading the pull request failed"
head_sha=$(jq -r '.head_sha' "$out/.pr.json")
base_ref=$(jq -r '.base_ref' "$out/.pr.json")
# The PR's base.sha is not guaranteed to follow the base branch, so read the branch head itself.
base_sha=$(gh api "repos/$repo/branches/$base_ref" --jq '.commit.sha') || fail "reading the base branch failed"
# The range the review must have covered starts here (docs/review-contract.md: merge_base..head).
# Observed 2026-12-15: compare/<base>...<head> gives the same merge_base_commit as git merge-base.
merge_base_sha=$(gh api "repos/$repo/compare/$base_sha...$head_sha" --jq '.merge_base_commit.sha') ||
  fail "reading the merge base failed"
jq --arg b "$base_sha" --arg m "$merge_base_sha" '. + {base_sha: $b, merge_base_sha: $m}' "$out/.pr.json" >"$out/pr.json"
rm -f "$out/.pr.json"

# Workflow runs for the head SHA, each with its jobs.
gh api --paginate "repos/$repo/actions/runs?head_sha=$head_sha&per_page=100" \
  --jq '.workflow_runs[] | {run_id: .id, workflow_path: .path, event: .event, head_sha: .head_sha, status: .status, conclusion: .conclusion}' \
  >"$out/.runs.jsonl" || fail "listing workflow runs failed"
: >"$out/.runs-with-jobs.jsonl"
while IFS= read -r run; do
  [ -n "$run" ] || continue
  run_id=$(printf '%s' "$run" | jq -r '.run_id')
  jobs=$(gh api --paginate "repos/$repo/actions/runs/$run_id/jobs?per_page=100" \
    --jq '[.jobs[] | {name: .name, status: .status, conclusion: .conclusion}]' | jq -s 'add // []') ||
    fail "listing jobs of run $run_id failed"
  printf '%s' "$run" | jq -c --argjson jobs "$jobs" '. + {jobs: $jobs}' >>"$out/.runs-with-jobs.jsonl"
done <"$out/.runs.jsonl"
jq -s '.' "$out/.runs-with-jobs.jsonl" >"$out/runs.json"
rm -f "$out/.runs.jsonl" "$out/.runs-with-jobs.jsonl"

# The most recent snapshot comment from the PR author or a trusted association. Comments by
# anyone else are ignored so a third party can neither pass nor fail the PR with a snapshot.
author=$(jq -r '.author' "$out/pr.json")
gh api --paginate "repos/$repo/issues/$pr/comments?per_page=100" --jq '.[]' \
  >"$out/.all-comments.jsonl" || fail "listing PR comments failed"
jq -c --arg author "$author" '
  select(.body | contains("<!-- aiorg-review-snapshot v1 -->"))
  | select(.user.login == $author or (.author_association | IN("OWNER", "MEMBER", "COLLABORATOR")))
  | {created_at: .created_at, body: .body}' "$out/.all-comments.jsonl" >"$out/.comments.jsonl" ||
  fail "filtering PR comments failed"
rm -f "$out/.all-comments.jsonl"
if [ -s "$out/.comments.jsonl" ]; then
  jq -s -r 'sort_by(.created_at) | last | .body' "$out/.comments.jsonl" | tr -d '\r' >"$out/snapshot.txt"
fi
rm -f "$out/.comments.jsonl"

# Both the new and the previous path: renaming a protected file away is a change to it.
gh api --paginate "repos/$repo/pulls/$pr/files?per_page=100" \
  --jq '.[] | .filename, (.previous_filename // empty)' \
  >"$out/changed_files.txt" || fail "listing changed files failed"

gh api --paginate "repos/$repo/pulls/$pr/reviews?per_page=100" \
  --jq '.[] | {id: .id, user: .user.login, author_association: .author_association, state: .state,
    commit_id: .commit_id, submitted_at: .submitted_at}' >"$out/.reviews.jsonl" ||
  fail "listing reviews failed"
jq -s '.' "$out/.reviews.jsonl" >"$out/reviews.json"
rm -f "$out/.reviews.jsonl"

# Criteria come from the default-branch checkout, never from the pull request.
[ -f .github/CODEOWNERS ] || fail "the default-branch checkout has no .github/CODEOWNERS"
cp .github/CODEOWNERS "$out/codeowners"
git hash-object docs/review-contract.md >"$out/contract_blob" || fail "hashing the review contract failed"

# Decision requests from the default-branch checkout: a PR cannot answer its own decision
# requests. A request missing there counts as not yet answered (verify.sh).
if [ -f .contexts/decision-requests.md ]; then
  cp .contexts/decision-requests.md "$out/decision-requests.md"
fi
