# ストア掲載画像（vitrina）

- 掲載画像は Kagayoi 共通キット vitrina（正本は `Kagayoi.Support/clients/chrome-extension/store-assets/`）を `webstore/vitrina/` へ逐語コピーして作る。改変せず `bun <正本>/sync-kit.mjs --repo <このリポジトリ> [--check]` で同期する。
- データ: `webstore/store-assets.json`（9言語の文言・palette・captures・slides）、`webstore/fixtures/`（翻訳済みの架空記事の固定ページ）、`webstore/store-assets.steps.mjs`（撮影前の状態作り）。翻訳結果・クイック翻訳の訳文は fixture で、実際の LLM は呼ばない。API キーはダミー値の伏字。実拡張を Chrome for Testing に読み込んで実 UI を撮影する（無ければインストール済みの Chrome を自動で使う。`PUPPETEER_EXECUTABLE_PATH` を指定すればそれが優先）。
- 出力: `webstore/images/<locale>/screenshot-01..05.png` と `webstore/images/tile-small.png`・`tile-marquee.png`（ロケール共通）。
- puppeteer は `webstore/` の Git 除外済み package に隔離する（vitrina もここから解決する）。本体の devDependencies へ追加しない。
- 生成: `bun run --cwd webstore deps` の後、`bun run generate-screenshots`（= `bun webstore/vitrina/vitrina.mjs generate`。作業物の既定は `%TEMP%\vitrina-ReplaceTranslator`、Windows は release プロファイル）。検証は `bun webstore/vitrina/vitrina.mjs verify`。popup の見た目を変えたら再生成する。
- 隔離側も Bun 1.4.4、公開後24時間待機、puppeteer のみ trustedDependencies を維持する。
- 新規環境: `webstore/package.json` に `private: true`、`packageManager: "bun@1.4.4"`、`dependencies: { "puppeteer": "25.17.0" }`、`trustedDependencies: ["puppeteer"]`、`scripts: { "deps": "bun ../scripts/Install-Dependencies.mjs", "deps:resolve": "bun install" }` を置く。`webstore/bunfig.toml` の `[install]` に `minimumReleaseAge = 86400`、`[run]` に `bun = true` を指定し、`bun run --cwd webstore deps:resolve` で隔離 lock を作る。以後は frozen install を使う。これらはローカル専用で、強制 Git 追加しない。
- Chrome を起動する処理を足すときは [chrome-launch-seed.md](chrome-launch-seed.md) に従う。
