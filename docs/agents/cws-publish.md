# CWS 公開（`scripts/Publish-Cws.ps1`、PowerShell 7、API v2）

- 既存 OAuth secrets と publisher/item ID を維持し、同期 upload 成功・応答 ID・manifest 版の一致を確認する。既定の `-Stage All` は publish まで行うが、CI は `-Stage Upload` でアップロードだけを行い、申請は `cws-submit.yml` が `-Stage Publish` で行う。非同期 upload は版を確定できないため自動 publish せず停止する。
- 再実行: fetchStatus の item identity・revision state・distributionChannels の version を検証し、PUBLISHED / PUBLISHED_TO_TESTERS の登録版が今回 version と一致するときだけ「既に提出/公開済み・今回 ZIP の新規送信なし」と明示して終了する（ストア配布 bytes と今回 ZIP の同一性は確認したと扱わない）。未提出 draft・不明状態・非同期 upload は停止する。
- 公開は repository 単位の `queue: max`（最大100件）で直列化し、Dashboard や他の手動公開と並行しない。

## アップロードと申請の分離
`publish.yml` は検証済み ZIP を下書きとしてアップロードするだけで、申請しない（新ロケールの掲載画像欄はアップロード後でないと Dashboard に出ないため）。
1. `main` を push してから、同じ commit に軽量タグ `vx.y.z` を付けて push する（publish.yml がアップロードする）。
2. Dashboard（Edictora）でロケール別の掲載画像などを整えて下書き保存する。
3. `gh workflow run cws-submit.yml -f version=x.y.z --ref vx.y.z` で申請する。

- API v2 は未申請の下書き版を返さないため、下書きの版そのものは確認できない。`cws-submit.yml` は、実行 ref が軽量タグ `v<version>`（`main` の祖先）で manifest の版が入力と一致し、`publish.yml` の直近のアップロード成功 run（ステップ名 `Chrome Web Store にアップロード（下書き）`、`actions: read` で参照）が同じ commit・同じタグ起動のときだけ `:publish` する。
- 同版が申請済み・公開済み（PENDING_REVIEW / STAGED / PUBLISHED / PUBLISHED_TO_TESTERS）なら再送せず成功終了する。別版の審査中、より新しい版の存在、直近アップロードの進行中・失敗、状態不明は停止する。
- 同じ commit のアップロード成功 run が無い下書き（Dashboard での手動アップロードなど）は申請されないので、Dashboard から手動で申請する。
- 両 workflow は同じ concurrency group で直列化する。`environment: chrome-web-store` を使い、`.cws-id` と `CWS_EXTENSION_ID` の一致を確認する。
