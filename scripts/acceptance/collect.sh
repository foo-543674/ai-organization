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

# The review contract at the PR's HEAD: a PR that changes the contract is reviewed under the
# contract it brings (verify.sh). Only the blob SHA is read, never the content, and nothing from
# the pull request runs. "-" when the HEAD has no blob at that path (deleted or renamed away; a
# directory there gives an object without an oid). Observed 2026-12-16: "<sha>:<path>" gives the
# same oid as git rev-parse, null for a missing path, and also null (exit 0) when the commit
# itself cannot be resolved; so the HEAD commit is looked up as well and its absence fails the
# collection instead of reading as "no contract". NOTE: unverified for a PR from a fork (this
# repository has none); check by running the query with a fork PR's head SHA.
# shellcheck disable=SC2016 # $owner, $name, $head and $expr are GraphQL variables, not shell expansions
gh api graphql -f owner="${repo%%/*}" -f name="${repo#*/}" -f head="$head_sha" \
  -f expr="$head_sha:docs/review-contract.md" \
  -f query='query($owner: String!, $name: String!, $head: String!, $expr: String!) {
    repository(owner: $owner, name: $name) {
      head: object(expression: $head) { oid }
      contract: object(expression: $expr) { ... on Blob { oid } } } }' \
  >"$out/.head-contract.json" || fail "reading the review contract of the PR head failed"
jq -er --arg head "$head_sha" '.data.repository
  | if . == null then error("no repository")
    elif .head.oid != $head then error("the PR head commit cannot be resolved")
    else (.contract.oid // "-") end' \
  "$out/.head-contract.json" >"$out/head_contract_blob" || fail "reading the review contract of the PR head failed"
rm -f "$out/.head-contract.json"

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
