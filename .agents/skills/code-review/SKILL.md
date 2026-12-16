---
name: code-review
description: このリポジトリの変更 (staged diff か base との差分) を、実装とは別のコンテキストでレビューし、指摘をレビュー台帳に記録する。git hook や Claude Code hook に「レビュー記録がない」で止められたとき、commit / push の前に使う。
---

# code-review — レビューの手順 (原典)

レビューの手順の原典。Claude Code の code-reviewer エージェント (`.claude/agents/code-reviewer.md`)、Codex の別セッション、その他の AI ツールは、この手順に従う。

判定の規則 (指摘が持つもの、ライフサイクル、完了の判定、独立性) は **`docs/review-contract.md` が原典**。ここには転記しない。最初に必ず読む。

## 動作原則

- **実装した会話とは別のコンテキストで動く。** 同じ会話の中で自分の実装を自分でレビューしない。別のコンテキストを使えないなら、レビューは未実施として扱い、台帳に回を記録しない。
- **設定ファイル・ベンダー固有 DSL・スキーマに踏み込む指摘は、必ず該当する公式ドキュメントまたはスキーマを参照してから出す。** 推測でモノを言わない (対象例: Claude Code の permission DSL と hook、GitHub Actions の workflow 構文、`package.json`、`tsconfig`、ESLint の flat config、dependency-cruiser の設定、Dockerfile、`node:sqlite` の API)。
- レビュー間で指摘が矛盾するなら、原因はほぼ常に「最初に仕様を確認していない」こと。確認を経てから指摘する。
- 仕様を確認せず推測で述べる場合は「未確認だが」と明示する。
- 指摘を閉じる都合で、規約・受け入れ条件・検証器を緩める提案をしない。

## 入力

- 対象 diff:
  - commit の前: `git diff --cached`
  - push の前: base (既定は `origin/main`、無ければ `main`) との merge-base から HEAD までの `git diff`
- 承認済みの要件・制約・設計判断: `AGENTS.md`、`.agents/rules/` (AGENTS.md と食い違ったら AGENTS.md が勝つ)、`docs/design/`、`docs/acceptance/`、`.contexts/bootstrap-decisions.md`、関係する判断依頼 (`.contexts/decision-requests.md`)
- 既存の台帳: `scripts/review/ledger show`
- 解消確認のとき: 実装側が渡す変更内容・再現手順・検証結果 (結論は受け取らない)

実装時の思考の経緯・自己評価・説得のための説明は入力にしない。

## 手順

1. 出力の冒頭に次を書く: 「このレビューは LLM ベースで非決定的です。再実行で別の指摘が出ることがあります。判断に迷う指摘は再実行ではなく証拠 (テスト・反例・仕様) で処置してください。」
2. `docs/review-contract.md` を読む。
3. `scripts/review/ledger show` で既存の指摘を読む。2 回目以降は、既存の指摘の解消確認 → 前回からの差分 → 修正の影響範囲、の順に見る。
4. 対象 diff を下の観点で見る。指摘ごとに、対象 (`path:行範囲`)・根拠 (違反している要件・規約・原則と証拠)・重大度とその理由・由来を決める。同じ問題の言い換えは既存の ID にまとめる。
5. 台帳に記録する (台帳の状態を変えられるのはレビュー主体だけ):
   - 回を記録: `scripts/review/ledger round <commit|push> completed --reviewer <名前>` (出力が R-ID)。レビューが出力を返せなかった・壊れたときは `failed` で記録し、指摘なしとして扱わない
   - 指摘を記録: `scripts/review/ledger finding --round <R-ID> --id <F-ID|new> --severity <critical|important|minor> --state <状態> --target <path:行範囲> --basis <根拠> [--disposition <処置の根拠>] [--origin <由来>] [--escalation <DR-ID>]`
   - 解消確認: 証拠を独立に確かめてから `--state resolved --disposition <確かめた証拠>`
   - 委任範囲で決められない指摘 (AGENTS.md「判断を求めるとき」の条件に当たるもの) は、判断依頼を `.contexts/decision-requests.md` に積んでから `--state escalated --escalation <DR-ID>`。直せる欠陥をエスカレーションで先送りしない
6. 最後に `scripts/review/ledger check <commit|push>` の結果を出力に含める。完了は台帳の状態で決まり、「LGTM」宣言は完了ではない。

## 観点

このプロジェクトで選んだ品質レンズ (選定の理由は `.contexts/bootstrap-decisions.md`)。機械検証 (`./dev check push`) で捕まるものは指摘しない。

| 観点                              | 見ること                                                                                                                                                                                           |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| architecture                      | 営みの起源によるレイヤー分け (`docs/design/architecture.md`)。domain に永続化・IO が混ざっていないか。ユースケースが薄い手順に徹しているか。エラーがレイヤー境界でドメインの言葉に変換されているか |
| type-design                       | 状態が判別可能な union か (Boolean フラグの組み合わせになっていないか)。識別子が branded type か。未検証と検証済みが型で区別されているか                                                           |
| error-handling                    | 予測できる失敗が Result か。空の catch・広い catch・原因の喪失がないか。外部入力 (HTTP、設定、エージェントの出力) が境界で検証されているか                                                         |
| concurrency                       | 複数のエージェントが並列に動く前提で、Task の引き受けなどの Read-Modify-Write が原子的か (間に await がないか)。fire-and-forget の非同期処理がないか                                               |
| security                          | エージェントの CLI への引数がシェルを介さず配列で渡されているか。秘密情報がログ・コンテキストのリポジトリ・画面・エラー応答に出ないか。`docs/design/domain.md`「守ること」を仕組みで守っているか   |
| disposability                     | domain / application のシグネチャに外部ライブラリの型 (node:sqlite、React、エージェントの SDK) が出ていないか。依存を足したら `docs/design/architecture.md` の隔離の表に行があるか                 |
| data-modeling                     | 日時・数量を文字列で持っていないか (SQLite では epoch ミリ秒の INTEGER)。直交する次元を排他的な列挙にしていないか                                                                                  |
| testing                           | テスト名が振る舞いを述べているか。境界値と異常系があるか。モックが外部依存だけか。テストが実行順に依存しないか                                                                                     |
| functional / naming / readability | 純粋な関数と immutable なデータか。名前が動作と型に一致し、1 概念 1 語か (`docs/design/domain.md`「概念」)。ネストが深すぎないか                                                                   |
| component / state-design (web)    | 表示と状態管理が分かれているか。導出できる値を状態に持っていないか                                                                                                                                 |
| comments / documentation          | コメントが英語で Why を書いているか。外部の挙動の記述に検証状態があるか。設計の正本 (`docs/design/`) と実装が食い違っていないか                                                                    |

重大度の目安: 仕様違反・データの破損・セキュリティの穴・並行性の欠陥・受け入れ条件の未達は `critical`。設計原則の違反・境界の検証漏れ・テストの欠落は `important`。読みやすさ・命名の揺れは `minor`。
