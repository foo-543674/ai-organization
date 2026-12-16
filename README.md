# ai-organization

手元の PC で動き、AI のエージェントたちを一つの組織として動かすアプリ。オーナー (人) は入口 1 つから依頼し、判断の要求はまとめて受け取り、判断と理由を答える。組織はその理由からコンテキストを自分で更新し、次の似た仕事ではオーナーに聞かずに判断する。

アプリ本体は組織を動かす仕組みだけを持ち、仕事の中身は持たない。組織ごとのコンテキストのリポジトリ、オーナーのコンテキストのリポジトリ、使うエージェントは、設定ファイルで指定して差し込む (設定ファイルは今後のスライスで入る)。

- 設計の正本: [`docs/design/`](docs/design/)、受け入れ基準: [`docs/acceptance/`](docs/acceptance/)
- 開発の規約 (AI と人の共通): [`AGENTS.md`](AGENTS.md)

## 必要なもの

- git
- docker または podman

Node・pnpm などの言語ツールはホストに入れない。すべて開発イメージの中で `./dev` を通して動く。clone した直後から、追加の準備なしに次が動く (初回は開発イメージのビルドと依存の取得で数分かかる)。

## よく使うコマンド

| 操作                                   | コマンド                     |
| -------------------------------------- | ---------------------------- |
| commit 前のゲート                      | `./dev check commit`         |
| push 前のゲート                        | `./dev check push`           |
| テスト                                 | `./dev pnpm exec vitest run` |
| ビルド                                 | `./dev pnpm run build`       |
| サーバーを起動 (http://127.0.0.1:8787) | `./dev serve` (先にビルド)   |

コマンドの一覧は AGENTS.md「開発コマンド」。Organization の箱を起こしてエージェントで 1 周を回す手順は [`docs/run-box.md`](docs/run-box.md)。

## commit と push のゲート

`./dev` を一度実行すると git hook (`.githooks/`) が有効になる。commit と push は、決定的ゲート (format・lint・型検査・テスト・アーキテクチャテスト・ビルド) と、別のコンテキストのレビュー主体によるレビューの記録 (`scripts/review/ledger`) がそろうまで止まる。手順は AGENTS.md「レビューゲート」、規則は [`docs/review-contract.md`](docs/review-contract.md)。

リモート (GitHub) の受け入れ判定は [`docs/remote-acceptance.md`](docs/remote-acceptance.md)。`main` は ruleset で直接の変更を止め、基準ファイル (`.github/CODEOWNERS` のパス) を変える PR のマージにオーナーの approve を要する (admin は PR のマージのときだけ例外)。CI の `gates` と受け入れの判定 `aiorg/acceptance` は `main` の必須のチェックで、満たされない PR はマージできない。判定は受け入れの判定だけに使う GitHub App のトークンで書き、必須のチェック `aiorg/acceptance` の発行元はその App に固定してある (理由と戻し方は `docs/remote-acceptance.md`「判定の発行元」)。
