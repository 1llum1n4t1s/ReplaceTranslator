# プロバイダ追加と推論設定

## プロバイダを追加する手順
1. `src/lib/translation-core.js` の `Providers` に定義（`requiresKey`/`batch`/`visionModel`/`defaultModel`/`models`/`keyUrl` 等）を足し、`Providers.ids` に id を追加する。`DEFAULT_SETTINGS.apiKeys`/`models` は `Providers.ids` から自動導出されるので手で足さない。
2. `src/lib/providers.js` の `buildRequest`/`parseResponse`/`parseUsage`/`buildModelsRequest`/`parseModels` に分岐を足す。
3. `test/providers.test.js` にケースを足す。
4. popup は静的カードを1個足すだけ。`popup.html` に `.provider-card[data-provider="X"]` を足し、既存カードの構造に従う。見出しは `button.pc-head[role="radio"][aria-checked][data-provider="X"]` 内に名前 `span#pname-X` とバッジ `[data-badge]`。キー入力 `input#key-X` は `aria-labelledby="pname-X key-X"` + `data-i18n-attr="aria-label:ariaApiKey"`。取得リンクは `a#link-X`（キー不要の MyMemory は取得リンクを置かず説明文だけ）。`popup.js` の `setLinks`/`reflectKeys`/`bindKeyAutosave` は `Providers.ids` をループするので個別配線は不要。
5. 方式は API キーのみ（ブラウザ拡張からのサブスクのログインセッション流用は大手3社の ToS 違反）。

## OpenAI 互換
chat/completions・Bearer・usage 同形・`/models` 一覧・OpenAI 画像形式を共有する provider（openai/xai/openrouter/deepseek/groq/fugu）は、`providers.js` の `OPENAI_COMPAT` 配列に id を足すだけで `isOpenAICompat(id)` の全分岐に乗る。条件を二重管理しない。
- models URL は endpoint の `/chat/completions` を `/models` に置換して導出する。
- `maxTokensCap` は OpenAI だけ `max_completion_tokens`、他は `max_tokens`。
- OpenRouter のモデル ID はベンダ接頭辞付きで、`model-pricing.js` の部分一致に当たる。
- vision 非対応の社（DeepSeek / Sakana Fugu）は `visionModel` を付けない。Fugu は variable-routing 価格のため `model-pricing.js` に載せず、価格不明でもモデル一覧から除外しない。

## 推論設定
- `reasoningEfforts[provider][model]` に明示値だけを保存する。「自動（推奨）」は翻訳向けの最小値を使う。
- `providers.js` の `reasoningProfile` が popup の選択肢と request builder の検証を共有し、受理しない値は自動値へ戻す。
- 変換先: OpenAI/xAI/Groq は `reasoning_effort`、OpenRouter/Fugu は `reasoning`、DeepSeek Flash/v4 は thinking toggle + effort、Anthropic は `output_config.effort`、Gemini 2.5 は thinking budget、Gemini 3+ は `thinkingLevel`。`tuneReasoning` が互換でない制御だけをprovider/model別に吸収する。
- 推論OFF は `none`。OFF にできるモデルにだけ出し、自動値と同じでも popup に明示する。Anthropic は `thinking:disabled`（Sonnet 5.5 だけ `between_tools`）+ `effort:"low"` で、深度を指定したときは `thinking` を送らない。Opus 5.5 / Fable / Mythos は常時思考で OFF 不可。
- Opus / Sonnet 5.6 も OFF 不可（`disabled` と `between_tools` は 400）。`THINKING_REQUIRED` に当たるモデル（OpenRouter の `anthropic/claude-*-5.6` を含む）は能力情報が `none` を載せていても読み出し時に外し、thinking の分だけ出力上限を `THINKING_HEADROOM_TOKENS` 増やす。
- 能力表の意味を変えたら `MODEL_LIST_CACHE_VERSION` と `PRICING_VERSION` を上げる（キャッシュが同梱表より優先されるため）。
- 通常・stream・画像の全経路へ同じ値を渡し、effort 変更時は翻訳キャッシュキーも分ける。
- 未知モデルには推論量も温度も推測して送らず、プロバイダの既定に任せる。
