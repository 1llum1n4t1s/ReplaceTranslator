# リリースと配信

- `.cws-id` + AMO listing（`webstore/store-listing.firefox.{ja,en}.txt` を single source に、CI で `scripts/New-AmoMetadata.mjs` が `amo-metadata.json` を生成）を使い、`/vava` で version bump → CI 配信する。
- バージョン番号（`package.json` / `manifest.json`）の更新は、ゆろさんが明示的に指示したときだけ行う。
- 配信は `main` のコミットに付けた軽量タグ `v<版>` の push で起動する（release branch は使わない）。`publish.yml` は Secrets を使う step より前の guard で、タグの形・軽量タグ・`main` の祖先・manifest の版との一致を確かめる。

## ストア掲載情報
AMO の掲載情報の更新は公開依頼時のみ、Edictora の `amo` で行う（手順は vava Skill の Firefox AMO 節）。対象と正本は `%APPDATA%\Edictora\config.json` の `amoAddons` にある `replace-translator` の設定で、公開前に `edictora_amo_diff`（`edictora amo diff --item 'replace-translator'`）で差分を確認する。`push` は下書きがなく即公開されうる。

掲載文の正本は `webstore/store-listing.firefox.{ja,en}.txt`。`■` 見出しと末尾の `=== END ===` は抽出範囲の目印なので形を変えない。スクリーンショットはこの設定の対象外で、AMO Developer Hub から手動でアップロードする。公開 workflow は版の提出で説明を送らない（Edictora は本文をエスケープして送るため、CI がそのまま送ると表示の書式が入れ替わる）ので、説明の変更は Edictora の `amo push` でだけ反映される。

## AMO 公開の HTTP 境界
公開 workflow は生成した最終 XPI を既存の配布物検証へ通し、SHA-256・GUID・version を `scripts/Publish-Amo.ps1`（PowerShell 7.2 以上）へ渡す。JWT 認証・全ページの非公開 listed 版検査・upload 検証・GUID に対する PUT 提出の受付応答まで確認する。XPI の同一 snapshot を hash 検証と送信に使い、保存 UUID の再利用・重複・不明な受付結果は停止する。CI 成功は審査完了・ストア公開を意味しない。旧 web-ext sign/承認タイムアウトを成功化する手順へ戻さない。

## CI 中間成果物
job 間の検証済み成果物は private R2 へ SigV4 で保存し、repository・commit・run・producer attempt の identity と各ファイルの SHA-256/サイズを検証して復元する。設定は `vars.CLOUDFLARE_ACCOUNT_ID` / `vars.R2_ARTIFACT_BUCKET` と `secrets.R2_ARTIFACT_ACCESS_KEY_ID` / `secrets.R2_ARTIFACT_SECRET_ACCESS_KEY`（当該 bucket 限定）。`ci-artifacts/` は30日保持後に lifecycle で削除され、恒久配布とは区別する。

## CWS
CI はアップロード（下書き）だけを行い、申請は Dashboard で掲載画像を整えた後に `cws-submit.yml` で行う。詳細は [cws-publish.md](cws-publish.md)。
