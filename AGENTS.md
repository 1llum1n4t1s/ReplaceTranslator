# AGENTS.md

各社クラウド LLM / 無料 NMT でページをインプレース置換翻訳する Chrome / Firefox (MV3) 拡張機能。ビルドツール無しのネイティブ JS（`"type": "commonjs"`・ランタイム依存ゼロ・devDeps のみ）。構造・責務・不変条件は [DESIGN.md](DESIGN.md)、機能別の実装詳細は [references/architecture.md](references/architecture.md)（触る領域の節を先に読む）を正本とする。

## コマンド
- `bun --bun run test`（単一: `bun test ./test/providers.test.js`、名前: `bun test --test-name-pattern "BatchTuner"`）と `bun run lint`。変更時は両方を通す。実 DOM + LLM の統合テストは無いため統合ロジックは慎重にレビューし、実機確認は API キーが要るためゆろさん側で行う
- `zip.ps1` / `zip.sh`: 単一 `manifest.json` から Chrome zip + Firefox xpi を生成
- `icons/icon{16,48,128}.png` は commit 済み（原本 `webstore/icon.svg`）
- 製品ページの配信は `../Web/deploy/deploy-lp.ps1`（配置は [DESIGN.md](DESIGN.md#製品ページの配信先)）

## 構造
popup / FAB / 右クリック → background(SW)（API キー保管・代理 fetch・動的モデル取得）⇄ content(translator.js)。メッセージは `actions.js` の `Actions` 定数で識別し、設定変更は `APPLY_SETTINGS` → SW が `SettingsSchema.normalize` を通して保存する。lib は IIFE + globalThis 公開（直接 import 無し）。新規公開した定数は `eslint.config.js` の `ACTIONS_GLOBALS` に追記する。

## 重要パターン
- API キーを content に渡さない。LLM fetch は必ず SW で代理実行し、content は対象テキストを `TRANSLATE_BATCH` で送る
- 認証は API キー方式のみ（サブスクのログインセッション流用は ToS 違反）。既定 provider は `mymemory`
- 設定は必ず `SettingsSchema.normalize` を通す
- DOM 構築に innerHTML を使わない（`createElement` + `textContent` + `replaceChildren()`。AMO 静的解析と XSS 対策）
- JSDoc コメント内に `*/` を生成する文字列（例: `gpt-5*/o*`）を書かない
- UI 文言は `_locales/<lang>/messages.json`（9言語）、HTML は `data-i18n`、JS は `ExtUtil.tr` / `Localizer.t`（拡張内で選んだ表示言語を反映するため）。キーの追加・削除は全言語で揃える（一致を検査するテストは無い）
- `src/shared/` の共通問い合わせ JS・CSS と `ui-localizer.js` は逐語コピーなので直接編集しない

## 詳細文書（変更前に該当ファイルを読む）
- プロバイダ・推論設定を足す・変える前に [docs/agents/provider-implementation.md](docs/agents/provider-implementation.md) を読む
- ページ言語の検出・自動翻訳の skip・混在言語を変える前に [docs/agents/translation-language.md](docs/agents/translation-language.md) を読む
- content script の注入・`file://` 対応を変える前に [docs/agents/content-injection.md](docs/agents/content-injection.md) を読む
- popup の API キー欄・設定保存を変える前に [docs/agents/api-key-autosave.md](docs/agents/api-key-autosave.md) を読む
- popup のフォントを変える前に [docs/agents/popup-font.md](docs/agents/popup-font.md) を読む
- manifest の background・Firefox ビルドを変える前に [docs/agents/firefox-build.md](docs/agents/firefox-build.md) を読む
- バージョン・タグ・CI 配信・AMO/CWS を触る前に [docs/agents/release-process.md](docs/agents/release-process.md)（CWS 申請は [docs/agents/cws-publish.md](docs/agents/cws-publish.md)）を読む（版の更新はゆろさんの明示指示があるときだけ）
- ストア掲載画像を作る前に [docs/agents/store-assets.md](docs/agents/store-assets.md) を読む
- 依存・lock・overrides・`sync:support` を変える前に [docs/agents/dependency-security.md](docs/agents/dependency-security.md) を読む
- Chrome を起動するスクリプトを足す前に [docs/agents/chrome-launch-seed.md](docs/agents/chrome-launch-seed.md) を読む（user-data-dir へのシード必須）
