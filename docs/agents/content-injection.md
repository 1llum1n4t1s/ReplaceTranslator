# content script の注入とローカル HTML

- `fab.js` / `image-translator.js` は manifest `content_scripts` でトップフレームに常駐する（先頭は `ui-localizer.js`、その次に `actions.js` が注入される）。
- `translator.js` は `ui-localizer.js`+`actions.js`+`translation-core.js`+`lang.js` と共に `scripting.executeScript`（`allFrames: true`）でオンデマンド注入する。
- 選択翻訳は専用 ping の明示 ack を確認し、未注入なら `selection-translator.js` と CSS を初回操作時に注入する。画像描画は初回翻訳時に `image-renderer.js` を送信元フレームへ固定パスで注入する。
- ローカル HTML（`file:///*`）も対象。content_scripts の `matches` に `file:///*` を含める（`host_permissions` の `<all_urls>` は file スキームも覆うので追加不要）。
- ただし Chrome/Firefox とも、ユーザーが拡張の「ファイルの URL へのアクセスを許可する」を ON にするまで注入されない（OFF では常駐 content script も `executeScript` も効かず、SW は `not_injectable` を返す）。popup は `statusNotInjectable` で「file:// なら許可設定を ON にして再読み込み」と1文で案内する。`tab.url` は file 権限が無いと隠され chrome:// と判別できないため、URL 判定に頼らない。
- 画像翻訳は `isForbiddenImageUrl` が https 以外を弾くのでローカル画像には効かない。SSRF ガードを維持する。
