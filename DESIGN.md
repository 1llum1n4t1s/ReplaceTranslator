# ReplaceTranslator 設計

ReplaceTranslator は、利用者が選んだクラウド LLM または無料 NMT でページをブラウザ内でインプレース翻訳する Chrome / Firefox Manifest V3 拡張機能である。翻訳経路に開発者のサーバーを置かず、抽出したデータは選択したプロバイダへ直接送る。

本書は構造・責務・境界・データフロー・設計判断の要約である。作業規約は [AGENTS.md](AGENTS.md)、機能別の実装契約は [references/architecture.md](references/architecture.md)、開発手順は [CONTRIBUTING.md](CONTRIBUTING.md) を参照する。

## システム境界と主要部品

- 拡張本体は `manifest.json`、`src/`、`icons/`、`_locales/`。ビルド工程と実行時依存を持たない。
- 3レイヤ: ポップアップ、content script（常駐のFAB・画像操作とオンデマンド注入の翻訳エンジン）、background Service Worker。共通ライブラリは `src/lib/`。
- APIキーと認証付き通信は Service Worker だけが所有し、content script へ渡さない。
- 配布は Chrome Web Store / Firefox AMO。GitHub Actions が `main` の軽量タグ `v<version>` の push で検証・パッケージ生成・提出を行う。
- 各ファイルの責務は [components.md](docs/design/components.md) にある。

## データフロー

popup・FAB・右クリック・自動翻訳が `TRANSLATE_PAGE` を送り、Service Worker が全フレームへ translator を注入する。translator は対象テキストを優先順にバッチ化して `TRANSLATE_BATCH` で送り、Service Worker がキャッシュ照合・プロバイダ呼び出しをして同数同順の配列を返し、DOM を置換する。復元は保持した原文へ戻す。選択・画像翻訳は利用者の明示操作だけで始まる。詳細は [page-translation-flow.md](docs/design/page-translation-flow.md)。

## 状態と保存

- 翻訳スタイル・言い換えモード・クイック翻訳の言語: [translation-style.md](docs/design/translation-style.md)
- 複数PCの設定同期（V3固定バケット、旧版との互換、受信検証）: [settings-sync.md](docs/design/settings-sync.md)
- storage の保持内容と文脈付き完全一致キャッシュ（永続層は明示オプトイン）: [storage-and-cache.md](docs/design/storage-and-cache.md)

## 重要な不変条件

- APIキーをcontent scriptやページへ渡さず、認証付きfetchをService Workerへ集約する。
- 保存設定は `SettingsSchema.normalize` を通し、未知値・欠損値を既定値へ正規化する。
- 翻訳バッチは入力と同数・同順の文字列配列として扱い、形式不正や件数不一致をDOMへ適用しない。
- 翻訳元が確定している場合はその言語だけを翻訳し、未確定の場合は翻訳先言語以外だけを翻訳する。
- `code`、`pre`、SVG、MathML、編集可能領域、`translate=no`、`.notranslate` などの対象外領域をプロバイダへ送らない。ただし `.ProseMirror[contenteditable=false]` 自身の `translate=no` は閲覧専用本文にも残るため例外として翻訳対象にする。祖先・子孫の別の除外指定は維持し、属性変更も監視して再評価する。
- 原文を保持してから `nodeValue` を置換し、復元可能性を維持する。ページ由来の値で `innerHTML` を組み立てない。
- 画像送信と選択翻訳は利用者の明示操作を起点とし、自動で送信しない。
- fetchにはタイムアウトと中断を適用し、恒久エラーと一時エラーを区別する。
- 未訳を残したまま完了表示しない。done後の未訳の発生・解消も通知し、一時エラーは回数上限付きで時間を置いて再送する。
- content scriptと共通ライブラリは冪等ガードを持ち、context失効時は静かに停止する。
- ソースの `manifest.json` はChrome用 `service_worker` 形式に保ち、Firefox用はビルド時に生成する。
- パッケージへリモートJavaScriptやランディングページを含めない。

## 採用済みの設計判断

- ネイティブJS + IIFE、動的バッチ、動的DOM追従、manifest単一ソース、UI分離: [dom-and-build-decisions.md](docs/design/dom-and-build-decisions.md)
- プロバイダ抽象、秘密情報の隔離、動的モデル一覧、共通サポート部品の同梱: [provider-and-models.md](docs/design/provider-and-models.md)
- 画像翻訳の描画、検証境界、常駐と遅延読込: [verification-and-loading.md](docs/design/verification-and-loading.md)

## 製品ページの配信先

公開ページはプライバシーポリシー（<https://privacy.kagayoi.com/replacetranslator>）。配信HTMLは `../Web/lp/privacy/replacetranslator.html`（編集元は `../Web/tools/lp/templates/lp__privacy__replacetranslator.html`）、配信定義は `../Web/deploy/lp-sites.json`、配信スクリプトは `../Web/deploy/deploy-lp.ps1`。作業規約は [AGENTS.md](AGENTS.md#コマンド) を参照する。
