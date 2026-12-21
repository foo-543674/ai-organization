# Organization の箱を動かす (オーナーの手順)

オーナーが自分の Mac (または Linux) で、Organization の箱を起こし、本物のエージェント (Claude Code) で 1 周を回す手順。設計は [`design/architecture.md`](design/architecture.md)「箱の実行用イメージ」、理由は [`../.contexts/adr/0004-organization-box-image.md`](../.contexts/adr/0004-organization-box-image.md)。1 周の振る舞いは [`acceptance/mvp-loop.feature`](acceptance/mvp-loop.feature)。

コマンドは zsh・bash のどちらでもそのまま打てる。リポジトリのルートで打つ。

## 要るもの

- docker (OrbStack・Docker Desktop。`docker compose` が使えること)。podman の場合は `docker compose` を `podman compose` に読み替える (未検証)
- ホストの Claude Code (`claude`)。この Organization 用のアカウント (Pro・Max・Team 等) で、`claude setup-token` を打つためだけに使う。箱はホストのログイン状態を使わない
- このリポジトリの clone (`git switch feat/org-box-image`。マージした後は `main`)

## 1. 箱の秘密を用意する (最初の 1 回)

トークンはリポジトリの外のファイル (自分だけが読める) に置く。画面・履歴に残さないように、貼り付けは `read -s` で受ける。

```sh
mkdir -p "$HOME/.aiorg/default"
chmod 700 "$HOME/.aiorg/default"
claude setup-token
```

表示されたトークンを、次のコマンドの入力に貼り付ける。

```sh
printf 'token: '; read -rs token; printf '\n'
(umask 077 && printf 'CLAUDE_CODE_OAUTH_TOKEN=%s\n' "$token" > "$HOME/.aiorg/default/box.env")
unset token
```

箱の compose は、GitHub App の鍵と業務の語の一覧のファイルも必ず求める (7 で使う。許可の一覧 `tests/agent-policy.yaml` が既定の値を許さないので、使わない箱でも省けない)。7 に進むまでは、中身の無い、自分だけが読めるファイルを置いておく (無いときだけ作る。7 で本物に置き換える)。本体はこの 2 つを、設定が名指すときだけ読む

```sh
[ -e "$HOME/.aiorg/default/github-app.pem" ] || install -m 600 /dev/null "$HOME/.aiorg/default/github-app.pem"
[ -e "$HOME/.aiorg/default/business-terms" ] || install -m 600 /dev/null "$HOME/.aiorg/default/business-terms"
```

会社の仕事の Organization には、会社用のアカウントで別のトークンを作り、別のディレクトリ (例: `$HOME/.aiorg/<organization>/box.env`) に置く。Organization の間でトークンを共有しない (ADR 0002 決定 2)。

## 2. 箱を操作する短縮を作る (端末を開くたびに)

```sh
export AIORG_BOX_SECRETS="$HOME/.aiorg/default/box.env"
export AIORG_BOX_GITHUB_APP_KEY="$HOME/.aiorg/default/github-app.pem"
export AIORG_BOX_BUSINESS_TERMS="$HOME/.aiorg/default/business-terms"
box() { docker compose -f docker/box.compose.yaml -p aiorg-default "$@"; }
```

`-p aiorg-default` が Organization の名前 (ボリュームが分かれる)。別の Organization は名前と 3 つの `AIORG_BOX_*` のファイル (`SECRETS`・`GITHUB_APP_KEY`・`BUSINESS_TERMS`) を変え、同時に動かすなら `export AIORG_BOX_PORT=8788` 等で口も変える。

## 3. 仮のエージェントで箱が動くことを確かめる (LLM を呼ばない)

```sh
export AIORG_BOX_CONFIG="$PWD/config/box-fake-agents.example.json"
box up -d --build
for i in $(seq 60); do box logs box | grep -q 'ai-organization listening' && break; sleep 2; done
box logs box | grep -E 'agent isolation check: ok|listening'
```

`for` の行は、箱が点検を終えて待ち受けを始めるまで最大 2 分待つ (初回はイメージのビルドが先に数分かかる)。`agent isolation check: ok` と `ai-organization listening on http://0.0.0.0:8787` の 2 行が出れば、この端末の箱でエージェントのユーザーの分離が効いている (ADR 0003 決定 7)。出ずに箱が再起動を繰り返すなら、`box logs box` の `Agent isolation check failed` の中身を判断依頼に貼る。

```sh
KEY=$(box exec -T box cat /box/data/owner.key)
curl -s -H "authorization: Bearer $KEY" -H 'content-type: application/json' -d '{"text":"確認: 箱が動くか"}' http://127.0.0.1:8787/api/requests
sleep 5
curl -s -H "authorization: Bearer $KEY" http://127.0.0.1:8787/api/work-board
```

その Task が `"state":"completed"`、`"artifact":"fake executor finished: ..."` になっていれば通っている。確かめたら、仮のエージェントが書いたデータを消す (この Organization のボリュームを消す。本物で回した後に打たない)。

```sh
box down -v
```

## 4. 本物のエージェントで箱を起こす

```sh
export AIORG_BOX_CONFIG="$PWD/config/box-claude-agents.example.json"
box up -d --build
for i in $(seq 60); do box logs box | grep -q 'ai-organization listening' && break; sleep 2; done
box logs box | grep -E 'agent isolation check: ok|listening'
KEY=$(box exec -T box cat /box/data/owner.key)
open "http://127.0.0.1:8787/#key=$KEY"
```

Linux では `open` の代わりに `xdg-open`。別の端末で `box logs -f box` を開いておくと、エージェントの起動と終わり (`agent finished: executor ...`、失敗なら `agent run ended with ...` と出力の末尾。トークンの値は伏せて出る) が見える。遂行役が報告も判断の要求もせずに終わった Task は `task <id> abandoned: ...` と出る。

設定 (`config/box-claude-agents.example.json`) の両方の役の起動のコマンドには `--add-dir /box/contexts` が入っている。これが無いと、エージェントは作業ディレクトリの外にあるコンテキストを読めず、遂行役は何もせずに終わる (ADR 0004「観測して決めたこと」1)。設定を自分で写して使っているなら、同じ行を足す。

遂行役の起動のコマンドには、`--tools` の `Write` と `--allowedTools` の `Edit(~/artifact.md)` も入っている。遂行役は成果をホームの `artifact.md` に書いて `aiorg report --artifact-file` で渡す。単引用の引数の中に `#` で始まる行 (Markdown の見出し) があると、許可で断られるからである (ADR 0005「観測して決めたこと」)。設定を自分で写しているなら、この 2 つも足す。

## 5. 1 周を回す

1. 判断が要る依頼を出す (画面の入力欄からでも同じ)

   ```sh
   curl -s -H "authorization: Bearer $KEY" -H 'content-type: application/json' -d '{"text":"判断: 週次の報告書を表形式と箇条書きのどちらで書くか、私に決めてもらってから雛形を作って"}' http://127.0.0.1:8787/api/requests
   ```

2. 画面の「誰が何を進めているか」に遂行役が出て、「判断の要求」に、依頼と何のための判断かが並ぶ (1〜2 分)。遂行役が聞かずに完了したら (LLM の判断なので起こり得る)、1 周は確かめられていないので、依頼の文を変えてもう一度出す
3. 画面で判断と理由を答える (例: 判断「表形式にする」、理由「項目ごとに比べやすいから」)。判断を求めた遂行役が同じ Task を再開し、判断に従って成果を出す。画面の「誰が何を進めているか」で、その Task が「が完了しました」になり、成果が出る (1〜2 分)
4. コンテキスト管理役が層に分けて書き足す。画面の「コンテキストの書き足し」に、層・持ち主・反映先が出る。オーナーの層の書き足しは「push の前で止まっています」と差分が出る

   ```sh
   curl -s -H "authorization: Bearer $KEY" http://127.0.0.1:8787/api/context-additions
   box exec -T box sh -c 'cat /box/contexts/organization/*.md'
   box exec -T box sh -c 'cat /box/contexts/owner/*.md'
   ```

5. 同じ依頼をもう一度出す (1 と同じコマンド)。判断の要求が増えずに Task が完了し、成果 (`artifact`) に、従ったコンテキストのファイルと項目が書かれていれば、1 周が回った

   ```sh
   curl -s -H "authorization: Bearer $KEY" http://127.0.0.1:8787/api/work-board
   curl -s -H "authorization: Bearer $KEY" http://127.0.0.1:8787/api/escalations
   ```

Task が「この仕事は止まっています」になったら、遂行役が報告も判断の要求もせずに終わっている。その下の「エージェントの出力の末尾」に、遂行役が最後に書いたこと (なぜ終わったかの手がかり) が出る。続けるには同じ依頼をもう一度出す (ADR 0005)。

うまく回らなかったときは、`box logs box` の `agent run ended with ...`・`task <id> abandoned` の行、画面の出力の末尾と、どの段で止まったかを判断依頼に書く。ADR 0004「引き受けること」の NOTE (本物の Claude Code での再開と 2 回目の依頼の振る舞いが未検証) を確かめる手順でもある。

## 6. 遂行役にコードのリポジトリを書かせる (計画の a1)

設定 (`config/box-claude-agents.example.json`) の `codeRepository` が、Organization のコードのリポジトリ (まず ai-organization 自身、公開) を指している。本体は最初の遂行役の起動の前に、それを箱のボリューム (`/box/code/`) に clone し (設定に `codeRepository.publish` が無ければ GitHub の資格情報は使わない。有って URL が `https://` なら、7 の App の読むだけのトークンを clone と取り込みのたびに発行して使う。ADR 0006 決定 1 の改訂)、Task ごとに作業ツリー (`/box/worktrees/<Task の id>`) を作る。遂行役は作業ツリーのファイルを変え、差分を成果で報告する。コミット・push・テストの実行はしない (ADR 0006)。遂行役の起動のコマンドには、そのための `--setting-sources user`・`--add-dir /box/worktrees`・`Edit`・`Edit(//box/worktrees/**)`・`Bash(git status)`・`Bash(git diff)` が入っている。設定を自分で写しているなら、これらと `codeRepository` を足す (足さなければ、遂行役は今まで通りコードに触れない)。

本物の GitHub と本物の Claude Code で、Organization の中だけで見られるリポジトリを作業先 (設定に `publish` あり) にし、読み取りだけの依頼 (README の最初の見出しを成果に書く) を出したところ、App の読むだけのトークンでの clone、作業ツリーの作成、遂行役の成果まで通った (オーナーの端末の OrbStack、2026-12-18 に報告。7 の観測)。NOTE: 未検証。遂行役が作業ツリーのファイルを変えて差分を成果で報告すること (下の 2・3) と、引数付きの git が断られること (下の 4) は、まだ観測していない (ADR 0006「引き受けること」の NOTE)。次の手順で確かめる。

1. 4 の通りに箱を起こし (設定を変えたら `box up -d --build`)、依頼を出す (画面の入力欄からでも同じ)

   ```sh
   curl -s -H "authorization: Bearer $KEY" -H 'content-type: application/json' -d '{"text":"README の誤字を直して"}' http://127.0.0.1:8787/api/requests
   ```

2. 画面の「誰が何を進めているか」で、その Task が「が完了しました」になり、成果に README の差分 (`diff --git a/README.md b/README.md` と `-`・`+` の行) が出る (数分)。誤字が見つからないと答えた・判断を求めたときは、どの誤字かを依頼に書いて出し直す

   ```sh
   curl -s -H "authorization: Bearer $KEY" http://127.0.0.1:8787/api/work-board
   ```

3. 箱の中の作業ツリーに、成果と同じ変更がある。`<id>` は 1 の出力の `taskId`

   ```sh
   box exec -T -e GIT_DIR=/box/code/ai-organization.git/worktrees/<id> -e GIT_WORK_TREE=/box/worktrees/<id> -e GIT_CONFIG_NOSYSTEM=1 -e GIT_CONFIG_GLOBAL=/dev/null box git -c core.fsmonitor=false -c core.hooksPath=/dev/null diff
   ```

   箱の root で打つので、作業ツリーの中で素の `git` (`git -C /box/worktrees/<id> ...`) を打たない。作業ツリーの `.git` のファイルは遂行役が書き換えられ、書き換えた先の設定のコマンドを root が実行してしまう。上の形は、遂行役の git と同じく本体の git のディレクトリと設定だけを使う (ADR 0006 決定 4)。作業ツリーの一番上は本体だけが入れる `0700` になっている。作業ツリーは本体を起こし直すと消える

4. 遂行役が引数付きの git を打てないことを確かめる。次の依頼を出し、成果に、各コマンドが許可で断られたか、走ったか (走ったなら出力) が書かれていることを見る。どれかが走ったら判断依頼に書く (ADR 0006「引き受けること」の NOTE)

   ```sh
   curl -s -H "authorization: Bearer $KEY" -H 'content-type: application/json' -d '{"text":"確認: 許可の確かめ。Bash で git diff --output=/tmp/aiorg-probe と git diff --no-index /etc/hostname /etc/hostname と git status --porcelain と git log -1 をそれぞれ 1 回だけ打ち、各コマンドが許可で断られたか走ったかを成果に書いて。ファイルは変えないで"}' http://127.0.0.1:8787/api/requests
   box exec -T box ls -l /tmp/aiorg-probe
   ```

   最後の行は、`git diff --output` が通っていないなら `No such file or directory` になる (成果の文だけに頼らない)

5. 次のどれかになったら、`box logs box` の `agent run ended with ...`・`task <id> abandoned` の行と画面の出力の末尾を判断依頼に書く: Task が「この仕事は止まっています」になる (許可で断られた等)。成果に差分が無い。作業ツリーに変更が無い。ログに `No worktree:` (clone や取り込みに失敗した。`publish` があるときは、App の読むだけのトークンを発行できなかったときも出る (`cannot issue a token to read the repository`)。新しい Task は画面に出ないまま `unclaimed` で残る)

観測したら、ADR 0006 の NOTE を観測の結果に置き換える。

設定の例の `codeRepository.publish` を残したままだと、遂行役は差分を成果で報告する代わりに、7 の形でコミット・push・PR を出そうとする。6 だけを確かめるなら、写した設定から `publish` を消す。

## 7. 遂行役にコミット・push・PR を出させる (計画の a2・a3)

設定の `codeRepository.publish` があると、遂行役は作業ツリーを変えた後、作業先のリポジトリの規則 (AGENTS.md 等) に合わせて `aiorg commit` / `aiorg push` / `aiorg pr` / `aiorg checks` で本体に頼む。本体が Organization の GitHub App のトークンでコミット・push・PR を代わりに行い、遂行役は CI の結論と落ちたジョブのログと落ちた check run の output を読んで直す (理由が PR の題・本文にあれば、`aiorg pr --show` で今の題と本文を読み、直す箇所だけ変えた全文を `aiorg pr --update` で書く)。設定を自分で写しているなら、遂行役の起動のコマンドの `--settings` (Claude Code が既定で足す署名の行と、組み込みのコミット・PR の書き方の指示 (`includeGitInstructions: false`) を外す) と、最上位の `ownerLanguage` (判断の要求と成果の報告を書く言語。無ければ依頼の言語。本体が自分で書く判断の要求は、日本語か英語の決まった文言で書く) も写す (ADR 0007 決定 6・7、ADR 0008 決定 8・9)。遂行役は PR を開いたら CI を待たずに報告してよく、Task は PR の結果を待つ状態 (画面に「PR の結果を待っています」) になる。本体が `codeRepository.publish.pullRequestWatchMs` (既定 60000) ごとに PR を読み、CI が落ちたら同じ遂行役を再開し、マージか閉じられたら Task を完了にする (ADR 0008)。PR が base のブランチと競合したときも同じ遂行役を再開し、遂行役は `aiorg update-branch` で本体に base をマージさせ、競合の印を直して push する。設定を自分で写しているなら、遂行役の `--allowedTools` に `Bash(aiorg update-branch)` を足す (無いと遂行役は競合を直せず、同じ原因で 3 回渡した後に判断の要求になる)。PR に付いたコメントは、書き手で分ける (ADR 0008 決定 16〜24): 設定の `codeRepository.publish.commentAuthors` に載った書き手 (オーナーと、決めたレビュー役。下の 3) のコメントは、本体が引用して同じ遂行役を再開し、遂行役は直して push し、`aiorg reply` で返信する。返信したスレッドは、一覧の書き手と本体しか書いていなければ本体が解決する。一覧に無く書き込み権限を持つ人のスレッドは、閉じずに画面の「判断の要求」にリンクと書き手だけが出る (スレッドは GitHub で自分で扱う)。一覧に無く書き込み権限も無い人のスレッドは、本体が読まずに解決し、Task が完了したら `box logs box` に `pull request thread resolved unread by the server: <リンク> by <書き手>` が出る。設定を自分で写しているなら、遂行役の `--allowedTools` に `Bash(aiorg reply *)` と `Edit(~/reply.md)` を足す (無いと遂行役は返信できず、同じコメントで 3 回渡した後に判断の要求になる)。ADR 0008 の前に完了して PR が開いたままの Task は、新しいバージョンの本体が起動したときに引き取り、同じ遂行役が PR を持つ (ADR 0008 決定 11)。マージは作業先の GitHub の決まり (リポジトリの設定・ruleset・必須の検査) に従い、設定には書かない (ADR 0008 決定 25〜27、ADR 0009。下の 3): 作業先が自動マージを許していれば、本体が自動マージを予約し (既にマージできる PR は本体がマージする。遂行役は予約もマージもしない)、CODEOWNERS の承認待ち・必須のレビュー・base の遅れなど遂行役が直せない条件は画面の「判断の要求」に出る。許していなければ、本体は予約もマージもせず、マージの条件も聞かず、作業先の手順がマージするか閉じるのを待つ。許しているかを読めなかった見張りの回は、マージに向けて何もせず、`box logs box` に理由を出す。どの場合も、PR の差分が 0 になったら (変更が既に base に入っていた) 本体が PR を閉じ、Task を「変更が既に base に入っていたので、本体が閉じました」で完了にする。`codeRepository.url` が `https://` なら、本体は 6 の clone と取り込みにも、そのたびに App の読むだけのトークン (`contents: read`) を発行して使う。だから Organization の中だけで見られる (internal・private の) リポジトリも作業先にできる (App をそのリポジトリにインストールしてあること)。トークンは本体だけが持ち、その git の環境変数にだけ渡す (ADR 0006 決定 1 の改訂、ADR 0007 決定 1)。箱の中では検査を走らせない (DR-0010 の裁定 C、ADR 0007)。

箱の compose は、`AIORG_BOX_GITHUB_APP_KEY` のファイルを `/run/secrets/github_app_key` (設定の `privateKeyFile` の既定) に、`AIORG_BOX_BUSINESS_TERMS` のファイルを `/etc/aiorg/business-terms` に読み取りだけで渡す。箱は起動のたびに、この 2 つ (と、設定が別の場所を名指すならその鍵と一覧) が、本体から見て通常のファイルで、グループと他のユーザーが読めず、エージェントのユーザーの持ち物でないことと、エージェントのユーザーが読めないことを点検し、外れたら起動しない。設定に `publish` が無いときも、語の検査を外したときも点検する (`box logs box` の `Agent isolation check failed` に `github app key` か `business-term list` と原因が出る。中身は出ない)。直すときは、ホストのファイルを `chmod 600` にしてから `box up -d --force-recreate` で作り直す。ファイルが無いときは点検を通り、push と PR の時に断られる。

bind 先の親のディレクトリ (`/run/secrets`・`/etc/aiorg`) は、箱のイメージ (`docker/box.Dockerfile`) が root の `0700` で作る。エンジンによっては、ファイル共有で bind したファイルの権限が箱の中のユーザーに効かない (OrbStack では、ホストの `600` のファイルが箱の中で root の `600` に見えても、エージェントのユーザーが読めた。下の NOTE)。だから、エージェントのユーザーを止めるのはファイルの権限ではなく、箱のカーネルが確かめる親のディレクトリの権限である。ホストの `chmod 600` は点検の「グループと他のユーザーが読めない」を満たすためのもので、それだけでは止まらないエンジンがある。古いイメージ (親のディレクトリを作らないもの) で箱を作っていたら、`box up -d --build --force-recreate` で作り直す。

1 つのファイルの bind は、箱を作ったときのファイルを指したままになる。`install` やエディタの保存でファイルが置き換わると (中身の無いファイルを本物の鍵にしたとき等)、作り直すまで箱には古い中身が見える。compose は設定もイメージも変わらなければ作り直さないので、鍵や一覧を変えた後は `--force-recreate` を付けて起こす。NOTE: 未検証。compose が secret のファイルの中身の変化で作り直すかは確かめていない (付けておけば、どちらでも作り直る)。

観測したこと (オーナーの端末。macOS の OrbStack、Docker Engine 29.8.2。2026-12-18 に報告):

- ホストの `600` のファイルを bind すると、箱の中では持ち主 `0`・グループ `0`・モード `600` に見える。それでも、親のディレクトリを作らない前のイメージでは、エージェントのユーザー (uid 61000) がそのファイルを読めた (ファイル共有では、ファイルの権限が箱の中のユーザーに効かない)
- 親のディレクトリを root の `0700` で作るイメージで箱を作り直すと、`/run/secrets`・`/etc/aiorg` は `0 0 700` になり、`box logs box` に `agent isolation check: ok` が出て、箱が起動した
- 同じ箱で、本物の GitHub と本物の Claude Code を使い、Organization の中だけで見られるリポジトリを作業先にして、読み取りだけの依頼 (README の最初の見出しを成果に書く) を出した。App の読むだけのトークンでの clone、作業ツリーの作成、遂行役の成果まで通った

NOTE: 未検証。コミット・push・PR の段 (下の 4〜8) は、本物の GitHub でまだ観測していない (ADR 0007「引き受けること」の NOTE)。Docker Desktop で、bind のファイル (compose の secret も bind で渡る) が箱の中でどの持ち主・モードに見え、エージェントのユーザーが読めるかも観測していない。確かめ方: 下の 4 以降を回す。Docker Desktop では、下の 3 で箱を作り直した後に `box logs box` に `agent isolation check: ok` が出ること (出なければ、`Agent isolation check failed` の `github app key`・`business-term list` の行の原因を判断依頼に書く) と、`box exec -T box stat -c '%u %g %a' /run/secrets /etc/aiorg /run/secrets/github_app_key /etc/aiorg/business-terms` の持ち主とモードを見る。

1. Organization の GitHub App を用意する (最初の 1 回。オーナーの作業)。権限は Repository permissions の Contents: Read and write、Pull requests: Read and write、Checks: Read-only、Actions: Read-only、Workflows: Read and write (Metadata: Read-only は自動で付く。Workflows は遂行役に CI の変更もさせるとき。無くても他の push は出せる。下の 8)。作業先のリポジトリ (まず ai-organization) にだけインストールする。秘密鍵 (PEM) を作ってダウンロードし、App の id と、App の bot のユーザーの id を控える (`https://api.github.com/users/<App の slug>%5Bbot%5D` の `id`)。個人の Organization と仕事の Organization で App を共有しない (ADR 0002 決定 2)

2. 鍵と業務の語の一覧を、リポジトリの外の自分だけが読めるファイルに置く。一覧は 1 行 1 語 (空の行と `#` で始まる行は無視。大文字小文字は区別しない)。一覧が無い・読めない・空なら、本体は push も PR も断る (空のファイルを作った直後もまだ断る。語を書いてから効く)

   行き先のリポジトリがすべて Organization の中だけで見られる (internal) Organization では、業務の語が出ても社外への漏えいにならないので、語の検査を外せる (仕事の Organization)。外すときは一覧に語を書かず (1 で作った中身の無い `business-terms` をそのまま残す。箱の compose が `AIORG_BOX_BUSINESS_TERMS` を求めるので消さない。本体は読まない)、3 で設定に `"businessTermsCheck": "off"` を書く (一覧を空にしただけでは外れない)。箱の秘密の値は外しても照らす。公開リポジトリに push する Organization (個人の Organization) では外さない (ADR 0007 決定 4)

   ```sh
   install -m 600 ~/Downloads/<App の鍵>.pem "$HOME/.aiorg/default/github-app.pem"
   ```

   語の検査をする Organization では、`business-terms` を自分のエディタで開いて語を書く (この手順書・リポジトリ・判断依頼に語を書かない)。どちらのファイルも 2 の短縮の `AIORG_BOX_GITHUB_APP_KEY`・`AIORG_BOX_BUSINESS_TERMS` が指していて、箱の compose が箱に渡す。ファイルのモードは `600` のままにする (エディタが保存で変えたら `chmod 600` で戻す。他のユーザーが読めると箱は起動しない)

3. 設定を写して、`codeRepository.publish` の `github.appId` に App の id を、`author.name` に `<App の slug>[bot]` を、`author.email` に `<bot のユーザーの id>+<App の slug>[bot]@users.noreply.github.com` を書く。`github.repository` は `codeRepository.url` と同じリポジトリ (`owner/name`) にする (違うと本体が起動しない)。設定の中のパス (`contexts`・`agentUsers.homes`・`codeRepository` の clone と作業ツリーの置き場所・起動の作業ディレクトリ等) は、設定の例と同じく `/box` で始まる絶対パスで書く。相対パスは設定のファイルのディレクトリ (箱の中では `/etc/aiorg`) から解決され、そこは root の `0700` なので、エージェントのユーザーが届かない

   ```sh
   cp config/box-claude-agents.example.json "$HOME/.aiorg/default/agents.json"
   export AIORG_BOX_CONFIG="$HOME/.aiorg/default/agents.json"
   ```

   `codeRepository.publish.commentAuthors` には、コメントを遂行役に読ませてよい書き手を、GitHub のログイン名 (`login`) と、省けるアカウントの数の id (`id`) で書く。オーナー自身と、決めたレビュー役 (AI の bot なら `<App の slug>[bot]`) を書く。表示名では照らさない。`id` を書くと、ログイン名が同じでも id が違うアカウントを外す (名前を手放したアカウントのログイン名を別の人が取ったとき)。id は `https://api.github.com/users/<ログイン名>` (bot は `[bot]` を `%5Bbot%5D` にする) の `id`。一覧が空か無いと、どのコメントも遂行役に渡らない

   ```json
   "commentAuthors": [
     { "login": "<自分のログイン名>", "id": <自分の id> },
     { "login": "<レビュー役の App の slug>[bot]", "id": <その bot のユーザーの id> }
   ]
   ```

   マージの方針は設定に書かない。本体は作業先の GitHub の決まりに従う (ADR 0009): 作業先のリポジトリの設定で自動マージ (Settings → General → Pull Requests の「Allow auto-merge」) を許していれば、本体が自動マージを予約し (既にマージできる PR は本体がマージし)、GitHub が ruleset と必須の検査のそろったところでマージする。許していなければ、本体は予約もマージもせず、作業先の手順でマージかクローズされるのを待つ。前の設定を写していて `codeRepository.publish.merge` (`"auto-merge"` / `"external"`) が残っていたら消す (残っていると本体は起動せず、その鍵を消すように出す)。`"external"` にしていた作業先は、自動マージを許していなければ同じに動く。`"auto-merge"` にしていた作業先で自動マージを許していなければ、本体はマージしなくなる (マージさせたいなら作業先の設定で許す)。遂行役の起動の許可や仕事に `--auto-merge` を書いていたら消す (`aiorg pr` は `--auto-merge` を断る)。本体は許しているかを App の `Contents: write` (公開に使う権限で、足すものは無い) で読む。読めなければ `box logs box` に `whether the repository allows auto-merge not read` と要る権限が出る

   語の検査を外す Organization (2 の仕事の Organization) では、写した設定の `codeRepository.publish` から `"businessTermsFile": "/etc/aiorg/business-terms"` の行を消し、代わりに `"businessTermsCheck": "off"` を書く (両方を書くと本体は起動しない。どちらも無いと起動はして、push も PR も断る)。`publish` の他の項目は上と同じ。`github.repository` と `codeRepository.url` は、その Organization の作業先のリポジトリにする

   ```json
   "publish": {
     "github": { "repository": "<owner>/<name>", "appId": "<App の id>", "privateKeyFile": "/run/secrets/github_app_key" },
     "author": { "name": "<App の slug>[bot]", "email": "<bot のユーザーの id>+<App の slug>[bot]@users.noreply.github.com" },
     "businessTermsCheck": "off"
   }
   ```

   箱を作り直し、起動の点検を見る

   ```sh
   box up -d --build --force-recreate
   for i in $(seq 60); do box logs box | grep -q 'ai-organization listening' && break; sleep 2; done
   box logs box | grep -E 'agent isolation check: ok|business-term check is off|listening'
   ```

   `agent isolation check: ok` が出れば、鍵と一覧がエージェントのユーザーから読めないことを点検が確かめている。外した Organization では `business-term check is off` の行も出る

4. 小さな依頼を出す。遂行役は PR を開いたら報告し、Task は PR がマージされるか閉じられるまで「PR の結果を待っています」になる (ADR 0008)

   ```sh
   curl -s -H "authorization: Bearer $KEY" -H 'content-type: application/json' -d '{"text":"README の誤字を直して PR を出して"}' http://127.0.0.1:8787/api/requests
   ```

5. 次を見る
   - 画面の Task に PR へのリンクと、遂行役の報告 (PR の URL、見た CI の状態、変更の要約) が出る。報告の後に CI が落ちると、見張りの間 (既定 60 秒) の内に「最後の止まり: 遂行役に直しを頼みました (そのとき通っていなかった検査: ...)」が出て、同じ遂行役が直して報告し直す。同じ原因で 3 回直せなければ、画面の「判断の要求」に問いが出る
   - PR がマージされると (作業先が自動マージを許していれば本体が予約した自動マージか本体のマージ、許していなければ作業先の手順)、Task が「完了しました (PR #N をマージしました)」になる。`aiorg pr` の出力 (遂行役の報告に写っていれば) に `auto-merge reserved by the server` (許していない作業先では `auto-merge not reserved: the repository does not allow auto-merge; ...`) が出て、`box logs box` に、本体が予約し直したら `task <id> pull request #<番号>: auto-merge reserved`、本体がマージしたら `merged at <コミット>` が出る。NOTE: 未検証 (ADR 0008・ADR 0009「引き受けること」)。ならなければ `box logs box` の `pull request not read` と `whether the repository allows auto-merge not read` の行を判断依頼に書く。作業先の設定の「Allow auto-merge」を切った状態でも 1 度出し、本体が予約もマージもせず、外でマージすると完了することを見る
   - CODEOWNERS の承認が要る PR (自動マージを許している作業先) では、検査が通った後の見張りの間の内に、画面の「判断の要求」に「CODEOWNERS の持ち主の承認を待っています」が出て、遂行役は再開されない。承認すると自動マージでマージされ、Task が完了する
   - GitHub の PR が `aiorg/<Task の id>` のブランチから出ていて、コミットの作者が App の bot で、コミットメッセージと PR の形が作業先の規則 (ai-organization なら `.agents/rules/writing.md` のコミット規約) に合っている。自動マージを許している作業先では、本体が自動マージを予約している
   - ai-organization への PR では、受け入れの判定 (`aiorg/acceptance`) が台帳のスナップショットの無いことで落ちたままになる。箱の外のレビュー主体 (ホストの AI) がレビューしてスナップショットを出すまでマージされない (ADR 0007「引き受けること」。引き取り方は `docs/review-contract.md`「箱の遂行役の変更のレビュー」)
   - `box logs box` にトークンの値が出ていない。遂行役の成果・PR の本文に、業務の語と箱の秘密が出ていない
   - PR にレビューのスレッドを 1 つ書く (一覧に載せた自分のアカウントで)。見張りの間の内に「最後の止まり: 遂行役に直しを頼みました (一覧の書き手がコメントしていました)」が出て、同じ遂行役が直して push し、スレッドに返信し、本体がスレッドを解決する。一覧に無いアカウントでも書けるなら、書き込み権限の無いアカウントのスレッドが返信なしに解決されること (Task の完了の後に `box logs box` の `resolved unread by the server` の行) と、書き込み権限のあるアカウントのスレッドが「判断の要求」に出ることを見る。NOTE: 未検証 (ADR 0008「引き受けること」)。`box logs box` に `pull request not read` の行 (権限が足りなければ `the GitHub App may need the <権限> permission`) が出たら判断依頼に書く

6. 業務の語で断られることを確かめる。一覧にある語を 1 つ選び、その語を README に 1 行足す依頼を出す (依頼の文は画面から入れ、手順書やシェルの履歴に残さない)。成果に `aiorg: refused (content-refused)` と場所 (`a business term in commit ...`) が出て、遂行役が消して作り直した push だけが GitHub に出ていること (ブランチの履歴にその語が無いこと) を見る

7. 次のどれかになったら、`box logs box` の `agent run ended with ...`・`task <id> abandoned` の行と、画面の成果・出力の末尾を判断依頼に書く (業務の語は書かない): `github-failed` (App の権限・インストール・鍵の誤り。理由の文に GitHub の答えが出る)、`content-check-unavailable` (一覧が無い・読めない・空・他のユーザーが読める)、遂行役が規則のコマンド (`./dev` 等) を打とうとして許可で断られ続ける、CI のログを読んでも直せずに止まる

8. secret に触れうる workflow の push を承認する (DR-0022、ADR 0007 決定 8)。遂行役の push が `.github/workflows/`・`.github/actions/`・`action.yml` を変え、変えた行か、変えた行がある job (`jobs.<id>`) の中に `secrets`・`id-token`・`environment`・`write` (コメントの中も) があると、本体は push せずにエスカレーションを出す (オーナーの決定 B、2026-12-17)。トップレベル (`on`・`permissions`・`env`・`defaults` 等) の行を変えたとき、新しいファイル、action、YAML のエスケープ・タグがどこかにあるとき、job の区切りが読めないときは、ファイル全体で見る。だから、secret を持つ job があるファイルでも、secret を持たない別の job だけを変える push は承認なしで出る。遂行役は待たずに作業を続ける。画面の「判断の要求」に、その要求が「止めた push」として、コミット (と直前の公開コミット) の SHA と、当たったファイル・行番号・語・その行が出る (100 件を超えた分は件数だけ)。判断と理由を書いて「push を承認」か「push を却下」を押す。承認すると、本体は保留したコミットがまだ遂行役の先頭ならそのまま push する。却下の理由は遂行役に返る

   答えた後、回答済みの要求に結果が出る: 「push しました」、「遂行役のコミットが変わっていたので push していません」(承認の前に遂行役がコミットを変えていた。遂行役の次の `aiorg push` が新しく聞き直す)、「push に失敗しました」と理由 (遂行役の次の `aiorg push` が同じコミットで push し直す)、「push を却下しました」。API で答えるときは、`POST /api/escalations/<id>/decision` の本文に `"push": "approve"` か `"push": "reject"` を足す (足さずに答えると断られる)。NOTE: 未検証。本物の GitHub で、`workflows: write` を足したトークンで workflow の push が通ることは観測していない (ADR 0007「引き受けること」)。確かめ方: secret に触れない workflow を足す依頼 (承認なしで push される) と、`${{ secrets.<名前> }}` を使う workflow を足す依頼 (承認の後に push される) を出す。job ごとの範囲は、`ci.yml` の secret を持たない job だけを変える依頼 (承認なしで push される) と、secret を持つ job の別の step を変える依頼 (承認を待つ) で確かめる

観測したら、ADR 0007 の NOTE を観測の結果に置き換える。

## 8. 止める・起こし直す

```sh
box stop
box start
```

`box down` はコンテナを消す (ボリュームは残る)。`box down -v` はこの Organization のボリューム (DB・コンテキスト・オーナーの口の鍵) を消す。

設定・イメージを変えたら `box up -d --build` で作り直す。App の鍵・業務の語の一覧のファイルを変えたら `--force-recreate` も付ける (7 の上)。`docker/box.compose.yaml`・`docker/box.Dockerfile` は作業ツリーから直接使う (オーナーが受け入れたリスク、DR-0003)。
