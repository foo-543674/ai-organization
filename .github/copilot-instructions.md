<!--
派生元: AGENTS.md (bootstrap が 2026-12-14 に派生生成)。
Copilot には import 構文がないため、AGENTS.md の核心部分をここに写している。
更新するときは現在の AGENTS.md から更新案を作り、このファイル固有の追記や手で加えた編集を消さないか確かめる。
食い違ったら AGENTS.md が正しい。
-->

# ai-organization — Copilot 向け指示

AI のエージェントたちを一つの組織として動かすローカルアプリ。正本は `AGENTS.md`。必ず先に読む。

## 守ること

- 言語のコマンド (node, pnpm, tsc, eslint, vitest 等) をホストで直接実行しない。すべて `./dev <command>` を通す。見つからなくてもインストールしない
- TypeScript strict。状態は判別可能な union、識別子は branded type、予測できる失敗は `Result` (domain で `throw` しない)、immutable を既定にする
- レイヤーの依存の向きは `docs/design/architecture.md` と `.dependency-cruiser.cjs`。web は `src/contract` だけを使う
- 構造的な名前に Service / Manager / Helper / Utility / Processor / Worker / Engine を使わない
- コード・コメント・識別子・コミットメッセージは英語のみ。ドキュメントは日本語
- コミットメッセージの prefix: [feat] [fix] [update] [improve] [refactor] [chore] [docs] [test] [style]。1 コミット 1 目的
- push 前に `./dev check push` を通す

## レビューゲート

git hook に止められたら、実装した会話とは別のコンテキストのレビュー主体に、レビュースキル (`.agents/skills/code-review/SKILL.md`) に従ってレビューさせ、`scripts/review/ledger` に記録してから再実行する。別のコンテキストを使えなければ、レビューは未実施として扱う。`--no-verify`・`core.hooksPath` の変更・台帳の手書きは禁止。規則は `docs/review-contract.md`。

## 判断を求めるとき

委任範囲・判断依頼の書き方は AGENTS.md「AI の判断委任範囲」。判断依頼は `.contexts/decision-requests.md` に積み、返事を待たずに依存しない作業を進める。ホストの AI (オーナーの資格情報で動く) の push はオーナーが差分を見てから行う。ai-box の中のエージェントの push は、オーナーの確認の代わりに pre-push の業務の語の検査を通す。ai-box の中のエージェントは業務の語の一覧のファイルを読まず、検査が出した語をそのコミットを直すため以外に書き写さない (保証は AI の規律だけ。AGENTS.md「push と PR の受け入れ」)。
