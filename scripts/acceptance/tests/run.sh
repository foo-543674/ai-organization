#!/bin/sh
# Tests for scripts/acceptance/verify.sh: cases 1-10 and 13 of docs/remote-acceptance.md
# "確かめるケース" with fixed inputs. Needs git, jq and awk (all in the dev image).
set -eu

here=$(cd "$(dirname "$0")" && pwd -P)
verify="$here/../verify.sh"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
failures=0
n=0

HEAD=1111111111111111111111111111111111111111
NEW_HEAD=2222222222222222222222222222222222222222
BASE=3333333333333333333333333333333333333333
NEW_BASE=4444444444444444444444444444444444444444
LATER_BASE=8888888888888888888888888888888888888888
CONTRACT=5555555555555555555555555555555555555555
PR_CONTRACT=9999999999999999999999999999999999999999
DIFF=6666666666666666666666666666666666666666
TAB=$(printf '\t')

round_line() { printf 'R-0001%spush%s%s%s2026-12-14T00:00:00Z%scodex%scompleted%s-\n' "$TAB" "$TAB" "$DIFF" "$TAB" "$TAB" "$TAB" "$TAB"; }
finding_line() {
  # $1 id, $2 severity, $3 state, $4 disposition, $5 escalation
  printf '%s\tR-0001\t%s\t%s\tsrc/a.ts:1\tbasis\t%s\tinitial\t%s\t2026-12-14T00:00:00Z\n' "$1" "$2" "$3" "$4" "$5"
}

review() {
  # $1 id, $2 user, $3 author_association, $4 state, $5 commit_id: one review object (JSON)
  jq -n --argjson id "$1" --arg u "$2" --arg a "$3" --arg s "$4" --arg c "$5" \
    '{id: $id, user: $u, author_association: $a, state: $s, commit_id: $c,
      submitted_at: ("2026-12-14T00:00:" + (if $id < 10 then "0" else "" end) + ($id | tostring) + "Z")}'
}
reviews() {
  # reviews <review-json>...: writes them as reviews.json
  printf '%s\n' "$@" | jq -s '.' >"$dir/in/reviews.json"
}

# make_case <name>: writes a fully passing input set into $dir; tests then break one thing.
make_case() {
  n=$((n + 1))
  name=$1
  dir="$work/case$n"
  mkdir -p "$dir/in"
  jq -n --arg h "$HEAD" --arg b "$BASE" \
    '{number: 7, head_sha: $h, base_sha: $b, merge_base_sha: $b, base_ref: "main", author: "owner"}' >"$dir/in/pr.json"
  jq -n --arg h "$HEAD" '[{run_id: 10, workflow_path: ".github/workflows/ci.yml", event: "pull_request",
    head_sha: $h, status: "completed", conclusion: "success",
    jobs: [{name: "gates", status: "completed", conclusion: "success"}]}]' >"$dir/in/runs.json"
  printf 'src/domain/task.ts\nweb/app.tsx\n' >"$dir/in/changed_files.txt"
  printf '# protected\n/AGENTS.md @owner\n/docs/review-contract.md @owner\n/scripts/checks/ @owner\n/.github/workflows/ @owner\n*.cjs @owner\n' >"$dir/in/codeowners"
  printf '%s\n' "$CONTRACT" >"$dir/in/contract_blob"
  printf '%s\n' "$CONTRACT" >"$dir/in/head_contract_blob"
  printf '[]\n' >"$dir/in/reviews.json"
  printf '# 判断依頼\n\n## DR-0001: pending\n\n- 状態: open\n\n## DR-0002: done\n\n- 状態: answered\n' >"$dir/in/decision-requests.md"
  snap_head=$HEAD
  snap_base=$BASE
  snap_merge_base=$BASE
  snap_contract=$CONTRACT
  snap_decisions=-
  snap_findings=$(finding_line F-0001 important rejected "spec allows it" -)
}

write_snapshot() {
  body="$dir/body"
  {
    printf -- '--- rounds\n'
    round_line
    printf -- '--- findings\n'
    printf '%s\n' "$snap_findings"
  } >"$body"
  {
    printf '<!-- aiorg-review-snapshot v1 -->\n'
    printf 'repo: owner/ai-organization\nhead: %s\nbase: %s\nmerge_base: %s\n' "$snap_head" "$snap_base" "$snap_merge_base"
    printf 'range: merge_base..head\ncontract: %s\ndiff_hash: %s\ndecisions: %s\n' "$snap_contract" "$DIFF" "$snap_decisions"
    printf 'content_hash: %s\n' "$(git hash-object --stdin <"$body")"
    cat "$body"
    printf '<!-- /aiorg-review-snapshot -->\n'
  } >"$dir/in/snapshot.txt"
}

run_case() {
  # $1 expected exit, $2 expected text in verdict.md (or empty)
  set +e
  sh "$verify" "$dir/in" "$dir/out" >/dev/null 2>"$dir/stderr"
  code=$?
  set -e
  if [ "$code" -ne "$1" ]; then
    printf 'FAIL %s (exit %s, expected %s)\n' "$name" "$code" "$1"
    sed 's/^/    /' "$dir/out/verdict.md" "$dir/stderr" 2>/dev/null || true
    failures=$((failures + 1))
    return 0
  fi
  if [ -n "$2" ] && ! grep -q -- "$2" "$dir/out/verdict.md"; then
    printf 'FAIL %s (verdict lacks: %s)\n' "$name" "$2"
    sed 's/^/    /' "$dir/out/verdict.md"
    failures=$((failures + 1))
    return 0
  fi
  printf 'PASS %s\n' "$name"
}

refute_verdict() {
  # $1 text that must not appear in verdict.md
  if grep -q -- "$1" "$dir/out/verdict.md"; then
    printf 'FAIL %s (verdict must not contain: %s)\n' "$name" "$1"
    sed 's/^/    /' "$dir/out/verdict.md"
    failures=$((failures + 1))
  fi
}

MIXED="承認の要る変更と承認なしの変更が混ざっています"

make_case "all conditions met => success, and states that it is a required check"
write_snapshot
run_case 0 "main の必須のチェックです"

make_case "case 1a: no snapshot => failure"
run_case 1 "スナップショットが提出されていません"

make_case "case 1b: garbled snapshot => failure"
printf '<!-- aiorg-review-snapshot v1 -->\nhead: x\n' >"$dir/in/snapshot.txt"
run_case 1 "スナップショットが壊れています"

make_case "case 1c: edited snapshot (content_hash mismatch) => failure"
write_snapshot
sed 's/spec allows it/edited later/' "$dir/in/snapshot.txt" >"$dir/edited" && mv "$dir/edited" "$dir/in/snapshot.txt"
run_case 1 "content_hash と一致しません"

make_case "case 2: snapshot for an older HEAD => failure"
write_snapshot
jq --arg h "$NEW_HEAD" '.head_sha = $h' "$dir/in/pr.json" >"$dir/pr" && mv "$dir/pr" "$dir/in/pr.json"
jq --arg h "$NEW_HEAD" '.[0].head_sha = $h' "$dir/in/runs.json" >"$dir/runs" && mv "$dir/runs" "$dir/in/runs.json"
run_case 1 "PR の HEAD"

make_case "case 3a: gates job skipped => failure"
write_snapshot
jq '.[0].jobs[0].conclusion = "skipped"' "$dir/in/runs.json" >"$dir/runs" && mv "$dir/runs" "$dir/in/runs.json"
run_case 1 "結論が skipped"

make_case "case 3b: gates never ran on this HEAD => failure"
write_snapshot
printf '[]\n' >"$dir/in/runs.json"
run_case 1 "実行されていません"

make_case "case 3c: gates still running => failure that says to wait, not to re-push"
write_snapshot
jq '.[0].status = "in_progress" | .[0].conclusion = null
  | .[0].jobs[0].status = "in_progress" | .[0].jobs[0].conclusion = null' "$dir/in/runs.json" >"$dir/runs" && mv "$dir/runs" "$dir/in/runs.json"
run_case 1 "gates ジョブがまだ終わっていません (in_progress)"
if grep -q -- "push し直してください" "$dir/out/verdict.md"; then
  printf 'FAIL %s (tells to re-push while CI is still running)\n' "$name"
  failures=$((failures + 1))
fi

make_case "case 3d: gates job queued => failure that says to wait"
write_snapshot
jq '.[0].status = "queued" | .[0].conclusion = null
  | .[0].jobs[0].status = "queued" | .[0].jobs[0].conclusion = null' "$dir/in/runs.json" >"$dir/runs" && mv "$dir/runs" "$dir/in/runs.json"
run_case 1 "gates ジョブがまだ終わっていません (queued)"

make_case "case 3e: ci run not started, no jobs listed yet => failure that says to wait"
write_snapshot
jq '.[0].status = "queued" | .[0].conclusion = null | .[0].jobs = []' "$dir/in/runs.json" >"$dir/runs" && mv "$dir/runs" "$dir/in/runs.json"
run_case 1 "gates ジョブがまだ終わっていません (queued)"

make_case "case 3f: completed ci run without a gates job => failure about the workflow definition"
write_snapshot
jq '.[0].jobs = []' "$dir/in/runs.json" >"$dir/runs" && mv "$dir/runs" "$dir/in/runs.json"
run_case 1 "ジョブがありません"

make_case "case 4: unresolved critical in the snapshot => failure"
snap_findings=$(finding_line F-0001 critical open - -)
write_snapshot
run_case 1 "F-0001 (critical) が open"

make_case "case 5: same-named success from an untrusted workflow => failure"
write_snapshot
jq '.[0].workflow_path = ".github/workflows/other.yml"' "$dir/in/runs.json" >"$dir/runs" && mv "$dir/runs" "$dir/in/runs.json"
run_case 1 "実行されていません"

make_case "case 6: protected file changed without approval => human check needed"
write_snapshot
printf 'scripts/checks/push.sh\n.dependency-cruiser.cjs\n' >"$dir/in/changed_files.txt"
run_case 1 "人間の確認が必要、受け入れ保証なし"

make_case "case 6b: protected file changed with approval on HEAD by a non-author => success"
write_snapshot
printf 'AGENTS.md\n' >"$dir/in/changed_files.txt"
reviews "$(review 1 reviewer COLLABORATOR APPROVED "$HEAD")"
run_case 0 "現在の HEAD に対して人間が承認しています"

make_case "case 6d: approval by an account without write access (NONE) does not count"
write_snapshot
printf 'AGENTS.md\n' >"$dir/in/changed_files.txt"
reviews "$(review 1 stranger NONE APPROVED "$HEAD")"
run_case 1 "人間の確認が必要、受け入れ保証なし"

make_case "case 6e: approval by a CONTRIBUTOR does not count"
write_snapshot
printf 'AGENTS.md\n' >"$dir/in/changed_files.txt"
reviews "$(review 1 contributor CONTRIBUTOR APPROVED "$HEAD")"
run_case 1 "人間の確認が必要、受け入れ保証なし"

make_case "case 6f: a review without author_association is untrusted"
write_snapshot
printf 'AGENTS.md\n' >"$dir/in/changed_files.txt"
jq -n --arg h "$HEAD" '[{id: 1, user: "reviewer", state: "APPROVED", commit_id: $h, submitted_at: "2026-12-14T00:00:01Z"}]' >"$dir/in/reviews.json"
run_case 1 "人間の確認が必要、受け入れ保証なし"

make_case "case 6g: a later CHANGES_REQUESTED by the same reviewer cancels the APPROVED"
write_snapshot
printf 'AGENTS.md\n' >"$dir/in/changed_files.txt"
reviews "$(review 1 reviewer MEMBER APPROVED "$HEAD")" "$(review 2 reviewer MEMBER CHANGES_REQUESTED "$HEAD")"
run_case 1 "人間の確認が必要、受け入れ保証なし"

make_case "case 6h: a later APPROVED by the same reviewer replaces an earlier CHANGES_REQUESTED"
write_snapshot
printf 'AGENTS.md\n' >"$dir/in/changed_files.txt"
reviews "$(review 2 reviewer OWNER APPROVED "$HEAD")" "$(review 1 reviewer OWNER CHANGES_REQUESTED "$HEAD")"
run_case 0 "現在の HEAD に対して人間が承認しています"

make_case "case 6i: a later COMMENTED does not cancel the APPROVED"
write_snapshot
printf 'AGENTS.md\n' >"$dir/in/changed_files.txt"
reviews "$(review 1 reviewer COLLABORATOR APPROVED "$HEAD")" "$(review 2 reviewer COLLABORATOR COMMENTED "$HEAD")"
run_case 0 "現在の HEAD に対して人間が承認しています"

make_case "case 6k: an approval on HEAD that was later dismissed does not count"
write_snapshot
printf 'AGENTS.md\n' >"$dir/in/changed_files.txt"
reviews "$(review 1 reviewer COLLABORATOR DISMISSED "$HEAD")"
run_case 1 "人間の確認が必要、受け入れ保証なし"

make_case "case 6l: a later dismissal by the same reviewer cancels an earlier APPROVED"
write_snapshot
printf 'AGENTS.md\n' >"$dir/in/changed_files.txt"
reviews "$(review 1 reviewer COLLABORATOR APPROVED "$HEAD")" "$(review 2 reviewer COLLABORATOR DISMISSED "$HEAD")"
run_case 1 "人間の確認が必要、受け入れ保証なし"

make_case "case 6j: a later CHANGES_REQUESTED on an older commit still cancels the APPROVED"
write_snapshot
printf 'AGENTS.md\n' >"$dir/in/changed_files.txt"
reviews "$(review 1 reviewer COLLABORATOR APPROVED "$HEAD")" "$(review 2 reviewer COLLABORATOR CHANGES_REQUESTED "$NEW_HEAD")"
run_case 1 "人間の確認が必要、受け入れ保証なし"

make_case "case 6c: renaming a protected file away counts as changing it"
write_snapshot
printf 'eslint.config.mjs\nAGENTS.md\n' >"$dir/in/changed_files.txt"
run_case 1 "人間の確認が必要、受け入れ保証なし"

make_case "case 7: approval given before the last push does not count"
write_snapshot
printf 'AGENTS.md\n' >"$dir/in/changed_files.txt"
reviews "$(review 1 reviewer COLLABORATOR APPROVED "$NEW_HEAD")"
run_case 1 "人間の確認が必要、受け入れ保証なし"

make_case "case 7b: self-approval by the PR author does not count"
write_snapshot
printf 'AGENTS.md\n' >"$dir/in/changed_files.txt"
reviews "$(review 1 owner OWNER APPROVED "$HEAD")"
run_case 1 "人間の確認が必要、受け入れ保証なし"

make_case "case 13a: protected and other paths in one PR => failure even with an approval on HEAD"
write_snapshot
printf 'src/domain/task.ts\nAGENTS.md\n' >"$dir/in/changed_files.txt"
reviews "$(review 1 reviewer COLLABORATOR APPROVED "$HEAD")"
run_case 1 "$MIXED: 基準ファイル (AGENTS.md) とそれ以外 (src/domain/task.ts)"

make_case "case 13b: only protected paths, no approval => human check needed, not mixed"
write_snapshot
printf 'AGENTS.md\nscripts/checks/push.sh\n' >"$dir/in/changed_files.txt"
run_case 1 "人間の確認が必要、受け入れ保証なし"
refute_verdict "$MIXED"

make_case "case 13c: only unprotected paths => success, not mixed"
write_snapshot
printf 'src/domain/task.ts\nweb/app.tsx\npackage.json\n' >"$dir/in/changed_files.txt"
run_case 0 "基準ファイルの変更はありません"
refute_verdict "$MIXED"

make_case "case 13d: renaming a protected file to an unprotected path is mixed"
write_snapshot
printf 'docs/AGENTS.md\nAGENTS.md\n' >"$dir/in/changed_files.txt"
run_case 1 "$MIXED"

make_case "case 13e: the split check itself fails (exit 2) => verification path broken, never 'not mixed'"
write_snapshot
printf 'AGENTS.md\n' >"$dir/in/changed_files.txt"
# The verifier runs the split check next to itself, so run a copy beside a stub that fails.
mkdir -p "$dir/tree/scripts/acceptance" "$dir/tree/scripts/checks"
cp "$verify" "$dir/tree/scripts/acceptance/verify.sh"
printf '#!/bin/sh\necho "stub split check failed" >&2\nexit 2\n' >"$dir/tree/scripts/checks/approval-split.sh"
real_verify=$verify
verify="$dir/tree/scripts/acceptance/verify.sh"
run_case 2 "基準ファイルの判定 (scripts/checks/approval-split.sh) が失敗しました: stub split check failed"
verify=$real_verify

make_case "case 8: inputs unreadable => verification path broken (not a failure)"
rm "$dir/in/runs.json"
run_case 2 "検証経路の故障"

make_case "case 9a: only the base advanced after the snapshot (same HEAD and diff) => success"
write_snapshot
jq --arg b "$NEW_BASE" '.base_sha = $b' "$dir/in/pr.json" >"$dir/pr" && mv "$dir/pr" "$dir/in/pr.json"
run_case 0 "条件を満たしています"

make_case "case 9b: the PR took in the base and was reviewed on its new HEAD => success"
# The merge-base moved too; the base advanced once more after that review.
snap_head=$NEW_HEAD
snap_base=$NEW_BASE
snap_merge_base=$NEW_BASE
write_snapshot
jq --arg h "$NEW_HEAD" --arg b "$LATER_BASE" --arg m "$NEW_BASE" '.head_sha = $h | .base_sha = $b | .merge_base_sha = $m' \
  "$dir/in/pr.json" >"$dir/pr" && mv "$dir/pr" "$dir/in/pr.json"
jq --arg h "$NEW_HEAD" '.[0].head_sha = $h' "$dir/in/runs.json" >"$dir/runs" && mv "$dir/runs" "$dir/in/runs.json"
run_case 0 "条件を満たしています"

make_case "case 9c: the PR took in the base but the snapshot is for the HEAD before that => failure"
write_snapshot
jq --arg h "$NEW_HEAD" --arg b "$NEW_BASE" '.head_sha = $h | .base_sha = $b | .merge_base_sha = $b' \
  "$dir/in/pr.json" >"$dir/pr" && mv "$dir/pr" "$dir/in/pr.json"
jq --arg h "$NEW_HEAD" '.[0].head_sha = $h' "$dir/in/runs.json" >"$dir/runs" && mv "$dir/runs" "$dir/in/runs.json"
run_case 1 "PR の HEAD"

make_case "case 9d: reviewed against another base (merge_base differs from the PR's) => failure"
# e.g. ledger snapshot --base <a stacked branch> while the PR targets main.
snap_base=$NEW_BASE
snap_merge_base=$NEW_BASE
write_snapshot
run_case 1 "PR の merge-base"

make_case "case 9e: only the base advanced, but the snapshot reviewed a different merge base => failure"
snap_merge_base=$LATER_BASE
write_snapshot
jq --arg b "$NEW_BASE" '.base_sha = $b' "$dir/in/pr.json" >"$dir/pr" && mv "$dir/pr" "$dir/in/pr.json"
run_case 1 "PR の merge-base"

make_case "case 1d: snapshot without a merge_base line => broken snapshot, failure"
write_snapshot
grep -v '^merge_base: ' "$dir/in/snapshot.txt" >"$dir/edited" && mv "$dir/edited" "$dir/in/snapshot.txt"
run_case 1 "スナップショットが壊れています"

make_case "case 8b: pr.json without merge_base_sha => verification path broken"
write_snapshot
jq 'del(.merge_base_sha)' "$dir/in/pr.json" >"$dir/pr" && mv "$dir/pr" "$dir/in/pr.json"
run_case 2 "検証経路の故障"

make_case "case 9: review contract changed after the snapshot => failure"
snap_contract=7777777777777777777777777777777777777777
write_snapshot
run_case 1 "レビュー契約の版"

# A PR changing the contract changes only protected paths (case 13: mixing them with other paths
# fails on its own), so 9f-9l list the contract alone.
make_case "case 9f: PR changes the contract, reviewed under the PR's contract (and approved) => success"
printf 'docs/review-contract.md\n' >"$dir/in/changed_files.txt"
printf '%s\n' "$PR_CONTRACT" >"$dir/in/head_contract_blob"
snap_contract=$PR_CONTRACT
write_snapshot
reviews "$(review 1 reviewer OWNER APPROVED "$HEAD")"
run_case 0 "条件を満たしています"

make_case "case 9g: PR changes the contract, reviewed under the default branch's contract => failure"
printf 'docs/review-contract.md\n' >"$dir/in/changed_files.txt"
printf '%s\n' "$PR_CONTRACT" >"$dir/in/head_contract_blob"
write_snapshot
reviews "$(review 1 reviewer OWNER APPROVED "$HEAD")"
run_case 1 "レビュー契約の版が PR の HEAD の docs/review-contract.md と違います"

make_case "case 9h: PR changes the contract without approval => still needs the human check"
printf 'docs/review-contract.md\n' >"$dir/in/changed_files.txt"
printf '%s\n' "$PR_CONTRACT" >"$dir/in/head_contract_blob"
snap_contract=$PR_CONTRACT
write_snapshot
run_case 1 "人間の確認が必要、受け入れ保証なし: 基準ファイルが変更されています (docs/review-contract.md"

make_case "case 9i: PR leaves the contract alone (HEAD has an older one) => held to the default branch's"
# The default branch changed the contract after the PR branched off; the PR did not touch it.
printf '%s\n' "$PR_CONTRACT" >"$dir/in/head_contract_blob"
snap_contract=$PR_CONTRACT
write_snapshot
run_case 1 "レビュー契約の版が既定ブランチの docs/review-contract.md と違います"

make_case "case 9j: PR leaves the contract alone (HEAD has an older one), reviewed under the default branch's => success"
printf '%s\n' "$PR_CONTRACT" >"$dir/in/head_contract_blob"
write_snapshot
run_case 0 "条件を満たしています"

make_case "case 9k: PR deletes the contract => held to the default branch's contract"
printf 'docs/review-contract.md\n' >"$dir/in/changed_files.txt"
printf -- '-\n' >"$dir/in/head_contract_blob"
write_snapshot
reviews "$(review 1 reviewer OWNER APPROVED "$HEAD")"
run_case 0 "条件を満たしています"

make_case "case 9l: PR deletes the contract, snapshot claims another contract => failure"
printf 'docs/review-contract.md\n' >"$dir/in/changed_files.txt"
printf -- '-\n' >"$dir/in/head_contract_blob"
snap_contract=$PR_CONTRACT
write_snapshot
reviews "$(review 1 reviewer OWNER APPROVED "$HEAD")"
run_case 1 "レビュー契約の版が既定ブランチの docs/review-contract.md と違います"

make_case "case 9m: a file whose path only contains the contract's path does not count as changing it"
printf 'old/docs/review-contract.md\n' >>"$dir/in/changed_files.txt"
printf '%s\n' "$PR_CONTRACT" >"$dir/in/head_contract_blob"
snap_contract=$PR_CONTRACT
write_snapshot
run_case 1 "レビュー契約の版が既定ブランチの docs/review-contract.md と違います"

make_case "case 8c: no head_contract_blob input => verification path broken"
write_snapshot
rm "$dir/in/head_contract_blob"
run_case 2 "検証経路の故障"

make_case "case 8d: malformed head_contract_blob => verification path broken"
write_snapshot
printf 'not-a-sha\n' >"$dir/in/head_contract_blob"
run_case 2 "head_contract_blob の形"

make_case "case 10a: depends on an open decision request => pending and failure"
snap_decisions="DR-0001 DR-0002"
write_snapshot
run_case 1 "未裁定の判断依頼 DR-0001"

make_case "case 10b: escalated finding => pending and failure"
snap_findings=$(finding_line F-0003 critical escalated - DR-0001)
write_snapshot
run_case 1 "エスカレーション中です"

make_case "case 10c: decision request missing from the default branch is pending"
snap_decisions=DR-0099
write_snapshot
run_case 1 "未裁定の判断依頼 DR-0099"

make_case "case 10d: answered decision request is not pending"
snap_decisions=DR-0002
write_snapshot
run_case 0 ""

if [ "$failures" -ne 0 ]; then
  printf '\nacceptance verifier tests: %s failure(s)\n' "$failures"
  exit 1
fi
printf '\nacceptance verifier tests: all passed\n'
