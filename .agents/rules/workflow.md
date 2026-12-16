# 作業の進め方と開発コマンド

AGENTS.md から分けた規則 (AGENTS.md「AGENTS.md の外に置いた規則」)。基準ファイルではないので、AI が承認なしで直してよい。AGENTS.md と食い違ったら AGENTS.md が勝つ。止まる条件と迂回の禁止は AGENTS.md「レビューゲート」にある。

## push 前ローカル検証

### push 前に必ずローカルで全部通す

リモート CI は防壁であって、1 次フィードバックではない。push 前に、そのタスク種別で意味のあるローカル検証を全部通す。AI レビューもリモートではなく手元で、commit / push の直前に走る (AGENTS.md「レビューゲート」)。同種の指摘を 2 ラウンド連続で受けたら、個別修正をやめて全件スイープする。

### タスク種別ごとの最小チェックセット

具体的なコマンドは下の「開発コマンド」。すべて `./dev` を通す。

| タスク種別                       | 最小チェックセット                                                                                                                                                 |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| サーバー・画面の実装変更         | `./dev check push` (format + lint + 型検査 + テスト + アーキテクチャテスト + ビルド + シェルの lint + ゲートのテスト)                                              |
| 小さな修正の途中確認             | `./dev check commit` (format + lint + 型検査) と、該当範囲の `./dev pnpm exec vitest run <path>`                                                                   |
| `docs/design/` の変更            | 関連文書の grep 突き合わせ (概念名・Role の id・Event の id・層の id が `docs/design/*.yaml` と食い違っていないか) と `./dev check push` (YAML の検査テストを含む) |
| git hook・入口・台帳の道具の変更 | `./dev check push` (shellcheck とゲートのテストを含む)                                                                                                             |
| マイグレーションの変更           | `./dev check push` (インメモリの SQLite にマイグレーションを当てる統合テストを含む)                                                                                |

### commit と push の作法

決定的ゲートは作業ツリーを検査するので、commit の時点で未 stage の変更・未追跡のファイルを残さない (残っていると pre-commit が止める。一時的に退けるなら `git stash push --keep-index --include-untracked`)。push は作業ツリーをきれいにし、チェックアウトしているブランチを 1 本ずつ行う (pre-push が止める)。

`git add` と `git commit` は別々のコマンドで実行する (Claude Code hook は commit の直前の staged diff でレビュー記録を確かめるため、`git commit -a` や `git add ... && git commit` は使わない)。

## 自走すべきこと (ユーザーへの依頼禁止)

許可されている読み取り系・調査系コマンドは AI が直接実行する。「実行してください」とユーザーに依頼しない。結果から AI が判断して次に進む。

- リポジトリ状態の確認 (`git status`, `git diff`, `git log`, `git show` 等)
- コードベース調査 (`grep`, `find`, `ls`、ファイル読み込み)
- 開発コマンド (`./dev ...`) による検証
- リモートを作った後: ログ・実行結果の取得 (`gh run list`, `gh run view --log-failed`, `gh pr view`, `gh pr checks` 等)

ユーザーへの依頼が許されるのは、対話的な認証・設定で許可されていないコマンドなど、AI に権限が無い場合に限る。

## コマンドの実行の仕方 (確認のダイアログで止まらない)

許可されていないコマンドを実行すると、人間の確認を待って作業全体が止まる。許可のルールに当たる形で実行する:

- ファイルの作成・編集はエディタの機能 (Claude Code の Edit / Write 等) で行う。`sed -i`・`awk`・`perl -i`・リダイレクト (`>`, `>>`)・heredoc でファイルを書き換えない
- ファイルの読み取り・検索は、AI ツールの読み取り・検索機能か、許可された単独のコマンドで行う
- 1 回の実行に 1 コマンド。`&&` / `;` / `|` / `$(...)` / `cd ... &&` で繋がない。パスはコマンドの引数で渡し、`cd` しない。開発コマンドは `./dev ...` の形で、リポジトリのルートから相対パスで呼ぶ
- 許可されていないコマンドが要るときは、まず許可された手段 (`./dev`、AI ツールの機能) で代えられないか探す。代えられず繰り返し要るなら、`.claude/settings.json` への追加を判断依頼にまとめ、そのコマンドを使わない作業を先に進める

## 開発コマンド

言語のコマンド (node, pnpm, tsc, eslint, vitest 等) は作業環境 (ホスト・AI の実行環境) に入っていない。すべて `./dev` を通して開発イメージの中で実行する。`pnpm` 等が見つからなくても、インストールや直接実行で回避しない。`./dev` が失敗するならその原因を直す。`package.json` の `scripts` は `./dev pnpm run <name>` で呼ぶ便宜であり、git hook と CI は `scripts` ではなく `./dev check` を呼ぶ。

`./dev` は docker と podman のどちらでも動く (`AIORG_CONTAINER_ENGINE` で選べる)。依存が無ければ自分で `pnpm install` する。依存のキャッシュは `.cache/pnpm-store` (追跡しない) に置く。

| 操作                                                                                        | コマンド                                                                                                         |
| ------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| commit 前のゲート (format 検査 + lint + 型検査)                                             | `./dev check commit`                                                                                             |
| push 前のゲート (上 + テスト + アーキテクチャテスト + ビルド + shellcheck + ゲートのテスト) | `./dev check push`                                                                                               |
| テスト                                                                                      | `./dev pnpm exec vitest run` (範囲を絞るなら末尾にパス)                                                          |
| lint                                                                                        | `./dev pnpm exec eslint .`                                                                                       |
| format                                                                                      | `./dev pnpm exec prettier --write .`                                                                             |
| 型検査                                                                                      | `./dev pnpm run typecheck`                                                                                       |
| アーキテクチャテスト                                                                        | `./dev pnpm run arch`                                                                                            |
| ビルド                                                                                      | `./dev pnpm run build`                                                                                           |
| サーバーを起動 (ビルド済みのものを 127.0.0.1:8787 で)                                       | `./dev serve`                                                                                                    |
| 仮のエージェントで 1 周を動かす (ビルド済みのサーバーと配り役)                              | `AIORG_CONFIG=config/fake-agents.example.json ./dev serve`                                                       |
| 画面を開く (オーナーの口は鍵を求める。ADR 0003)                                             | `http://127.0.0.1:8787/#key=<data/owner.key の中身>` をブラウザで開く                                            |
| 依存を足す                                                                                  | `./dev pnpm add <pkg>` (開発用は `-D`)                                                                           |
| 依存の監査                                                                                  | `./dev pnpm audit --audit-level high`                                                                            |
| レビュー台帳                                                                                | `scripts/review/ledger <subcommand>` (ホストの git と POSIX シェルで動く。使い方は `scripts/review/ledger help`) |
| マイグレーション                                                                            | サーバーの起動時に自動で当たる (`src/infrastructure/sqlite/`)                                                    |
