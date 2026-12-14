# bootstrap の判断記録

bootstrap 中に行った判断の理由と来歴の原典。規則の本文は AGENTS.md・`docs/review-contract.md`・`docs/remote-acceptance.md` が原典で、ここには転記しない。

## 来歴

| 項目                             | 内容                                                                                                                                                                                                                                                                                                                                                           |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 生成元                           | foo-skills プラグイン (`https://github.com/foo-543674/foo-skills`) の `bootstrap` スキル                                                                                                                                                                                                                                                                       |
| 版                               | 3.1.0 (commit `580b9651c68a1135006cb55979b9aec2a2d70be9`、`~/.claude/plugins/installed_plugins.json` の記録)                                                                                                                                                                                                                                                   |
| 参照した原料                     | `philosophy/` の全 4 ファイル、`perspectives/` の全 21 ファイル (下の選定のため全件を読んだ)、`skills/bootstrap/SKILL.md`、`skills/bootstrap/resources/` の `context-template.md`・`review-contract.md`・`local-review-gate.md`・`remote-acceptance.md`・`known-pitfalls.md`・`checklist.md`、`skills/ai-box/SKILL.md`「プロジェクトのコマンドを動かす仕組み」 |
| 実施日                           | 2026-12-14                                                                                                                                                                                                                                                                                                                                                     |
| 実施の形                         | オーナーは席を外していた。Phase 1・2 の答えはオーナーが事前に渡した指示 (下の「オーナーの指示」) を使い、それ以外は「おまかせ」として推奨を適用した                                                                                                                                                                                                            |
| 生成結果を参照できる commit / PR | 未作成 (作業ツリーに変更を残した状態。最初の commit を作ったら、ここに SHA を書く)                                                                                                                                                                                                                                                                             |
| 状態                             | 採用済み (オーナーの事前の指示に基づく)。ただし下の「原料と違う判断」と `.contexts/decision-requests.md` の項目は、オーナーの確認を待つ                                                                                                                                                                                                                        |

### オーナーの指示 (要旨)

- 目的・技術・規模・アプリの構成 (Phase 1)、PR を AI 用の別主体で作る仕組みは今は入れない・開発環境は Docker・入口は POSIX シェルの `./dev`・philosophy / perspectives の選定は AI が決めて理由ごと残す (Phase 2)、ドメインモデルの内容。いずれも bootstrap を依頼した指示の中にある
- コードは Codex に書かせてレビューする。Codex が使えないときは自分で書いてよい

## Phase 1: プロジェクトの本質

- 要約: AGENTS.md「このプロジェクトについて」(オーナーの指示の文面をそのまま使った)
- 技術スタック: AGENTS.md「技術スタック」
- 規模: オーナー 1 人、長期。公用語は日本語

## Phase 2: philosophy の適用

| 原則                                                                                                                             | 適用                                                                                                                                      | 反映先                                                                         |
| -------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| core-principles: 語彙定義義務                                                                                                    | 適用。禁止語を ESLint (型・関数名) と dependency-cruiser (ファイル名) で機械検証                                                          | AGENTS.md「基礎原則」、`eslint.config.js`、`.dependency-cruiser.cjs`           |
| core-principles: 逃げの禁止 (A〜J) と説明責任                                                                                    | 適用。ADR の置き場は `.contexts/adr/`                                                                                                     | AGENTS.md「基礎原則」                                                          |
| core-principles: 捨てやすさ                                                                                                      | 適用。技術ごとの隔離戦略を表にした                                                                                                        | `docs/design/architecture.md`「外部技術の隔離」                                |
| technology-choices: 型システムへの信頼                                                                                           | 適用。strict と追加の厳格オプション (`noUncheckedIndexedAccess`、`exactOptionalPropertyTypes` 等)、typescript-eslint の strictTypeChecked | `tsconfig.base.json`、`eslint.config.js`                                       |
| technology-choices: 「TypeScript はバックエンドには使わない」                                                                    | **適用しない** (下の「原料と違う判断」)                                                                                                   | —                                                                              |
| technology-choices: 関数型                                                                                                       | 適用。domain は純粋な関数と readonly のデータ、Result                                                                                     | AGENTS.md「型と関数型」                                                        |
| technology-choices: 実行環境 (言語ツールは作業環境に入れない、hook と入口はホストの git と POSIX シェル)                         | 適用                                                                                                                                      | `./dev`、`.githooks/`、`.claude/hooks/review-gate.sh`、`scripts/review/ledger` |
| quality-standards: 三層防御、人間の確認を安全側の既定にしない                                                                    | 適用                                                                                                                                      | AGENTS.md「確認が必要なこと」(各項目に人間が引き受けることを書いた)            |
| development-values: フィードバックループの階層、手元のレビュー、判断待ちで止めない、人間との往復の設計、構造化フォーマットの優先 | 適用                                                                                                                                      | AGENTS.md 全体、`docs/design/*.yaml`、`docs/acceptance/*.feature`              |

除外した philosophy の原則は「TypeScript はバックエンドに使わない」の 1 つだけ。

## Phase 2: perspectives の選定

プロジェクトの性質: フルスタック (ローカルで動く HTTP サーバー + React の画面)。並列に動く複数のエージェントの状態を共有し、外部プロセス (エージェントの CLI) を呼ぶ。

| perspective    | 判断            | 理由                                                                                                                                                                                      |
| -------------- | --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| architecture   | 選ぶ            | ドメインの規則 (引き受け、判断の要求、層分け) があり、レイヤー分離の価値がある                                                                                                            |
| type-design    | 選ぶ            | Task の状態・識別子の混同を型で防ぐ。TypeScript の型の弱さを補う中心                                                                                                                      |
| error-handling | 選ぶ            | 外部入力 (HTTP、設定、エージェントの出力) の境界での検証が多い                                                                                                                            |
| concurrency    | 選ぶ (重く見る) | 解く問題の 1 つが「2 つのエージェントが同じ仕事にぶつかる」。並行性の欠陥が目的を直接壊す                                                                                                 |
| security       | 選ぶ (重く見る) | エージェントの CLI を呼び、オーナーのリポジトリに書く。「致命的なこと」の多くがセキュリティ                                                                                               |
| disposability  | 選ぶ (重く見る) | エージェント (CLI / SDK) は交換できることが要件                                                                                                                                           |
| data-modeling  | 選ぶ            | SQLite の永続化がある                                                                                                                                                                     |
| testing        | 選ぶ            | テストファースト                                                                                                                                                                          |
| functional     | 選ぶ            | オーナーの技術の傾向                                                                                                                                                                      |
| naming         | 選ぶ            | ドメインの語彙 (Owner / Organization / Role 等) を 1 概念 1 語で保つ                                                                                                                      |
| readability    | 選ぶ            | 長期の個人プロジェクトで AI と人が読み続ける                                                                                                                                              |
| component      | 選ぶ            | React の画面                                                                                                                                                                              |
| state-design   | 選ぶ            | 画面の状態 (読み込み・失敗・成功)                                                                                                                                                         |
| comments       | 選ぶ            | 記述の検証状態 (逃げ G) を守る                                                                                                                                                            |
| documentation  | 選ぶ            | 設計の正本と判断記録を保つ                                                                                                                                                                |
| dependency     | 選ぶ (仕組みで) | lockfile の固定と `pnpm audit` を CI に入れた。レビューの観点からは外した (機械で見る)                                                                                                    |
| api-design     | 外す            | HTTP API はこのアプリの画面だけが使う内部の約束で、公開 API ではない。契約は `src/contract/` の zod で型として共有し、食い違いは型検査で捕まえる。外部に公開する API を作るときに選び直す |
| performance    | 外す            | 個人のローカルアプリで、データ量は小さい。N+1 等は readability / data-modeling の範囲で見る。計測で問題が出たら選び直す                                                                   |
| solid          | 外す (他で代替) | SRP は語彙定義義務と逃げ I で、DIP はアーキテクチャテストで扱う                                                                                                                           |
| variables      | 外す (他で代替) | immutable と宣言近接は functional / readability と lint (`prefer-const`) で扱う                                                                                                           |
| debugging      | 外す (他で代替) | 障害対応の進め方 (時系列を先に確かめる) は philosophy/development-values に従う。差分を見るレビューの観点としては使わない                                                                 |

## Phase 2: 決まっていたこと

| 項目               | 判断                                                                                 | 理由・前提                                                                                                                                            | 反映先                                              |
| ------------------ | ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| PR を作る主体      | AI 用の別主体 (GitHub App / ai-box) は今は入れない                                   | オーナーの決定。個人のリポジトリで、push の前にオーナーが差分を見る                                                                                   | `docs/remote-acceptance.md`「マージを止められるか」 |
| リモートの受け入れ | 目指す構成は「PR に警告を出すだけ」。現在は「まだ確かめていない」(リモートが無い)    | AI はオーナーの資格情報で動くので、保護ルールを AI 自身が外せる。リモートを作ったら読み戻して更新する (`.contexts/decision-requests.md` の人間の作業) | 同上、AGENTS.md「push と PR の受け入れ」            |
| push               | オーナーが差分を見てから行う。`git push` は settings.json で ask                     | オーナーの決定                                                                                                                                        | `.claude/settings.json`、AGENTS.md                  |
| 開発環境           | Docker (この端末に Podman は無い)。入口 `./dev` は podman と docker の両方で動く作り | オーナーの決定。podman (rootless・単一 UID) での動作は未検証 (この端末に podman が無い)                                                               | `./dev`                                             |

## Phase 3〜5: AI が決めたこと

| 判断                                                                                                | 理由                                                                                                                                                                                                                                      | 反映先                                                   |
| --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| 判断依頼の置き場は `.contexts/decision-requests.md`                                                 | リポジトリの中にあり、オーナーが戻ったときに最初に開ける。GitHub のリモートがまだ無いので issue は使えない。台帳のゲートが `## DR-xxxx` と `- 状態: open` を POSIX シェルで照合できる                                                     | AGENTS.md「判断を求めるとき」、`docs/review-contract.md` |
| 設計文書の形式: 概念・目的・守ることは `.md`、Role と Context の層は YAML、受け入れ基準は Gherkin   | Role と層は属性を持つ構造なので YAML にし、整合を `tests/design-docs.test.ts` で機械検証する。受け入れ基準は振る舞いなので Gherkin (まだ実行可能なテストには結び付けていない)。目的・問題・守ることは言葉でしか伝わらない意図なので `.md` | `docs/design/`、`docs/acceptance/`                       |
| HTTP の契約は OpenAPI ではなく `src/contract/` の zod スキーマ                                      | 利用者は同じリポジトリの画面だけで、サーバーも画面も TypeScript。zod なら型を共有でき、食い違いは型検査で捕まる。OpenAPI を足すと二重管理になる。外部に API を公開するときに見直す                                                        | `docs/design/architecture.md`                            |
| 永続化は `node:sqlite` (Node 24 の組み込み)                                                         | ネイティブのビルドが要る better-sqlite3 を避け、開発イメージを単純に保つ。infrastructure に閉じ込めたので差し替えられる。Node 24.24.0 で動くことを確認した (`./dev node -e ...`)                                                          | `src/infrastructure/sqlite/`                             |
| TypeScript は 6.0 に固定 (最新は 7.0)                                                               | typescript-eslint 8.75 の peer が `<6.1.0`。7.0 では peer の不整合が出た (`pnpm peers check`)                                                                                                                                             | `package.json`                                           |
| 開発イメージのタグは `docker/dev.Dockerfile` の内容のハッシュ                                       | CI と手元で同じタグになり、Dockerfile を変えれば新しいタグになる。レジストリ (`DEV_IMAGE_REPO`) から取れなければ手元でビルドする (ai-box のような、ビルドできない環境向けに CI が GHCR に置く)                                            | `./dev`、`.github/workflows/dev-image.yml`               |
| 依存のキャッシュは作業ツリーの `.cache/pnpm-store` (追跡しない)                                     | docker の `--user` で走るため、名前付きボリュームは root 所有になって書けない。作業ツリーの中ならコンテナの外に残り、所有者も呼び出し元になる                                                                                             | `.npmrc`、`./dev`                                        |
| git hook は `core.hooksPath=.githooks`。`./dev` の初回実行と Claude Code hook が設定する            | husky のようにホストの Node を要しない。git は clone しただけでは hook を有効にしない (git の設計) ので、最初に入口を使った時点で有効にする                                                                                               | `./dev`、`.claude/hooks/review-gate.sh`                  |
| git hook と CI は `package.json` の `scripts` ではなく `./dev check` (`scripts/checks/`) を呼ぶ     | 承認が要る部分 (ゲートの定義) を `package.json` の外に出し、依存の更新に承認を要らなくする (混在するファイルを作らない)                                                                                                                   | `docs/remote-acceptance.md`「保護する基準ファイル」      |
| レビュー台帳はタブ区切りの追記専用ファイル (`.git/aiorg-review/<branch>/`)                          | hook が git と POSIX シェルだけで読める。追記専用なので履歴が残る                                                                                                                                                                         | `docs/review-contract.md`「台帳の形式と置き場所」        |
| devcontainer と docker-compose は作らない                                                           | 今は外部のミドルウェア (DB サーバー等) が無く、SQLite はファイル。`./dev` で足りる。作るときは known-pitfalls の「devcontainer と手動 compose を同じプロジェクトにしない」に従う                                                          | —                                                        |
| 承認なしでマージしてよい変更の条件は案 (未合意)                                                     | 合意を bootstrap の完了の前提にしない (スキルの指示)。案と例は `docs/remote-acceptance.md`、合意の依頼は `.contexts/decision-requests.md`                                                                                                 | 同左                                                     |
| 最初の縦切りは「依頼が Task になり、引き受けが 1 つだけ記録され、誰が何を進めているかが画面に出る」 | 解く問題 2・3 と MVP の 1 周の段階 1・2 を端から端まで貫く最小の単位。エージェントのアダプタと設定ファイルは次のスライス                                                                                                                  | `src/`、`web/`                                           |

### 書いた内容の検証状態

- `.claude/settings.json` の `Bash(git commit * --no-verify*)` のように途中に `*` を置くパターンは、Claude Code の permission のルールで途中のワイルドカードが使える前提で書いた。**未検証** (公式ドキュメントで確認していない)。効かない場合も、迂回は hook (`--no-verify` を止める) と git hook で止まる
- `./dev` の podman 経路 (rootless・単一 UID) は **未検証** (この端末に podman が無い)。docker (OrbStack、arm64) では確認した
- `.github/workflows/*.yml` と `scripts/acceptance/collect.sh` は **未検証** (GitHub のリモートが無い)。`scripts/acceptance/verify.sh` は入力を固定したテストで確認した

## 実装の分担と独立レビュー

- コードは Codex に書かせる予定だったが、Codex の 2 つの依頼はどちらも開始直後に「spend cap」(支出上限) で失敗し、何も書かれなかった。オーナーの指示 (Codex が使えないときは自分で書いてよい) に従い、bootstrap を行った Claude が書いた
- 同じ会話の自己レビューで済ませず、別のコンテキストのレビュー主体 (Claude のサブエージェント、`.agents/skills/code-review/SKILL.md` に従う) に独立にレビューさせた。指摘と処置:

| 指摘                                                                                           | 重大度    | 処置                                                                                                                                                         |
| ---------------------------------------------------------------------------------------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| pre-push の中で `./dev` (`docker run -i`) が stdin を読み切り、2 本目以降の ref が検査されない | critical  | ref を先に一時ファイルへ読み切り、`./dev` には `</dev/null` を渡す。stdin を読み切るスタブでの回帰テストを追加                                               |
| `--no-verify` の省略形 (`--no-veri`) で hook と deny を通れる                                  | important | hook で `--no-veri*` を止め、deny に `*--no-veri*` を追加。git が長いオプションの一意な接頭辞を受け付けることは gitcli(7) の記述による (実機では未確認)      |
| 保護ファイルのリネームを検出できない                                                           | important | 変更ファイルに `previous_filename` を含め、CODEOWNERS を設定ファイルの族 (`eslint.config.*` 等) で保護。テストを追加                                         |
| スナップショットのコメントを誰の投稿でも採用する                                               | important | PR の作成者か OWNER / MEMBER / COLLABORATOR の投稿だけを採用                                                                                                 |
| PR の `base.sha` が base ブランチの先頭を追わない可能性 (未確認)                               | important | base ブランチの API で先頭を読む                                                                                                                             |
| 決定的ゲートが作業ツリーを検査し、commit / push の内容と食い違い得る                           | important | pre-commit は未 stage の変更・未追跡のファイルがあれば止める。pre-push は作業ツリーが汚れている、または push する ref が HEAD でなければ止める。テストを追加 |
| HTTP API が CSRF と DNS rebinding に無防備                                                     | important | Host と Origin を許可リストで照合し、POST は `application/json` を必須にする (ブラウザにプリフライトを強制)。テストを追加                                    |
| 引き受けが組織で絞られず、domain の `claimTask` が使われていない                               | important | ユースケースで Task を読み、domain の規則を通してから条件付き UPDATE (組織で絞る) で記録する。テストを追加                                                   |
| `.git/` 配下を Edit / Write で直接書き換えられる                                               | important | deny に `Edit(./.git/**)`・`Write(./.git/**)` を追加 (パスの書き方はユーザーの既存の deny `Read(./.env)` に合わせた。効き方は未検証)                         |
| 判断依頼の状態を PR の HEAD から読む                                                           | minor     | 既定ブランチの `.contexts/decision-requests.md` から読み、そこに無い依頼は未裁定とする。テストを追加                                                         |
| 画面がネットワークの失敗で止まる                                                               | minor     | API クライアントで失敗を結果に変換。テストを追加                                                                                                             |
| 不正な URL エスケープで 500                                                                    | minor     | 404 で返す。テストを追加                                                                                                                                     |
| diff のハッシュが git の設定に左右される                                                       | minor     | diff のオプションを固定 (`docs/review-contract.md` に記載)                                                                                                   |
| acceptance の判定が並行して上書きし合う                                                        | minor     | PR ごとの concurrency を設定                                                                                                                                 |
| ブランチ名の置き換えで台帳が衝突し得る、採番にロックが無い                                     | minor     | 置き換えを衝突しない形に変更。採番は「記録は 1 主体ずつ」と契約に明記 (ロックは入れない)                                                                     |

### 既知の制約

- Claude Code hook (`.claude/hooks/review-gate.sh`) は、Claude Code を起動したリポジトリの状態でゲートを判定する。`cd 別のリポジトリ && git commit` のような呼び出しは、起動したリポジトリの台帳で判定される。AGENTS.md は `cd` で繋ぐ実行を禁じているので、日常の作業では起きない

## 原料と違う判断

| 判断                                         | 原料                                                                   | 違う判断の理由                                                                                                                                                                                                                                          | 適用範囲           | 人間の意図を示すもの                                |
| -------------------------------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------ | --------------------------------------------------- |
| サーバー (バックエンド) も TypeScript で書く | philosophy/technology-choices「TypeScript はバックエンドには使わない」 | オーナーが「TypeScript で統一 (サーバーも画面も)」と決め、型の弱さは strict な型検査・lint・テスト・アーキテクチャテストを CI で必ず通すことで補うと指示した。エージェントの SDK (Claude Agent SDK の TypeScript 版) を候補にしていることも理由と読める | このリポジトリ全体 | bootstrap を依頼したオーナーの指示 (Phase 1 の答え) |

## 改訂の履歴

| 日付       | 内容                                                                                                                                                            |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2026-12-14 | 初回の bootstrap                                                                                                                                                |
| 2026-12-14 | 判断依頼 DR-0001 (コンテナで動かす)・DR-0002 (承認なしのマージの条件に当面は合意しない) の裁定を反映。リモートを作成 (未 push)、CODEOWNERS のオーナーを置き換え |
