# ADR 0004: Organization の箱の実行用イメージと、本物のエージェントの起動の形

| 項目       | 内容                                                                                                                                                                                      |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 状態       | 採用 (AI の判断、2026-12-15。設計と原則から導けるものだけを決めた。オーナーの価値判断が要るものは `.contexts/decision-requests.md` DR-0009・DR-0010)。ブランチ `feat/org-box-image`       |
| 日付       | 2026-12-15                                                                                                                                                                                |
| 関係       | [ADR 0002](0002-box-per-organization-and-choreography.md) の箱 (決定 5・6) と [ADR 0003](0003-agent-identity-by-os-user.md) の「実装で決めたこと」1・9 を、実行用イメージと起動の形にする |
| 規則の本文 | `docs/design/architecture.md`「実行の形」の「箱の実行用イメージ」(ここには転記しない)。オーナーが打つ手順は [`docs/run-box.md`](../../docs/run-box.md)                                    |

## 問い

`docs/plan/mvp-loop-skeleton.md` の順序 2 (遂行役とコンテキスト管理役を本物のエージェントにする) の前提として、`docs/design/architecture.md`「決まっていないこと」のうち次に答える: 箱の実行用イメージ (開発イメージと分けるか、PID 1、起動の形、版の固定)、Claude Code の認証の渡し方、エージェントの権限のモード。ネットワークの制限と、箱の中の作業用コンテナ (rootless Podman)・画面の確認 (画面なしの Chromium) の権限は、価値判断が要るので判断依頼に回した。

## 決定

1. **開発イメージと分けた実行用イメージを作る** (`docker/box.Dockerfile`)。段は `build` (依存を入れてサーバーと画面をビルドし、本番用の依存だけを別に入れる)、`box` (実行用)、`box-test` (`box` の上にテストの道具とソースを足し、結合テストを走らせる)。基のイメージは開発イメージと同じ `node:24.24.0-bookworm-slim`
2. **PID 1 は tini**。本体は tini の子として箱の root (コンテナの既定のケーパビリティだけ) で動く。ユーザーは設定しない。エンジン (`--init`) に頼らずイメージに入れるので、docker・podman・compose のどれで起こしても同じになる
3. **箱では起動時の点検 (ADR 0003 決定 7) を必ず走らせる**。環境変数 `AIORG_ISOLATION_CHECK=always` をイメージに入れ、エージェントを設定していなくても待ち受けの前に点検し、失敗したら起動しない。通ったら `agent isolation check: ok` を出す。開発の `./dev serve` は今まで通り (`when-agents`: エージェントを設定したときだけ)
4. **置き場所**: アプリは `/app` (読み取りだけで使う)、箱のボリュームは `/box` (作業ディレクトリ。DB・鍵・ソケット・コンテキスト・エージェントのホーム)、設定は `/etc/aiorg/config.json` (ホストのファイルを読み取りだけでマウント)。画面のファイルは作業ディレクトリでなくビルドした本体の場所から引く
5. **箱は compose で起こす** (`docker/box.compose.yaml`)。Organization ごとに compose のプロジェクト名 (`-p aiorg-<organization>`) を分け、ボリュームを分ける。口は `127.0.0.1` だけに出す。docker.sock・ホストのホーム (`~/.claude`・`~/.ssh` 等) はマウントしない。`privileged`・`cap_add` を使わず、`no-new-privileges` を付ける
6. **エージェントの CLI は Claude Code をイメージに入れ、版を固定する** (`@anthropic-ai/claude-code@2.1.347`。この版の `--help` で下の 8 の指定があることを確かめた)。Codex・Antigravity は認証の渡し方が未調査なので、まだ入れない (`docs/design/architecture.md`「決まっていないこと」に残す)
7. **Claude Code の認証**: オーナーが `claude setup-token` で箱用のトークンを作り、ホストのファイル (箱の秘密。リポジトリの外、0600) に `CLAUDE_CODE_OAUTH_TOKEN=...` と書く。compose の `env_file` (`AIORG_BOX_SECRETS`) で本体の環境変数になり、設定の `passEnv` に挙げた Role のエージェントにだけ届く。compose の `secrets` (ファイル) にしないのは、エージェントへの経路が環境変数 (`passEnv`) で、本体が読み直す仕組みを足さずに済むため。箱の秘密は `passEnv` に挙げていないものも含めて本体 (と PID 1 の tini) の環境に入るので、起動時の点検に、エージェントのユーザーから本体と PID 1 の `/proc/<pid>/environ` を読もうとして断られる段を足した (`src/infrastructure/agents/check-agent-isolation.ts`。ADR 0003 決定 7 の点検を、決定 4 の「本体の鍵・データ」に加えて本体の環境にも広げた)。NOTE: 未検証。この段が箱で通ることは、CI の「Box integration tests」「Box smoke test」で初めて確かめる
8. **エージェントの権限のモード**: Role ごとに、要る道具だけを許す。`claude -p --permission-mode dontAsk --no-session-persistence --tools <使える道具> --allowedTools <許すコマンド>` にし、遂行役は `Read,Grep,Glob,Bash` のうち Bash は `aiorg claim` / `aiorg report` / `aiorg escalate` だけ、コンテキスト管理役は `Read,Bash` のうち Bash は `aiorg context add` だけ (`config/box-claude-agents.example.json`)。`dontAsk` は許していない操作を確認せずに断る (`-p` では確認に答える人がいない)
9. **CI で箱のイメージを確かめる** (`.github/workflows/ci.yml` の `gates`): `box-test` をビルドしてコンテナの root (既定のケーパビリティ) で結合テスト (`tests/integration/` の全部。1 周と認証) を走らせる (`scripts/box/integration.sh`。ユーザーを切り替えられなければ失敗する)。実行用の `box` を compose で起こし、起動時の点検が通ったことと、仮のエージェントで依頼が完了することを確かめる (`scripts/box/smoke.sh`)。本物の LLM は CI で呼ばない
10. **仮のエージェントのスクリプトも実行用イメージに入れる** (`/app/scripts/agents/fake-*.sh`、`config/box-fake-agents.example.json`)。オーナーが LLM を呼ばずに、その端末で箱が動くこと (起動時の点検を含む) を先に確かめられるようにする

## 理由

- **分ける (1)**: 開発イメージは検査の道具 (shellcheck・pnpm・型検査) を持ち、`./dev` が呼んだ人の uid で動かす前提で作ってある。箱は本番の形 (root で起き、エージェントの CLI を持つ) で、変える理由が違う (偶然の一致の同一視をしない)。基のイメージは同じにして、開発と箱で Node と OS の差を作らない
- **tini (2)**: `./dev serve` で node が PID 1 のとき、エージェントが置き去りにした子孫が回収されずにゾンビが残ることを観測した (2026-12-14、`docs/design/architecture.md` の旧「決まっていないこと」)。本体はエージェントのプロセスグループを止めるが、グループを抜けた子孫は PID 1 に付く
- **点検を必ず走らせる (3)**: 決定 7 は「箱の起動時」に確かめるもので、設定にエージェントがあるかに依らない。エージェントを設定せずに起こした箱へ、後から設定を足して再起動するときにも、同じ点検が前もって通っていることになる
- **要る道具だけを許す (8)**: `--dangerously-skip-permissions` (`bypassPermissions`) は、箱の中でそのユーザーに届くもの (エージェント自身のトークンを含む) を何にでも使える。MVP の 1 周の段は `aiorg` と読み取りだけで進められるので、Role の責務 (`docs/design/roles.yaml`) より広い権限を渡す理由がない。依頼の中身や読んだコンテキストに仕込まれた指示 (プロンプトインジェクション) で操られても、使えるのは許したコマンドだけになる。判定するのはモデルでなく CLI で、本体の認可 (ADR 0003 決定 3) と重ねる
- **CI で箱を確かめる (9)**: このリポジトリを開発する ai-box では uid を 1 つしか使えず、箱を起こせない (DR-0008)。箱の OS とパッケージの上で、ユーザーの切り替え・`SO_PEERCRED`・点検が効くことを確かめられるのは CI の docker (root、全ての uid) だけ

## 代替案

| 案                                                                | 退けた理由                                                                                                                                                                                                    |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 開発イメージに Claude Code を足し、箱にも同じイメージを使う       | 箱に検査の道具とソースの全部が入り、開発の都合 (呼んだ人の uid で動かす) と箱の都合 (root で起きる) が 1 つのファイルに混ざる                                                                                 |
| compose の `init: true` で PID 1 を置く                           | podman・`docker run` で起こすときに付け忘れると回収されない。イメージに入れれば起こし方に依らない                                                                                                             |
| `--dangerously-skip-permissions` (`bypassPermissions`) で動かす   | 上の理由 (8)。今の段に要らない権限を渡す。遂行役が本物の作業 (ファイルを作る、テストを走らせる) をするときに、要る道具を足して決め直す                                                                        |
| `--allowedTools` だけで `--tools` を絞らない                      | 許可の規則に当たらない道具は `dontAsk` で断られるが、道具の一覧に出ているとモデルが試して失敗を繰り返す。使えない道具は見せない                                                                               |
| トークンを compose の `secrets` でファイルとして渡し、本体が読む  | エージェントへの経路は環境変数 (`passEnv`) と決めてある (`docs/design/architecture.md`「箱の条件」)。本体がファイルを読んで環境変数に移す仕組みを足すことになる。ファイルにしても本体 (root) が読める点は同じ |
| CI で結合テストを開発イメージだけで走らせ、箱のイメージは作るだけ | 箱の OS・パッケージ・置き場所 (`/app`・`/box`) で、点検と 1 周が通ることを確かめられない                                                                                                                      |

## 引き受けること

- 箱の中の全てのエージェントが同じ Claude のトークンを持つ (ADR 0003「引き受けること」の通り)。エージェントは自分の環境変数のトークンを読める。`--tools` と `--allowedTools` で Bash を `aiorg` に絞っているので、今の設定では `env` 等で読んで外へ送るコマンドは許していない。外向きの通信は絞っていない (DR-0009)
- 「箱の条件」のうち、rootless Podman と画面なしの Chromium (エージェントが成果物の動作確認を箱の中で済ませる道具) はまだイメージに無い (DR-0010)。今の 1 周の段はこれらを使わない
- 実行用イメージの版の固定は、基のイメージ (タグ) と Claude Code の版だけ。apt のパッケージ (tini・git・ca-certificates) は bookworm の版の範囲で動く
- NOTE: 未検証。本物の Claude Code (この版) が、新しいホーム (割り当てのたびに消す) と `CLAUDE_CODE_OAUTH_TOKEN` だけで `-p` を最初の質問なしに動かせること、`--allowedTools` に挙げたコマンドの形 (`Bash(aiorg report *)` 等) で実際の呼び方が許されること、1 周の自分の段を `aiorg` だけで進められることは、まだ観測していない (CI は本物の LLM を呼ばない。ai-box では箱を起こせない)。確かめ方: [`docs/run-box.md`](../../docs/run-box.md) の手順で 1 周を回し、`docker compose ... logs box` にエージェントの失敗 (`agent run ended with ...`) が出ないこと
- NOTE: 未検証。このブランチの箱のイメージのビルド・結合テスト・compose の起動は、まだ一度も通していない (ai-box の中の podman では、実行用の段の `apt-get` が uid を切り替えられず止まる。ビルドの段 (`tsc` と `vite build`) は通った)。最初に通すのは CI。確かめ方: このブランチの PR の CI の `gates` の「Box integration tests」「Box smoke test」の段

## 見直しのきっかけ

- 遂行役に本物の作業 (ファイルを作る、テストを走らせる、GitHub を触る) をさせる段に進む (権限のモードと道具を決め直す。DR-0009・DR-0010 と一緒に)
- Codex・Antigravity を使う (イメージに入れ、認証の渡し方を同じ経路で確かめる)
- 起動時の点検が、ある端末の箱で失敗する
- Claude Code の版を上げる (`--tools`・`--allowedTools`・`--permission-mode` の挙動を確かめ直す)
