# Chrome 起動スクリプトのシード

puppeteer.launch・chrome-launcher・Chrome の直接起動を足すときは、起動前に user-data-dir の `Local State` へ次を書く。

```json
{"password_manager":{"os_password_blank":false,"os_password_last_changed":"9223372036854775000"}}
```

- 理由: Windows の Chromium は新規プロファイルごとに空パスワードで LogonUser を呼び（`password_manager_util_win.cc` の `CheckBlankPasswordWithPrefs`）、ログオン失敗（Security 4625）として数えられる。並列・連続起動で Windows アカウントがロックされる（2026-11-15 実害）。
- userDataDir 未指定の起動は作らない。`webstore/vitrina/lib/capture.mjs` の `seedChromeProfile`（一時プロファイルは %TEMP% 配下）と同等の処理を先に呼ぶ。
- `webstore/vitrina/` は逐語コピーで対策済み。
