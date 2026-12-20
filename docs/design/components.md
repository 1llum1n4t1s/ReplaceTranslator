# 主要コンポーネント

| コンポーネント | 責務 |
| --- | --- |
| `manifest.json` | 権限、常駐 content script、ポップアップ、Chrome用 Service Worker、ロケールを定義する単一のソース |
| `src/popup/` | 翻訳・復元、言語とプロバイダの選択、APIキーや表示設定、クイック翻訳を提供する |
| `src/service_worker.js` | 設定とAPIキーの管理、プロバイダへの代理通信、タブへの注入、進捗集約、モデル取得、右クリック・コマンド処理を担う |
| `src/content/translator.js` | ページ言語判定、対象テキストの収集と優先付け、バッチ送信、DOM置換、原文復元、動的DOM追従を担う |
| `src/content/fab.*` | トップフレームに常駐し、翻訳・復元操作、進捗表示、同一document内のURL変化検知をページ上で担い、ポップアップへ訳文・原文の表示状態を返す |
| `src/content/selection-translator.*` | 明示操作された選択テキストを翻訳し、バブルまたはインラインで表示する |
| `src/content/image-translator.*` | 明示操作された画像を取得し、vision対応プロバイダの結果をオーバーレイ描画する |
| `src/content/image-renderer.js` | 画像翻訳の描画・ロゴ除外・追従開始を初回画像翻訳時に読む |
| `src/shared/kagayoi-support-*` | 設定画面の問い合わせ・評価UIを提供する、共通パッケージから同期した同梱資産 |
| `src/shared/ui-localizer.js` | 利用者が選んだ表示言語の文言を、ブラウザ標準の `chrome.i18n` より優先して返す共通部品（正本は Kagayoi.Support） |
| `src/lib/actions.js` | メッセージ名、保存キー、共通ユーティリティ、画像入力上限を定義する |
| `src/lib/translation-core.js` | 設定正規化、プロバイダ定義、バッチ調整、送信ポリシーなどを必要時に読む |
| `src/lib/settings-sync.js` | 設定同期レコードの生成・比較・マージと固定バケットへの分割を、ブラウザAPIから独立した純粋関数として提供する |
| `src/lib/providers.js` | 各プロバイダの要求・応答・usage・モデル一覧・画像要求を共通形式へ変換する |
| `src/lib/lang.js` | 対応言語、コード正規化、翻訳不要な日本語文言の判定を提供する |
| `src/lib/model-pricing.js` | モデル価格の照合と比較表示用データを提供する |
| `src/lib/stream.js` | ストリーミング応答から確定済み翻訳要素を逐次抽出する |
| `_locales/` | 9言語の利用者向け文言のリソースを保持する |
| `build-firefox-manifest.mjs` | Chrome用manifestからFirefox用 `background.scripts` 構成を生成する |
| `test/` | 共有契約・純粋関数に加え、実ソースから切り出した content / Service Worker 関数と静的整合性を Bun の node:test 互換テスト（`bun test`）で検証する |
