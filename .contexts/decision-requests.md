# 判断依頼

オーナーが戻ったときに最初に見る場所 (AGENTS.md「判断を求めるとき」)。影響の大きい順に並べる。答えの出た依頼 (answered・withdrawn) は open の依頼の後ろに置く。各依頼の見出しは `## DR-xxxx: 題名`、状態の行は `- 状態: open | answered | withdrawn` (レビュー台帳のゲートがこの形を読む)。

返事は、依頼ごとに「選んだ案と理由」を書いてもらえれば足りる。理由はコンテキストの更新に使う。

## DR-0009: 箱の外向きの通信を、許した宛先だけに絞るか

- 状態: open
- 問い: Organization の箱 (`docker/box.compose.yaml`) は、いま外向きの通信を絞っていない。箱の中の本物のエージェントは、全員が同じ Claude のトークンを環境変数に持つ (ADR 0003「引き受けること」)。外向きの通信を、許した宛先 (Claude の API、GitHub 等) だけに絞るか。絞るなら、どの宛先を許すか
- 止めた理由: どの宛先を許すかは、エージェントに何をさせるか (調べ物で Web を見る、依存を取ってくる、GitHub を触る) の価値判断で決まり、方針と設計から導けない (AGENTS.md「判断を求めるとき」の 3 つ目)。絞るには箱に `NET_ADMIN`・`NET_RAW` を足す必要があり、ADR 0003 決定 1 の「権限の追加はしない」と衝突する (同 1 つ目)
- 判断してほしい観点: トークンや組織の中身が外へ持ち出される危険 と、エージェントに許す仕事の幅・箱に権限を足すこと のどちらを重く見るか、いつ絞るか
- 選択肢:
  - A. **今は絞らない。エージェントが外から来た中身 (Web のページ、GitHub の issue・PR、他人の書いた文書) を読む段に進む前に、許す宛先を決めて絞る** (推奨)
  - B. 今すぐ絞る。箱に `NET_ADMIN`・`NET_RAW` を足し、起動時に本体 (root) が許した宛先 (Claude の API と、それが要る宛先) 以外への通信を止める。宛先の一覧は設定に置く
  - C. 絞らない (箱の閉じ込めと、Role ごとに道具を絞ること (ADR 0004 決定 8) だけで守る)
- 推奨: A。理由: 今の 1 周で、エージェントが読むのはオーナーの依頼と判断、組織とオーナーのコンテキストだけで、外から来た中身を読まない。プロンプトインジェクションの入口がオーナー自身の書いたものに限られる。加えて、今の設定ではエージェントの Bash は `aiorg` の操作だけで、`curl` や `env` を許していない (ADR 0004 決定 8)。外の中身を読ませる段では、入口が広がり、Bash や Web の道具を足すことになるので、そのとき絞る。B は今の段の危険に対して、権限を足すこと (root の本体がネットワークの設定を変えられる) と、宛先の一覧を保つ手間が先に来る
- 暫定で進めた内容: 絞らない形で実行用イメージと compose を作った (A と C で同じ)。`docs/design/architecture.md`「決まっていないこと」に残した
- 差し替えの費用: B は、初期化のスクリプト (iptables・ipset) をイメージに足し、compose に権限を足し、点検に「許していない宛先に届かない」を足す。半日〜1 日。A・C はなし
- 裁定を待っているもの: 遂行役に外の中身を読ませる段 (まだ計画に無い)。このブランチの受け入れは待たない (A を前提にしても、今の段の危険は上の通り)
- 依頼の前提: 箱の中のエージェントは Role ごとに道具を絞った Claude Code (ADR 0004 決定 8)。設定を変えて Bash を広げると前提が崩れる

## DR-0010: 箱の中の作業用コンテナ (rootless Podman) と画面の確認 (Chromium) のために、箱の守りを緩めるか

- 状態: open
- 問い: 「箱の条件」(`docs/design/architecture.md`) は、エージェントが成果物の動作確認 (テスト・画面の確認) を箱の中で済ませる道具として、作業用のコンテナを作る rootless Podman と、画面なしの Chromium を挙げている。Organization の箱の実行用イメージ (ADR 0004) には、まだどちらも入れていない。箱の中で rootless Podman を動かすには、一般に箱の守りを緩める (seccomp・AppArmor の既定を外す、`/proc` の覆いを外す、`/dev/fuse` を渡す、ユーザー名前空間を作れるようにする等) 必要がある。Chromium のサンドボックスも、箱の中でユーザー名前空間を作れないと `--no-sandbox` が要る。どこまで緩めてよいか
- 止めた理由: 箱を弱めるかの価値判断 (AGENTS.md「確認が必要なこと」の既知のリスクの受容、「判断を求めるとき」の 1 つ目: 動作確認を箱の中で済ませたいことと、箱の閉じ込めを保ちたいことが衝突する)。ADR 0003 の代替案の観測 (crun が新しい `/proc` をマウントできない) は ai-box の中のものと考えられ、Organization の箱で何が要るかは確かめていない
- 判断してほしい観点: エージェントが箱の中で動作確認まで済ませられること と、箱の守りを緩めること (箱の中の root と、エージェントのユーザーが届く範囲が広がる) のどちらを重く見るか
- 選択肢:
  - A. **今は入れない。遂行役に本物の作業 (コードを書いて確かめる) をさせる段で、何を緩めれば動くかを Organization の箱で確かめた結果を添えて、改めて判断を求める** (推奨)
  - B. 今入れる。rootless Podman と Chromium をイメージに入れ、動くのに要る緩め (seccomp・`/proc` 等) を compose に足す
  - C. 箱の中では作業用コンテナを作らず、テストは箱の中のプロセスとして走らせる形に「箱の条件」を改める (Chromium は `--no-sandbox` で入れる)
- 推奨: A。理由: 今の 1 周の段 (依頼 → 判断の要求 → コンテキストの更新 → 聞かずに判断) は、どの Role も Podman も Chromium も使わない。何を緩めれば動くかは端末と箱で違い得て、まだ確かめていないので、今決めると根拠の無い緩めになる。要る段で、確かめた結果 (何を緩めると何が動くか) と一緒に判断するほうが、判断の材料がそろう
- 暫定で進めた内容: 実行用イメージに入れなかった (`docker/box.Dockerfile` の `NOTE: provisional`)。「箱の条件」のこの項はまだ満たしていない、と `docs/design/architecture.md` と ADR 0004 に書いた
- 差し替えの費用: B・C は、イメージにパッケージを足し、compose の守りを変え、CI で動くことを確かめる。1 日程度 (緩めが端末ごとに違えば、それ以上)
- 裁定を待っているもの: 遂行役に本物の作業 (ファイルを作る・テストを走らせる) をさせる段 (まだ計画に無い)。このブランチの受け入れは待たない
- 依頼の前提: 今の段の遂行役の道具は `Read,Grep,Glob` と `aiorg` だけ (ADR 0004 決定 8)

## DR-0015: 受け入れの判定の App を、複数のリポジトリで共用し続けるか

- 状態: answered
- 裁定: **1. 判定の App を共用し続ける。ただし App は、`main` の守りが ai-organization と同じリポジトリにだけインストールする** (2026-12-16、オーナーの答え「1」)。同じ守りとは、`main` への変更に PR を必須にし、workflow など基準ファイル (CODEOWNERS のパス) の変更にオーナーの approve を要すること。選択肢の A (共用を続け、守りの弱いリポジトリに入れない) に当たる。A の本文は鍵を置く条件 (environment・ruleset・workflow) を挙げていたが、裁定はインストールする先の条件として決めた
- 裁定の理由: オーナーは理由を書いていない
- 条件 (オーナーの裁定): App をあるリポジトリにインストールする前に、そのリポジトリの `main` (既定ブランチ) の ruleset が同じ守りかを確かめる。守りが違うリポジトリには入れない
- AI の補い (オーナーは言っていない。裁定ではなく、条件を運用するための AI の案): 確かめ方は、`GET /repos/<owner>/<repo>/rules/branches/<既定ブランチ>` で `pull_request` のルール (`require_code_owner_review` が true) と、直接 push・force push・削除を止めるルールがあることを読み、`.github/CODEOWNERS` が `/.github/` を含む基準ファイルをオーナーに割り当てていることを読む。インストールの後に守りを弱めたリポジトリからは App を外す
- インストールできる主体: App をインストールできるのは foo-543674 のアカウントだけ (DR-0013「作ったもの」)。インストールはオーナーの操作で、上の確かめはその前に行う
- 反映先: この依頼と `.contexts/bootstrap-decisions.md`「リモートの受け入れ」の行。手順の正本 `docs/remote-acceptance.md`「判定の発行元」は基準ファイルなので、このブランチでは変えていない。そこには「共用を続けるかは DR-0015 (open)」と、「新しいリポジトリで使うとき」の「DR-0015 の裁定までは、2 つ目のリポジトリに今の App の鍵を置かない」が残る。手順に条件を足す (インストールの前に守りを確かめる手順を 1 の前に置く、4 の守りを「PR 必須、基準ファイルの変更にオーナーの approve」に揃える) 改訂は、オーナーの承認を経る別の PR で行う。「裁定までは置かない」は裁定が出たので効力を失った。その PR がマージされる前に 2 つ目のリポジトリで使うときは、この依頼の条件を確かめてから、「新しいリポジトリで使うとき」の 1〜6 を行う
- 裁定を待っているもの: なし。2 つ目のリポジトリで使い始めることは、上の条件の確かめと `docs/remote-acceptance.md` の改訂を待つ
- 問い (裁定の前の記録): 受け入れの判定の App `foo-543674-acceptance-agent` (6243094) は、オーナーの指示で全てのリポジトリで共用し、鍵をリポジトリごとに分ける (DR-0013)。しかし鍵は App のもので、どの鍵からでも App がインストールされた全てのリポジトリのトークンを作れる (DR-0013「鍵を分けても届く範囲は分かれない」)。必須のチェック `aiorg/acceptance` の発行元をこの App に固定すると、鍵を置いた全てのリポジトリの `main` の workflow (と、その environment の守り) が、このリポジトリの判定を出せる主体になる。2 つ目のリポジトリで使う前に、共用を続けるか
- 止めた理由: 共用はオーナーの指示で、変えるのはオーナーが決めた形を変えること。どちらを取るかは、App を増やす手間と、リポジトリの間で守りを分けることの価値判断 (AGENTS.md「判断を求めるとき」の 1 つ目)。App の作成はオーナーの資格情報が要る (同 2 つ目)
- 判断してほしい観点: リポジトリを足すたびの手間 (App を 1 つ作るか、鍵を 1 本足すか) と、あるリポジトリの `main` か environment の守りが崩れたときに、他のリポジトリの判定まで偽れるようになること、のどちらを重く見るか
- 選択肢:
  - A. 共用を続ける。鍵を置くリポジトリの条件 (environment を `main` だけに制限、`main` の ruleset で直接 push を止める、`acceptance.yml` 以外の workflow に鍵の environment を使わせない) を、新しいリポジトリで使うときの手順に入れ、守りの弱いリポジトリに鍵を置かない
  - B. **判定の App をリポジトリごとに作る (同じ権限の App を、使うリポジトリだけにインストールする)** (推奨)
  - C. 共用の App を、守りの水準が同じリポジトリの組ごとに分ける (例: 公開と非公開で分ける)
- 推奨: B。理由: App のインストール先を 1 つのリポジトリにすれば、そのリポジトリの鍵が漏れても他のリポジトリには届かず、鍵をリポジトリごとに分けた狙い (個別に失効できる) が、届く範囲でも成り立つ。App を作る手間は 1 リポジトリにつき数分で、workflow は変数 `ACCEPTANCE_APP_ID` が違うだけで同じものを使える。A は手順で守るだけで、どれか 1 つの崩れが全体に及ぶ。C は A と B の中間で、組の中では A と同じ
- 暫定で進めた内容: このリポジトリは今の App のまま進める (いま鍵を置くのはこのリポジトリだけなので、どの案でも今の形と同じ)。`docs/remote-acceptance.md` の「新しいリポジトリで使うとき」に、この依頼の裁定までは 2 つ目のリポジトリに鍵を置かないと書く (ブランチ `feat/acceptance-app-status`)
- 差し替えの費用: B なら、このリポジトリはそのまま (今の App のインストール先をこのリポジトリだけにしておけばよい)。手順の文書の数行。A なら手順に条件を足す数行
- 裁定を待っていたもの: 2 つ目のリポジトリで受け入れの判定を使い始めること (今の App をそのリポジトリにインストールすること、鍵を発行すること)
- 依頼の前提: GitHub App の秘密鍵は App ごとで、どの鍵でも同じ App として認証されること (公式文書、DR-0013 の URL)。いま App の鍵を置く予定のリポジトリがこのリポジトリだけであること (2026-12-16 のオーナーの依頼による)

## DR-0013: 必須のチェック `aiorg/acceptance` を、ブランチの workflow が偽って出せる穴を塞ぐか

- 状態: answered
- 裁定: **B** (2026-12-16、オーナーの答え「B」)
- 裁定の理由: オーナーは理由を添えていない。下の「推奨」の理由 (発行元をこの判定だけの App に固定すれば、どのブランチの run でも同じ発行元になる `GITHUB_TOKEN` では `aiorg/acceptance` を満たせなくなり、穴そのものが閉じる。App に workflow を直す仕事を残せて、オーナーの資格情報なしでマージが回る形も崩れない) を採る
- 作ったもの (2026-12-16、オーナーの指示で、ホストの AI がオーナーの資格情報で作った):
  - GitHub App `foo-543674-acceptance-agent` (App ID 6243094)。権限は Commit statuses の read and write、Contents・Pull requests・Actions の read、Metadata の read (必須)。Workflows・Administration・Secrets・Checks・Issues は与えていない。Webhook は無効。インストールできるのは foo-543674 のアカウントだけ
  - 共用と鍵の分け方 (オーナーの指示): この App は、受け入れの判定を使う全てのリポジトリで共用する (リポジトリごとに App を作らない)。秘密鍵はリポジトリごとに 1 つ発行し、そのリポジトリの environment にだけ置く。1 本の鍵だけを失効・入れ替えできる
  - 鍵を分けても届く範囲は分かれない: 秘密鍵は App のもので (1 つの App に最大 25 本)、どの鍵で署名しても同じ App として認証され、App がインストールされた全てのリポジトリのインストールのトークンを作れる。どのリポジトリのトークンにするかはトークンを求める側が決める (公式文書: https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/managing-private-keys-for-github-apps 、https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-as-a-github-app-installation)。そのため発行元を App 6243094 に固定した後は、このリポジトリの `aiorg/acceptance` を、鍵を置いた他のリポジトリの `main` の workflow からも出せる。このリポジトリの守りは、鍵を持つリポジトリのうち `main` と environment の守りが一番弱いところで決まる。いま鍵を置くのはこのリポジトリだけなので、2 つ目のリポジトリに鍵を置くまでは効かない。共用を続けるかは DR-0015 (2026-12-16 の裁定: 共用を続け、`main` の守りがこのリポジトリと同じリポジトリにだけインストールする)
  - このリポジトリの environment `acceptance`。Deployment branches and tags は `main` だけ。environment の変数 `ACCEPTANCE_APP_ID` = 6243094 (秘密ではない)。秘密鍵は environment の secret `ACCEPTANCE_APP_PRIVATE_KEY` に置く (置かれた。下の「進み」)
  - 案 B の本文との違い: 判定はチェックラン (Checks API) ではなく、これまでどおりコミットのステータス (context `aiorg/acceptance`) で出す。そのため App には Checks ではなく Commit statuses の write を与えた。切り替えの間に 2 つの形を並べて出すこともしない (context が同じなので、発行元が変わるだけ)。スナップショットのコメントなどの入力の収集は、これまでどおり `GITHUB_TOKEN` で読む予定 (理由: App のトークンは判定を書くことだけに絞れる。`GITHUB_TOKEN` は既に読む権限を持ち、このリポジトリに限られ、今の判定と同じ値を読む。App には Issues の read が無く、PR のコメントの読み取りが同じ結果になるかを確かめていない)
- オーナーの作業 (2026-12-16 に全て済んだ。下の「進み」。順に):
  1. App の秘密鍵を作り、environment `acceptance` の secret `ACCEPTANCE_APP_PRIVATE_KEY` に置く。置いたら、ダウンロードされた鍵のファイル (PEM) を手元の PC から消す (手元の PC ではホストの AI がオーナーの資格情報で動き、残った鍵からもこのリポジトリの判定を書くトークンを作れる)。鍵はこのリポジトリのファイル・判断依頼・PR に書かない
  2. App をこのリポジトリ (`foo-543674/ai-organization`) にインストールする (1 と 2 は順不同)
  3. 1・2 の後で、workflow の変更の PR (ブランチ `feat/acceptance-app-status`) を approve する (`.github/` と `docs/remote-acceptance.md` の変更なので基準ファイル)。1・2 の前にマージすると、判定のステータスを書けずに全ての PR が止まる
  4. マージの後、新しい App の名前 (`foo-543674-acceptance-agent`) で `aiorg/acceptance` が PR に 1 回出たのを確かめてから、ruleset の画面で必須のチェック `aiorg/acceptance` の発行元を App 6243094 に固定する (固定の前は 15368 GitHub Actions)。手順と戻し方は `docs/remote-acceptance.md` (ブランチ `feat/acceptance-app-status` で入る)。NOTE: 未確認。ステータスだけを出す App を発行元に選べるか。ブランチ保護の公式文書は「最近そのチェックを出した App を選べる」と書き、ruleset の公式文書は選ぶ App が `statuses:write` を持ち「最近チェックランを出した」ことを求めるように書く。画面に App が出なければ、REST API で `integration_id` に 6243094 を入れる (手順は同じ文書)。この NOTE の問いには、固定できたことで答えが出た (下の「進み」。画面と REST API のどちらで固定したかは記録していない)
- 進み (2026-12-16、ホストの AI が読み戻した。secret は読んでいない): 1〜4 は全て済んだ。PR #19 (`feat/acceptance-app-status`、HEAD `c231e29`) は 2026-12-16T04:20:13Z にマージされ、その後 `c231e29` の `aiorg/acceptance` を `foo-543674-acceptance-agent[bot]` が書いた (2026-12-16T04:20:55Z、`GET /repos/foo-543674/ai-organization/commits/c231e29…/statuses`)。App のトークンが作れたので、鍵が置かれ App がインストールされたと読む。4: 2026-12-16T04:24Z、オーナーが ruleset 29495828 を更新し、必須のチェック `aiorg/acceptance` の発行元 (`integration_id`) を 6243094 (App `foo-543674-acceptance-agent`) に固定した。`GET /repos/foo-543674/ai-organization/rules/branches/main` の読み戻し (オーナーと、ホストの AI が 2026-12-16 に読んだ): `gates` は 15368、`aiorg/acceptance` は 6243094。その他の規則は変わっていない。固定の前の確かめ (手順 4 の前半) は、04:20Z にオーナーが `main` の acceptance を PR #19 に対して手動で起動し、`aiorg/acceptance` を `foo-543674-acceptance-agent[bot]` が書いたことで行った (その state は failure。マージ済みの PR の HEAD への判定で、success の判定はまだ App から出ていない)。発行元を固定したので、公式文書の通りなら穴は塞がった (GitHub Actions の `GITHUB_TOKEN` が出した `aiorg/acceptance` は必須のチェックを満たさない。"If the status is set by any other person or integration, merging won't be allowed." https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches)。NOTE: 未確認。通しでは確かめていない (`docs/remote-acceptance.md`「移行の手順」の 5 の後半はまだ)。確かめ方: 次の PR で、App が書いた `aiorg/acceptance` が success になり、`gh pr view <番号> --json mergeStateStatus` が `BLOCKED` でない (他の条件が揃っていれば) ことを見る。GitHub Actions の発行した同じ context が数えられないことは、上の「穴の確かめ方」の試しを `aiorg/acceptance` の名前で行わない限り確かめられない (試しを AI に許すかは裁定で答えられていない。下の項)。ダウンロードした鍵のファイルを手元の PC から消したかは確かめていない
- AI がすること (ブランチ `feat/acceptance-app-status`):
  - `.github/workflows/acceptance.yml` を書き換える: `verdict` ジョブに environment `acceptance` を付け、App の鍵でこのリポジトリだけに絞ったインストールのトークンを作り、そのトークンで判定をコミットのステータス (context `aiorg/acceptance`) として出す。`GITHUB_TOKEN` の `statuses: write` は外す。トークンを作るアクションは新しい外部依存として `docs/design/architecture.md`「外部技術の隔離」に足す
  - `docs/remote-acceptance.md` に、判定の発行元、穴の塞ぎ方、起動の経路ごとに鍵が渡るか、鍵が無いときの見え方、移行の手順、ruleset の変更と戻し方、新しいリポジトリで使うときに要ることを書く
  - `gates` の発行元は GitHub Actions のままにする。`gates` の偽物だけでは通らないため: `aiorg/acceptance` の検証器 (`scripts/acceptance/verify.sh`) は `gates` という名前のチェックやステータスを読まず、workflow のパス `.github/workflows/ci.yml`・event `pull_request`・HEAD の SHA で選んだ Actions の run のジョブの結論を Actions API から読む。`pull_request` の run は PR 側の `ci.yml` で動くが、`ci.yml` を変える PR は基準ファイル (`/.github/`) の変更なので、オーナーの approve が要る。この理由を `docs/remote-acceptance.md` に書く
- 裁定を待っているもの: なし。`feat/acceptance-app-status` は PR #19 でマージされ、オーナーの作業 4 (発行元の固定) も済んだ。`docs/remote-acceptance.md` の「移行の手順」を済んだ記録にする改訂は、基準ファイルなので別の PR で行う
- 問い (裁定の前の記録): `main` の ruleset は `gates` と `aiorg/acceptance` を必須のチェックにしたが、発行元は `integration_id` 15368 (GitHub Actions) としか固定していない。15368 はどの workflow の run の `GITHUB_TOKEN` でも同じで、`push`・`pull_request` の run は push されたブランチの workflow のファイルで承認の前に動く。ai-box の App は workflow のファイルを push できると推定している (下の「依頼の前提」)。そのため、ブランチに `statuses: write` を与えた workflow を置くと、別の PR の HEAD に `aiorg/acceptance` の success を出し、その PR を判定なしでマージさせうる (未確認。`docs/remote-acceptance.md`「主体ごとに止まるもの」の NOTE。その記述はブランチ `docs/merge-path-2` で入る)。仕組みで塞ぐか。塞ぐならどう塞ぐか
- 止めた理由: 塞ぐには App の権限か ruleset か判定の出し方を変える必要があり、どれもこのリポジトリの外の設定 (オーナーの資格情報が要る) か基準ファイルの改訂で、AI に権限が無い (AGENTS.md「判断を求めるとき」の 2 つ目と 4 つ目)。どれを選ぶかは、App にさせる仕事の幅 (workflow を直せるか)・オーナーの手間・守りの強さの価値判断 (同 1 つ目)
- 判断してほしい観点: App (いずれは組織の中の主体) が CI の workflow を直せること、オーナーの資格情報なしでマージが回ること (`docs/remote-acceptance.md`「マージを止められるか」の「理由」)、必須のチェックを偽れないこと、の 3 つのうちどれを重く見るか
- 選択肢:
  - A. App の権限から Workflows を外す。workflow のファイルを変える仕事は、オーナーのアカウントか別の主体に回す。穴があるかを先に確かめてから外してもよい (下の「穴の確かめ方」)
  - B. **受け入れの判定だけに使う別の GitHub App を作り、その鍵は `main` で走る workflow だけが使えるようにし、必須のチェック `aiorg/acceptance` の発行元をその App に固定する** (推奨)
  - C. approve の必要数を 1 に戻す (全ての PR に、作成者以外で書き込み権限を持つ主体の approve を 1 件要する)。偽ったチェックだけではマージできなくなるが、偽ること自体は止めない
- 推奨: B。理由: 発行元をこの判定だけの App に固定すれば、GitHub Actions の `GITHUB_TOKEN` (どのブランチの run でも同じ発行元) では `aiorg/acceptance` を満たせなくなり、穴そのものが閉じる。App は workflow を直す仕事を続けられ、オーナーの資格情報なしでマージが回る形も崩れない。A は設定 1 つで済むが、App が CI を直せなくなり、仕事を組織に移す方向とぶつかる。また A が効くのは、ブランチで動く既存の workflow (`ci.yml` は `contents: read`・`packages: read`、`acceptance-on-review.yml` は `permissions: {}`) が `statuses: write` を持たない間だけで、`main` の側で足されると崩れる。C は穴を閉じない (偽ったチェックに approve 1 件を足させるだけ)。App が作った PR にはオーナーの approve が要るので、「人間の承認なしでマージしてよい変更」(DR-0002) の経路が実質なくなる。一方、ホストの AI がオーナーのアカウントで作った PR は、App の approve で 1 件を満たせるなら、偽ったチェックと合わせてオーナーなしでマージされうる (NOTE: 未確認。App の approve が数に入るかは `docs/remote-acceptance.md`「主体ごとに止まるもの」の NOTE で未確認)。オーナーは 2026-12-15 に「B かなと思う」と言い、2026-12-16 に B に決めた
- NOTE: 未確認。environment の branch の制限が、ブランチを ref にした `workflow_dispatch` や `pull_request` の run から鍵を読むことを止めること。公式文書は、ルールを run の `GITHUB_REF` に当てると書く (経路ごとの整理は `docs/remote-acceptance.md`、ブランチ `feat/acceptance-app-status` で入る)。このリポジトリでは試していない。確かめ方: 鍵を置いた後に、試しのブランチを ref にして environment を使う job を走らせ、job が拒否されるか secret が空かを見る
- 穴の確かめ方 (どの案でも、塞ぐ要否の証拠になる): ai-box の中の AI が App の資格情報で、このリポジトリに使い捨てのブランチを 2 本 push する。1 本は PR にし、もう 1 本には `push` で動き `statuses: write` を持つ workflow を置いて、PR の HEAD に必須でない名前 (`aiorg/forgery-probe` 等) のステータスを出させる。PR のコミットにそのステータスが GitHub Actions (15368) の発行として付けば穴はある。必須でない名前なのでマージには効かない。後でブランチと PR を閉じる。push は外への作用なので、この依頼の作業では行っていない
- 試しの push (穴の確かめ方) を AI に許すかは、裁定で答えられていない。B で発行元を固定した後は、試しで穴があっても必須のチェックには効かないので、確かめる要否は下がる
- 暫定で進めた内容 (裁定の前): ブランチ `docs/merge-path-2` で `docs/remote-acceptance.md` に、穴があること (未確認) とこの依頼で扱うことだけを書いた。設定は変えていない。`docs/merge-path-2` はこの依頼を参照するので、この依頼のブランチを先にマージする
- 依頼の前提: ruleset の `required_status_checks` の発行元が `integration_id` 15368 であること (2026-12-16 に `GET /repos/foo-543674/ai-organization/rules/branches/main` で読み直した)。App に Workflows の書き込みがあること (推定。PR #10 で `.github/workflows/ci.yml` を変えたコミット `eaac13b` の作成者が App。App の権限そのものは読み戻していない)。ai-box の App に Secrets・Environments の権限が無いこと (ai-box の規則、`docs/remote-acceptance.md`「主体ごとに止まるもの」の下の項目)。B の鍵を ai-box の App が読めないのはこれによる

## DR-0011: 仮の遂行役を判断の後の再開に対応させ、再開と止まった Task を受け入れ基準に足すか

- 状態: answered
- 裁定: **A (両方やる)** (2026-12-15、ホストの AI がオーナーの代わりに導いた。オーナーの依頼の中で、答えと決めた主体をこう記録するよう指示された)
- 裁定の理由: 受け入れ基準は実物の振る舞いに合わせるもので、何を足すかは既に決まったことと原則から一意に決まる。再開 (ADR 0005) と結果なしで終わった Task を止めること (`docs/design/architecture.md`「結果なしで終わった Task」) は、オーナーの指示 (答えても進まない詰まりを先にする、2026-12-15) で実装済みで、受け入れ基準に無いことは、基準が実物に追いついていないだけ。仮の遂行役は「本物と同じ入口で LLM を呼ばずに 1 周を回す」ためのもので、再開で止まるのは本物と違う振る舞いになり、仮の目的に反する。どちらにも価値判断の余地が無い
- 反映先: `docs/acceptance/mvp-loop.feature` (シナリオ「答えた後に、判断を求めた遂行役が同じ Task を続けて完了する」と「遂行役が成果も判断の要求も出さずに終わった Task は止まる」。CODEOWNERS の外)、`docs/plan/mvp-loop-skeleton.md` (段の表に 5・6 を足し、以降を 7・8 に振り直した)、`.contexts/adr/0004-organization-box-image.md` (段の番号)、`.contexts/adr/0005-resume-after-decision.md` (「引き受けること」の仮の遂行役の項)。案 A の本文は再開を既存のシナリオ「判断の理由から Context が更新される」に 1 行足す形だったが、独立したシナリオにした。そのシナリオは Context の更新 (コンテキスト管理役) を確かめるもので、再開は遂行役の別の振る舞いなので、混ぜると片方が壊れたときにどちらのシナリオが落ちたか分からなくなるため。止まった Task のシナリオには、案の「理由が見える」を、実物 (ADR 0005 決定 6、画面) が見せるもの (止まっていること・どう終わったか・出力の末尾・もう一度依頼すればよいこと) で書いた。仮の遂行役の再開対応 (`scripts/agents/fake-executor.sh`、基準ファイル) は別のブランチ `feat/fake-executor-resume` で、オーナーの承認を経てマージする。`tests/integration/agents/executor.sh` の再開の分岐は、仮の遂行役の変更がマージされるまで残す (基準ファイルとそれ以外を 1 つの PR に混ぜないため)
- 済んだこと (2026-12-16): 仮の遂行役の再開対応は PR #13 でマージされた。その後、ブランチ `test/drop-resume-shortcut` で `tests/integration/agents/executor.sh` の再開の分岐を消し、再開の起動も仮の遂行役に渡すようにした。結合テスト (`tests/integration/mvp-loop.test.ts`・`agent-loop.test.ts`) は、答えた後の成果が仮の遂行役の再開の分岐の出す文言 (`fake executor resumed with the owner's judgment: …`) であることを確かめる (ユーザーを切り替えるので CI だけで走る。DR-0008)。仮の遂行役の再開の分岐そのもの (引き受けずに `Judgment 1` を報告する、その欄が無ければ報告せずに exit 1) は、`tests/integration/fake-executor.test.ts` が本体の書く割り当ての文面を仮の遂行役に渡して確かめる (手元の `./dev check push` でも走る)。#13 のレビューで保留にした指摘 (再開の分岐を確かめる自動テストが無い) はこれで解消した
- 問い: (a) 仮の遂行役 (`scripts/agents/fake-executor.sh`。CODEOWNERS の基準ファイル) は判断の後の再開 (ADR 0005) を知らない。再開の起動でも最初に `aiorg claim` を呼んで断られ (再開した遂行役は引き受け直せない)、失敗で終わり、Task は `abandoned` (`failed`) になる。仮の遂行役を再開に対応させるか。(b) 受け入れ基準 (`docs/acceptance/mvp-loop.feature`) に、答えた後に同じ Task が完了すること、遂行役が結果なしで終わった Task が止まって理由が見えることを足すか
- 止めた理由: どちらも基準ファイル・受け入れ条件の改訂で、改訂は委任されていない (AGENTS.md「判断を求めるとき」の 4 つ目)。このブランチ (`feat/resume-after-decision`) は人間の承認なしでマージできる変更だけにする指示なので、入れていない
- 判断してほしい観点: LLM を呼ばずに仮だけで (`./dev serve` と `docs/run-box.md` の 3) 答えた後の 1 周を確かめられることと、基準ファイルを変える PR を別に承認する手間
- 選択肢:
  - A. **両方やる。別のブランチで、仮の遂行役に「`AIORG_ESCALATION_ID` があれば引き受けず、最初の判断を成果として報告する」を足し、feature の「判断の理由から Context が更新される」に「かつ 判断を求めた遂行役が同じ Task を続けて完了する」を、新しいシナリオに「遂行役が成果も判断の要求も出さずに終わった Task は止まり、オーナーに理由が見える」を足す** (推奨)
  - B. feature だけ足す (仮で回すと答えた後の Task は `abandoned` のまま)
  - C. どちらもしない (結合テストは `tests/` の中の仮で確かめ続ける)
- 推奨: A。理由: 仮で 1 周を回すと、答えた後に Task が「止まっています」になり、本物の振る舞いと違って紛らわしい。今回の詰まり (答えても進まない) は、受け入れ基準に再開が無かったので計画からも落ちていた。正本に入れておけば、後の変更で再開が壊れたときに基準で気づける
- 暫定で進めた内容: 結合テストは `tests/integration/agents/executor.sh` (テスト用の仮。基準ファイルでない) で、再開して完了すること・結果なしで終わった Task が止まることを確かめた。基準ファイルは変えていない
- 差し替えの費用: 仮の遂行役に 10 行ほど、`tests/integration/agents/executor.sh` の再開の分岐を消す、feature に数行。1 時間以内
- 裁定を待っているもの: なし (このブランチの受け入れは待たない)
- 依頼の前提: 再開の形 (ADR 0005: 同じ Agent が引き受け直さずに続け、遂行役には `AIORG_ESCALATION_ID` が再開の起動にだけ渡る)

## DR-0012: 基準ファイルの混在の判定で、未マージの PR に積んだブランチを何と比べるか

- 状態: answered
- 裁定: **A** (2026-12-16、オーナー)。base は `origin/main` に固定し、種類の違う変更 (基準ファイルだけの PR とそれ以外だけの PR) を互いの上に積まない
- 裁定の理由: オーナーは書いていない
- 反映先: ブランチ `feat/split-approval-gate-2` (`feat/split-approval-gate` の 34ef916 を今の `main` の上で作り直すもの) に入れる。`.github/workflows/ci.yml` のコメントと `docs/remote-acceptance.md`「保護する基準ファイル」の暫定の記述を決定に書き換え、AGENTS.md「PR の出し方と承認の依頼」の積む規則に、種類の違う PR を互いの上に積まないことを足す。どれも基準ファイルなので、そのブランチはオーナーの承認を経てマージする。それまで `main` の AGENTS.md・ゲートにはこの規則も混在の判定も無い。この記録は `.contexts/` (基準ファイルの外) なので、混在のゲートに従って別のブランチに分けた
- 番号: この依頼はブランチ `docs/dr-0011-stacked-split` (cb7eeaa) で DR-0011 として書いたが、DR-0011 は `main` で別の依頼 (仮の遂行役の再開) に使われたので、次の空き番号の DR-0012 に振り直した
- 問い: pre-push のゲート (`scripts/checks/approval-split.sh`、ブランチ `feat/split-approval-gate-2`) は、基準ファイル (CODEOWNERS のパス) とそれ以外を 1 つのブランチに混ぜると止める。比べる相手は、オーナーの依頼の通り `origin/main` に固定した。そのため、基準ファイルだけの PR (未マージ) の上に、それ以外だけの PR を積むと (逆も)、どちらの PR も混ざっていないのに、上のブランチは `origin/main` との差分では混ざって見え、push が止まる。AGENTS.md「PR の出し方と承認の依頼」は、依存を断てないときに未マージの PR のブランチに積むことを許している。どちらに合わせるか
- 止めた理由: オーナーの依頼の仕様 (`origin/main` との差分で判定する。判定を外す引数・環境変数を作らない) と、AGENTS.md の積む規則がぶつかり、証拠で裁定できない (AGENTS.md「判断を求めるとき」の 1 つ目)。積んだ PR の base を手元で知るには、外から base を渡す (引数・環境変数) か、リモートのブランチから推測する必要があり、前者は依頼が禁じた迂回の道になる。判定の基準ファイルと AGENTS.md の改訂を伴う (同 4 つ目)
- 判断してほしい観点: 判定を外す道を作らないこと と、基準ファイルの変更に依存する作業を、その PR のマージを待たずに積んで出せること のどちらを重く見るか
- 選択肢:
  - A. **今のまま `origin/main` に固定し、基準ファイルの PR とそれ以外の PR をまたいで積むことを AGENTS.md で禁じる。上の PR は、下の PR がマージされてから push する** (推奨、採用)
  - B. 積んだブランチは、手元で一番近いリモートのブランチ (自分の push 先を除く) を base として比べる。外から渡す値は増えないが、推測が外れると止めすぎ・通しすぎがありうる (受け入れの判定は PR ごとの差分で見るので、通しすぎは判定で落ちる)
  - C. CI では PR の base (`github.event.pull_request.base.sha`) と比べ、手元の pre-push だけ `origin/main` のままにする (手元で止まるのは A と同じ。CI だけ緩む)
- 推奨: A。理由: 基準ファイルの PR は量が少なく (`docs/remote-acceptance.md`「量の見積もり」)、またいで積む場面は稀と見込む。判定を外す道も推測も足さずに済む。困ったら B を検討する
- 暫定で進めた内容: `origin/main` に固定した (A の判定の側)。元のブランチでは、レビューの指摘 F-0001 (important) をこの依頼を根拠に保留にした
- 差し替えの費用: どの案も、暫定の記述 (`ci.yml` のコメントと `docs/remote-acceptance.md`) を書き直す。A はそれに加えて AGENTS.md に 1 行足す (`feat/split-approval-gate-2` に入れる)。B は判定のスクリプトとテストに半日程度。C は CI の workflow と `./dev` への値の受け渡しで半日程度。どれも基準ファイルの変更なので、オーナーの承認が要る
- 裁定を待っているもの: なし (裁定は出た)。裁定の反映は `feat/split-approval-gate-2` のマージ (オーナーの承認) を待つ
- 依頼の前提: 混在の判定は `scripts/checks/approval-split.sh` の 1 か所にあり、pre-push のゲートと受け入れの判定から呼ばれる。比べる範囲は `origin/main...HEAD` (merge-base から) なので、`main` が進んでもブランチを追従させる必要はない (オーナーの決定「PR に `main` への追従を求めない」と合う)

## DR-0008: ユーザーを切り替える結合テストを、ai-box の中の `./dev check push` では飛ばし CI だけで必ず走らせてよいか

- 状態: answered
- 裁定: **A** (2026-12-15、オーナー)。ai-box の中の `./dev check push` ではユーザーを切り替える結合テストを表示を出して飛ばし、CI では必ず走らせる形を受け入れる
- 裁定の理由: オーナーは書いていない
- 裁定の前提を確かめたこと (2026-12-15): 依頼の前提 (下) の通り、CI の `./dev check push` (run 49547272329、`23c3ca0` の `pull_request`、`gates` は成功) で、`tests/integration/` の 3 ファイル 12 件 (`verified agent identity` の 8 件を含む) が skip されずに通った (ログの「agent-user integration tests」の段)
- 反映先: `docs/design/architecture.md`「本体の API の認証」、`.contexts/adr/0003-agent-identity-by-os-user.md` (観測の 1 つ目の項)、レビュー台帳の F-0002 (エスカレーションから裁定に沿った処置へ)。実装 (`scripts/checks/agent-users.sh`、`scripts/checks/push.sh`、`./dev`) は暫定で進めた A の形のまま変えていない
- 問い: 本体の API の認証 (ADR 0003、ブランチ `feat/api-identity`) は、本体がコンテナの root として、起動ごとに別の uid (61000 から) へ切り替えてエージェントを起動する。このリポジトリを開発する AI が動く開発環境 (ai-box。オーナーの端末の開発環境で、Organization の箱ではない) の中の rootless Podman は uid を 1 つしか対応させていない (`./dev` のコンテナの `/proc/self/uid_map` が `0 1000 1`) ので、この開発環境の `./dev check push` の中では他の uid へ切り替えられない。そのため、`tests/integration/` の結合テスト (今の 1 周の `mvp-loop.test.ts` と `agent-loop.test.ts` を含む) は、ai-box の中の `./dev check push` (pre-push を含む) では飛ばし (目立つ表示を出す)、CI では飛ばさずに走らせる (`CI` が設定されていて環境が足りなければゲートを失敗させる) ようにした。docker では `./dev check push` と `./dev serve` をコンテナの root で動かすようにした。この形を受け入れてよいか
- 止めた理由: 押す前のゲート (検証器) を、この開発環境では弱める変更になる (これまで手元の `./dev check push` で走っていた 1 周の結合テストが、ai-box の中では走らなくなる)。検証器の緩和は委任されていない (AGENTS.md「判断を求めるとき」)
- 判断してほしい観点: 手元の pre-push で 1 周の結合テストが走らなくなる弱さ と、ai-box の入れ子の Podman に複数の uid を対応させるために ai-box の権限を広げる (下の B の理由) ことのどちらを重く見るか
- 選択肢:
  - A. **CI だけで必ず走らせる形を受け入れる** (推奨)
  - B. 受け入れず、ai-box の入れ子の rootless Podman に複数の uid を対応させ、ai-box の `./dev check push` でも結合テストを走らせる。それまでこのブランチはマージしない
  - C. 結合テストのうち、ユーザーを切り替えない部分 (1 つの uid で動く範囲) だけを手元で走らせる形に分ける (エージェントを 1 つの uid で動かす開発用の形を作ることになり、決定 1 の外の動かし方が増える)
- 推奨: A。理由: CI は docker のコンテナの root で全ての uid を使えるので、結合テスト (決定 1〜7 の確かめを含む) は CI で skip されずに走り、走らない環境では CI が失敗する。手元で飛ばすときは表示が出るので、走らなかったことは見える。B は、入れ子の rootless Podman に複数の uid を対応させるには newuidmap が外側のコンテナ (ai-box) で `CAP_SYS_ADMIN` を要し、ai-box はそれを与えていない。与えると ai-box (AI を閉じ込める開発環境) が弱くなる (オーナーの指摘、2026-12-15)。C は認証の無い動かし方を作ることになり、ADR 0003 の要件 (仕組みで守る) とぶつかる
- 暫定で進めた内容: A の形で実装した (`scripts/checks/agent-users.sh`、`scripts/checks/push.sh` の `# DO NOT REMOVE OR WEAKEN:` の段、`./dev` の root の切り替え)。このブランチの結合テストは、ai-box の中では一度も走っていない。最初に走るのは CI
- 差し替えの費用: B を選ぶなら、ai-box の入れ子の Podman に複数の uid を対応させた後、`scripts/checks/push.sh` の飛ばす分岐を消すだけ (このリポジトリの側は 1 時間以内。ai-box の側の変更と権限の広がりは別)。C は 1 日以上
- 裁定を待っているもの: ブランチ `feat/api-identity` の受け入れ (基準ファイル `scripts/checks/push.sh` と `./dev` を変えているので、オーナーの承認が要る)
- この依頼に含めないこと: Organization の箱 (`docs/design/architecture.md`「実行の形」、ADR 0002) で本体を root で動かすことは ADR 0003「実装で決めたこと」の 1 で決めてあり、箱の実行用イメージでどう root で起こすか (起動の形) は、そのイメージを作るスライス (`docs/plan/mvp-loop-skeleton.md` の仮を本物に替える順序の 2 の前提) で決める (`docs/design/architecture.md`「決まっていないこと」の「箱の実行用イメージ」)。ai-box は変えない。以前の版のこの依頼は、ai-box と Organization の箱を取り違えて「ai-box で本体を root で動かせるようにするか」も問うていた
- 依頼の前提: CI の `./dev check push` (docker、`--user 0:0`) で `verified agent identity` の結合テストが skip されずに通ること。通らなければこの依頼の前提が崩れるので、直してから出し直す

## DR-0007: 箱の中のエージェントがオーナーの操作 (判断の記録) を呼べるリスクを、本体の API の認証ができるまで残してよいか

- 状態: answered
- 裁定: **A** (2026-12-15、オーナー)。骨組みは受け入れ、本物のエージェントを箱で動かす前に本体の API の認証を入れる
- 裁定と同時にオーナーが足した要件 (本体の API の認証に対して):
  - オーナーとエージェントを分けるだけでなく、本体は呼び出しのたびに、どのエージェントの操作かを確かめる
  - エージェントは、他のエージェントにも、オーナーにもなりすませない
  - エージェントがプロンプトインジェクションで操られても成り立つように、エージェントの振る舞いでなく仕組みで守る
  - 本物のエージェントを箱で動かすスライスの前提にする
- 方式: 2026-12-15 にオーナーが決めた。エージェントの起動ごとに別の OS のユーザーを割り当て、本体は Unix ドメインソケットの `SO_PEERCRED` で呼び出し元のユーザーから身元を引き、操作ごとに身元で認可する。オーナーの操作は画面のコンテナだけが持つ鍵を求める別の口にする。決定・退けた案・残る穴 (GitHub 上の操作をエージェントで区別できない等) は `.contexts/adr/0003-agent-identity-by-os-user.md`。実装はこのブランチのマージの後の別のスライス
- 反映先: `docs/design/architecture.md`「本体の API の認証」(決めた方式) と「決まっていないこと」の「本体の API の認証で残ること」(画面のコンテナとオーナーの間・ホストの起動役から本体への認証、GitHub 上での区別)、`.contexts/adr/0003-agent-identity-by-os-user.md`、`docs/plan/mvp-loop-skeleton.md` (仮を本物に替える順序の 1、DoD の受け入れ)
- 問い: MVP の 1 周の骨組み (ブランチ `feat/mvp-loop-skeleton`) で、オーナーが画面から判断と理由を答える口 `POST /api/escalations/<id>/decision` を足した。本体の API には認証がまだ無い (`docs/design/architecture.md`「決まっていないこと」の「本体の API の認証」) ので、箱の中のエージェントもこの口を呼べる。遂行役は自分の出した Escalation の id を知っていて、本体の URL も環境変数にあるので、自分で答えられる。偽の答えはオーナーの Decision として記録され、コンテキスト管理役がその理由をオーナーの層 (オーナーのコンテキストのリポジトリ、push の前で止まる) と組織の層 (承認なしで反映) に書き足す。同じく、コンテキスト管理役でないエージェントも、答えの出たどの Escalation にでも `aiorg context add` (`POST /api/escalations/<id>/context`) で層への書き足しができる。このリスクを残したまま骨組みを受け入れてよいか
- 止めた理由: 既知のリスクを残したまま受け入れることになる (AGENTS.md「確認が必要なこと」の 4 行目)。仕組みで塞ぐには、オーナーの操作とエージェントの操作を分ける認証の設計が要るが、オーナーの画面は箱の外の画面のコンテナから届き (ADR 0002 決定 4)、エージェントは本体と同じ箱の同じユーザーで動くので、箱の中だけで閉じる手軽な塞ぎ方 (起動時のトークンを画面に渡す等) は、エージェントがサーバーのプロセスやファイルから読めて効かない。どこで分けるかは箱の形 (ユーザーの分離、画面のコンテナからの経路) の設計に依る。レビュー (R-0001 F-0001) の指摘
- 判断してほしい観点: 骨組みを先に通して 1 周を見られるようにする価値 と、本物のエージェントを箱で動かしたときに偽の Decision がオーナーの層の書き足しの差分に混ざる危険 (push の前でオーナーが差分を見るので、外へは出ない。組織の層には承認なしで入る) のどちらを重く見るか
- 選択肢:
  - A. **骨組みはこのまま受け入れ、本物のエージェントを箱で動かす前に認証を入れる** (推奨)。本体の API の認証 (未決の表の行) を、箱の実行用イメージを作るスライスの前提にする
  - B. 骨組みの受け入れの前に、オーナーの操作の口だけを別のポートに分け、画面のコンテナからしか届かないようにする (箱の中のネットワークの分け方の設計が先に要る)
  - C. 認証ができるまで、判断の記録とコンテキストの書き足しを仮のエージェントでだけ使う (本物のエージェントを設定しない)
- 推奨: A。理由: いまの骨組みは仮のエージェント (決まったスクリプト) だけで回し、本物のエージェントは箱がまだ無いので動いていない。リスクが現実になるのは本物のエージェントを箱で動かしてからで、それまでに認証を入れれば足りる。オーナーの層への書き足しは push の前で止まり、オーナーが差分を見るので、偽の理由が外へ出る前に止まる。組織の層は「承認なしで反映し、不都合は事後に直す」(`docs/design/domain.md`) の範囲
- 暫定で進めた内容: 判断の記録の口に認証を付けずに作った。`docs/design/architecture.md`「本体の API の認証」の行にこのリスクを書いた
- 差し替えの費用: A・C は今は無い。B は箱の中のネットワークの設計と、listener を 2 つに分ける変更 (1 日程度)
- 裁定を待っているもの: ブランチ `feat/mvp-loop-skeleton` の受け入れ (PR のマージ)。作業ブランチへの commit は進める
- 依頼の前提: 本物のエージェントは、箱の実行用イメージ (未作成) ができるまで動かさない。今の 1 周は仮のエージェントで回す

## DR-0006: ai-box の中で業務の語の検査を必ず走らせるために、ai-box を変えるか

- 状態: answered
- 裁定: **A** (2026-12-15、オーナーの答え「Aでいいよ」)
- 裁定の理由: 推奨の通り。リポジトリが持つ hook を有効にするという汎用の変更で、ai-box に業務やこのリポジトリの知識を入れずに、いちばん起きやすい穴 (clone 直後の push) を閉じられる
- ai-box の側で済んだこと (このリポジトリの外。オーナーの端末で入れた): ai-box の entrypoint が、起動のたびに `git config --global core.hooksPath .githooks` を設定する。箱の中の全ての clone (起動の後に clone したものを含む) で、リポジトリの `.githooks/` が hook になる。リポジトリの local の `core.hooksPath` が入っていればそちらが優先される。最初の実装は、起動のたびに `~/work/<owner>/<repo>` の clone を数えて、`.githooks/` があり `core.hooksPath` が未設定のものに local で設定する形だったが、起動の後の clone に効かないので同じ日に global に変えた。ai-box の App は 2026-12-15 にこのリポジトリへインストールされた
- 箱の中で確かめたこと (2026-12-15、オーナー側の AI が App の資格情報で): `scripts/push/check-business-terms` が業務の語の一覧を読んで語を検出する。起動の後に `/tmp` へ clone した ai-organization で、業務の語を含むブランチ名を `git push --dry-run` すると pre-push の検査が止めた。起動時に clone した ai-organization でも止めた (最初の実装のとき)。App のトークンでの管理者の操作 (ai-box-sandbox のリポジトリの説明の変更) は `403 Resource not accessible by integration` になった (App の権限は App 単位なので ai-organization でも同じ。ai-organization では試していない)
- 反映先: AGENTS.md「レビューゲート」(ai-box の中では起動時に hook が有効になること)、「push と PR の受け入れ」(残る穴から、clone しただけで走らない穴を外した。箱の中のエージェントへの `./dev` を走らせて確かめる規則を、`core.hooksPath` を確かめ、未設定なら `./dev` で設定し、別の値なら push をやめて判断依頼に積む規則に改めた。検査を含む `main` から切る規則は残した。App のインストール)、`.contexts/bootstrap-decisions.md` (git hook の行と PR を作る主体の行)、`docs/remote-acceptance.md`「主体ごとに止まるもの」(App のインストールの状態、403 を確かめたこと。App の approve が数えられるかは未了と書いた)
- 残る穴: hook はチェックアウトしている木から読まれるので、検査が入る前の木のブランチを push すると古い pre-push が走る。リポジトリの local の `core.hooksPath` に別の値が入った clone では、global の設定より local が優先されて効かない。どちらもエージェントへの規則 (AGENTS.md「push と PR の受け入れ」) と `core.hooksPath` を変えない禁止で補う。箱の中で一覧が無いときに止まることは確かめていない (AGENTS.md の NOTE)
- 残る作業 (App のインストールの後): `docs/remote-acceptance.md`「主体ごとに止まるもの」の NOTE (App の approve が必須の approve に数えられるか) を確かめ、表を読み戻して更新する。App のトークンが要り、ホストの AI からはできない。App に Administration の権限が無いこと (管理者の操作が 403 になる) は上の通り確かめ済み
- 問い: ai-box の中のエージェントの push は、オーナーの確認の代わりに pre-push の業務の語の検査 (`scripts/push/check-business-terms`) を通して出る (2026-12-15 のオーナーの決定。試行)。ただし pre-push は `core.hooksPath` が `.githooks` のときだけ走り、それを設定するのは `./dev` の初回の実行 (と Claude Code の review-gate hook) だけ。ai-box の entrypoint が clone しただけのリポジトリで、`./dev` を走らせずに push すると検査は走らない。また hook はチェックアウトしている木から読まれるので、検査が入る前の木のブランチを push すると古い pre-push が走る。ai-box を変えてこの穴を閉じるか
- 止めた理由: 閉じるには ai-box (foo-skills の ai-box スキル。このリポジトリの外) を変える必要があり、今回の依頼で「ai-box を変えない」と決められている (AGENTS.md「判断を求めるとき」の 2 つ目の条件「必要な権限がない」に当たる)。このリポジトリの中では、エージェントへの規則で補うことしかできない
- 判断してほしい観点: ai-box を変える手間と、ai-box の中でエージェントが規則を守らずに push したときに業務の語が漏れる危険の比較
- 選択肢:
  - A. **ai-box の entrypoint で、clone したリポジトリに `.githooks/` があれば `git config core.hooksPath .githooks` を設定する** (推奨)。clone しただけの状態でも pre-push が走る。古い木のブランチの穴は残る (エージェントへの規則で補う)
  - B. A に加えて、ai-box の git の資格情報ヘルパー (`git-credential-app`) が push のときに業務の語の一覧を読めることを確かめる等、箱の側で検査を強制する。古い木の穴も閉じられるが、ai-box にこのリポジトリの検査の知識が入る
  - C. 変えない。AGENTS.md の規則 (push の前に `./dev` を走らせて `core.hooksPath` を確かめる、検査を含む `main` から切る) だけで補う
- 推奨: A。理由: 汎用の変更 (リポジトリが持つ hook を有効にする) で、ai-box に業務やこのリポジトリの知識を入れずに、いちばん起きやすい穴 (clone 直後の push) を閉じられる。B は ai-box とこのリポジトリを結び付ける
- 暫定で進めた内容: C の規則を AGENTS.md「push と PR の受け入れ」に書いた。ai-box の App はまだこのリポジトリにインストールしていないので、今は箱の中からの push は起きない
- 差し替えの費用: A は ai-box の entrypoint に数行。このリポジトリの側は、AGENTS.md の規則の 1 行を直すだけ
- 裁定を待っているもの: ai-box の App をこのリポジトリにインストールすること (インストールの前に裁定がほしい。裁定と同じ 2026-12-15 にインストールされた)
- 依頼の前提: ai-box は foo-skills 3.1.0 の実装 (entrypoint が `AI_BOX_REPO` を clone する。`./seed` を `/seed` に ro でマウントする。`secrets/.env` を env_file で渡す)。業務の語の一覧はオーナーが ai-box の `seed/` に置き、`secrets/.env` に `AIORG_BUSINESS_TERMS_FILE` を書く

## DR-0004: リモートの判定で、基準ファイルの変更の「人間の承認」として誰の approve を数えるか

- 状態: answered
- 裁定: **A** (2026-12-14、オーナーの答え「直してからpush」。推奨の A で直してから push してよい)
- 裁定の理由: 推奨の通り。外部のアカウントによる承認の偽装を塞ぐ
- 反映先: `scripts/acceptance/collect.sh` (レビューの `author_association`・`submitted_at`・`id` を集める)、`scripts/acceptance/verify.sh` (OWNER / MEMBER / COLLABORATOR だけ、レビュアーごとに最新の状態を変えるレビューだけを数える)、`scripts/acceptance/tests/run.sh` (case 6d〜6j)、`docs/remote-acceptance.md`「保護する基準ファイル」「確かめるケース」7a・7b
- 問い: `scripts/acceptance/verify.sh` は、PR の作成者以外が現在の HEAD に出した `APPROVED` のレビューを、誰のものでも承認として数える (`docs/remote-acceptance.md`「保護する基準ファイル」の書かれた通り)。リポジトリは public なので、無関係のアカウントが approve するだけで「基準ファイルの変更は人間が承認しています」と表示され、判定が通る。また同じレビュアーが後から同じ版に `CHANGES_REQUESTED` を出しても、前の `APPROVED` が数えられたまま残る。数える範囲をどう絞るか
- 止めた理由: 検証器 (`scripts/acceptance/`) と受け入れ規則 (`docs/remote-acceptance.md`) の改訂で、AI に委任されていない (AGENTS.md「判断を求めるとき」の 4 つ目の条件)。現状は書かれた規則の通りに実装されており、規則自体を変える必要がある
- 判断してほしい観点: 承認として数える範囲を、リポジトリの権限で絞るか、CODEOWNERS で絞るか
- 選択肢:
  - A. **作者の関係 (`author_association`) が OWNER / MEMBER / COLLABORATOR のレビューだけを数え、レビュアーごとに現在の HEAD への最新のレビューだけを見る** (推奨)
  - B. A に加えて、CODEOWNERS に挙がったアカウントのレビューだけを数える
  - C. 今のまま (誰の approve でも数える)
- 推奨: A。理由: 外部のアカウントによる承認の偽装を塞げる。B は CODEOWNERS がオーナー 1 人で、PR の作成者もオーナー自身 (AI がオーナーの資格情報で作る) なので、数えられる承認がいつも 0 になり、A と比べて得るものがない。A でも「作成者以外」の条件は残るので、協力者がいない今は実質いつも「人間の確認が必要」と表示されるが、push 前の全差分の確認 (DR-0002) で補われる
- 暫定で進めた内容: 何も変えていない。最初の commit には現状の検証器が入る。判定は「PR に警告を出すだけ」の構成で、マージを止めないので、偽装の影響は誤った「承認済み」の表示に限られる
- 差し替えの費用: 小さい。`collect.sh` でレビューの `author_association` を集め、`verify.sh` の jq の条件を変え、`scripts/acceptance/tests/` にケース (外部のアカウントの approve は数えない、後の CHANGES_REQUESTED は前の APPROVED を打ち消す) を足し、`docs/remote-acceptance.md` の 75 行目を直す。半日以内
- 裁定を待っているもの: 最初の commit を含むブランチの push と、リモートの受け入れの判定を使い始めること
- 依頼の前提: リポジトリは public。協力者は今はいない。PR はオーナーの資格情報で作られる

## DR-0005: Claude Code の review-gate hook を、同じコマンドの 2 つ目以降の commit / push も調べるように強めるか

- 状態: answered
- 裁定: **A. 直す** (2026-12-14、オーナーの答え「直してからpush」。推奨の A で直してから push してよい)
- 裁定の理由: 推奨の通り。最初の対象だけを見るのは、迂回を止めるという hook の目的に対する穴
- 反映先: `.claude/hooks/review-gate.sh` (JSON の文字列を復号し、引用符を守って区切ったすべてのコマンドを調べる。`sh -c`・`eval`・`env` 等の包みの中も調べる。no-verify・`commit -n`・`core.hooksPath` の上書き (`-c`・`git config`・`GIT_CONFIG_*`)・`-c alias.*` は何番目でも止め、commit と push のそれぞれで台帳を確かめる。ラッパー (env・nohup・sudo・timeout 等) は包んだコマンドを同じように調べる。hook が読めないもの (コマンド置換、コマンド名や commit / push の引数の `$` 展開、xargs から git に渡すもの、stdin やファイルからスクリプトを読むシェル・`source`・`.`、python・awk・`find -exec` 等の別のインタプリタ) は、呼び出しが git と commit / push に触れていれば止める。heredoc の本文はコマンドとして扱わないが、stdin を読むシェルがあれば本文も調べる。`trap` の引数も調べる)、`scripts/review/tests/hook.sh` (JSON を入力にした 98 件。`scripts/review/tests/run.sh` から呼ぶので `./dev check push` で走る。前の版の hook では 51 件落ちる)
- 残る穴 (hook の外の層で守る): git の設定に既にある alias は解かない。ファイルのスクリプトの中は読まない。展開した後で初めて「git commit」になる文字列 (`x=g; echo "${x}it commit -n" | sh` 等) は見分けない。hook は事故の防止で、意図的な回避を全部は止められない。git の pre-commit / pre-push hook と、許可設定の deny が別の層として残る
- 許可設定の deny の効き方 (観測済み、2026-12-14): 無害な複合コマンド `git status --short && git clean -n` (`git clean -n` は何も消さない) を実行すると、許可設定の拒否 (「Permission to use Bash with command ... has been denied」) で止まった。deny の規則は複合コマンドの 2 つ目にも当たる。no-verify の規則は hook が先に止めるため、deny 単独の効き方は観測できていない (`git status --short && git commit --dry-run -n` は hook のメッセージで止まった)
- 問い: `.claude/hooks/review-gate.sh` は、コマンドを `&&` `;` `|` で区切った中で、最初に見つかった `git commit` / `git push` だけを調べて止める。2 つ目以降に `--no-verify` や `-n` が付いていても見ない。また、引用符を考えずに分けるので、引数の文中に「commit」と no-verify の文字列があると誤って止める (レビュー中に `scripts/review/ledger finding --basis "..."` が止められた)。この hook のテストも無く、`./dev check push` に入っていない。直してよいか
- 止めた理由: Claude Code の hook と push のゲート (`scripts/checks/push.sh`) は基準ファイル (`docs/remote-acceptance.md`「保護する基準ファイル」) で、強める改訂であっても AI に委任されていない (AGENTS.md「判断を求めるとき」の 4 つ目の条件)
- 判断してほしい観点: 改訂の中身 (下の推奨) を認めるか。どれも緩める変更ではない
- 選択肢:
  - A. **直す** (推奨): 区切ったすべてのコマンドを調べる。no-verify / `-n` の付いた commit は何番目でも止める。対象ごとに台帳を確かめる。引用符の中の文字列をコマンドとして扱わない。JSON を入力にした hook のテストを `scripts/review/tests/` に足し、`./dev check push` で走らせる
  - B. 今のまま
- 推奨: A。理由: 最初の対象だけを見るのは、迂回を止めるという hook の目的に対する穴。git の pre-commit hook は別に動くので、ローカルの commit で台帳の確認が抜けることはないが、Claude Code の側の守りが「最初の 1 つだけ」なのは意図と食い違う。なお Claude Code の許可設定 (`.claude/settings.json` の deny) にも no-verify の規則があるが、複合コマンドの 2 つ目以降に効くかは未検証 (NOTE: 確かめ方: 無害な複合コマンドで deny が当たるかを試す)
- 暫定で進めた内容: 何も変えていない。最初の commit には現状の hook が入る
- 差し替えの費用: 小さい。hook の書き換えとテストの追加で半日以内
- 裁定を待っているもの: 最初の commit を含むブランチの push
- 依頼の前提: git の pre-commit / pre-push hook (`.githooks/`) は `core.hooksPath` が `.githooks` のときに動く (`./dev` の初回の実行で設定される)

## DR-0003: ホストで動く起動役と、閉じ込めの設定を、AI が書き換えて有効にできないようにどう守るか

- 状態: answered
- 裁定: **当面は D (守らない。作業ツリーから直接起動する)。A〜C の選択は保留** (2026-12-14、オーナーの答え「一旦保留で最初は守らないにしといてもらえる？」)
- 裁定の理由: 立ち上げの時期は、必要な権限・設定が後から分かって、起動役と閉じ込めの設定の書き換えが頻発する。そのたびに導入の手間を払うのは見合わない (オーナーの答え「最初っていつも『やっぱこれが必要でした』とか『これをするにはこの設定がいります』とかで結局書き換え頻発するから」)。当面は、ホストで開発を手伝う AI が起動役・閉じ込めの設定を書き換えると、オーナーの確認なしにホストの権限で効く。このリスクはオーナーが受け入れた
- 反映先: `.contexts/adr/0002-box-per-organization-and-choreography.md` 決定 8・「引き受けること」、`docs/design/architecture.md`「実行の形」(役割の表と「決まっていないこと」の表)
- 求め直すきっかけ: 起動役と閉じ込めの設定の書き換えが落ち着いたとき (安定して動き始めたとき)。そのとき A〜C から改めて選んでもらう。下の選択肢の表と推奨はそのときの出発点として残す
- 問い: ホストでオーナーの権限で動く起動役 (ブラウザ係を起動する常駐のプログラム) のコードと、箱を閉じ込める設定 (compose・Dockerfile・seccomp・ネットワークの制限等) を、AI が書き換えて有効にできないようにどう守るか (ADR 0002 決定 8)
- 止めた理由: 既知のリスクを残したまま受け入れるかの判断と、オーナーの作業環境に影響する操作 (ホストへの導入の手順、ファイルの持ち主の変更) を含む (AGENTS.md「確認が必要なこと」の 1 行目と 4 行目)。どの手間を払ってどこまで守るかは、オーナーが負うリスクの受容で、証拠からは決まらない
- 守る相手: (1) 箱の中のエージェント。箱の条件 (ホストの API・ホストのファイルに届かない) で、もともと届かない。(2) ホストで開発を手伝う AI (このリポジトリを編集する Claude Code・Codex 等)。オーナーのユーザーの権限で動くので、オーナーのファイルは書き換えられる。守る必要があるのは (2)
- 判断してほしい観点: 導入と更新のたびのオーナーの手間 と、AI が書き換えた設定がオーナーの確認なしに効いてしまう危険 のどちらを重く見るか
- 選択肢:

  | 案                                                                                                                                                                                                                                             | 得                                                                                                                              | 失                                                                                                                                  |
  | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
  | A. **導入した写しだけを使う** (推奨)。起動役と閉じ込めの設定はアプリのリポジトリに置き、オーナーが差分を見たコミットを、導入の手順でホストの別の場所 (例: `~/.local/share/aiorg/host/`) に写す。起動はその写しだけを使い、作業ツリーを読まない | 作業ツリーを AI が書き換えても、オーナーが導入し直すまで効かない。リポジトリの差分の確認 (push の前の確認) と同じ流れで見られる | 写しのディレクトリはオーナーのユーザーのものなので、ホストの AI が写しを直接書き換えることは防げない。導入のたびに手順が 1 つ増える |
  | B. A に加えて、**写しの持ち主を root にする** (導入の手順で `sudo install`)。起動役は root が持つ読み取り専用のファイルを読む                                                                                                                  | ホストの AI (オーナーのユーザーで動く) は写しを書き換えられない。A の穴を塞ぐ                                                   | 導入と更新のたびに sudo のパスワードが要る。AI が sudo を使える設定だと効かない (AI に sudo を許さない前提が要る)                   |
  | C. **別リポジトリに分け、署名付きのタグだけを導入する**。導入の手順はオーナーの鍵でタグの署名を確かめる                                                                                                                                        | 何が導入されたかを署名で追える。アプリのリポジトリの変更と混ざらない                                                            | リポジトリと鍵の管理が増える。写しを書き換えられる穴は A と同じ (B と組み合わせない限り)                                            |
  | D. 守らない (作業ツリーから直接起動する)                                                                                                                                                                                                       | 手間が無い                                                                                                                      | AI が作業ツリーを書き換えた時点で、ホストの権限で効く。ADR 0002 決定 8 を満たさない                                                 |

- 推奨: **B (A + 写しの持ち主を root にする)**。理由: 守る相手はオーナーのユーザーで動くホストの AI で、A だけではその AI が写しを書き換えられる。更新は起動役と閉じ込めの設定が変わるときだけ (頻度は低い) なので、sudo の手間は許容できると見込む。AI に sudo を許さない前提は、いまの許可の設定 (`.claude/settings.json`) と合う。C は鍵の管理の手間に見合う追加の守りが小さいので、まだ取らない
- 暫定で進めた内容: 起動役・箱の compose はまだ作っていない。今回のスライスは箱の中の本体 (イベントの表・配り役・エージェントのアダプタ) だけで、この判断に依存しない
- 差し替えの費用: いまは無い。起動役と compose を作るスライスの前に裁定が要る (裁定を待たずに作ると、導入の手順を作り直す)
- 裁定を待っているもの: ホストの起動役 (ブラウザ係) と、箱の compose・実行用イメージを作るスライス
- 依頼の前提: ホストで開発を手伝う AI は、オーナーのユーザーの権限で動き、sudo を使えない。箱の中のエージェントはホストのファイルに届かない (ADR 0002 の箱の条件)

## DR-0001: アプリを手元の PC でどう動かすか (エージェントの CLI をどこで動かすか)

- 状態: answered
- 裁定: **A. コンテナで動かす** (2026-12-14、オーナーの答え「コンテナかな」)
- 裁定の理由: アプリが自律で動くほど、エージェントが届く範囲を仕組みで絞る価値が上がる。「守ること」(情報を漏らさない、承認なしに消さない・発信しない) を、エージェントの善意ではなく届く範囲で守る。エージェントの認証はコンテナ用に別に用意する (Claude Code なら `claude setup-token` で作る長期の OAuth トークンを `CLAUDE_CODE_OAUTH_TOKEN` で渡す形が公式にある: https://code.claude.com/docs/en/authentication 。公式の dev container の注意: ホストの `~/.ssh` やクラウドの資格情報はマウントせず、リポジトリに絞った短命のトークンを使う: https://code.claude.com/docs/en/devcontainer )
- 反映先: `docs/design/architecture.md`「実行の形」(決まったことと、まだ決まっていないこと)、`docs/design/domain.md`「致命的なことの手前で止まる」、`.contexts/adr/0001-run-app-in-container.md` (理由・代替案・見直しのきっかけ)、AGENTS.md「技術スタック」
- 残る作業: マウントの範囲・push の主体 (GitHub App) は ADR 0002 (2026-12-14) で決めた。実行用イメージ・認証の渡し方・ネットワークの制限・権限のモード等の残りは `docs/design/architecture.md`「実行の形」の未決の表
- 問い: 完成したアプリ (サーバー・画面・エージェントの呼び出し) を、オーナーの PC でどの形で動かすか
- 止めた理由: オーナーの 2 つの意図がぶつかり、証拠では裁定できない (AGENTS.md「判断を求めるとき」の 1 つ目の条件)。「手元の PC にツールを入れない」と「エージェント (Claude Code、Codex) の CLI を別プロセスとして呼ぶ」は、CLI とその認証がホストにある前提だとぶつかる。どちらを優先するかは、エージェントに何をさせてよいかという価値判断 (「致命的なことの手前で止まる」の境界) を含む
- 選択肢: A. コンテナで動かす (推奨) / B. 単一の実行ファイルをホストに置き、ホストの CLI を呼ぶ / C. ホストに Node を入れて動かす (各案の得失は ADR 0001)

## DR-0002: 人間の承認なしでマージしてよい変更の条件 (案) に合意するか

- 状態: answered
- 裁定: **案の条件 (承認なしで受け入れる範囲の 6 条件) を有効にする。確度は「一旦」で、運用してみて見直す** (2026-12-15、出し直しへのオーナーの答え「一旦はい」)
- 裁定の理由: 前の裁定 C の根拠が誤りだった。C は、push の前にオーナーが全差分を見ることでマージの承認が足りていると見ていた。しかし push の前の確認 (2026-12-11 のオーナーの決定) は、仕事の端末から公開リポジトリへ業務の文脈が漏れるのを防ぐためのもので、マージの承認とは目的が違う。そのため「条件が使われる場面がまだ無い」は成り立たない
- 反映先: `docs/remote-acceptance.md`「人間の承認なしでマージしてよい変更」(状態・前提・戻し方と見直し) と「マージを止められるか」の補う運用・主体ごとの表、AGENTS.md「push と PR の受け入れ」「人間の承認なしでマージしてよい変更」。条件の中身は案から変えていない
- 求め直すきっかけ: 承認なしでマージした変更に見逃しが出たとき (`docs/remote-acceptance.md`「戻し方と見直し」の通り、まず承認なしのマージを一時的に止め、原因を分ける)、または条件の運用で困ったとき。そのとき新しい判断依頼として条件の見直しを出す
- 前の裁定: C. 当面は合意しない (2026-12-14)。理由は「現在はすべての push の前にオーナーが差分を見るので、条件が使われる場面がまだ無い」だった (上の通り誤り)
- 問い: `docs/remote-acceptance.md`「人間の承認なしでマージしてよい変更」の案で任せてよいか
- 止めた理由: 受け入れの基準の改訂で、AI には委任されていない (4 つ目の条件)

## 済んだ作業: GitHub のリモートを使い始める (2026-12-14)

人間の作業は残っていない。この時点 (2026-12-14) の結果は「PR に警告を出すだけ」だった。2026-12-15 に `main` の ruleset を作った後の状態は `docs/remote-acceptance.md`「マージを止められるか (現在の状態)」。この節は経緯の記録として残す。

- GitHub にリポジトリを作り (https://github.com/foo-543674/ai-organization 、public)、`origin` を設定した
- `.github/CODEOWNERS` のオーナーのログインを `@foo-543674` にした (AI が作業ツリーで置き換えた。最初の commit に入る)
- 手順 1: オーナーが `main` の履歴 (7bef5cb から 2e3878f までの 3 commit) を公開してよいかを確かめ (社名・人名・製品名・秘密の値の検索の結果で判断)、push を承認した。オーナーの承認のもとで、AI (オーナーの資格情報で動くホストの Claude Code) が `main` に push した。`main` の `ci` (`gates`) は成功した
- 手順 2: オーナーの承認のもとで、AI が `gh workflow run` で `dev-image` workflow を 1 回実行し、成功した (run 49248575268、job `publish`)。パッケージ `ghcr.io/foo-543674/ai-organization-dev` ができた。AI が GitHub の API (`GET /users/foo-543674/packages/container/ai-organization-dev`) で読み、visibility は public だった。AI が `docker/dev-image.env` に `DEV_IMAGE_REPO=ghcr.io/foo-543674/ai-organization-dev` を書いた。認証情報を持たない Docker の設定 (空の `DOCKER_CONFIG`) で `./dev image` を実行し、手元でビルドせずにイメージを pull できた (観測済み、2026-12-14)

- 手順 3: オーナーの承認のもとで、AI が作業ブランチ `chore/dev-image-repo` (b82025e) を push し、試しの PR #1 (https://github.com/foo-543674/ai-organization/pull/1) を出して、スナップショットをコメントで提出した。`ci` の `gates` は成功した (run 49250358436)。`aiorg/acceptance` は 2 回出た。1 回目 (run 49250397219、`issue_comment`) は `gates` が実行中のうちに動き、「機械的な検証 1 件」の不合格に「ログを見て直し、push し直してください」と誤った対処を書いた (artifact の `runs.json` で `gates` が `in_progress`)。検証器を直し、実行中は終わるのを待つよう示すようにした (`scripts/acceptance/tests/run.sh` case 3c〜3f)。2 回目 (run 49250506785、`workflow_run`) は「機械的な検証 0 件 / 判断待ち 0 件 / 人間の確認 要」で、基準ファイルを変えていて作成者がオーナー自身なので想定どおり (DR-0002・DR-0004)。rulesets・効くルール・ブランチ保護は無く、PR は failure のまま `MERGEABLE` だった
