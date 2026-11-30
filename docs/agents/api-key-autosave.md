# API キー欄の自動保存

`src/popup/popup.js` の `bindKeyAutosave` の契約（回帰テストは `test/popup-settings-save.test.js`）。

- blur での保存は、入力された欄（`settingsDrafts` に入っている欄）だけに限る。反映前の空欄の blur で、保存済みキーを空文字で上書きしない。値が保存済みと同じなら保存せず draft だけ外す。
- 保存成功時は `reflectKeys()` で、入力中でない欄へ保存済みキーを反映する。失敗時は再試行用に入力を残す。
- 初期の `GET_STATE` が失敗したら、1秒間隔で最大3回再試行する（Service Worker 起動待ちの取りこぼし対策）。
- 初期応答は古い可能性があるため、保存応答を正本にして `reflectAfterSaves` で反映する。
- 設定の保存・複数PC同期を変えるときは `test/settings-sync.test.js` も確認する。
