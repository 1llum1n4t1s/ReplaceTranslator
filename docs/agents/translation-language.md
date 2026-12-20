# ページ言語の解決と混在言語の翻訳

## 翻訳元の解決
- `sourceLang:"auto"` は translator.js の `detectPageLang()` がページ主要言語へ解決してから `TRANSLATE_BATCH` に載せる。実テキストの `chrome.i18n.detectLanguage`(CLD) を優先し、`html lang` は補助。`Lang.normalizeCode` で `ja-JP`→`ja`、`zh`→`zh-Hans` 等へ正規化する。返り値は `{lang, langs}`（各言語の割合を含む）。
- 自動翻訳では、ページ言語=翻訳先で非翻訳先言語の混在が少ないページは翻訳しない（日本語ページの英語メニュー断片を巻き込まず、API 呼び出しもゼロ）。
- 非翻訳先の言語が CLD で合計 50% 以上混在するページは skip せず、`sourceLang` を確定させず `auto` のまま残し、`buildSystemPrompt` の「target 以外を翻訳」で本文を拾う。主要言語が翻訳先でないときだけ `sourceLang` を確定する。
- popup の翻訳ボタン / FAB / 右クリックの手動翻訳は `manual:true` を translator まで伝播し、同一言語・混在率フィルターだけをバイパスする（小さい iframe の文字数フィルターは維持）。メインフレームは `skipped` を通知し、SW の `handleFrameProgress` は他フレームが翻訳中でないときだけ中継する。FAB は未翻訳状態へ、popup は `statusSameLang` を表示する。iframe の skip は静かに終わる。

## 混在言語のピンポイント翻訳
- `providers.js` の `buildSystemPrompt` が「すでに target 言語の要素はそのまま、同数同順 JSON で返す」と LLM に指示する。
- 翻訳元が確定しているとき（ユーザー明示 or ページ言語検出）は「source 言語の要素だけ翻訳し他言語はそのまま」、未確定のときだけ「target 以外を翻訳」。
- 翻訳先が日本語なら、日本語の文言 (`Lang.isJapanese`) は `enqueue` で除き API へ送らない (言い換えモードは除く)。ページ言語の検出には含めるため `accept()` には入れない。
- 翻訳先が日本語のとき、LLM が中国語・ハングル等で返した訳は SW の `healWrongLanguage` が `TranslationBatch.isWrongLanguage` で検出する。`translateWithCache` のキャッシュ経路だけでなく、キャッシュ対象外の経路（シークレットウィンドウ・`file://` など http(s) 以外・quick・`batchId` 無し）も同じ関数を通る。該当要素だけを 1 回送り直し（正常な訳は待たせず `TRANSLATE_PARTIAL` で先に届け、最終応答より先に配送を終える。後着すると content が破棄するため。先行配送は `batchId` があるときだけ）、直らなければ原文のまま残す。キャッシュに入れないのはキャッシュ経路の書込みだけで、非キャッシュ経路は元々書き込まない。過去に L2/L3 へ残った誤訳も命中扱いにせず取り直す。ストリーミングの途中適用でも同じ判定で除く。配送先と学習可否は `makeDelivery` の `delivery`（`send`・`tune`）で `translateWithHeal`/`translateWith` へ渡す。
- クライアント側は `accept()` で数値/記号/URL/1文字や対象外 subtree を事前除外する。除外範囲と閲覧専用本文の例外は DESIGN.md「重要な不変条件」に従う。
