# Contributing — Replace AI Translator API

開発者向けのセットアップ・ビルド・テスト手順。利用者向けの説明は [README.md](README.md) を参照。

## ディレクトリ構成
- `manifest.json` — MV3 マニフェスト。`background` は Chrome 純正 = `service_worker` のみ（`gecko` は inline）。Firefox 用の `background.scripts` 形式はビルド時に `build-firefox-manifest.mjs` が生成する
- `src/lib/` — 共通ライブラリ（IIFE + globalThis 公開）
  - `actions.js` — メッセージ定数・保存キー・共通ユーティリティ・画像入力上限
  - `translation-core.js` — 設定スキーマ・プロバイダ定義・トークン集計・バッチ調整・送信ポリシー
  - `lang.js` — 言語コード ⇔ 表示名テーブル
  - `providers.js` — プロバイダ抽象（リクエスト/レスポンス/usage + モデル一覧取得。純粋関数）
  - `model-pricing.js` — モデル別の概算価格表（コスト相対表示用）
  - `stream.js` — ストリーミング JSON から translations を逐次抽出
- `src/service_worker.js` — Service Worker（LLM 代理 fetch・メッセージディスパッチ・usage 集計）
- `src/content/translator.js` — DOM インプレース置換翻訳エンジン
- `src/content/fab.js` + `fab.css` — 全ページ右端の翻訳タブ（レール型タブ形状・表面はアプリ専用「朱の栞」＝生成りの和紙×墨×朱・ホバーでせり出し・縦ドラッグ移動・ダーク対応）
- `src/content/image-translator.js` + `image-translator.css` — 画像内テキストの翻訳オーバーレイ（ホバー/右クリックの手動・LLM vision）
- `src/popup/` — ポップアップ UI（4タブ「翻訳 / クイック翻訳 / API設定 / 除外リスト」。設定は popup に統合済み、options ページは廃止）
- `icons/` — commit 済み `icon{16,48,128}.png`（原本 `icon.svg` はストア画像用として `webstore/icon.svg`）
- `_locales/<lang>/messages.json` — i18n（9言語: de/en/es/fr/ja/ko/pt_BR/zh_CN/zh_TW。キー集合は全言語で揃える）
- `test/` — Bun の node:test 互換テスト（`bun test`。共有ヘルパーは `_source.js` / `_load-actions.js` / `_worker-harness.js`）
- `webstore/` — ストア掲載素材（共通キット `vitrina/` + `store-assets.json` + `fixtures/` + `store-assets.steps.mjs` → `images/<locale>/`（9言語）、CWS/AMO listing テキスト）
- `scripts/New-AmoMetadata.mjs` — AMO listing メタデータ（`amo-metadata.json`）生成スクリプト

## セットアップ
```
bun run deps
```
lock の欠落・破損を拒否して固定復元する（`bun install` を直接使わない）。

## 開発（拡張機能の読み込み）
- Chrome: `chrome://extensions` → デベロッパーモード ON → 「パッケージ化されていない拡張機能を読み込む」でリポジトリルートを選択
- コードや CSS を変更したら、拡張機能を再読み込み（🔄）してから動作確認する

## テスト / Lint
```
bun --bun run test        # Bun の node:test 互換テスト（共有純粋関数・実ソースから抽出した関数の状態遷移・静的契約）
bun --bun run lint    # ESLint（Flat Config）
```

content / Service Worker などの実ソースを検証します。実 DOM + chrome API + LLM を組み合わせた統合テストは含まれないため、API キーを使う実機確認は別途必要です。

## ビルド
アイコン（`icons/icon{16,48,128}.png`）は commit 済みなのでビルド時生成は不要です。
```
pwsh -NoProfile -File zip.ps1    # 単一 manifest.json から Chrome zip + Firefox xpi を生成 (Windows、PowerShell 7+)
./zip.sh                         # 同上 (Unix / macOS)
```
`pwsh -NoProfile -File zip.ps1 -Target chrome` / `./zip.sh firefox` のように対象を絞ることもできます。

### ストア掲載スクリーンショット
```
bun run --cwd webstore deps # 隔離packageのbun.lockから依存を復元
bun run generate-screenshots    # → webstore/images/<locale>/ に9言語×スクショ5枚(1280x800)、webstore/images/ にタイル小(440x280)+マーキー(1400x560)
bun webstore/vitrina/vitrina.mjs verify # 枚数・寸法・アルファ無し・命名の検証
```

## リリース
`/vava` ワークフローで version bump → README 同期 → `main` を push → 同じ commit に軽量タグ `vx.y.z` を付けて push → GitHub Actions が Chrome Web Store / Firefox AMO へ自動申請します。

CI（`.github/workflows/publish.yml`）に必要な準備:
- GitHub Secrets: `CWS_CLIENT_ID` / `CWS_CLIENT_SECRET` / `CWS_REFRESH_TOKEN` / `CWS_EXTENSION_ID` / `AMO_JWT_ISSUER` / `AMO_JWT_SECRET`
- `.cws-id` を実際の Chrome Web Store Extension ID に差し替える
- `manifest.json` の `browser_specific_settings.gecko.id` を自分の AMO アドオン ID に合わせる
- AMO listing（名前/概要/説明）は `webstore/store-listing.firefox.{ja,en}.txt` を編集。名前・概要は CI（`scripts/New-AmoMetadata.mjs` が生成する `amo-metadata.json` を `scripts/Publish-Amo.ps1` に渡す）が送り、説明は Edictora の `amo push` だけが更新する

## アーキテクチャと実装パターン
設計の詳細・守るべきパターンは [AGENTS.md](AGENTS.md) を参照してください。
