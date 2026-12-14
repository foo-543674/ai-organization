@AGENTS.md

## Claude Code 固有

- レビューは code-reviewer サブエージェント (`.claude/agents/code-reviewer.md`) に任せる。実装した会話の中で自分でレビューしない。
- `.claude/hooks/review-gate.sh` は `git commit` / `git push` の直前だけレビュー記録を確かめる。止められたら AGENTS.md「レビューゲート」に従う。
