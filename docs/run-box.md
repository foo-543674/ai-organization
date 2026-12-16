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

会社の仕事の Organization には、会社用のアカウントで別のトークンを作り、別のディレクトリ (例: `$HOME/.aiorg/<organization>/box.env`) に置く。Organization の間でトークンを共有しない (ADR 0002 決定 2)。

## 2. 箱を操作する短縮を作る (端末を開くたびに)

```sh
export AIORG_BOX_SECRETS="$HOME/.aiorg/default/box.env"
box() { docker compose -f docker/box.compose.yaml -p aiorg-default "$@"; }
```

`-p aiorg-default` が Organization の名前 (ボリュームが分かれる)。別の Organization は名前と `AIORG_BOX_SECRETS` を変え、同時に動かすなら `export AIORG_BOX_PORT=8788` 等で口も変える。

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

設定 (`config/box-claude-agents.example.json`) の `codeRepository` が、Organization のコードのリポジトリ (まず ai-organization 自身、公開) を指している。本体は最初の遂行役の起動の前に、それを箱のボリューム (`/box/code/`) に clone し (GitHub の資格情報は使わない)、Task ごとに作業ツリー (`/box/worktrees/<Task の id>`) を作る。遂行役は作業ツリーのファイルを変え、差分を成果で報告する。コミット・push・テストの実行はしない (ADR 0006)。遂行役の起動のコマンドには、そのための `--setting-sources user`・`--add-dir /box/worktrees`・`Edit`・`Edit(//box/worktrees/**)`・`Bash(git status)`・`Bash(git diff)` が入っている。設定を自分で写しているなら、これらと `codeRepository` を足す (足さなければ、遂行役は今まで通りコードに触れない)。

NOTE: 未検証。本物の Claude Code でこの段が通ることは、まだ観測していない (ADR 0006「引き受けること」の NOTE)。次の手順で確かめる。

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

5. 次のどれかになったら、`box logs box` の `agent run ended with ...`・`task <id> abandoned` の行と画面の出力の末尾を判断依頼に書く: Task が「この仕事は止まっています」になる (許可で断られた等)。成果に差分が無い。作業ツリーに変更が無い。ログに `No worktree:` (clone や取り込みに失敗した。新しい Task は画面に出ないまま `unclaimed` で残る)

観測したら、ADR 0006 の NOTE を観測の結果に置き換える。

## 7. 止める・起こし直す

```sh
box stop
box start
```

`box down` はコンテナを消す (ボリュームは残る)。`box down -v` はこの Organization のボリューム (DB・コンテキスト・オーナーの口の鍵) を消す。

設定・イメージを変えたら `box up -d --build` で作り直す。`docker/box.compose.yaml`・`docker/box.Dockerfile` は作業ツリーから直接使う (オーナーが受け入れたリスク、DR-0003)。
