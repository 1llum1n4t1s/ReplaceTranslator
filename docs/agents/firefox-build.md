# Firefox ビルド

- ソース `manifest.json` の `background` は Chrome 純正の `service_worker` のみ。`background.scripts` を入れると Chrome が「`'background.scripts' requires manifest version of 2 or lower.`」警告を出し続けるため入れない。Chrome は `src/service_worker.js` 冒頭の `importScripts(...)` で lib をロードする。
- Firefox は `background.service_worker` 非対応。xpi/AMO ビルド時に `build-firefox-manifest.mjs` が `background` を `{scripts:[...]}` へ変換する（`service_worker` キーは外す）。`scripts` は `src/service_worker.js` の `importScripts(...)` を単一ソースに自動生成する（lib 群 → 末尾に `src/service_worker.js`）。ロード対象を二重管理しない。`typeof importScripts === "function"` ガードで両対応。
- 変換を噛ませる箇所: `zip.sh`/`zip.ps1` の firefox variant、CI `publish.yml` の「Firefox 用ソースディレクトリ構築」。Chrome zip はソース manifest をそのまま使う。
- Firefox で unpacked 動作確認するときは `manifest.json` 直読みではなく、`./zip.sh firefox` で生成した xpi / firefox-build を使う（ソース manifest には `scripts` が無く background が動かない）。
- `browser_specific_settings.gecko`（id / strict_min_version / data_collection_permissions）は `manifest.json` に inline（Chrome は警告なく無視する）。
- offscreen / tabCapture など Firefox 未対応 API は使わない。
