#!/bin/sh
# Remote acceptance verifier (docs/remote-acceptance.md). A pure function of the inputs in
# <in-dir> (collected by collect.sh); no network. Runs on the CI runner or in the dev image
# (needs git, jq, awk).
#
# usage: verify.sh <in-dir> <out-dir>
# writes: <out-dir>/verdict.md, <out-dir>/state (success|failure|error), <out-dir>/description
# exit:   0 success, 1 failure (acceptance conditions not met), 2 error (verification path broken)
set -eu

[ "$#" -eq 2 ] || {
  printf 'usage: verify.sh <in-dir> <out-dir>\n' >&2
  exit 2
}
in=$1
out=$2
mkdir -p "$out"

TRUSTED_WORKFLOW=".github/workflows/ci.yml"
GATES_JOB="gates"
TAB=$(printf '\t')

mech="$out/.mechanical"
human="$out/.human"
pending="$out/.pending"
: >"$mech"
: >"$human"
: >"$pending"

broken() {
  # The verification path itself failed: not an acceptance failure.
  {
    printf '# 受け入れ判定: 検証経路の故障\n\n'
    printf '判定処理が入力を読めなかったため、受け入れ条件を判定していません。これは変更の不合格ではなく、検証の仕組みの故障です。\n\n'
    printf -- '- 原因: %s\n' "$1"
    printf -- '- 対処: acceptance workflow のログを確認し、入力の収集 (scripts/acceptance/collect.sh) を直してから判定を出し直してください。\n'
  } >"$out/verdict.md"
  printf 'error\n' >"$out/state"
  printf '検証経路の故障 (詳細は判定の要約)\n' >"$out/description"
  exit 2
}

for f in pr.json runs.json changed_files.txt codeowners contract_blob head_contract_blob; do
  [ -f "$in/$f" ] || broken "必要な入力 $f がありません"
done
jq -e 'type == "object" and (.head_sha | type == "string") and (.base_sha | type == "string") and
  (.merge_base_sha | type == "string") and (.author | type == "string")' \
  "$in/pr.json" >/dev/null 2>&1 || broken "pr.json の形が想定と違います"
jq -e 'type == "array"' "$in/runs.json" >/dev/null 2>&1 || broken "runs.json の形が想定と違います"
reviews="$in/reviews.json"
if [ -f "$reviews" ]; then
  jq -e 'type == "array"' "$reviews" >/dev/null 2>&1 || broken "reviews.json の形が想定と違います"
else
  reviews="$out/.reviews.json"
  printf '[]\n' >"$reviews"
fi

head_sha=$(jq -r '.head_sha' "$in/pr.json")
base_sha=$(jq -r '.base_sha' "$in/pr.json")
merge_base_sha=$(jq -r '.merge_base_sha' "$in/pr.json")
author=$(jq -r '.author' "$in/pr.json")
contract_blob=$(tr -d ' \n' <"$in/contract_blob")
head_contract_blob=$(tr -d ' \n' <"$in/head_contract_blob")
printf '%s' "$head_contract_blob" | grep -Eq '^([0-9a-f]{40}|-)$' ||
  broken "head_contract_blob の形が想定と違います"

# The contract the review must have followed. A PR that changes the contract is reviewed under
# the contract it brings, so that the review looks at what the new contract asks for; whether the
# change itself is accepted is the human approval of protected files (step 3), which still
# applies. A PR that deletes or renames the contract away brings none, so the default-branch
# contract stays the one in force. Any other PR is held to the default-branch contract.
if grep -Fqx 'docs/review-contract.md' "$in/changed_files.txt" && [ "$head_contract_blob" != "-" ]; then
  expected_contract=$head_contract_blob
  contract_mismatch="スナップショットのレビュー契約の版が PR の HEAD の docs/review-contract.md と違います。この PR はレビュー契約を変えているので、PR の HEAD の契約でレビューし直してください。"
else
  expected_contract=$contract_blob
  contract_mismatch="スナップショットのレビュー契約の版が既定ブランチの docs/review-contract.md と違います。既定ブランチの今の契約でレビューし直してください。"
fi
decisions_file="$in/decision-requests.md"

note_mech() { printf -- '- %s\n' "$*" >>"$mech"; }
note_human() { printf -- '- %s\n' "$*" >>"$human"; }
note_pending() { printf -- '- %s\n' "$*" >>"$pending"; }

decision_is_settled() {
  # True only when the default branch records the request as answered or withdrawn. A request
  # that is open, or missing from the default branch, is still pending.
  [ -f "$decisions_file" ] || return 1
  awk -v id="$1" '
    /^## / {
      in_section = 0
      rest = substr($0, 4)
      if (index(rest, id) == 1 && substr(rest, length(id) + 1, 1) !~ /[0-9]/) in_section = 1
      next
    }
    in_section && /^- 状態: *(answered|withdrawn) *$/ { found = 1 }
    END { exit found ? 0 : 1 }' "$decisions_file"
}

# --- 1. deterministic gates ran and succeeded on this HEAD -----------------------------------
# DO NOT REMOVE OR WEAKEN: only the trusted workflow's gates job counts; skipped, neutral or a
# same-named check from another workflow is never success.
gates=$(jq -r --arg sha "$head_sha" --arg wf "$TRUSTED_WORKFLOW" --arg job "$GATES_JOB" '
  [ .[] | select(.workflow_path == $wf and .event == "pull_request" and .head_sha == $sha) ]
  | sort_by(.run_id) | last
  | if . == null then "missing"
    else .status as $run_status
         | ([ .jobs[]? | select(.name == $job) ] | last
          | if . == null then
              (if $run_status != "completed" then "running:" + ($run_status // "unknown") else "missing-job" end)
            elif .status != "completed" then "running:" + (.status // "unknown")
            else (.conclusion // "none") end)
    end' "$in/runs.json")
case $gates in
  success) ;;
  running:*)
    # Not yet run to completion is not success (case 3), but the remedy is to wait, not to fix:
    # the workflow_run trigger issues the verdict again when ci completes.
    note_mech "決定的ゲート: $GATES_JOB ジョブがまだ終わっていません (${gates#running:})。成功するまでは不合格として数えます。CI が終わると判定は自動で出し直されるので、終わるのを待ってください。"
    ;;
  missing)
    note_mech "決定的ゲート: 対象の HEAD ($head_sha) で $TRUSTED_WORKFLOW が実行されていません。CI の完了を待つか、CI を再実行してください。"
    ;;
  missing-job)
    note_mech "決定的ゲート: $TRUSTED_WORKFLOW の run に $GATES_JOB ジョブがありません。workflow の定義を確認してください。"
    ;;
  *)
    note_mech "決定的ゲート: $GATES_JOB ジョブの結論が $gates です (success 以外は不合格)。ログを見て直し、push し直してください。"
    ;;
esac

# --- 2. review ledger snapshot --------------------------------------------------------------
# DO NOT REMOVE OR WEAKEN: a missing, broken or stale snapshot is a failure, never a pass.
snap="$in/snapshot.txt"
field() { sed -n "s/^$1: //p" "$snap" | head -n 1; }
snapshot_ok=yes
if [ ! -f "$snap" ]; then
  note_mech "レビュー台帳: スナップショットが提出されていません。scripts/review/ledger snapshot の出力を PR にコメントしてください。"
  snapshot_ok=no
elif ! grep -q '^<!-- aiorg-review-snapshot v1 -->$' "$snap" ||
  ! grep -q '^<!-- /aiorg-review-snapshot -->$' "$snap" ||
  ! grep -q '^--- rounds$' "$snap" || ! grep -q '^--- findings$' "$snap" ||
  [ -z "$(field head)" ] || [ -z "$(field base)" ] || [ -z "$(field merge_base)" ] || [ -z "$(field contract)" ] ||
  [ -z "$(field diff_hash)" ] || [ -z "$(field content_hash)" ]; then
  note_mech "レビュー台帳: スナップショットが壊れています (必要な行がありません)。scripts/review/ledger snapshot の出力をそのまま提出し直してください。"
  snapshot_ok=no
fi

if [ "$snapshot_ok" = yes ]; then
  if [ "$(field head)" != "$head_sha" ]; then
    note_mech "レビュー台帳: スナップショットの head ($(field head)) が PR の HEAD ($head_sha) と違います。現在の HEAD でレビューし直し、スナップショットを出し直してください。"
  fi
  # The snapshot's base is a record only: a base that moved on since the review is not a failure
  # (owner's decision, docs/remote-acceptance.md "base への追従を求めない"). What ties the review
  # to this PR is the merge base: the reviewed diff is merge_base..head, which stays the same
  # while the PR does not take in the base. A review made against another base fails here.
  if [ "$(field merge_base)" != "$merge_base_sha" ]; then
    note_mech "レビュー台帳: スナップショットの merge_base ($(field merge_base)) が PR の merge-base ($merge_base_sha) と違います。PR の base ブランチを base にしてレビューし直し、スナップショットを出し直してください。"
  fi
  if [ "$(field contract)" != "$expected_contract" ]; then
    note_mech "レビュー台帳: $contract_mismatch"
  fi
  body="$out/.snapshot-body"
  sed -n '/^--- rounds$/,/^<!-- \/aiorg-review-snapshot -->$/p' "$snap" | sed '$d' >"$body"
  if [ "$(git hash-object --stdin <"$body")" != "$(field content_hash)" ]; then
    note_mech "レビュー台帳: スナップショットの内容が content_hash と一致しません (編集された可能性)。出し直してください。"
  fi
  rounds_part="$out/.rounds"
  findings_part="$out/.findings"
  sed -n '/^--- rounds$/,/^--- findings$/p' "$body" | sed '1d;$d' >"$rounds_part"
  sed -n '/^--- findings$/,$p' "$body" | sed '1d' >"$findings_part"
  if ! awk -F "$TAB" -v h="$(field diff_hash)" '$2 == "push" && $3 == h && $6 == "completed" { f = 1 } END { exit f ? 0 : 1 }' "$rounds_part"; then
    note_mech "レビュー台帳: push の対象 diff ($(field diff_hash)) をレビューした完了済みの回がありません。"
  fi
  while IFS="$TAB" read -r id _round severity state target _basis disposition _origin escalation _at; do
    [ -n "$id" ] || continue
    [ "$severity" = minor ] && continue
    case $state in
      resolved) ;;
      rejected)
        [ "$disposition" != "-" ] || note_mech "レビュー台帳: $id ($severity) が根拠なしで却下されています。"
        ;;
      deferred)
        if [ "$severity" = critical ]; then
          note_mech "レビュー台帳: $id (critical) が保留になっています。critical は保留にできません。"
        elif [ "$disposition" = "-" ]; then
          note_mech "レビュー台帳: $id (important) が根拠なしで保留されています。"
        fi
        ;;
      escalated)
        note_pending "$id ($severity, $target) はエスカレーション中です (判断依頼 $escalation)。裁定が出て解消が確認されるまで受け入れられません。"
        ;;
      *)
        note_mech "レビュー台帳: $id ($severity) が $state のままです ($target)。直して解消の確認を受けてください。"
        ;;
    esac
  done <"$findings_part"

  for dr in $(field decisions); do
    [ "$dr" = "-" ] && continue
    if ! decision_is_settled "$dr"; then
      note_pending "この変更は未裁定の判断依頼 $dr に依存しています (既定ブランチの .contexts/decision-requests.md で answered / withdrawn になっていません)。"
    fi
  done
fi

# --- 3. protected files: not mixed with other changes, and approved by a human ----------------
# The classification is shared with the push gate (scripts/checks/approval-split.sh). The
# verifier runs from the default-branch checkout, so the sibling script is the default branch's.
sides="$out/.sides"
set +e
sh "$(dirname "$0")/../checks/approval-split.sh" files "$in/codeowners" "$in/changed_files.txt" >"$sides" 2>"$out/.sides-err"
split_status=$?
set -e
case $split_status in
  0 | 1) ;;
  *) broken "基準ファイルの判定 (scripts/checks/approval-split.sh) が失敗しました: $(tr '\n' ' ' <"$out/.sides-err")" ;;
esac
protected=$(sed -n "s/^protected$TAB//p" "$sides")
# DO NOT REMOVE OR WEAKEN: a PR that mixes protected and other paths fails even when the
# protected part is approved (AGENTS.md "人間の承認なしでマージしてよい変更").
if [ "$split_status" -eq 1 ]; then
  others=$(sed -n "s/^unprotected$TAB//p" "$sides" | tr '\n' ' ')
  note_mech "承認の要る変更と承認なしの変更が混ざっています: 基準ファイル ($(printf '%s' "$protected" | tr '\n' ' ')) とそれ以外 (${others% }) を 1 つの PR に含めています。基準ファイルの変更を別のブランチ・PR に分けてください (AGENTS.md「人間の承認なしでマージしてよい変更」)。"
fi

# DO NOT REMOVE OR WEAKEN: changing the acceptance criteria themselves needs a human.
if [ -n "$protected" ]; then
  # DO NOT REMOVE OR WEAKEN: only reviewers associated as OWNER / MEMBER / COLLABORATOR count
  # (on a repository owned by a personal account, as this one is, all three have write access;
  # on an organization-owned repository MEMBER / COLLABORATOR do not imply it, so revisit then), and only each reviewer's latest state-changing review: a later CHANGES_REQUESTED or
  # DISMISSED cancels an earlier APPROVED. COMMENTED and PENDING do not change a reviewer's state
  # (as on GitHub). Reviews without author_association are untrusted.
  approvals=$(jq --arg sha "$head_sha" --arg author "$author" '
    [ .[]
      | select(.state == "APPROVED" or .state == "CHANGES_REQUESTED" or .state == "DISMISSED")
      | select((.author_association // "") | IN("OWNER", "MEMBER", "COLLABORATOR"))
      | select(.user != $author) ]
    | group_by(.user)
    | map(sort_by([(.submitted_at // ""), (.id // 0)]) | last)
    | [ .[] | select(.state == "APPROVED" and .commit_id == $sha) ]
    | length' "$reviews") || broken "reviews.json の形が想定と違います"
  files=$(printf '%s' "$protected" | tr '\n' ' ')
  if [ "$approvals" -eq 0 ]; then
    note_human "人間の確認が必要、受け入れ保証なし: 基準ファイルが変更されています ($files)。PR の作成者以外で、リポジトリとの関係が OWNER / MEMBER / COLLABORATOR のレビュアーが現在の HEAD を approve するまで受け入れられません (承認後の push、同じレビュアーの後の変更要求で承認は失効します)。"
  else
    note_human "基準ファイルの変更 ($files) は、現在の HEAD に対して人間が承認しています。"
  fi
else
  note_human "基準ファイルの変更はありません。"
fi

# --- verdict ----------------------------------------------------------------------------------------
state=success
[ -s "$mech" ] && state=failure
[ -s "$pending" ] && state=failure
grep -q '^- 人間の確認が必要' "$human" && state=failure

{
  if [ "$state" = success ]; then
    printf '# 受け入れ判定: 条件を満たしています\n\n'
  else
    printf '# 受け入れ判定: 条件を満たしていません\n\n'
  fi
  printf '対象: HEAD %s / base %s / merge-base %s\n\n' "$head_sha" "$base_sha" "$merge_base_sha"
  printf '> この判定は main の必須のチェックです。base が main の PR は、これが成功していなければ、GitHub が例外 (管理者の bypass) を使わないマージを止めます (docs/remote-acceptance.md「マージを止められるか」)。\n'
  printf '> 機械的な検証が成功しても、人間の承認と受け入れ保証は別の項目です。\n\n'
  printf '## 機械的な検証\n\n'
  if [ -s "$mech" ]; then cat "$mech"; else printf -- '- すべて成功しました (決定的ゲート、レビュー台帳のスナップショット、基準ファイルとそれ以外の変更が混ざっていないこと)。\n'; fi
  printf '\n## 人間の承認・受け入れ保証\n\n'
  cat "$human"
  printf '\n## 人間の判断待ち\n\n'
  if [ -s "$pending" ]; then cat "$pending"; else printf -- '- ありません。\n'; fi
} >"$out/verdict.md"

printf '%s\n' "$state" >"$out/state"
# Short fixed phrases only: the commit status description is limited to 140 characters.
mech_count=$(grep -c '^- ' "$mech" || true)
pending_count=$(grep -c '^- ' "$pending" || true)
if grep -q '^- 人間の確認が必要' "$human"; then human_needed=要; else human_needed=不要; fi
if [ "$state" = success ]; then
  printf '受け入れ条件を満たしています\n' >"$out/description"
else
  printf '不合格: 機械的な検証 %s 件 / 判断待ち %s 件 / 人間の確認 %s\n' \
    "$mech_count" "$pending_count" "$human_needed" >"$out/description"
fi
rm -f "$mech" "$human" "$pending" "$out/.snapshot-body" "$out/.rounds" "$out/.findings" "$out/.reviews.json" \
  "$out/.sides" "$out/.sides-err"

[ "$state" = success ] && exit 0
exit 1
