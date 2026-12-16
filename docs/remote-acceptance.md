# リモート受け入れ契約

PR を受け入れてよいかを、リモート (GitHub) でどの経路で確かめるかの正本。AGENTS.md・レビュー契約 (`docs/review-contract.md`)・検証処理 (`.github/workflows/acceptance.yml`、`scripts/acceptance/verify.sh`) はここを参照する。

保護する基準ファイル: この文書 (下の「人間の承認なしでマージしてよい変更」を含む) の変更はオーナーの承認を経て有効にする。

**リモートはもう一度レビューする場ではない。** 欠陥を探すのは手元のレビューゲートの仕事で、リモートでは LLM を使わない。リモートの役割は、実装エージェントの権限では変えにくい経路で、対象の版が明示された受け入れ条件に適合しているかを確かめ、結果を PR に出すことに限る。

## マージを止められるか (現在の状態)

| 項目       | 内容                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 現在の状態 | **`main` は ruleset で直接の変更を止め、PR のマージに作成者以外の approve を要する。受け入れの判定と CI は必須のチェックではなく、警告を出すだけ** (2026-12-15 に `GET /repos/foo-543674/ai-organization/rulesets/29495828` と `GET /repos/foo-543674/ai-organization/rules/branches/main` で読み戻した。リポジトリ `foo-543674/ai-organization` は public。ruleset は `main protection` (id 29495828) の 1 つで、対象 `~DEFAULT_BRANCH`、enforcement `active`。rules は `deletion`、`non_fast_forward`、`pull_request` (`required_approving_review_count` 1、`require_code_owner_review` true、`dismiss_stale_reviews_on_push` true、`require_last_push_approval` true、`required_review_thread_resolution` false、`require_extra_approval_for_unattributed_changes` true、`allowed_merge_methods` merge・squash・rebase、`required_reviewers` なし)。`bypass_actors` は RepositoryRole 5 (admin) の 1 つで、`bypass_mode` は `pull_request` (PR のマージのときだけ例外。admin でも直接 push は止まる)。オーナーで読むと `current_user_can_bypass` は `pull_requests_only`。`main` に効くルールはこの 3 つだけで、必須のチェック (`required_status_checks`) は無い。`ci` の `gates` と `aiorg/acceptance` が failure でも、それを理由に GitHub はマージを止めない) |
| 目指す構成 | **`main` の直接の変更を止め、PR のマージに作成者以外の approve (基準ファイルはオーナーの approve) を要する。受け入れの判定は警告のまま** (オーナーの決定、2026-12-15。経緯は `.contexts/bootstrap-decisions.md`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| 理由       | AI が PR を出す主体を ai-box (GitHub App。オーナーの資格情報から切り離したコンテナの AI が App のトークンだけで GitHub に触れる) に移す。ルールが無いと App が `main` に直接 push したり自分の PR をマージしたりでき、当面守らないと決めた起動役と閉じ込めの設定 (`.contexts/decision-requests.md` DR-0003) を、ai-box の中の AI が書き換えてホストで効かせられる                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 補う運用   | push の前の確認は主体で分ける (公開リポジトリに出してよい中身かの確認で、マージの承認ではない。AGENTS.md「push と PR の受け入れ」)。ホストの AI の push はオーナーが差分を見てから行い、ai-box の中のエージェントの push はオーナーの確認の代わりに pre-push の業務の語の検査 (`scripts/push/check-business-terms`) を通す。ホストの AI は、承認なしでマージしてよい変更の条件 (下の「人間の承認なしでマージしてよい変更」、`.contexts/decision-requests.md` DR-0002) を満たさない PR をオーナーの承認なしにマージせず、オーナーの資格情報で PR を approve しない (AGENTS.md「人間の承認なしでマージしてよい変更」)。ホストの AI については GitHub が止めないので、この規律だけで守る (下の表)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |

### 主体ごとに止まるもの

| 主体                                                                                                                                                               | GitHub が止めること                                                                                                                                                                                                                                | GitHub が止めないこと・未確認のこと                                                                                                                                                                                                                                                                                                                                                                                                                 | 補う守り                                                                                                                                                                                               |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| ai-box の GitHub App (2026-12-15 に ai-organization にインストールされた。真ん中の 2 列はインストール前に書いた想定で、読み戻していない。右端の列の確認は一部まだ) | `main` への直接 push・force push・削除。App が作った PR は、作成者の approve が数えられないので、他の人の approve が無いとマージできない。CODEOWNERS のパス (基準ファイル) を変える PR は、オーナーの approve が要る (`require_code_owner_review`) | オーナーのアカウントで作った PR (ホストの AI がオーナーの資格情報で作るもの) を App が approve すると、CODEOWNERS の外のパスだけの変更なら、必要な 1 件を満たしうる (下の NOTE)。App が push した後のコミットは、`require_last_push_approval` により App の approve が数えられない                                                                                                                                                                  | 未了: 下の NOTE (App の approve が数えられるか) を確かめて、この表を更新する。ai-box の検証用リポジトリで管理者の操作が 403 になること (App に Administration の権限が無いこと、下の項目) は確かめ済み |
| ホストの AI (オーナーの資格情報で動く Claude Code・Codex 等)                                                                                                       | `main` への直接 push・force push・削除 (admin の例外は PR のマージのときだけ)                                                                                                                                                                      | オーナーの例外 (PR のマージ時) を使って、approve なしで PR をマージできる。オーナーの資格情報で PR を approve でき、その approve はオーナー (code owner) の approve として数えられる。App が作った PR をそれで approve すると、基準ファイルの変更でも必要な approve が満たされ、App に書き込み権限があれば App がマージできる (検証器も OWNER の approve を人間の承認として数える)。オーナーの資格情報は admin なので、ruleset そのものも変えられる | AI の規律 (AGENTS.md「人間の承認なしでマージしてよい変更」: 条件を満たさない PR をオーナーの承認なしにマージしない。オーナーの資格情報で PR を approve しない。基準の改訂を自分で有効にしない)         |
| オーナー                                                                                                                                                           | `main` への直接 push・force push・削除                                                                                                                                                                                                             | 自分が作った PR は自分で approve できないので、PR 画面で例外 (PR のマージ時) を使ってマージする                                                                                                                                                                                                                                                                                                                                                     | ホストの AI の push の前に差分を見る (ai-box の中のエージェントの push は見ず、pre-push の業務の語の検査に任せる。業務の語の一覧を ai-box の側に置く)                                                  |

- NOTE: 未確認。GitHub App の approve が必須の approve に数えられるかは、GitHub の公式文書では確認できなかった。コミュニティの回答 (https://github.com/orgs/community/discussions/181487) は数えられるとしている。確かめ方: App を入れた後、オーナーのアカウントで CODEOWNERS の外のパスだけを変える試しの PR を作り、App で approve して、`gh pr view <番号> --json reviewDecision,mergeStateStatus` で必須の approve が満たされるかを読む
- App に Administration の権限は無い (ai-box の規則。foo-skills の ai-box スキル「破ってはいけない条件」: App に Administration・Checks / Commit statuses の write・Secrets / Variables / Environments を与えず、ruleset の bypass にも App を入れない)。そのため App は ruleset を変えられず、例外も使えない。確かめる手順: ai-box の手順書 (foo-skills の ai-box スキル `resources/setup.md` の手順 7) が、ai-box を用意するときに検証用リポジトリ (`<owner>/ai-box-sandbox`) で、App のトークンで設定を書き換える管理者の操作 (`gh api -X PATCH repos/<owner>/ai-box-sandbox -f description=x`) が `403 Resource not accessible by integration` になることを確かめる。App の権限は App ごとに決まるので、その結果がこのリポジトリにも当てはまる。このリポジトリには書き換える操作を送らない (規則が破られていたら、このリポジトリの設定が実際に書き換わるため)。確かめた結果 (2026-12-15、オーナー側の AI が ai-box の中で): ai-box の App のトークンで、ai-box-sandbox のリポジトリの説明の変更が `403 Resource not accessible by integration` になった。ai-organization では試していない
- `require_extra_approval_for_unattributed_changes` (true) は、Copilot が人に紐づかない PR を開いたときに、設定した数より 1 件多い approve を求める設定 (このリポジトリの設定 1 件なら、書き込み権限を持つ人の approve 2 件)。approve 0 件の設定では効かない。public preview で、新規・既存の ruleset で既定で有効 (GitHub Docs「Available rules for rulesets」の "Additional approval for unattributed Copilot pull requests": https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets 、REST API の pull_request の parameter: https://docs.github.com/en/rest/repos/rules)。このリポジトリでは Copilot の coding agent を使っていないので、今の構成では効かない。オーナーが ruleset を作ったときに既定で入った値

受け入れの判定 (`aiorg/acceptance`) は必須のチェックではないので、GitHub は判定の結果でマージを止めない。この契約の判定は、PR に警告を出して後から気づけるようにするためのもので、機械的な検証が成功しても、人間の承認と受け入れ保証は別に確認されるまで「なし」として扱う。

権限や有効なルール (rulesets、ブランチ保護、必須のチェック、App のインストールと権限) を変えたら、読み戻して上の表の「現在の状態」と「主体ごとに止まるもの」を更新する。

## 何を確かめるか

| 確かめること                                                                                                                              | 根拠                                                                                                                                                                                        |
| ----------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 決定的ゲート (`./dev check push` と同じもの) が対象の HEAD で **実行され成功した**                                                        | skipped・neutral・未実行・実行中を成功扱いにしない。同じ名前のチェックが緑なだけでは信頼しない。実行中なら、説明は直すことではなく終わるのを待つこと (CI の完了で判定は出し直される) を示す |
| 提出されたレビュー台帳のスナップショットが対象の版 (HEAD・merge-base・契約の版) に対応し、`docs/review-contract.md`「完了の判定」を満たす | 無い・壊れている・版が合わない = 不合格。`escalated` は手元では止めないので、ここで初めて受け入れを止める。base への追従は求めない (下の「base への追従を求めない」)                        |
| 対象の変更が依存する未裁定の判断依頼がない                                                                                                | スナップショットの `decisions:` に挙げた判断依頼と `escalated` の指摘の参照先を、`.contexts/decision-requests.md` で照合する                                                                |
| 基準ファイルが変更されていれば、人間が承認している                                                                                        | 作業を通す都合で基準を緩める経路を塞ぐ。現在の構成では「人間の確認が必要、受け入れ保証なし」と表示する                                                                                      |

台帳について保証できるのは「記載された状態が契約の通過条件に適合する」までである。スナップショットは実装側が提出するので、書かれていない指摘が無いことや、解消理由が正しいことまでは保証しない。

## 検証の経路

- PR のコードを実行する CI (`.github/workflows/ci.yml`、`pull_request`) と、証跡を検証して結果を出す処理 (`.github/workflows/acceptance.yml`) を分ける。
- `acceptance.yml` は `workflow_run` (CI の完了と、レビューの提出・取り消し)・`issue_comment` (スナップショットの提出)・`workflow_dispatch` で動く。`workflow_run` と `issue_comment` は既定ブランチの workflow で動き、`workflow_dispatch` は起動するときに選んだ ref の workflow で動く。どの経路でも検証器は既定ブランチを checkout して使い、PR のコードを checkout も実行もしない。PR が検証器を書き換えても、その PR の判定には効かない。`main` 以外の ref で動いた run は判定を書けない (下の「判定の発行元」)。
- CI の結果として信頼するのは、既定ブランチの `.github/workflows/ci.yml` から作られた run の `gates` ジョブだけ。workflow のパス・イベント・対象の HEAD SHA・ジョブの結論 (`success`) を照合する。base は照合しない。`pull_request` の run は HEAD と、そのときの base の先頭を合成した merge で走り、run の HEAD SHA は PR の HEAD になる。base が進んだ後も、HEAD が同じならその run を採る (下の「base への追従を求めない」)。
- 判定の結果はコミットステータス `aiorg/acceptance` (受け入れの判定の App が書く。下の「判定の発行元」) と、その説明 (どの条件に落ちたか、なぜか、何をすれば通るか) で出す。判定処理それ自身が壊れたとき (入力が取れない、スクリプトのエラー) は、受け入れ条件の不合格ではなく「検証経路の故障」として区別して出す。
- 判定の結果は「機械的な検証」と「人間の承認・受け入れ保証」と「人間の判断待ち」を別の項目として出す。
- レビューの提出・取り消し (approve・変更の要求・dismiss) では判定が走り直す。`pull_request_review` の workflow は PR 側の版が動くので、判定そのものはそこで行わない。`.github/workflows/acceptance-on-review.yml` は何も checkout せず権限も持たない (`permissions: {}`) で終わるだけで、その完了を `workflow_run` で受けた既定ブランチの `acceptance.yml` が、レビューを API から読み直して判定する。PR がこの小さな workflow を書き換えても、判定は既定ブランチの処理と API の値で決まるので、偽の判定は出せない。PR にできるのは、判定を余分に走らせることと、この workflow を消す・変える・壊すことで走り直しを止め、前の判定を残すこと (approve の後の変更の要求・dismiss でも、前の success が残りうる) だけ。走り直さないのは、PR がこの workflow を消した・変えたとき、PR 番号が取れなかったとき (下の NOTE)、マージコンフリクトがあるとき (NOTE: 未検証。公式文書は `pull_request` についてはコンフリクトがあると動かないと書くが、`pull_request_review` については書いていない) で、そのときは `workflow_dispatch` か PR へのコメントで出し直す。NOTE: 未検証。`pull_request_review` で動いた run の `workflow_run.pull_requests` に PR が入ることは、GitHub の公式文書に書かれておらず (REST API の workflow run の `pull_requests` は型だけ)、`pull_request` の run で入ることだけを観測している。入らないと `acceptance.yml` は「no pull request number」で失敗し、前の判定が残る。確かめ方: マージの後、PR に approve か変更の要求を出し、`acceptance` の run が `workflow_run` で動いて `aiorg/acceptance` が出し直されることを見る。

## 判定の発行元

`aiorg/acceptance` のステータスは、受け入れの判定だけに使う GitHub App のトークンで書く (オーナーの裁定 2026-12-16、`.contexts/decision-requests.md` DR-0013 の B)。

### 何を塞ぐか

必須のチェックは発行元 (`integration_id`) で固定できる。GitHub Actions (15368) に固定していた間は、どのブランチの run の `GITHUB_TOKEN` も同じ発行元なので、ブランチに `statuses: write` を与えた workflow を置けば、別の PR の HEAD に `aiorg/acceptance` の success を書けうる (NOTE: 未確認。通しで試していない。DR-0013「穴の確かめ方」)。次の 3 つで塞ぐ:

1. 判定は App のインストールのトークンで書く。`acceptance.yml` の `GITHUB_TOKEN` は `statuses: write` を持たない
2. App の鍵は environment `acceptance` の secret に置き、environment の Deployment branches and tags を `main` だけにする。`main` 以外の ref で動いた run には鍵が渡らない (下の「起動の経路ごとに鍵が渡るか」)
3. ruleset の必須のチェック `aiorg/acceptance` の発行元を App に固定する。固定した後は、ブランチの workflow が `GITHUB_TOKEN` で同じ context のステータスを書いても数えられない (公式文書: "If the status is set by any other person or integration, merging won't be allowed." https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches)

これで `aiorg/acceptance` を書けるのは、`main` の workflow のうち environment `acceptance` を使う job だけになる。`main` の workflow を変えるのは `/.github/` の変更 (基準ファイル) で、オーナーの approve が要る。`acceptance.yml` 以外の workflow で environment `acceptance` を使わない。

`gates` の発行元は GitHub Actions のままにする。`gates` の偽物だけでは通らないため: 検証器 (`scripts/acceptance/verify.sh`) は `gates` という名前のチェックやステータスを読まず、workflow のパス `.github/workflows/ci.yml`・event `pull_request`・HEAD の SHA で選んだ Actions の run のジョブの結論を Actions API から読む。`pull_request` の run は PR 側の `ci.yml` で動くが、`ci.yml` を変える PR は基準ファイル (`/.github/`) の変更なので、オーナーの approve が要る。

### App と置き場所

| 項目                 | 値                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| App                  | `foo-543674-acceptance-agent` (App ID 6243094)。2026-12-16 にオーナーの指示でホストの AI が作った                                                                                                                                                                                                                                                                                                                                                                           |
| App の権限           | Commit statuses: read and write。Contents・Pull requests・Actions: read。Metadata: read (必須)。Checks・Issues・Workflows・Administration・Secrets は持たない。Webhook は無効                                                                                                                                                                                                                                                                                               |
| インストールできる先 | foo-543674 のアカウントだけ                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| environment          | `acceptance`。Deployment branches and tags は `main` だけ                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 変数                 | environment の変数 `ACCEPTANCE_APP_ID` = 6243094 (秘密ではない)                                                                                                                                                                                                                                                                                                                                                                                                             |
| 鍵                   | environment の secret `ACCEPTANCE_APP_PRIVATE_KEY`。このリポジトリのファイル・判断依頼・PR・ログに書かない                                                                                                                                                                                                                                                                                                                                                                  |
| トークン             | `actions/create-github-app-token` (コミット SHA で固定) で、このリポジトリだけ (`repositories`) と `statuses: write` だけ (`permission-statuses`) に絞って作る。`owner` は渡さない (`owner` があって `repositories` が空だと、owner の全てのリポジトリのトークンになる。v3.4.0 の `lib/main.js`)。job の終わりに失効させる。鍵のある job で動く action (checkout・upload-artifact を含む) は全てコミット SHA で固定する (`scripts/acceptance/tests/workflow.sh` が確かめる) |

入力の収集 (`scripts/acceptance/collect.sh`) は、これまでどおり `GITHUB_TOKEN` (`contents`・`pull-requests`・`actions` の read) で読む。理由: App のトークンを判定を書くことだけに絞れる (権限の最小)。`GITHUB_TOKEN` はこのリポジトリに限られ、今の判定が観測済みの値を読む (結果が同じ)。App には Issues の read が無く、スナップショットのコメント (issue comments の API) や GraphQL の読み取りが App のトークンで同じ結果になるかは確かめていない。入力は読むだけで、誰のトークンで読んでも判定を偽る経路にはならない (偽れるのは書く側)。

App は受け入れの判定を使う全てのリポジトリで共用し、鍵はリポジトリごとに発行する (オーナーの指示)。ただし鍵は App のもので、どの鍵からでも App がインストールされた全てのリポジトリのトークンを作れる (https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/managing-private-keys-for-github-apps)。鍵を分けて得られるのは 1 本ずつ失効・入れ替えできることで、届く範囲は分かれない。共用を続けるかは DR-0015 (open)。

### 起動の経路ごとに鍵が渡るか

environment の Deployment branches and tags のルールは、run の `GITHUB_REF` に当てられる ("The deployment branch or tag rule is matched against the `GITHUB_REF` of the workflow run." https://docs.github.com/en/actions/reference/workflows-and-actions/deployments-and-environments)。environment の secret は、その environment を使う job にだけ、保護のルールを通った後に渡る (同じ文書の「Environment secrets」と「Deployment protection rules」。Deployment branches and tags は保護のルールの 1 つ)。各イベントの `GITHUB_REF` は https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows による。

| 起動の経路                                                         | `GITHUB_REF` (公式文書)                   | 動く workflow のファイル        | 鍵       |
| ------------------------------------------------------------------ | ----------------------------------------- | ------------------------------- | -------- |
| `workflow_run` (ci・acceptance-on-review の完了)                   | 既定ブランチ (`main`)                     | `main` の `acceptance.yml`      | 渡る     |
| `issue_comment` (スナップショットのコメント)                       | 既定ブランチ (`main`)                     | `main` の `acceptance.yml`      | 渡る     |
| `workflow_dispatch` (ref に `main` を選ぶ)                         | `refs/heads/main`                         | `main` の `acceptance.yml`      | 渡る     |
| `workflow_dispatch` (ref にブランチを選ぶ)                         | 選んだブランチ                            | そのブランチの `acceptance.yml` | 渡らない |
| ブランチに置いた workflow の `pull_request`・`pull_request_review` | `refs/pull/<番号>/merge`                  | PR の側の workflow              | 渡らない |
| ブランチに置いた workflow の `push`                                | push された ref (`refs/heads/<ブランチ>`) | そのブランチの workflow         | 渡らない |

- `workflow_run`・`issue_comment`・`workflow_dispatch` は、workflow のファイルが既定ブランチにあるときだけ動く (同じ公式文書)。`pull_request_target` も既定ブランチの workflow で動くので、ブランチの側からは足せない (足すなら `main` の変更で、オーナーの approve が要る)
- `main` という名のタグは鍵を受け取れない。ルールはブランチとタグで別に設定し ("Name patterns must be configured for branches or tags individually.")、`acceptance` にはブランチの `main` だけを入れている
- NOTE: 未確認。ルールに合わない job が失敗になるか待ちになるかは、公式文書に書かれていない ("All deployment protection rules must pass before a job referencing the environment is sent to a runner." https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax の `jobs.<job_id>.environment`)。どちらでも鍵は渡らない。このリポジトリでは試していない。確かめ方: 鍵を置いた後に、試しのブランチを ref にして `acceptance` を `workflow_dispatch` で起動し、job がランナーに渡らずに止まることと、`aiorg/acceptance` が書かれないことを見る
- environment の設定の読み戻し (2026-12-16、ホストの AI が `GET /repos/foo-543674/ai-organization/environments/acceptance` と `.../environments/acceptance/deployment-branch-policies` で。secret は読んでいない): `can_admins_bypass` は true、保護のルールは `branch_policy` の 1 つ、`deployment_branch_policy` は `custom_branch_policies` true・`protected_branches` false、ブランチの規則は `{name: main, type: branch}` だけ
- `can_admins_bypass` が true なので、admin (オーナーと、オーナーの資格情報で動くホストの AI) は保護のルールを飛ばせうる (同じ公式文書「Allow administrators to bypass configured protection rules」。既定で有効)。NOTE: 未確認。ブランチの規則に合わずに止まった job を admin の例外で通せるか (公式文書は、例外が保護のルールを待つ job に効くことは書くが、ブランチの規則で止まった job が待ちになるかを書いていない)。この environment には待ちを作るルール (required reviewers・wait timer) が無く、例外を残す利点が無いので、移行の手順の 1 で外す (推奨)。外すまでの間、ホストの AI は `main` 以外の ref で `acceptance` を起動しない
- environment を使う job はデプロイの記録を作る。`deployment: false` で記録を作らずに secret だけを使えるが、公式文書は `deployment: false` と Deployment branches and tags の関係を書いていないので使わない

### 鍵が無い・トークンが作れないとき

鍵が置かれていない・App がこのリポジトリにインストールされていない・鍵が失効した・environment のルールに合わない ref で動いた、のどれでも、トークンを作る手順か job そのものが失敗し、`aiorg/acceptance` は書かれない。`GITHUB_TOKEN` で書き直すことはしない (`acceptance.yml` の `DO NOT REMOVE OR WEAKEN`)。見え方:

- `acceptance` の run が失敗になる (失敗した手順は「Create the acceptance App token」。判定そのものは run の Summary と artifact に残る)
- 新しい HEAD の PR には `aiorg/acceptance` が出ず、必須のチェックが「Expected — Waiting for status to be reported」のまま残り、PR はマージできない (自動マージも待ったまま)
- 前の HEAD に出ていた判定はそのまま残る (新しい push で HEAD が変われば、新しい HEAD には何も出ない)
- 直し方: 鍵を置く・App をインストールする。その後、`workflow_dispatch` (ref は `main`、`pr` に番号) か、スナップショットのコメントの出し直しで判定を出し直す

### 移行の手順

ruleset の発行元が 15368 (GitHub Actions) のままの間は、App が書いた `aiorg/acceptance` は発行元が違うので数えられない。そのため、この手順の 2 から 4 の間は、全ての PR の `aiorg/acceptance` が満たされずに止まる。間を短くするため、2 の後すぐに 3・4 を行う。

1. オーナー: App の鍵を作り、environment `acceptance` の secret `ACCEPTANCE_APP_PRIVATE_KEY` に置き、ダウンロードされた鍵のファイル (PEM) を手元の PC から消す (手元の PC ではホストの AI がオーナーの資格情報で動き、残った鍵からも判定を書くトークンを作れる)。App をこのリポジトリにインストールする (順不同)。この 2 つの前に 2 をすると、判定が書けずに全ての PR が止まる。あわせて environment `acceptance` の「Allow administrators to bypass configured protection rules」を外す (推奨。上の「起動の経路ごとに鍵が渡るか」。外さないなら、残す理由を「改訂の記録」に書く)
2. オーナー: `acceptance.yml` を変える PR を approve し、マージする (基準ファイルの変更。その PR 自身の判定は、マージ前の `main` の workflow が `GITHUB_TOKEN` で書く)
3. 新しい App の名前で判定が 1 回出たのを確かめる: マージの後、どれかの PR で `workflow_dispatch` (ref `main`) を走らせ、`gh api repos/foo-543674/ai-organization/commits/<HEAD の SHA>/statuses --jq '.[] | select(.context == "aiorg/acceptance") | .creator.login'` の先頭が `foo-543674-acceptance-agent[bot]` になることを見る (NOTE: 未確認。bot のログイン名の形は App の名前からの推定)
4. オーナー: ruleset `main protection` の必須のチェック `aiorg/acceptance` の発行元を `foo-543674-acceptance-agent` に変える (設定の画面の Rules → Rulesets → `main protection` → Require status checks to pass → `aiorg/acceptance` の発行元)。NOTE: 未確認。ステータスだけを出す App を画面で選べるか。ブランチ保護の公式文書は「最近そのチェックを出した App を選べる」と書き、ruleset の公式文書 (https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets) は、選ぶ App が `statuses:write` を持ちインストールされ「最近チェックランを出した」ことを求めるように書く。画面に出なければ、REST API (https://docs.github.com/en/rest/repos/rules) の `PUT /repos/foo-543674/ai-organization/rulesets/29495828` で、読み戻した ruleset の `required_status_checks` の `aiorg/acceptance` の `integration_id` だけを 6243094 に変えて送る
5. 読み戻す: `GET /repos/foo-543674/ai-organization/rules/branches/main` で、`aiorg/acceptance` の `integration_id` が 6243094、`gates` が 15368 のままであることを見る。3 の PR で必須のチェックが満たされる (`gh pr view <番号> --json mergeStateStatus` が `BLOCKED` でない、他の条件が揃っていれば) ことを見る。この文書の「マージを止められるか (現在の状態)」と「改訂の記録」を更新する (ruleset の変更は受け入れの基準の改訂)

戻し方: App の側が壊れて判定が出せないときは、ruleset の `aiorg/acceptance` の `integration_id` を 15368 に戻し、`acceptance.yml` を `GITHUB_TOKEN` (`statuses: write`) で書く形に戻す PR をマージする。その PR 自身は判定が出ないので、オーナーが admin の例外でマージする。戻すと DR-0013 の穴も戻る。

### 新しいリポジトリで使うとき

DR-0015 の裁定までは、2 つ目のリポジトリに今の App の鍵を置かない。使うときに要るもの:

1. App のインストール先にそのリポジトリを足す (オーナー)
2. そのリポジトリ用の鍵を発行し、そのリポジトリの environment `acceptance` の secret `ACCEPTANCE_APP_PRIVATE_KEY` に置く (オーナー)。置いたらダウンロードされた鍵のファイル (PEM) を手元の PC から消す。鍵ごとに置き場所を記録し、1 本ずつ失効できるようにする
3. environment `acceptance` を作り、Deployment branches and tags を既定ブランチだけにし、「Allow administrators to bypass configured protection rules」を外し、変数 `ACCEPTANCE_APP_ID` に App ID を置く
4. 既定ブランチを ruleset で守る (直接 push・force push・削除を止め、`.github/` の変更にオーナーの approve を要する)。既定ブランチの workflow は鍵を使えるので、ここが崩れると判定を偽れる
5. `.github/workflows/acceptance.yml` と `scripts/acceptance/` (検証器と収集) を置く
6. 判定が App の名前で 1 回出た後に、ruleset の必須のチェック `aiorg/acceptance` の発行元を App に固定する (上の「移行の手順」の 3〜5)

## 証跡の対応付け (スナップショット)

PR のコメントとして提出する。採用するのは、PR の作成者か、リポジトリの OWNER / MEMBER / COLLABORATOR が投稿した最新のスナップショットだけ。`scripts/review/ledger snapshot` が出力を作る。検証時に内容とハッシュを CI の artifact に固定し、判定結果からそれを参照する。台帳をコミットに含めると、レビュー対象の差分そのものが変わってしまうため、コミットには含めない。

```text
<!-- aiorg-review-snapshot v1 -->
repo: <owner>/<name>
head: <HEAD の SHA>
base: <base ブランチの先頭の SHA (記録。照合しない)>
merge_base: <merge-base の SHA>
range: merge_base..head
contract: <docs/review-contract.md の blob ハッシュ>
diff_hash: <push の対象 diff のハッシュ>
decisions: <この変更が依存する判断依頼の ID を空白区切り。無ければ ->
content_hash: <下の rounds と findings の部分の git hash-object>
--- rounds
<rounds.tsv の行>
--- findings
<findings.tsv の各指摘の現在の状態の行>
<!-- /aiorg-review-snapshot -->
```

照合:

- `head` が PR の現在の HEAD と一致する
- `merge_base` が PR の現在の merge-base (base ブランチの先頭と HEAD の merge-base。API の compare で読む) と一致する。PR の base ブランチではない base でレビューしたスナップショット (`ledger snapshot --base <別の ref>`、古い `AIORG_REVIEW_BASE`、積んだ下のブランチ) を不合格にする
- `base` は照合しない (レビューしたときの記録として残す)
- `contract` が、照合先の `docs/review-contract.md` の blob ハッシュと一致する。照合先は、PR が `docs/review-contract.md` を変えているか (変更されたファイルの一覧に、そのパスがリネームの元として入っている場合を含む) で決まる
  - 変えていない: 既定ブランチの `docs/review-contract.md`。PR の HEAD にある契約が既定ブランチより古くても、既定ブランチの今の契約で照合する
  - 変えている: PR の HEAD にある `docs/review-contract.md`。契約を変える PR は、変えた後の契約が求める観点で見るため、その契約でレビューする。既定ブランチの契約と照合すると、`ledger snapshot` は作業ツリーの契約の blob を書くので、契約を変える PR はどれも構造上通れない。契約の変更そのものを受け入れてよいかは、下の「保護する基準ファイル」の人間の承認で別に判定する
  - 変えているが PR の HEAD にファイルが無い (消した、リネームで移した): 新しい契約が無いので、既定ブランチの `docs/review-contract.md` で照合する。`ledger snapshot` は作業ツリーの契約の blob を書くので、このときは既定ブランチの作業ツリーから `--head <PR の HEAD>` を付けて作る
  - PR の HEAD の契約は、判定の処理が API (`object(expression: "<HEAD>:docs/review-contract.md")`) で blob ハッシュだけを読む。PR のコードは checkout も実行もしない
- `content_hash` が内容と一致する
- `rounds` に `diff_hash` の `push` の回 (`completed`) がある
- `findings` が「完了の判定」を満たす。`escalated` は「人間の判断待ち」として列挙し、受け入れは不合格にする

### base への追従を求めない

PR の base (`main`) が進んでも、PR の HEAD が同じなら、前のスナップショットと CI の run をそのまま採る。PR に base を取り込ませること (追従) と、そのための再レビュー・スナップショットの出し直しを、受け入れの条件にしない (オーナーの決定。経緯は `.contexts/bootstrap-decisions.md`)。

- 理由: AI の開発では PR が 2〜3 本並ぶ。追従を求めると、1 本マージされるたびに、差分も HEAD も変わっていない他の PR が全て不合格になり、追従・再レビュー・出し直しが要る。approve の後にもう一度手元で取り込み直すことになり、並列の開発を妨げる
- レビューした中身は変わらない: レビューの対象は merge-base から HEAD までの差分 (`docs/review-contract.md`「台帳の形式と置き場所」)。PR が base を取り込まない限り merge-base は変わらないので、base が進んでも対象 diff のハッシュも `merge_base` の照合も変わらない。PR が base を取り込むと HEAD と merge-base が変わるので、`head` と `merge_base` の照合で新しい HEAD でのレビューを求める
- 引き受けること: PR と、後から base に入った変更の組み合わせの壊れ (それぞれは通るが合わせると壊れる) は、マージの前には拾わない。マージの後の `main` の CI (`ci.yml` は `main` への push でも走る) で拾い、壊れていたら直す PR を出す
- GitHub 側も追従を求めない (ruleset の必須のチェックは `strict_required_status_checks_policy: false`。2026-12-15 に `GET /repos/foo-543674/ai-organization/rules/branches/main` で読み戻した)

## 保護する基準ファイル

`.github/CODEOWNERS` に挙げたパスを基準ファイルとする (一覧の正本は CODEOWNERS)。検証器は既定ブランチの CODEOWNERS を読み、PR がそのパスを変えていれば (リネームの元のパスを含む)「人間の確認が必要、受け入れ保証なし」と表示する。承認として数えるのは、PR の作成者以外で、レビューの `author_association` が OWNER / MEMBER / COLLABORATOR のレビュアー (個人アカウントが持つ今のリポジトリでは、どれも書き込み権限を持つ。組織が持つリポジトリでは MEMBER・COLLABORATOR が書き込み権限を意味しないので、移したら見直す)が、現在の HEAD に対して出した approve だけ。レビュアーごとに最新の状態を変えるレビュー (APPROVED / CHANGES_REQUESTED / DISMISSED。COMMENTED は状態を変えない) だけを見るので、同じレビュアーが後から変更を要求すると前の approve は数えない。承認後の push でも失効する (DR-0004)。

- 基準ファイル: AGENTS.md、`docs/review-contract.md`、この文書、アーキテクチャテストと lint・型検査の設定、git hook、Claude Code の設定と hook、CI の workflow と、そこから呼ばれるスクリプト、開発コマンドの入口と開発イメージ、CODEOWNERS 自身
- `package.json` は基準ファイルにしない。CI と git hook は `package.json` の `scripts` を呼ばず、開発コマンドの入口 (`./dev check`) と、その中の `scripts/checks/` を呼ぶ。依存の一覧の変更に承認を要らなくするため (混在するファイルを作らない)
- ファイル単位で保護するのは、緩和だけを意味的に検出する仕組みをまだ持たないための妥協である。AGENTS.md の現状説明の更新のように人間が引き受けるものが無い変更にも承認が要る。この手間を減らすため、頻繁に変わる現状説明 (判断依頼の一覧、設計文書) は基準ファイルの外 (`.contexts/`、`docs/design/`) に置く

`main` の ruleset は code owner の approve を必須にしている (上の「マージを止められるか」)。CODEOWNERS に挙がっているのはオーナーだけなので、オーナーのアカウントで作った PR (ホストの AI がオーナーの資格情報で作るものを含む) は自己承認できず、どれも admin の例外 (PR のマージ時) でマージすることになる。基準ファイルを変える PR は「人間の承認なしでマージしてよい変更」の条件の外なので、オーナーの承認なしにはマージしない (こうした PR でオーナーの承認を何で示すかは未決)。条件をすべて満たす PR は、ホストの AI が例外を使ってマージしてよい (同節、AGENTS.md「人間の承認なしでマージしてよい変更」)。検証器の「人間の確認が必要」の表示も、作成者以外の approve が無い限り消えない。

## 確かめるケース

`scripts/acceptance/tests/` が、検証器への入力を固定したテストで 1〜10 を確かめる。検証器の判定は必須のチェックではないので、1〜10 の結果で GitHub がマージを止めることはない。11・12 は主体で分かれる。ai-box の App が作った PR は、ruleset が作成者以外の approve を要求し、基準ファイル (条件の改訂を含む) ならオーナーの approve を要求するので、App だけではマージできない。残る穴は 2 つで、どちらもホストの AI がオーナーの資格情報で動くことから来る。1 つ目は、ホストの AI がオーナーのアカウントで作った PR の側にある。その PR を App が approve すると、CODEOWNERS の外のパスだけの変更なら必要な 1 件を満たしうる (App の approve が数えられるかは未確認、「主体ごとに止まるもの」の NOTE)。そのとき App が書き込み権限を持っていれば、オーナーの approve なしに App がマージできる。2 つ目は逆向きで、ホストの AI がオーナーの資格情報で App の作った PR を approve すると、それは作成者以外の approve で、code owner (オーナー) の approve でもあるので、基準ファイルの変更でも必要な approve を満たし、App が書き込み権限を持っていればマージできる。検証器も OWNER の approve を人間の承認として数える。ホストの AI はオーナーの資格情報で例外も approve も使えるので、GitHub は止めず、AI の規律 (AGENTS.md「人間の承認なしでマージしてよい変更」: 条件を満たさない PR をオーナーの承認なしにマージしない。オーナーの資格情報で PR を approve しない) で守る。

| #   | ケース                                                            | 期待                                             |
| --- | ----------------------------------------------------------------- | ------------------------------------------------ |
| 1   | スナップショットが無い・壊れている                                | 不合格                                           |
| 2   | HEAD が進んだ後の古いスナップショット                             | 不合格                                           |
| 3   | 決定的ゲートの skipped・未実行・実行中                            | 不合格 (実行中は、終わるのを待つよう示す)        |
| 4   | `critical` が未処置のスナップショット                             | 不合格                                           |
| 5   | 定義外の workflow が出した同じ名前の成功チェック                  | 不合格 (信頼しない)                              |
| 6   | 人間の承認なしの基準ファイルの変更                                | 「人間の確認が必要、受け入れ保証なし」           |
| 7   | 承認後の push                                                     | 承認を数えない (6 と同じ表示)                    |
| 7a  | 書き込み権限の無いアカウント・作成者自身の approve                | 承認を数えない (6 と同じ表示)                    |
| 7b  | approve の後に同じレビュアーが変更を要求した                      | 承認を数えない (6 と同じ表示)                    |
| 8   | 判定の入力が取れない・判定処理の失敗                              | 「検証経路の故障」                               |
| 9   | HEAD は同じで契約の版だけが進んだ後の古いスナップショット         | 不合格                                           |
| 9f  | 契約を変える PR を、PR の HEAD の契約でレビュー                   | 合格 (基準ファイルの承認は 6 のとおり別に要る)   |
| 9g  | 契約を変える PR を、既定ブランチの契約でレビュー                  | 不合格                                           |
| 9i  | 契約を変えない PR を、PR の HEAD にある (古い) 契約でレビュー     | 不合格 (既定ブランチの契約で照合する)            |
| 9k  | 契約を消す PR を、既定ブランチの契約でレビュー                    | 合格 (基準ファイルの承認は 6 のとおり別に要る)   |
| 9a  | HEAD は同じで base だけが進んだ (PR は base を取り込んでいない)   | 合格 (base への追従を求めない)                   |
| 9b  | PR が base を取り込み (merge-base も変わる)、その HEAD でレビュー | 合格                                             |
| 9c  | PR が base を取り込んだが、スナップショットは取り込む前の HEAD    | 不合格 (2 と同じ)                                |
| 9d  | PR の base ブランチではない base でレビューしたスナップショット   | 不合格                                           |
| 10  | 対象の変更が依存する未裁定の判断依頼が残っている                  | 「人間の判断待ち」として列挙し、受け入れは不合格 |
| 11  | 範囲外の変更を人間の承認なしでマージする                          | AI はマージしない                                |
| 12  | 条件の改訂を人間の承認なしで有効にする                            | AI は有効にしない                                |

## 人間の承認なしでマージしてよい変更

**状態: 有効 (一旦)。下の「承認なしで受け入れる範囲」の条件をすべて満たす変更は、人間の承認なしでマージしてよい。条件を満たさない変更は、オーナーの承認なしにマージしない。** オーナーが条件の案に合意した (2026-12-15、オーナーの答え「一旦はい」、`.contexts/decision-requests.md` DR-0002。前の裁定「当面は合意しない」(2026-12-14) を改めた)。運用してみて見直す前提で、見直しのきっかけは下の「戻し方と見直し」。

### 前提

- ホストの AI はオーナーの資格情報で動き、PR のマージの例外を使えるので、GitHub はホストの AI のマージを止めない。ai-box の App が作る PR は ruleset が作成者以外の approve を要求する (「マージを止められるか」)。ホストの AI について条件を守るのは、AI の規律と、PR に出る判定の表示である。
- push の前の確認は主体で分ける (AGENTS.md「push と PR の受け入れ」)。ホストの AI の push はオーナーが差分を見て、ai-box の中のエージェントの push はオーナーの確認の代わりに業務の語の検査を通す。この確認は、公開リポジトリに出してよい中身かを見るためのもので、マージの承認とは目的が違う。push の前の確認があっても、マージにオーナーの承認が要るかはこの節の条件で決まる。

### 承認なしで受け入れる範囲

次のすべてを満たす変更。

| 条件                                                                                                                         | 検証器が確かめる証拠                                                                                           |
| ---------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| 基準ファイル (CODEOWNERS のパス) を変えていない                                                                              | PR の変更ファイルの一覧と、既定ブランチの CODEOWNERS                                                           |
| 決定的ゲートが対象の HEAD で成功した                                                                                         | `ci.yml` の `gates` ジョブの結論                                                                               |
| レビュー台帳のスナップショットが「完了の判定」を満たし、`escalated` が無い                                                   | スナップショットの照合                                                                                         |
| 依存する未裁定の判断依頼が無い                                                                                               | スナップショットの `decisions:` と `.contexts/decision-requests.md`                                            |
| 依存の追加・更新を含むなら、ロックファイルの変更が `package.json` の変更と対応し、`pnpm audit --audit-level high` が成功した | `ci.yml` の `gates` ジョブ (監査を含む)                                                                        |
| 外部への作用 (デプロイ、送信、公開) を起こさない                                                                             | このリポジトリにはデプロイの経路が無い (CI はテストだけ)。経路を足す変更は基準ファイル (workflow) の変更になる |

例:

- 典型 (承認なし): domain の規則を足してテストを足す。画面の文言を直す。`docs/design/` の設計文書を更新する。依存のパッチ版を上げる
- 危険 (承認あり): `scripts/checks/` からテストを外す。`.dependency-cruiser.cjs` の規則を消す。AGENTS.md の委任範囲を広げる。CI に外部へ送信するステップを足す
- 判断が分かれそう: 新しい外部依存の追加 (ライセンス・保守状況は検査に持たせたいが、まだ検査が無い)。オーナーのコンテキストのリポジトリへの書き込み経路に触れる変更 (アプリの仕様としての「外に出る経路」)

### 人間の承認が要る変更と、人間が引き受けること

| 変更                                           | 人間が引き受けること                                                          |
| ---------------------------------------------- | ----------------------------------------------------------------------------- |
| 基準ファイルの変更                             | 基準の改訂 (何をもって受け入れるかを変えること)                               |
| 外部への作用を起こす経路を足す変更             | 取り消せない外部への作用と、オーナーの名前での発信                            |
| ライセンスが方針と合うか検査できない新しい依存 | ライセンスのリスクの受容 (検査を足すまでの暫定。足すべき検査は判断依頼に記録) |
| 条件に当てはまらない変更・証拠が足りない変更   | 任せる範囲を広げるかどうか                                                    |

### 量の見積もり

個人の長期プロジェクトで、基準ファイルの変更は立ち上げ直後を除き週に数件以下と見込む。1 件で読むのは基準ファイルの差分だけ。オーナーが現在ホストの AI の push の前に全差分を見ている量より少ない。超えるようなら、承認ありの項目を検証に移す。

### 戻し方と見直し

- 承認なしでマージした変更は `git revert` で戻す。データの変更や外部への作用を起こす変更は範囲に入れていない。
- 見逃しが出たら、承認なしのマージを一時的に止め (条件は変えない)、原因を「条件の不足」「検証の不足」「要求の誤解」に分けて対処する。
- 条件の改訂は、狭める場合も含めて AI が自分で有効にしない。改訂案を判断依頼に積む。
- 承認なしでマージした変更は、作業の区切りの報告で一覧にする (変更、適用した条件の版、検証の証跡、残っている事項、戻し方)。
- 条件は「一旦」有効にしたもの (DR-0002)。承認なしでマージした変更に見逃しが出たとき (上の通り、まず承認なしのマージを一時的に止める)、または条件の運用で困ったときに、新しい判断依頼として条件の見直しを求める。
