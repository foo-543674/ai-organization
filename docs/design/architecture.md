# アーキテクチャ

レイヤー構成・依存の方向・外部技術の隔離の正本。依存の規則は `.dependency-cruiser.cjs` が機械検証し、語彙の規則は `eslint.config.js` が検証する。ここに書いた規則のうち機械検証できるものは、そちらが優先する (食い違ったら設定ファイルに合わせてこの文書を直す)。

## レイヤー (営みの起源で分ける)

| レイヤー         | 置き場所              | 起源                                       | 1 文定義                                                                                                                                 |
| ---------------- | --------------------- | ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| domain           | `src/domain/`         | アプリになる前から、組織の営みに必要だった | Task の引き受け、判断の要求、判断と理由、コンテキストの層分けなど、組織が仕事を回すための規則を表す                                      |
| application      | `src/application/`    | アプリにしたから生まれた                   | ユースケースの手順と、永続化・エージェント呼び出し・時刻などの能力をポート (interface) として定める                                      |
| infrastructure   | `src/infrastructure/` | 外界への接続                               | application と domain のポートを、SQLite・エージェントの CLI・ファイルシステムで実装する                                                 |
| interfaces       | `src/interfaces/`     | 外部プロトコル境界                         | HTTP の要求を検証してユースケースに渡し、結果を HTTP の応答に変換する。エージェントが呼ぶ `aiorg` コマンドの引数を HTTP の要求に変換する |
| contract         | `src/contract/`       | 画面とサーバーの約束                       | HTTP の要求と応答の形 (zod スキーマと、そこから導く型) を定める。サーバーと画面の両方が使う                                              |
| composition root | `src/main.ts`         | 起動                                       | 設定を読み、infrastructure の実装をユースケースに渡して HTTP サーバーと配り役を起動する                                                  |
| web              | `web/`                | 画面                                       | オーナーの入口の画面 (React)。サーバーとは contract を通した HTTP だけでつながる                                                         |

帰結:

- リポジトリ (永続化のポート) は application に置く。永続化は組織の営みにはもともと無い。
- Clock のような現実の概念のポートは domain に置く。
- Task の「高々 1 つの Agent が引き受ける」は domain の規則として型で表し、同時に永続化の制約 (SQLite の条件付き更新) でも守る。前者は単一プロセス内の正しさ、後者は並行する実行主体の間の正しさを守る。

## 依存の規則 (アーキテクチャテストで検証)

`.dependency-cruiser.cjs` の `forbidden` が正本。要旨:

- domain は自分以外に依存しない (Node の組み込みモジュール・npm パッケージも使わない)
- application は domain だけに依存する
- interfaces は infrastructure に依存しない (配線は composition root だけが行う)
- contract は zod だけに依存する
- web は src のうち contract だけに依存する
- `node:sqlite` と `node:child_process` は infrastructure だけが使う
- 循環依存・参照されないモジュールを作らない
- ファイル名・ディレクトリ名に禁止語 (Service / Manager / Helper / Utility / Processor / Worker / Engine) を使わない

## 外部技術の隔離 (捨てやすさ)

| 技術                                       | 性質           | 戦略            | 影響範囲                                                                                                                                                                                                                                                                                                                                                                                                           |
| ------------------------------------------ | -------------- | --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| SQLite (`node:sqlite`)                     | 永続化         | C: レイヤー分離 | `src/infrastructure/sqlite/` だけ。application のリポジトリのポートの実装を差し替えれば移行できる                                                                                                                                                                                                                                                                                                                  |
| エージェントの CLI (Claude Code、Codex 等) | 外部プロセス   | A: アダプタ     | `src/infrastructure/agents/` のアダプタだけ。application の `AgentLauncher` のポートを実装する。CLI ごとの差は設定ファイルの起動のコマンドに閉じる。CLI そのものは箱の実行用イメージ (`docker/box.Dockerfile`) に版を固定して入れる。`pnpm-lock.yaml` の外なので `./dev pnpm audit` は見ない。版を上げるときに、その版の公開の脆弱性情報を確かめて Dockerfile の 1 行を変える (ADR 0004 決定 6)                    |
| zod                                        | 境界の検証     | B: import 制限  | `src/contract/` と `src/interfaces/` と `src/infrastructure/config/` (設定ファイルの検証)                                                                                                                                                                                                                                                                                                                          |
| React                                      | UI             | B: import 制限  | `web/` だけ                                                                                                                                                                                                                                                                                                                                                                                                        |
| Node の HTTP (`node:http`)                 | プロトコル境界 | C: レイヤー分離 | `src/interfaces/http/` と `src/main.ts`                                                                                                                                                                                                                                                                                                                                                                            |
| git (CLI)                                  | コードの clone | A: アダプタ     | `src/infrastructure/code/` だけ (本体が clone・取り込み・作業ツリーを作る)。application と domain は git を知らない (起動役が作業ツリーを用意する)。遂行役が打つ git は、エージェントの CLI の許しの規則と起動役が渡す環境変数で絞る (ADR 0006)。箱のイメージの apt の `git` (bookworm の版の範囲) を使う。別の VCS に替えるなら、このディレクトリと遂行役の許しの規則を替える                                     |
| Perl (`SO_PEERCRED`)                       | 接続元の確認   | A: アダプタ     | `src/infrastructure/peer-credentials/` だけ。Unix ソケットから資格情報を読む関数を差し替える (ADR 0003「実装で決めたこと」の 3)                                                                                                                                                                                                                                                                                    |
| tini                                       | 箱の PID 1     | C: レイヤー分離 | `docker/box.Dockerfile` の `ENTRYPOINT` だけ。アプリのコードは知らない。別の init に替えるならその 1 行 (ADR 0004 決定 2)                                                                                                                                                                                                                                                                                          |
| `actions/create-github-app-token`          | CI の認証      | C: レイヤー分離 | `.github/workflows/acceptance.yml` の 1 つの手順だけ (受け入れの判定の App のトークンを作る。`docs/remote-acceptance.md`「判定の発行元」)。アプリのコードは知らない。コミット SHA で固定する (v3.4.0)。`pnpm-lock.yaml` の外なので `./dev pnpm audit` は見ない。版を上げるときに、その版の公開の脆弱性情報を確かめて SHA を変える。替えるなら、App の鍵で JWT を作りインストールのトークンを求める手順に置き換える |

依存を足すときは、この表に行を足し、戦略と影響範囲を書く。

## 実行の形 (オーナーの PC でどう動かすか)

オーナーの裁定 (`.contexts/decision-requests.md` DR-0001、2026-12-14) と、それを具体化した決定 (2026-12-14)。理由と代替案は [`.contexts/adr/0001-run-app-in-container.md`](../../.contexts/adr/0001-run-app-in-container.md) と [`.contexts/adr/0002-box-per-organization-and-choreography.md`](../../.contexts/adr/0002-box-per-organization-and-choreography.md)。

### 置き場所

| 置き場所                      | 何が動くか                                                                                                                                          | 誰が起動するか                                                 |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| 箱 (Organization ごとに 1 つ) | その Organization の本体 (サーバー・イベントの表・配り役)、エージェントのプロセス (窓口も含む)、rootless Podman、Playwright と画面なしの Chromium   | ホストの Docker Compose (または podman)。ログイン時            |
| 箱のボリューム                | コンテキストと作業の clone、SQLite                                                                                                                  | 箱と一緒に作る                                                 |
| 箱の秘密                      | その Organization の GitHub App の秘密鍵、エージェントのトークン                                                                                    | オーナーが箱ごとに用意する                                     |
| 箱の中の作業用のコンテナ      | 作業ごとに分けたい開発イメージ・DB 等                                                                                                               | 箱の中の rootless Podman (エージェントが作る)                  |
| 画面のコンテナ (1 つ)         | オーナーが見る 1 つの画面。各箱の本体から依頼・判断の要求・進み具合を内部ネットワークの HTTP で集める。AI の認証を持たない決まったプログラム        | ホストの Docker Compose (または podman)。ログイン時            |
| ホストの起動役 (ブラウザ係)   | 箱の本体の口を定期に見て「オーナーのアカウントで要るブラウザ作業」を取り、ブラウザの道具だけを許した Claude Code をホストで起動し、結果を本体に返す | ホストのログイン時。当面は作業ツリーから直接起動する (DR-0003) |
| ホストの Chrome               | AI 専用のプロファイル (会社用・個人用、Google アカウントの同期なし)。ログイン (SSO・パスキー) はオーナーが手で行う                                  | オーナー                                                       |

### 箱の条件

特定の端末の道具に依らず、次の条件を満たすものを箱と呼ぶ。

- オーナーの資格情報 (ホストの `~/.ssh`、クラウドの資格情報、エージェントのホスト側の設定・資格情報のディレクトリ `~/.claude` 等) を入れない
- docker.sock (Docker / Podman のホストの API) をどのコンテナにも渡さない。アプリはホストの API に触らない
- 中で作るコンテナは rootless Podman で作る
- GitHub へは、その Organization の GitHub App のトークンだけで届く
- 個人の仕事と会社の仕事で、GitHub App・エージェントのアカウント・ボリュームを共有しない
- エージェントの認証は、ホストのログイン状態を使わず、箱用に別に用意して環境変数で渡す。Claude Code・Codex・Antigravity のどれでも同じ手順 (箱の秘密 → 環境変数 → 設定ファイルの `passEnv` で許したものだけがエージェントに届く) にする
- エージェントが成果物の動作確認 (テスト・画面の確認) を箱の中で済ませられる道具を入れる。オーナーにコマンドの実行を頼む形にしない

### 通信の向き

| 向き                                | 経路                                                                                                                                             | 用途                                                            |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------- |
| 箱の中のエージェント → その箱の本体 | Unix ドメインソケットの上の HTTP (`aiorg` コマンド)。身元は `SO_PEERCRED` で引く (下の「本体の API の認証」)                                     | Task の引き受け・判断の要求・成果の報告・コンテキストの書き足し |
| 画面のコンテナ → 各箱の本体         | 内部ネットワークの HTTP。オーナーの口はエージェント用のソケットと別の TCP の口で、画面のコンテナだけが持つ鍵を求める (下の「本体の API の認証」) | 依頼を渡す、判断の要求・進み具合を集める                        |
| ホストの起動役 → 各箱の本体         | HTTP (ホストから箱へだけ)                                                                                                                        | ブラウザ作業を取る、結果を返す                                  |
| 箱 → ホスト                         | なし                                                                                                                                             | 箱の中からホストの起動役や Docker の API を呼ぶ経路を作らない   |

### 協業の仕組み (本体の中)

- エージェント同士は直接話さない。出来事は本体のイベントの表 (SQLite の `events`) に書き、配り役 (`src/application/dispatch-events.ts`、LLM を使わない) が、そのイベントを合図にする Role (`docs/design/roles.yaml` の `starts_when`) のエージェントを起動する。1 つの Task の中は 1 つのエージェントが進める
- 動き出すきっかけは 3 種: 出来事 (依頼・判断の要求・判断の記録) / 時刻 (本体の中のタイマーがイベントを書く) / 状態 (本体が定期に GitHub 等を見て、変わったらイベントを書く)。いま実装しているのは出来事だけで、依頼で書く `unclaimed-task-exists`、判断の要求で書く `escalation-raised`、判断の記録で書く `decision-recorded`
- 出来事とそのイベントは 1 つのトランザクションで書く (Task とその `unclaimed-task-exists`、Escalation とその `escalation-raised`、Decision とその `decision-recorded`)。Escalation を出せるのは、その Task を引き受けていてまだ終えていない Agent だけで、この条件は SQL の条件付きの書き込みでも守る。Decision は 1 つの Escalation に 1 回だけ記録できる (条件付きの更新)
- 配り役は `unclaimed-task-exists` だけ、Task がまだ誰にも引き受けられていないときに限って配る。`escalation-raised` と、`decision-recorded` のコンテキスト管理役へは Task の状態によらず配る。`decision-recorded` の遂行役へは、新しい Agent を起動せず、下の「判断を待つ Task の再開」の条件で、Escalation を出した Agent を再開する。窓口 (`front-desk`) のエージェントは設定しなくてよい (NOTE: provisional。判断の要求を並べるのは今は画面 (決まったプログラム) で、窓口のエージェントに頼むことはまだない)
- エージェントの起動のコマンドは設定ファイル (`AIORG_CONFIG` が指す JSON、検証は `src/infrastructure/config/`) で Role ごとに選ぶ (例: `["claude", "-p"]`、`["codex", "exec", "-"]`)。アダプタはシェルを介さず argv で、起動ごとに割り当てた OS のユーザーとして起動し (下の「本体の API の認証」)、仕事の説明を標準入力に渡し、Task の id・Agent の id (知らせるだけで、身元の判定には使わない)・本体のソケットのパス (`AIORG_API_SOCKET`) を環境変数で渡す。環境変数は設定の `passEnv` で許した名前だけをサーバーから引き継ぐ (PATH を許さないときは標準の PATH を使う。引き継いだ値は、ログに出すエージェントの出力から伏せる)。エージェントが終わったら、そのプロセスグループに残ったプロセスも止める。本物のエージェントと仮のエージェント (`scripts/agents/fake-executor.sh`、`scripts/agents/fake-context-curator.sh`) の差は設定の値だけ
- エージェントは `aiorg claim` / `aiorg escalate` / `aiorg report` / `aiorg context add` (`bin/aiorg` → `src/interfaces/cli/`) で本体を呼ぶ。同じ Task を 2 つ目のエージェントが引き受けようとしたら、認可 (下の「本体の API の認証」) で 403 で断り、認可を通った後も引き受け済みなら 409 で断る。遂行役は自分で判断できないことを `aiorg escalate --question "<何のための判断か>"` で Escalation にし、報告せずに終わる (答えがそろったら下の「判断を待つ Task の再開」で続ける)
- 判断を待つ Task の再開 (AI の判断、2026-12-15。理由と代替案は [`.contexts/adr/0005-resume-after-decision.md`](../../.contexts/adr/0005-resume-after-decision.md)): `decision-recorded` で、その Escalation を出した遂行役が、同じ Agent の id で同じ Task を続ける (新しい Task にしない。OS のユーザーは起動ごとに新しく割り当てる)。Task にまだ答えられていない Escalation があれば再開せず、全て答えられたときに 1 回だけ再開する。再開は、その Agent の前の起動が終わってから始め、始める直前に Task がまだその Agent に引き受けられていて答えられていない問いが無いことを確かめ直す (同じ Agent の起動を重ねない)。仕事の説明には、依頼、その Task の全ての Decision (問い・判断・理由、古い順)、コンテキストの場所を入れる。再開した遂行役は引き受け直さず (認可は `claim` を断る)、判断に従って `aiorg report` するか、まだオーナーにしか決められないことがあれば `aiorg escalate` して止まる
- 結果なしで終わった Task (同 ADR 0005): 遂行役の起動 (新しい Task の起動と再開の起動) が終わった時点で、Task がまだその Agent に引き受けられていて、完了しておらず、その起動の間にその Agent が Escalation を出していなければ、Task を `abandoned` にする (SQL の条件付きの更新)。終わり方 (`ended-without-result` / `failed` / `timed-out` / `not-started`) と、出力の末尾 (起動役が `passEnv` の値を伏せた後の、最後の 2000 文字) を記録し、画面の「誰が何を進めているか」に出す。`abandoned` は終わりの状態で、配り直さない (オーナーが同じ依頼をもう一度出す)。後から来た報告・Escalation は 409 `abandoned` で断る。引き受けの前に終わった起動の Task は `unclaimed` のまま残る (下の「イベントの再配信」)。本体を止めるときも同じ規則で片付けてから DB を閉じる
- コンテキスト管理役は `decision-recorded` で起動し、仕事の説明で Decision (依頼・判断が要ったこと・判断・理由) と層の一覧を受け取り、理由を層に分けて `aiorg context add --layer <層の id> --text <文>` で書き足す。書き足しの先は本体が層から決める (`docs/design/context-layers.yaml` の持ち主と `write_policy`。domain の定数と一致することを `tests/design-docs.test.ts` が確かめる): `one-off` は本体の SQLite にだけ残す、組織の層は組織のコンテキストへすぐ反映する、オーナーの層はオーナーのコンテキストの手元の写しに書き、push の前で止めて画面に差分を出す。コンテキスト管理役は push しない。組織の層の書き足しには出典 (依頼・判断が要ったこと・判断・理由) を付け、オーナーの層の書き足しには付けない (組織の具体をオーナーのリポジトリへ持ち込まない、`split_rules`)
- 遂行役の仕事の説明と環境変数 (`AIORG_CONTEXT_ORGANIZATION_DIR`、`AIORG_CONTEXT_OWNER_DIR`) には Context の場所が入り、遂行役は判断の前に読む
- Task の作業ツリー (AI の判断、2026-12-16。理由と代替案は [`.contexts/adr/0006-task-worktrees.md`](../../.contexts/adr/0006-task-worktrees.md)): 設定に Organization のコードのリポジトリ (`codeRepository`。clone の元の `https://` か `file:///` の URL と、ブランチ・clone・作業ツリーの置き場所) があれば、本体が箱のボリュームに bare の clone を 1 つ持ち (GitHub の資格情報を使わない)、遂行役の起動 (新しい Task と再開) の直前に、その Task の作業ツリー (`<作業ツリーの置き場所>/<Task の id>`) を用意する。新しい Task はブランチを取り込んだ先頭から作り、再開は同じ作業ツリーを使う。作れなければ遂行役を起動しない (`not-started`)。作業ツリーは起動の間だけその起動のユーザーに貸し出し (中身をたどらずにそのユーザーの持ち物にする。ハードリンクは除く)、起動が終わったらユーザーをプールに返す前に一番上を本体の `0700` に戻す。だから他の Task の遂行役は、起動の間も間でも届かない。遂行役の git は、起動役が環境変数で渡す git のディレクトリ (clone の中の管理ディレクトリ。本体の持ち物) と、hook・fsmonitor を外した設定だけを使い、作業ツリーの `.git` のファイルやホームの設定を読まない (`passEnv` は `GIT_` で始まる名前と `AIORG_WORKTREE` を上書きできない)。本体が走らせる git には本体の環境変数を渡さない。遂行役は作業ツリーのファイルを変え、引数なしの `git status`・`git diff` で確かめ、差分を成果で報告する。コミット・push・テストの実行はしない。片付けは本体の起動時に、`claimed` でない Task の作業ツリーを消す (`src/infrastructure/code/task-worktrees.ts`)。コンテキスト管理役には作業ツリーを渡さない
- `aiorg` を使う Role の仕事の説明には、打ち方を書く: 1 回の呼び出しに `aiorg` を 1 つ、例と同じ形で打ち、リダイレクト・パイプ・`&&`・`||`・`;` で繋がない。Task・判断の要求の id は環境変数が渡すので引数に付けない。引用した文の中で行を `#` で始めない (許可で断られる)。許可で断られたら例の形に直して打ち直す。遂行役は成果を Write の道具で起動のホームの `artifact.md` に書き、`aiorg report --artifact-file <絶対パス>` で渡す (`aiorg` は起動のユーザーとして、私的な `HOME` の直下の、`.` で始まらない自分の通常のファイルだけを読む。本体はエージェントが渡したパスを開かない)。本体が断ったら、引数の誤り (`invalid-request`・`payload-too-large`) だけ直して打ち直す。例は Role の許可の規則 (`config/box-claude-agents.example.json` の `--allowedTools`) に当たる形にする (観測と理由は ADR 0005「観測して決めたこと」)
- NOTE: provisional。コンテキストの置き場所は、設定 (`contexts.organization` / `contexts.owner`、既定は作業ディレクトリの `contexts/` の下。本体のデータのディレクトリの外に置き、エージェントのユーザーには読み取りだけで見せる) で指す手元のディレクトリで、層ごとに `<層の id>.md` へ追記する (`src/infrastructure/context/file-context-store.ts`)。git の clone・commit・push はまだしない。ファイルへの追記と SQLite への記録は 1 つのトランザクションではない (間で落ちると、記録の無い追記が残る)。差し替え方: `src/application/context-store.ts` のポートを、リポジトリの clone に commit する実装に替える
- 開発中の `./dev serve` (開発イメージの中でサーバーを動かす) は開発用の入口。箱は下の「箱の実行用イメージ」で起こす

### 箱の実行用イメージ

AI の判断 (2026-12-15)。理由と代替案は [`.contexts/adr/0004-organization-box-image.md`](../../.contexts/adr/0004-organization-box-image.md)。オーナーが打つ手順は [`../run-box.md`](../run-box.md)。

- イメージは `docker/box.Dockerfile` の `box` の段 (開発イメージと別。基のイメージは同じ)。PID 1 は tini で、本体は箱の root (既定のケーパビリティだけ) で動く。アプリは `/app`、箱のボリュームは `/box` (作業ディレクトリ。DB・オーナーの口の鍵・ソケット・コンテキスト・エージェントのホーム)、設定は `/etc/aiorg/config.json` (読み取りだけ)
- 箱では起動時の点検 (上の「本体の API の認証」) を、エージェントの設定の有無によらず待ち受けの前に走らせる (`AIORG_ISOLATION_CHECK=always`。通ると `agent isolation check: ok`)。失敗したら起動しない
- 箱は `docker/box.compose.yaml` で、Organization ごとに compose のプロジェクト名 (`-p aiorg-<organization>`) を分けて起こす。口は `127.0.0.1` だけ。docker.sock・ホストのホーム・`privileged`・`cap_add` を使わず、`no-new-privileges` を付ける
- 箱の秘密は、オーナーが用意するホストの env ファイル (`AIORG_BOX_SECRETS`。リポジトリの外、0600) で、compose の `env_file` から本体の環境変数になり、設定の `passEnv` で許した Role のエージェントにだけ届く。Claude Code は `claude setup-token` で作るトークンを `CLAUDE_CODE_OAUTH_TOKEN` で渡す (`--bare` では読まれないので使わない)
- エージェントの CLI は Claude Code (版を固定) をイメージに入れる。権限のモードは Role ごとに要る道具だけを許す: `claude -p --permission-mode dontAsk --add-dir /box/contexts --tools <道具> --allowedTools <許すコマンド>` で、Bash は Role の `aiorg` の操作だけ、遂行役の Write は起動のホームの成果のファイルだけ (`Edit(~/artifact.md)`。`config/box-claude-agents.example.json`)。遂行役は、これに加えて作業ツリーの読み書き (`--add-dir /box/worktrees`、`Edit`、`Edit(//box/worktrees/**)`) と、引数なしの `git status`・`git diff` を持ち、`--setting-sources user` で作業ツリーの中の `.claude/` の設定を読まない (上の「Task の作業ツリー」、ADR 0006)。`--add-dir` が無いと、作業ディレクトリ (エージェントのホーム) の外のコンテキストは読み取りの道具でも断られる (ADR 0004「観測して決めたこと」1)。仮のエージェント (`config/box-fake-agents.example.json`) もイメージに入れ、LLM を呼ばずに箱を確かめられる
- CI (`gates`) で、`box-test` の段の上で結合テスト (`tests/integration/`) を root で走らせ、実行用の段を compose で起こして点検と仮のエージェントの 1 周の依頼を確かめる (`scripts/box/`)。本物の LLM は CI で呼ばない
- 本物の Claude Code で、引き受け・判断の要求・層に分けた書き足しまでが進むことは、オーナーが観測した (2026-12-15、ADR 0004「観測して決めたこと」)。NOTE: 未検証。再開した遂行役の完了と、2 回目の依頼で聞かずに完了することは、本物ではまだ観測していない (ADR 0004「引き受けること」の NOTE と確かめ方)

### 本体の API の認証

オーナーの決定 (2026-12-15)。理由・退けた案・残る穴は [`.contexts/adr/0003-agent-identity-by-os-user.md`](../../.contexts/adr/0003-agent-identity-by-os-user.md)。DR-0007 でオーナーが足した要件 (本体は呼び出しのたびにどのエージェントの操作かを確かめる、エージェントは他のエージェントにもオーナーにもなりすませない、エージェントが操られても仕組みで守る) を満たす方式。

- 箱の中で、エージェントの起動ごとに別の OS のユーザーを割り当て、起動役はそのユーザーに切り替えてエージェントを起動する (コンテナの既定のケーパビリティ `CAP_SETUID` / `CAP_SETGID` の範囲。privileged や権限の追加はしない。NOTE: 未検証。これらが箱の既定に入っていて足りることは箱で観測していない。確かめ方は ADR 0003「引き受けること」の NOTE)。使い回すユーザーは、起動が終わるたびにそのユーザーのプロセスを全て止めてから次に割り当てる
- 本体はエージェントからの要求を Unix ドメインソケットで受け、`SO_PEERCRED` でカーネルが示す呼び出し元のユーザーから、本体が起動のときに持った対応 (ユーザー → エージェント・Role・Task・起動のきっかけのイベント) で身元を引く。要求に書かれた id (環境変数 `AIORG_AGENT_ID` 等) は身元の判定に使わない
- 操作ごとに身元で認可する。遂行役は起動された Task の `claim` / `report` / `escalate` だけ、コンテキスト管理役は自分を起動した Decision への `context add` だけ。範囲外は本体が断る
- 本体の鍵・データは本体のユーザーだけが読める
- オーナーの操作 (依頼・判断の記録) はエージェント用のソケットと別の口にし、画面のコンテナだけが持つ鍵 (相互 TLS 等。具体は実装で決める) を求める
- どのイベントにも、確かめた身元を記録する
- 箱の起動時の点検で、あるエージェントのユーザーから他のエージェントの環境変数・本体 (と PID 1) の環境変数・本体の鍵を読もうとして断られることを確かめる (端末ごとに仕組みが効いていることを確かめる)
- 実装で決めたこと (本体を箱の root で動かし起動役を兼ねる、uid の使い回し、`SO_PEERCRED` を Perl で読む、ホームの消し方、ソケットの権限、オーナーの口の鍵を Bearer の鍵のファイルにする、Context を読み取りだけで見せる、起動時の点検の入口 `bin/aiorg-check-isolation`) とその理由は ADR 0003「実装で決めたこと」
- 閉じ込めの性質 (エージェントのプロセスが設定の範囲の自分の uid・gid で、root でも本体でもなく、補助グループと capability を持たないこと。環境変数がサーバーから `passEnv` で許した名前 (書かないときは PATH と HOME) と起動役が自分で入れるもの (`AIORG_*`・HOME・TMPDIR・PATH と、検査が名前を決めた git の設定の変数) だけであること。箱の秘密 (本体の環境変数)・オーナーの鍵・DB・データのディレクトリ・設定・Context の書き込み・他のエージェントのホームとプロセスに届かないこと。遂行役の Task の作業ツリー (ADR 0006) が、起動の間だけその起動のユーザーのもので、起動の間以外はどのエージェントのユーザーのものでもなく、再開した起動は前の起動が書いたファイルを書けること。他のエージェントが作業ツリーとその一覧に届かず、遂行役が渡された git のディレクトリと clone に書けないこと。遂行役の git (`git status`・`git diff`) が、遂行役が置いた設定 (ホームの設定、書き換えた作業ツリーの `.git`、`.gitattributes` の指す driver) を何も走らせないこと) は、組み立てた本体が実際に起動したエージェントを外 (`/proc`) と内 (仮のエージェントが試す) から確かめる検査 `tests/integration/agent-isolation.test.ts` が決める。サーバーのコードがプロセスを起動してよいファイルは `tests/agent-process-paths.test.ts` が決める。この 2 つが性質の正本で、起動役・ユーザーの使い回し・起動時の点検の実装が変わっても、性質が破れればここで落ちる。どのファイルを保護するかは `docs/remote-acceptance.md`「保護する基準ファイル」(一覧の正本は `.github/CODEOWNERS`)
- 本体を root で動かせない (setuid できない、使う uid が対応していない) 環境では、エージェントを設定すると起動時の点検で起動しない。エージェントを設定しなければ起動する。docker では、`./dev serve` はコンテナの root で動く。`./dev check push` は root で始まり、ユーザーの切り替えが要る結合テストだけを root で走らせ、他の段は `setpriv` で呼んだ人の uid に落として走らせる (rootless Podman はもともと名前空間の root で、呼んだ人に対応する)。uid が 1 つしか対応していない rootless Podman (このリポジトリを開発する AI が動く開発環境 ai-box の中等。入れ子の Podman に複数の uid を対応させるには外側のコンテナで `CAP_SYS_ADMIN` が要り、ai-box はそれを与えていない。オーナーの指摘、2026-12-15。この会話では確かめていない) では、`./dev check push` はユーザーの切り替えが要る結合テストを飛ばして目立つ表示を出し、CI (`CI` が設定されている) では飛ばさずに失敗させる (`scripts/checks/agent-users.sh`)。この形はオーナーが受け入れた (`.contexts/decision-requests.md` DR-0008、裁定 A、2026-12-15)

### 決まっていないこと

決めたらこの表から外し、上に移す。

| 項目                                                         | 現状と候補                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 起動役と閉じ込めの設定の守り方                               | `.contexts/decision-requests.md` DR-0003 (answered: 当面は守らない)。当面はホストの起動役のコード、箱の compose・Dockerfile・seccomp 等を作業ツリーから直接起動し、ホストで開発を手伝う AI が書き換えるとオーナーの確認なしに効く (オーナーが受け入れたリスク)。書き換えが落ち着いたとき (安定して動き始めたとき)、DR-0003 の A〜C から守り方を選び直す                                                                                                                                                                                                                                                                       |
| 箱の中の作業用コンテナと画面の確認の道具                     | `.contexts/decision-requests.md` DR-0010 (open)。「箱の条件」の rootless Podman と画面なしの Chromium は、実行用イメージにまだ入れていない (ADR 0004「引き受けること」)。箱の中で動かすには、箱の守り (seccomp・`/proc` の覆い・ユーザー名前空間) を緩めるかの判断が要る。rootless Podman を箱の中で動かすのに要る権限は未検証。ADR 0003 の代替案の観測 (crun が新しい `/proc` をマウントできない) は ai-box の中のものと考えられる                                                                                                                                                                                           |
| Codex・Antigravity の認証の渡し方                            | 未調査。決定 1 (どれでも同じ手順で渡せる) を満たすか確かめる。実行用イメージには Claude Code だけを入れた (ADR 0004 決定 6)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ネットワークの制限                                           | `.contexts/decision-requests.md` DR-0009 (open)。候補: 公式の dev container の `init-firewall.sh` のように、箱の外向きの通信を許可した宛先に絞る (`NET_ADMIN`・`NET_RAW` の権限が要る、https://code.claude.com/docs/en/devcontainer 、2026-12-14 に読んだ)。いまの実行用イメージと compose は絞っていない                                                                                                                                                                                                                                                                                                                     |
| 本体の API の認証で残ること                                  | エージェントから本体への認証とオーナーの口の分け方は決めて実装した (上の「本体の API の認証」、ADR 0003)。未決: 画面のコンテナとオーナー (画面を開いている人) の間の認証 (NOTE: provisional。画面のコンテナができるまでブラウザが鍵を持つ)。画面のコンテナと本体の間を相互 TLS にするか (いまは暗号化しない Bearer の鍵)。ホストの起動役 (ブラウザ係) から本体への認証。GitHub 上の操作をエージェントごとに区別すること (GitHub App の鍵と Claude のトークンは箱の中の全エージェントが共有するので、GitHub 上ではどのエージェントの操作も App の名前で記録される。区別するには GitHub への書き込みを本体経由にする設計が要る) |
| GitHub App のトークンの範囲と、オーナーのリポジトリへの push | GitHub へは App のトークンだけで届くと決めた。トークンをどのリポジトリ・権限に絞るか、[`domain.md`](domain.md)「コンテキストの更新」の push の前に止まる経路をどう作るかは未決                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ブラウザ係の口                                               | ホストの起動役が本体から取る「ブラウザ作業」の形 (どの Role が出すか、結果の形)、Claude in Chrome の許可の規則の置き場所は未決。`CLAUDE_CONFIG_DIR` でのアカウントの分け方は手元で未検証                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| イベントの再配信                                             | いまの配り役は「高々 1 回」配る。エージェントが失敗したイベントを配り直すか、何回までかは未決 (`src/application/dispatch-events.ts` の `NOTE: provisional`)。遂行役が結果なしで終えた Task は `abandoned` で止める (ADR 0005) が、引き受けの前に終わった起動の Task は `unclaimed` のまま残る                                                                                                                                                                                                                                                                                                                                 |

## エラーの扱い

- 呼び出し側が予測できる失敗 (入力の不正、すでに引き受けられている Task 等) は `Result` で返す。domain では `throw` を lint で禁止している。
- 例外はバグと、回復できない外界の故障 (DB ファイルが開けない等) だけに使う。
- infrastructure の例外は application の境界でドメインの言葉のエラーに変換する。HTTP のステータスコードへの変換は interfaces が行う。
