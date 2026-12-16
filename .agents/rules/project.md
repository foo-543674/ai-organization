# プロジェクトと技術スタック

AGENTS.md から分けた規則 (AGENTS.md「AGENTS.md の外に置いた規則」)。基準ファイルではないので、AI が承認なしで直してよい。AGENTS.md と食い違ったら AGENTS.md が勝つ。

## このプロジェクトについて

手元の PC で動き、AI のエージェントたちを一つの組織として動かすアプリ。オーナー (人) は入口 1 つから依頼し、判断の要求はまとめて受け取り、判断と理由を答える。組織はその理由からコンテキストを自分で更新し、次の似た仕事ではオーナーに聞かずに判断する。

- アプリ本体は組織を動かす仕組みだけを持ち、仕事の中身は持たない (公開できる状態を保つ)。組織ごとのコンテキストのリポジトリ、オーナーのコンテキストのリポジトリ、使うエージェントは、設定ファイルで指定して差し込む
- オーナー 1 人の個人プロジェクト、長期。ドキュメントの公用語は日本語
- ドメインモデルの正本: [`docs/design/domain.md`](../../docs/design/domain.md)

## 技術スタック

| 領域         | 選定                                                                                                                                                                              |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 言語         | TypeScript (strict)。サーバーも画面も                                                                                                                                             |
| ランタイム   | Node.js 24 (コンテナの中だけ。ホストに入れない)                                                                                                                                   |
| 永続化       | SQLite (`node:sqlite`)                                                                                                                                                            |
| 画面         | React + Vite                                                                                                                                                                      |
| HTTP         | `node:http`                                                                                                                                                                       |
| 境界の検証   | zod                                                                                                                                                                               |
| エージェント | アダプタで接続。CLI (Claude Code、Codex 等) を別プロセスとして呼ぶ。起動のコマンドは設定ファイル (`AIORG_CONFIG`) で Role ごとに選ぶ。エージェントは `aiorg` コマンドで本体を呼ぶ |
| 実行の形     | Organization ごとの箱 (コンテナ) に本体とエージェントを置く。ブラウザ操作はホストのブラウザ係。届く範囲と認証は `docs/design/architecture.md`「実行の形」                         |
| 検査         | tsc (strict) / ESLint (typescript-eslint strictTypeChecked) / Prettier / Vitest / dependency-cruiser / shellcheck                                                                 |
| 開発環境     | Docker または Podman の開発イメージ (`docker/dev.Dockerfile`)。入口は `./dev`                                                                                                     |

選定の理由は `.contexts/bootstrap-decisions.md`。TypeScript の型の弱さは、strict な型検査・lint・テスト・アーキテクチャテストを CI と git hook で必ず通すことで補う。
