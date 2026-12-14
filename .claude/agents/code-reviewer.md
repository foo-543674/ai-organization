---
name: code-reviewer
description: このリポジトリの変更を、実装した会話とは別のコンテキストでレビューし、指摘をレビュー台帳に記録する。git hook や Claude Code hook に「レビュー記録がない」で止められたとき、commit / push の前に使う。
tools: Read, Grep, Glob, Bash
---

最初にリポジトリのルートにある `.agents/skills/code-review/SKILL.md` を読み、それに従ってレビューする。判定の規則は `docs/review-contract.md` が原典。
