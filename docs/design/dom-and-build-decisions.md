# DOM・ビルド・UIに関する設計判断

## ネイティブJavaScriptとIIFE

ビルドツールと実行時依存を持たず、MV3で読み込むファイルをそのまま配布する。共通ライブラリはIIFEから `globalThis` へ限定公開するため、Chromeの `importScripts`、Firefoxのbackground scripts、contentへのオンデマンド注入で同じファイルを共有できる。一方でモジュール境界は静的importより弱いため、ESLintのglobal定義と純粋関数テストで契約を補強する。

## ビューポート優先・動的バッチ・限定並列

ページ全体を一括送信せず、利用者が先に読む領域を優先してバッチ化する。往復回数を抑えつつ、実測スループットとレート制限からバッチサイズを調整し、プロバイダ固有の並列上限を適用する。生成が正常終了したのに件数やJSONの形だけが崩れた応答は、大きさが原因ではないため学習サイズを縮めず、1回だけ直ちに送り直す。再び崩れた場合と出力切れはサイズを縮めて分割する。速度とAPI制限への耐性を得る代わりに、DOM監視、再試行、部分完了の状態管理が複雑になる。

## 動的DOM追従と復元可能な置換

MutationObserver、IntersectionObserver、ResizeObserverと遅延再走査を組み合わせ、SPA、無限スクロール、open Shadow DOM、遅延描画を追跡する。遅延再走査は短い時間で区切ってメインスレッドを譲り、長いページの操作を妨げない。譲る間にDOMや実行状態が変わり得るため、再開時に有効性を確かめ直す。SPAのURL変化はルートごとの新しいページ実行として扱い、言語判定、件数・文字数予算（APIへ送る一意要素単位で、送信時に数える）、進捗、observer、旧DOM参照を再初期化する。原文と拡張機能が書いた訳文を区別し、仮想DOMによる書き戻しと実際の文言更新を別処理にする。closed Shadow DOMと小さなiframeは対象外という境界を持つ。

## Chrome manifestを単一ソースにするクロスブラウザ配布

Chromeが受理する `background.service_worker` だけをソースmanifestに記述する。Firefox用の `background.scripts` はパッケージ生成時に自動導出し、二重管理による読み込み漏れを防ぐ。ローカルのFirefox確認でも生成済みXPIまたはFirefox buildを使う。

## 既存ページとUIの分離

FAB、選択翻訳、画像翻訳は接頭辞付きID・クラス、`all: initial`、同梱CSSでページ側スタイルとの衝突を抑える。動的文字列はDOM APIと `textContent` で構築し、拡張ページのCSPを `self` に限定する。
