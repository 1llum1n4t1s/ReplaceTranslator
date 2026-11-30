# リリースと配信

- `.cws-id` + AMO listing（`webstore/store-listing.firefox.{ja,en}.txt` を single source に、CI で `scripts/New-AmoMetadata.mjs` が `amo-metadata.json` を生成）を使い、`/vava` で version bump → CI 配信する。
- バージョン番号（`package.json` / `manifest.json`）の更新は、ゆろさんが明示的に指示したときだけ行う。
- 配信は `main` のコミットに付けた軽量タグ `v<版>` の push で起動する（release branch は使わない）。`publish.yml` は Secrets を使う step より前の guard で、タグの形・軽量タグ・`main` の祖先・manifest の版との一致を確かめる。

## ストア掲載情報
リポジトリルートで実行する。AMO 更新は公開依頼時のみ実行し、事前に同じコマンドへ `--dry-run` を付けて入力を確認する。

```powershell
bun "$HOME/.agents/skills/vava/scripts/update-amo-listing.mjs" --slug 'replace-translator' --listing 'ja=webstore/store-listing.firefox.ja.txt' --listing 'en-US=webstore/store-listing.firefox.en.txt' --privacy 'ja=docs/privacy-policy.md' --privacy 'en-US=docs/privacy-policy-en.md' --name 'ja=Replace AI Translator API' --name 'en-US=Replace AI Translator API' --homepage 'https://github.com/1llum1n4t1s/ReplaceTranslator' --support-url 'https://github.com/1llum1n4t1s/ReplaceTranslator/issues' --category 'other'
```

## AMO 公開の HTTP 境界
公開 workflow は生成した最終 XPI を既存の配布物検証へ通し、SHA-256・GUID・version を `scripts/Publish-Amo.ps1`（PowerShell 7.2 以上）へ渡す。JWT 認証・全ページの非公開 listed 版検査・upload 検証・GUID に対する PUT 提出の受付応答まで確認する。XPI の同一 snapshot を hash 検証と送信に使い、保存 UUID の再利用・重複・不明な受付結果は停止する。CI 成功は審査完了・ストア公開を意味しない。旧 web-ext sign/承認タイムアウトを成功化する手順へ戻さない。

## CI 中間成果物
job 間の検証済み成果物は private R2 へ SigV4 で保存し、repository・commit・run・producer attempt の identity と各ファイルの SHA-256/サイズを検証して復元する。設定は `vars.CLOUDFLARE_ACCOUNT_ID` / `vars.R2_ARTIFACT_BUCKET` と `secrets.R2_ARTIFACT_ACCESS_KEY_ID` / `secrets.R2_ARTIFACT_SECRET_ACCESS_KEY`（当該 bucket 限定）。`ci-artifacts/` は30日保持後に lifecycle で削除され、恒久配布とは区別する。

## CWS
CI はアップロード（下書き）だけを行い、申請は Dashboard で掲載画像を整えた後に `cws-submit.yml` で行う。詳細は [cws-publish.md](cws-publish.md)。
