"use strict";

// 翻訳時・設定画面で読み込む共通定義。軽量 actions.js の後に評価する。
(function () {
  if (!ExtUtil.claimScript("__rtTranslationCoreLoaded")) return;
  // translation-core.js が stale marker を更新して再評価されたときは、公開 helper も現行コードへ更新する。
  globalThis.TranslationBatch = Object.freeze({
    CONTEXT_MAX_CHARS: 240,
    // groupExactTexts は本番経路から使われなくなったため撤去した (文脈なしの完全一致は groupContextualTexts(texts, []) と同じ)。
    groupContextualTexts,
    contextKey: translationContextKey,
    normalizeContexts: normalizeTranslationContexts,
    shouldRetry: shouldRetryTranslation,
    isOversize: isOversizeTranslation,
    cacheKey: translationCacheKey,
    isWrongLanguage: isWrongLanguageTranslation,
    wrongLanguageIndices,
    normalizeCacheRecords: normalizeTranslationCacheRecords,
    attemptedTextCount,
    // 下の 2 つは content (translator.js) と popup (popup.js) の分岐を純関数へ寄せたもの。
    // この Object.freeze は IIFE 先頭で評価されるため、function 宣言の巻き上げに依存する (const/let の関数式にしない)。
    isDailyQuotaMessage,
    classifyBatchResult,
  });

  const Providers = {
    openai: Object.freeze({
      id: "openai",
      label: "OpenAI",
      endpoint: "https://api.openai.com/v1/chat/completions",
      defaultModel: "gpt-5.4-mini",
      visionModel: "gpt-5.4-mini",  // 画像翻訳は速い軽量 vision を既定で使う (テキスト選択モデルに依らない)
      models: Object.freeze(["gpt-6-luna", "gpt-6-sol", "gpt-6-astra", "gpt-5.4-mini", "gpt-5.5", "gpt-4.1-mini"]),
      keyUrl: "https://platform.openai.com/api-keys",
    }),
    anthropic: Object.freeze({
      id: "anthropic",
      label: "Anthropic (Claude)",
      endpoint: "https://api.anthropic.com/v1/messages",
      defaultModel: "claude-haiku-4-5",
      visionModel: "claude-haiku-4-5",  // 画像翻訳は最速 vision (haiku) を既定で使う
      models: Object.freeze(["claude-haiku-4-5", "claude-sonnet-4-6", "claude-opus-4-8"]),
      keyUrl: "https://console.anthropic.com/settings/keys",
    }),
    gemini: Object.freeze({
      id: "gemini",
      label: "Google Gemini",
      endpoint: "https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent",
      defaultModel: "gemini-2.5-flash",
      visionModel: "gemini-2.5-flash",  // 画像翻訳は速い flash を既定で使う
      // gemini-2.0-flash(-lite) は 2026-06-01 に Google が廃止 (404) → 一覧から除外。
      // 既定は安価で現行の 2.5-flash (廃止 2026-10-16 予定 = 期日が来たら要 bump)。3.5-flash は高性能だが ~5x 高い選択肢。
      models: Object.freeze(["gemini-2.5-flash", "gemini-3.5-flash", "gemini-2.5-pro", "gemini-2.5-flash-lite"]),
      keyUrl: "https://aistudio.google.com/app/apikey",
      // 無料枠の Gemini は RPM が低い (flash ~10 RPM)。既定 24 並列だと起動直後に 429/503 が多発し
      // リトライ枯渇で大量 skip → 未翻訳。並列を絞って無料枠でも訳し切れるようにする (有料枠は遅くなる代償)。
      maxConcurrency: 3,
    }),
    xai: Object.freeze({
      id: "xai",
      label: "xAI (Grok)",
      // xAI は OpenAI 互換 API (chat/completions・Bearer・usage 同形)
      endpoint: "https://api.x.ai/v1/chat/completions",
      // grok-4-1-fast(-non)-reasoning は 2026-05-15 に廃止 (API は grok-4.3 へリダイレクト) → 既定/一覧を現行へ。
      defaultModel: "grok-4.3",
      models: Object.freeze(["grok-4.3", "grok-4.7"]),
      keyUrl: "https://console.x.ai/",
    }),
    openrouter: Object.freeze({
      id: "openrouter",
      label: "OpenRouter",
      // OpenRouter は OpenAI 互換 (chat/completions・Bearer)。1 キーで各社モデルを横断利用できる
      endpoint: "https://openrouter.ai/api/v1/chat/completions",
      defaultModel: "google/gemini-2.5-flash",
      visionModel: "google/gemini-2.5-flash",  // 画像翻訳は bbox 精度の高い Gemini flash を OpenRouter 経由で使う
      // deepseek/deepseek-chat は退役済み。OpenRouter 側は無日付の公開版を配信しないため、
      // 日付入りスナップショットを載せる (latest エイリアスは filterTranslationModels が弾く)。
      models: Object.freeze(["google/gemini-2.5-flash", "openai/gpt-4.1-mini", "anthropic/claude-haiku-4.5", "deepseek/deepseek-v4-flash-0731"]),
      keyUrl: "https://openrouter.ai/keys",
    }),
    deepseek: Object.freeze({
      id: "deepseek",
      label: "DeepSeek",
      // DeepSeek は OpenAI 互換 (chat/completions・Bearer)。画像翻訳用モデルは未設定。
      // deepseek-v4-flash は V4.1 Flash への互換エイリアス。正規 ID は deepseek-flash。
      endpoint: "https://api.deepseek.com/v1/chat/completions",
      defaultModel: "deepseek-flash",
      models: Object.freeze(["deepseek-flash", "deepseek-v4-pro"]),
      keyUrl: "https://platform.deepseek.com/api_keys",
    }),
    groq: Object.freeze({
      id: "groq",
      label: "Groq",
      // Groq は OpenAI 互換 (chat/completions・Bearer)。超高速・無料枠あり
      endpoint: "https://api.groq.com/openai/v1/chat/completions",
      // developer/free tier では llama-3.3 が 2026-08-16、Llama 4 Scout が 2026-07-17 に停止済み。
      // テキストは公式移行先、画像は現行の vision 対応 Qwen を使う (enterprise の旧モデル選択は保存値として維持)。
      defaultModel: "openai/gpt-oss-120b",
      visionModel: "qwen/qwen3.8-27b",
      models: Object.freeze(["openai/gpt-oss-120b", "openai/gpt-oss-20b", "qwen/qwen3.8-27b"]),
      keyUrl: "https://console.groq.com/keys",
    }),
    fugu: Object.freeze({
      id: "fugu",
      label: "Sakana AI (Fugu)",
      // Sakana Fugu は OpenAI 互換 (chat/completions・Bearer・/models・usage 同形)。
      // fugu = 既定ルーティングモデル (タスクに応じ最適な下位モデルへ自動振り分け)、fugu-ultra = 上位固定モデル。
      // vision は未対応 (visionModel なし → 画像翻訳「訳」ボタンは出さない)。
      endpoint: "https://api.sakana.ai/v1/chat/completions",
      defaultModel: "fugu",
      models: Object.freeze(["fugu", "fugu-ultra"]),
      keyUrl: "https://console.sakana.ai/",
    }),
    mymemory: Object.freeze({
      id: "mymemory",
      label: "MyMemory",
      // 無料の NMT。GET 方式・1 テキスト/リクエスト・q は最大 500 バイト・LLM ではない
      endpoint: "https://api.mymemory.translated.net/get",
      defaultModel: null,
      models: Object.freeze([]),
      keyUrl: "https://mymemory.translated.net/doc/spec.php",
      requiresKey: false,  // キー不要 (de にメールを入れると無料枠が拡大)
      batch: false,        // 1 テキスト/リクエスト
      maxBytes: 500,       // q は最大 500 バイト
    }),
  };
  // ids / get は列挙不可で持たせる (Object.keys(Providers) にプロバイダ ID だけが並ぶようにする)
  Object.defineProperty(Providers, "ids", {
    value: Object.freeze(["openai", "anthropic", "gemini", "xai", "openrouter", "deepseek", "groq", "fugu", "mymemory"]),
    enumerable: false,
  });
  Object.defineProperty(Providers, "get", {
    value: function (id) { return Providers.ids.includes(id) ? Providers[id] : null; },
    enumerable: false,
  });
  // 画像翻訳(vision)対応プロバイダか。visionModel を持つ社のみ true (openai/anthropic/gemini/openrouter/groq)。
  // xai/deepseek(text のみ)/mymemory(NMT) は false。content のボタン出し分けと SW の no_vision 判定で共有する。
  Object.defineProperty(Providers, "supportsImage", {
    value: function (id) { const p = Providers.get(id); return Boolean(p && p.visionModel); },
    enumerable: false,
  });
  Object.freeze(Providers);

  const PROVIDER_IDS = Providers.ids;

  // モデル別 reasoning effort の保存値。API へ送れる値だけを通し、popup から未知値や巨大な辞書を
  // SETTINGS に持ち込ませない。Gemini 2.5 は named effort ではなく thinkingBudget なので、
  // UI の明示プリセットだけ budget:<tokens> として保存する。
  const REASONING_EFFORT_VALUES = Object.freeze(new Set([
    "none", "minimal", "low", "medium", "high", "xhigh", "max", "default",
    "budget:1024", "budget:4096", "budget:8192",
  ]));
  const REASONING_EFFORT_MAX_MODELS = 50;
  const REASONING_EFFORT_MAX_MODEL_CHARS = 300;

  function normalizeReasoningEfforts(value) {
    const source = value && typeof value === "object" ? value : {};
    const result = {};
    for (const providerId of PROVIDER_IDS) {
      const providerSource = source[providerId] && typeof source[providerId] === "object"
        ? source[providerId]
        : {};
      const providerResult = {};
      let count = 0;
      for (const [model, effort] of Object.entries(providerSource)) {
        if (count >= REASONING_EFFORT_MAX_MODELS) break;
        if (!model || model.length > REASONING_EFFORT_MAX_MODEL_CHARS ||
            model === "__proto__" || model === "constructor" || model === "prototype") continue;
        if (!REASONING_EFFORT_VALUES.has(effort)) continue;
        providerResult[model] = effort;
        count++;
      }
      result[providerId] = providerResult;
    }
    return result;
  }

  // ---- 自動翻訳ブラックリスト ----
  // popup の複数行入力・SW の自動翻訳 gate・右クリック切替で同じ判定を共有する。
  const AUTO_BLACKLIST_MAX_ENTRIES = 500;
  const AUTO_BLACKLIST_MAX_PATTERN_CHARS = 1000;

  function normalizeAutoTranslateBlacklist(value) {
    const source = Array.isArray(value) ? value : (typeof value === "string" ? [value] : []);
    const result = [];
    const seen = new Set();
    for (const item of source) {
      if (typeof item !== "string") continue;
      for (const raw of item.split(/\r?\n/)) {
        const pattern = raw.trim();
        if (!pattern || pattern.length > AUTO_BLACKLIST_MAX_PATTERN_CHARS || seen.has(pattern)) continue;
        seen.add(pattern);
        result.push(pattern);
        if (result.length >= AUTO_BLACKLIST_MAX_ENTRIES) return result;
      }
    }
    return result;
  }

  // 正規表現は '*' が重なる規則でバックトラックして止まるため、'*' で区切った部分を順に探す。
  // 照合先（URL の href・hostname・path）は ASCII なので、大文字小文字は A-Z だけそろえる。
  function globMatches(value, pattern, prefix) {
    const lower = (text) => text.replace(/[A-Z]+/g, (chars) => chars.toLowerCase());
    const text = lower(value);
    const parts = lower(pattern).split("*");
    if (prefix) parts.push("");
    if (parts.length === 1) return text === parts[0];
    const first = parts.shift();
    const last = parts.pop();
    if (!text.startsWith(first)) return false;
    let pos = first.length;
    for (const part of parts) {
      const found = text.indexOf(part, pos);
      if (found < 0) return false;
      pos = found + part.length;
    }
    return text.length - last.length >= pos && text.endsWith(last);
  }

  // 照合先の hostname は Punycode なので、規則の非 ASCII ホストをラベル単位で同じ形へそろえる
  // (保存値は書き換えない)。'*' と非 ASCII が同じラベルにあるものや、ホスト名にできないものは null。
  const NON_ASCII = /[^\x00-\x7f]/;
  function toAsciiHost(host) {
    if (!NON_ASCII.test(host)) return host;
    const labels = host.split(/[.。．｡]/).map((label) => {
      if (!NON_ASCII.test(label)) return label;
      if (label.includes("*")) return null;
      try { return new URL(`http://${label}.invalid`).hostname.slice(0, -".invalid".length); } catch (_e) { return null; }
    });
    return labels.includes(null) ? null : labels.join(".");
  }
  function toAsciiRule(pattern) {
    // '*' の無い URL 規則は new URL() が Punycode 化する (ポートや ?/# が直後にあっても扱える)
    if (pattern.includes("://") && !pattern.includes("*")) return pattern;
    const [, scheme = "", host, rest] = /^([^/]*:\/\/)?([^/]*)([\s\S]*)$/.exec(pattern);
    const ascii = toAsciiHost(host);
    return ascii === null ? null : scheme + ascii + rest;
  }

  function autoBlacklistPatternMatches(url, rawPattern) {
    const pattern = toAsciiRule(rawPattern);
    if (pattern === null) return false;
    if (pattern.includes("://")) {
      if (pattern.includes("*")) return globMatches(url.href, pattern, false);
      try {
        const ruleUrl = new URL(pattern);
        if (ruleUrl.origin !== url.origin) return false;
        const rulePath = ruleUrl.pathname + ruleUrl.search + ruleUrl.hash;
        const actualPath = url.pathname + url.search + url.hash;
        return actualPath.startsWith(rulePath);
      } catch (_e) { return false; }
    }

    const slash = pattern.indexOf("/");
    const hostPattern = slash >= 0 ? pattern.slice(0, slash) : pattern;
    const pathPattern = slash >= 0 ? pattern.slice(slash) : "";
    if (!hostPattern || !globMatches(url.hostname, hostPattern, false)) return false;
    if (!pathPattern) return true;
    const actualPath = url.pathname + url.search + url.hash;
    return globMatches(actualPath, pathPattern, !pathPattern.includes("*"));
  }

  // 無関係な 2 つの URL の両方に当たる規則は、すべてのサイトを止める (http / https それぞれで確かめる)。
  const MATCH_ALL_PROBES = ["https:", "http:"].map((scheme) =>
    [`${scheme}//probe-a.invalid/x`, `${scheme}//probe-b.test/`]);
  function blacklistRuleProblem(rule) {
    const ascii = toAsciiRule(rule);
    if (ascii === null) return "invalid";
    if (MATCH_ALL_PROBES.some((pair) => pair.every((url) => autoBlacklistPatternMatches(new URL(url), rule)))) return "all";
    if (ascii.includes("://")) {
      if (ascii.includes("*")) return /\s/.test(ascii) ? "invalid" : "";
      try { new URL(ascii); return ""; } catch (_e) { return "invalid"; }
    }
    const host = ascii.split("/")[0];
    if (!host) return "invalid";
    if (/^[^[]*:/.test(host)) return "port";
    return /[\s#<>?@\\^|%]/.test(host) ? "invalid" : "";
  }

  // 入力の行ごとの問題。dropped の行は normalize で保存されない (呼び出し側は入力を書き戻さない)。
  function inspectAutoTranslateBlacklist(text) {
    const issues = [];
    const seen = new Set();
    String(text).split(/\r?\n/).forEach((raw, index) => {
      const rule = raw.trim();
      if (!rule) return;
      const dropped = rule.length > AUTO_BLACKLIST_MAX_PATTERN_CHARS ? "tooLong"
        : !seen.has(rule) && seen.size >= AUTO_BLACKLIST_MAX_ENTRIES ? "limit" : "";
      if (!dropped) seen.add(rule);
      const reason = dropped || blacklistRuleProblem(rule);
      if (reason) issues.push({ line: index + 1, rule, reason, dropped: Boolean(dropped) });
    });
    return issues;
  }

  function matchingAutoTranslatePatterns(urlValue, value) {
    let url;
    try { url = new URL(urlValue); } catch (_e) { return []; }
    return normalizeAutoTranslateBlacklist(value).filter((pattern) => autoBlacklistPatternMatches(url, pattern));
  }

  function autoTranslateBlacklistMatches(urlValue, value) {
    return matchingAutoTranslatePatterns(urlValue, value).length > 0;
  }

  function autoTranslateSitePattern(urlValue) {
    try {
      const url = new URL(urlValue);
      return (url.protocol === "http:" || url.protocol === "https:") && url.hostname ? url.hostname.toLowerCase() : null;
    } catch (_e) { return null; }
  }

  function toggleAutoTranslateSite(urlValue, value) {
    const patterns = normalizeAutoTranslateBlacklist(value);
    const matching = matchingAutoTranslatePatterns(urlValue, patterns);
    if (matching.length) {
      const remove = new Set(matching);
      return { patterns: patterns.filter((pattern) => !remove.has(pattern)), excluded: false };
    }
    const site = autoTranslateSitePattern(urlValue);
    if (!site) return { patterns, excluded: false };
    return { patterns: patterns.concat(site), excluded: true };
  }

  const AutoTranslateBlacklist = Object.freeze({
    normalize: normalizeAutoTranslateBlacklist,
    matches: autoTranslateBlacklistMatches,
    sitePattern: autoTranslateSitePattern,
    toggleSite: toggleAutoTranslateSite,
    inspect: inspectAutoTranslateBlacklist,
    maxEntries: AUTO_BLACKLIST_MAX_ENTRIES,
  });

  // ---- 設定スキーマ ----
  const EMPTY_REASONING_EFFORTS = Object.freeze(Object.fromEntries(
    PROVIDER_IDS.map((id) => [id, Object.freeze({})])
  ));
  // 通常翻訳の翻訳スタイル。normalize の許可リスト・popup の選択肢・providers の指示が同じ一覧を参照する
  // (以前は各所に同じ配列を手書きしており、スタイル追加時の更新漏れで「保存できるが指示が付かない」等がずれ得た)。
  // 廃止した casual/literal はここに含めず、normalize で natural へ移行する。
  const TRANSLATION_STYLES = Object.freeze(["natural", "cute", "formal", "mild", "toxic", "osaka", "ibaraki", "gyaru", "custom"]);
  // 日本語専用の翻訳スタイル (方言・ギャル文字)。翻訳先が日本語以外のときは指示を付けず、popup も選択肢を隠す。
  // 保存値は保持するので、翻訳先を日本語へ戻すとそのまま有効になる。
  const JAPANESE_ONLY_STYLES = Object.freeze(["osaka", "ibaraki", "gyaru"]);
  // 言い換えスタイル (言い換えモード ON のとき、翻訳先言語で書かれた文の言い換え方)。
  // ID と値は v1.0.34 の rewriteStyle と同じにして、旧版端末との同期記録をそのまま適用できるようにする。
  // osaka/ibaraki/gyaru は JAPANESE_ONLY_STYLES と同じく翻訳先が日本語のときだけ効き、それ以外は mild 扱い。
  const REWRITE_STYLES = Object.freeze(["mild", "formal", "toxic", "osaka", "ibaraki", "gyaru"]);
  const DEFAULT_SETTINGS = Object.freeze({
    provider: "mymemory",        // キー不要で即翻訳できる MyMemory を既定に (インストール直後にすぐ使える)
    sourceLang: "auto",          // auto = ページの主要言語を検出して翻訳元にする (検出不能時は target 以外を翻訳)
    targetLang: "ja",
    quickSourceLang: "auto",
    quickTargetLang: "ja",
    // apiKeys / models は Providers.ids の順で導出する (EMPTY_REASONING_EFFORTS と同じ方法)。
    // 旧版はプロバイダ定義と別に手書きしており、既定モデルの bump やプロバイダ追加で二重管理になっていた。
    // キー順は Providers.ids の順 = 旧手書きの順と同一なので、JSON 表現 (保存値・同期比較) も変わらない。
    apiKeys: Object.freeze(Object.fromEntries(PROVIDER_IDS.map((id) => [id, ""]))),
    models: Object.freeze(Object.fromEntries(PROVIDER_IDS.map((id) => [id, Providers[id].defaultModel]))),
    reasoningEfforts: EMPTY_REASONING_EFFORTS, // provider → model ID → 明示 effort。欠損は翻訳向け自動最小値
    translationStyle: "natural",
    customPrompt: "", // LLMへの追加翻訳指示。出力形式・翻訳対象の契約は維持する
    // 言い換えモード: 翻訳元/翻訳先による通常のページ翻訳に追加で、すでに翻訳先言語で書かれた文を
    // 翻訳先言語のまま rewriteStyle で言い換える (LLM のみ)。翻訳先言語が主体のページも同一言語スキップしない。
    // 翻訳元/翻訳先/翻訳スタイルの設定はそのまま使い、OFF なら従来どおりの翻訳だけを行う。
    rewriteMode: false,
    rewriteStyle: "mild", // mild=まろやか / formal=丁寧 / toxic=辛辣 / osaka=関西弁 / ibaraki=茨城弁 / gyaru=ギャル文字 (方言・ギャル文字も穏やかにしつつ書き換える。日本語以外の翻訳先では mild)
    syncSettings: false, // この端末でのブラウザー設定同期への明示 opt-in
    autoTranslate: false,        // 全ページ自動翻訳 (popup トグルで ON/OFF。ON で開いたページを自動翻訳)
    autoTranslateBlacklist: Object.freeze([]), // 自動翻訳だけを抑止する URL/host glob の複数行リスト
    persistentTranslationCache: false, // 原文/訳文の storage.local 永続キャッシュ (既定 OFF。明示 opt-in のみ)
    showFab: false,              // ページ右下のフローティング翻訳ボタン (既定 OFF。popup/右クリックから翻訳できるため希望者だけ ON)
    showImageButton: false,      // 画像ホバー時の「訳」ボタン (既定 OFF。希望者だけ ON)
    // 選択テキスト翻訳 (ホットキー Ctrl+Shift+L / 右クリック) は常時有効。ON/OFF フラグは持たない
    // (明示操作でしか起きないため無効化の必要が無く、UI に出ない false が残ると無反応の原因になる)。
    selectionMode: "bubble",     // 選択翻訳の表示方法: "bubble"=浮遊バブル / "inline"=選択ブロック直後に対訳を差し込む(累積保持)
    fabOpacity: 1,               // フローティングボタンの不透明度 (乗数)。1=既定の見た目、下げるほど透ける (fab.css の --rest に掛ける)
  });

  // フローティングボタンの不透明度 (乗数) の許容範囲。0=完全透明で操作不能になるのを防ぐため下限 0.2、上限 1.0 に丸める。
  const FAB_OPACITY_MIN = 0.2;
  const FAB_OPACITY_MAX = 1;
  function clampFabOpacity(v) {
    // null・空文字は Number() で 0 になり最小値へ丸まってしまうため、未設定として扱う
    const blank = v === null || (typeof v === "string" && v.trim() === "");
    const n = blank ? NaN : Number(v);
    if (!Number.isFinite(n)) return DEFAULT_SETTINGS.fabOpacity; // 未設定 / 非数値は既定 (1) に倒す
    return Math.min(FAB_OPACITY_MAX, Math.max(FAB_OPACITY_MIN, n));
  }

  // 各社が廃止したモデル ID。保存設定 (settings.models[*]) に残っていると翻訳時に 404 で詰むため、
  // normalize 時に既定モデルへ自動移行する (動的取得 GET_MODELS を待たずに復旧する)。廃止が出たらここに足す。
  const RETIRED_MODELS = Object.freeze(new Set([
    // Google Gemini (2.0 系は 2026-06-01 廃止)
    "gemini-2.0-flash", "gemini-2.0-flash-001", "gemini-2.0-flash-lite", "gemini-2.0-flash-lite-001",
    "gemini-1.5-flash", "gemini-1.5-flash-8b", "gemini-1.5-pro",
    // xAI Grok (2026-05-15 廃止)
    "grok-4-1-fast-non-reasoning", "grok-4-1-fast-reasoning",
    // Groq (kimi-k2 廃止)
    "moonshotai/kimi-k2-instruct", "moonshotai/kimi-k2-instruct-0905",
    // DeepSeek (旧エイリアスは 2026-07-24 廃止 → v4 系へ移行。OpenRouter 側の同名 ID も同時に消滅)
    "deepseek-chat", "deepseek-reasoner", "deepseek/deepseek-chat", "deepseek/deepseek-reasoner",
    // Anthropic (旧世代スナップショット ID。日付付きを保存していた稀ケース向けの防御)
    "claude-3-7-sonnet-20250219", "claude-3-5-sonnet-20241022", "claude-3-5-sonnet-20240620",
    "claude-3-5-haiku-20241022", "claude-3-opus-20240229", "claude-3-sonnet-20240229",
    "claude-3-haiku-20240307", "claude-2.0", "claude-2.1",
  ]));

  /**
   * 任意の入力を完全な設定オブジェクトに正規化する純粋関数。
   * 未知キーは捨て、欠損キーはデフォルトで埋める (前方/後方互換 + APPLY_SETTINGS の partial payload 防御)。
   */
  function normalizeSettings(raw) {
    const r = (raw && typeof raw === "object") ? raw : {};
    const provider = PROVIDER_IDS.includes(r.provider) ? r.provider : DEFAULT_SETTINGS.provider;
    const apiKeysIn = (r.apiKeys && typeof r.apiKeys === "object") ? r.apiKeys : {};
    const modelsIn = (r.models && typeof r.models === "object") ? r.models : {};
    const apiKeys = {};
    const models = {};
    for (const id of PROVIDER_IDS) {
      apiKeys[id] = typeof apiKeysIn[id] === "string" ? apiKeysIn[id] : "";
      const saved = (typeof modelsIn[id] === "string" && modelsIn[id]) ? modelsIn[id] : null;
      // 廃止モデルが保存されていたら既定へ移行する (古い保存値で 404 のまま詰むのを防ぐ)。
      // 既定モデル自体が廃止済みのとき (廃止期日が来て RETIRED へ足したが defaultModel の更新を忘れた等) は、
      // 廃止モデルを書き戻して実行時 404 自己修復と往復し続けないよう null (未選択 → live 取得で解決) に倒す。
      const def = Providers[id].defaultModel;
      const fallbackModel = (def && RETIRED_MODELS.has(def)) ? null : def;
      const liveVoice = (id === "openai" || id === "openrouter") && /^(?:openai\/)?gpt-live(?:-|$)/i.test(saved || "");
      models[id] = (saved && !RETIRED_MODELS.has(saved) && !liveVoice) ? saved : fallbackModel;
    }
    return {
      provider,
      sourceLang: (typeof r.sourceLang === "string" && r.sourceLang) ? r.sourceLang : DEFAULT_SETTINGS.sourceLang,
      targetLang: (typeof r.targetLang === "string" && r.targetLang) ? r.targetLang : DEFAULT_SETTINGS.targetLang,
      quickSourceLang: (typeof r.quickSourceLang === "string" && r.quickSourceLang) ? r.quickSourceLang
        : ((typeof r.sourceLang === "string" && r.sourceLang) ? r.sourceLang : DEFAULT_SETTINGS.quickSourceLang),
      quickTargetLang: (typeof r.quickTargetLang === "string" && r.quickTargetLang) ? r.quickTargetLang
        : ((typeof r.targetLang === "string" && r.targetLang) ? r.targetLang : DEFAULT_SETTINGS.quickTargetLang),
      apiKeys,
      models,
      reasoningEfforts: normalizeReasoningEfforts(r.reasoningEfforts),
      translationStyle: TRANSLATION_STYLES.includes(r.translationStyle) ? r.translationStyle : "natural", // 廃止した casual/literal は自然 (natural) へ移行する
      customPrompt: typeof r.customPrompt === "string" ? r.customPrompt.trim().slice(0, 2000) : "",
      rewriteMode: r.rewriteMode === true, // 既定 OFF。明示 true だけ有効 (欠損・旧設定は通常翻訳のまま)
      rewriteStyle: REWRITE_STYLES.includes(r.rewriteStyle) ? r.rewriteStyle : DEFAULT_SETTINGS.rewriteStyle,
      syncSettings: r.syncSettings === true,
      autoTranslate: Boolean(r.autoTranslate),
      autoTranslateBlacklist: normalizeAutoTranslateBlacklist(r.autoTranslateBlacklist),
      persistentTranslationCache: r.persistentTranslationCache === true, // 原文を永続保存するため厳密な明示 true だけ有効
      showFab: r.showFab === true, // 既定 OFF。明示的に ON にした保存値だけ有効 (キー欠損 = 既定の OFF に倒す)
      showImageButton: r.showImageButton === true, // 既定 OFF。明示的に ON にした保存値だけ有効 (showFab と同形)
      selectionMode: r.selectionMode === "inline" ? "inline" : "bubble", // 未知値は既定の "bubble" に倒す (後方互換)
      fabOpacity: clampFabOpacity(r.fabOpacity), // 0.2〜1.0 に丸める (欠損設定でも既定 1 に倒す)
    };
  }

  // 言い換えが実際に効くか。言い換えは LLM のプロンプトで行うため、NMT (MyMemory 等の batch:false) では
  // 保存値が ON でも通常翻訳として扱う (同一言語スキップも従来どおり。翻訳先言語のページごとに無駄な NMT 呼び出しを出さない)。
  // ページ翻訳の開始時に SW がこの判定で rewriteMode を確定し、content・セッション・プロンプトが同じ値を使う。
  function rewriteActive(settings) {
    if (!settings || settings.rewriteMode !== true) return false;
    const provider = Providers.get(settings.provider);
    return Boolean(provider && provider.batch !== false);
  }

  // 入れ子は変更された項目だけを適用する。推論量のnullは自動へ戻す削除指定。
  function mergeSettingsPatch(base, patch) {
    const p = patch && typeof patch === "object" ? patch : {};
    const next = { ...base, ...p };
    for (const key of ["models", "apiKeys"]) {
      if (p[key] && typeof p[key] === "object") next[key] = { ...base[key], ...p[key] };
    }
    if (p.reasoningEfforts && typeof p.reasoningEfforts === "object") {
      next.reasoningEfforts = { ...base.reasoningEfforts };
      for (const provider of Providers.ids) {
        if (Object.hasOwn(p.reasoningEfforts, provider)) {
          next.reasoningEfforts[provider] = { ...base.reasoningEfforts?.[provider], ...p.reasoningEfforts[provider] };
        }
      }
    }
    if (p.autoTranslateBlacklistChanges && typeof p.autoTranslateBlacklistChanges === "object") {
      const changes = p.autoTranslateBlacklistChanges;
      const removed = new Set(normalizeAutoTranslateBlacklist(changes.remove));
      next.autoTranslateBlacklist = [...normalizeAutoTranslateBlacklist(base.autoTranslateBlacklist).filter(rule => !removed.has(rule)),
        ...normalizeAutoTranslateBlacklist(changes.add)];
    }
    return normalizeSettings(next);
  }

  const SettingsSchema = Object.freeze({
    DEFAULTS: DEFAULT_SETTINGS,
    normalize: normalizeSettings,
    mergePatch: mergeSettingsPatch,
    // スタイル一覧は凍結配列で読み取り専用に公開する (globalThis へ別名を増やさず SettingsSchema 経由で参照させる)。
    TRANSLATION_STYLES,
    JAPANESE_ONLY_STYLES,
    REWRITE_STYLES,
    rewriteActive,
  });

  // ---- トークン使用量ヘルパー ----
  // tokenUsage の形: { "YYYY-MM": { openai:{input,output}, anthropic:{...}, gemini:{...} } }

  // 月キー生成 (テスト容易化のため Date を引数で受ける。省略時は現在)
  function currentMonthKey(date) {
    const d = date || new Date();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    return `${y}-${m}`;
  }

  // 古い月キーを間引く (最新 keepMonths 件だけ残す。"YYYY-MM" は辞書順 = 時系列順)
  function pruneUsage(store, keepMonths) {
    if (!store || typeof store !== "object") return {};
    const keys = Object.keys(store).sort();
    const keep = keys.slice(Math.max(0, keys.length - (keepMonths || 12)));
    const next = {};
    for (const k of keep) next[k] = store[k];
    return next;
  }

  const TokenUsage = Object.freeze({
    currentMonthKey,
    pruneUsage,
  });


  // ---- バッチサイズ自動学習 ----
  // 各バッチの「テキスト数 / 所要時間」(スループット) が最大化するサイズを hill-climbing で探索する。
  // ユーザーが最適値を考えなくて済むよう、翻訳しながら内部で size を調整する。
  const BatchTuner = Object.freeze({
    DEFAULT: 50,   // 初期サイズ。往復回数を減らすため大きめから始める(旧 25 は小さすぎて往復過多だった)
    MIN: 5,
    MAX: 100,
    STEP: 25,      // 1 ステップの増減幅。MAX まで素早く育つよう大きめ(旧 12)
    initialState() { return { size: this.DEFAULT, throughput: 0, dir: 1 }; },
    // sample: { textCount, durationMs, rateLimited } → 次の state
    next(state, sample) {
      const s = (state && typeof state === "object") ? state : this.initialState();
      const sz = Number(s.size) || this.DEFAULT;
      if (sample && sample.rateLimited) {
        // レート制限を踏んだらサイズを半減して回避。dir は +1 に戻し、クールダウン後また登れるようにする
        return { size: Math.max(this.MIN, Math.round(sz / 2)), throughput: 0, dir: 1 };
      }
      const dur = sample ? Number(sample.durationMs) : 0;
      const cnt = sample ? Number(sample.textCount) : 0;
      const tp = dur > 0 ? (cnt / (dur / 1000)) : 0; // texts/sec
      let dir = Number(s.dir) || 1;
      const prev = Number(s.throughput) || 0;
      if (prev > 0 && tp < prev * 0.9) dir = -dir; // ネットワークジッタでの誤反転を抑えるため閾値を緩める(旧 0.98)
      let size = sz + dir * this.STEP;
      size = Math.min(this.MAX, Math.max(this.MIN, size));
      return { size, throughput: tp, dir };
    },
    sizeOf(state) {
      const sz = state && Number(state.size);
      return (sz && sz >= this.MIN && sz <= this.MAX) ? sz : this.DEFAULT;
    },
    // 非ストリームの 60 秒タイムアウト後の縮小。失敗した実 batch の半分を上限にする (冪等: 同時に何本タイムアウトしても、
    // 同じ入力なら同じ結果で、next() のように呼ぶたび半減しない)。throughput は 0 に戻し、dir は +1 (クールダウン後に再び登る)。
    capAfterTimeout(state, textCount) {
      const half = Math.floor(Number(textCount) / 2);
      const size = Math.max(this.MIN, Math.min(this.sizeOf(state), Number.isFinite(half) ? half : this.MIN));
      return { size, throughput: 0, dir: 1 };
    },
  });

  // ---- 翻訳バッチ共通ヘルパー ----
  // content と background の双方で使う「完全一致 + 文脈」判定・リトライ判定・session cache key を純粋関数へ集約する。
  function translationContextKey(text, context) {
    if (typeof text !== "string") return null;
    return JSON.stringify([text, typeof context === "string" ? context : ""]);
  }

  // content script から届く context はページ由来なので、件数を texts と揃え、1 件ごとの上限をここで強制する。
  // trim/Unicode 正規化はせず、文脈内の誤字修正も cache miss として扱う。
  function normalizeTranslationContexts(contexts, count, maxChars) {
    const total = Number.isInteger(count) && count > 0 ? count : 0;
    const requestedCap = Number.isInteger(maxChars) && maxChars > 0 ? maxChars : 240;
    const cap = Math.min(requestedCap, 240);
    const input = Array.isArray(contexts) ? contexts : [];
    return Array.from({ length: total }, (_, index) =>
      typeof input[index] === "string" ? input[index].slice(0, cap) : ""
    );
  }

  // 原文 + 文脈の完全一致でまとめる。正規化や trim は行わない。空白・大文字小文字・Unicode 表現を含め
  // 1 文字でも変われば別テキストとして扱い、編集後の文字列へ古い訳文を当てないことを最優先にする。
  // 文脈なし (contexts=[]) で呼べば旧 groupExactTexts と同じ「原文だけの完全一致」になる (context は "")。
  function groupContextualTexts(texts, contexts) {
    const groups = [];
    const groupByKey = new Map();
    const normalizedContexts = normalizeTranslationContexts(contexts, texts.length, 240);
    for (let i = 0; i < texts.length; i++) {
      const text = texts[i];
      const context = normalizedContexts[i];
      const key = translationContextKey(text, context);
      const known = groupByKey.get(key);
      if (known !== undefined) {
        groups[known].indices.push(i);
      } else {
        groupByKey.set(key, groups.length);
        groups.push({ text, context, indices: [i] });
      }
    }
    return groups;
  }

  function shouldRetryTranslation(res, options) {
    if (!res || res.ok || res.ambiguous) return false;
    if (res.timeout) return false; // 60 秒タイムアウトは同サイズで即再試行しても同じ結果になる (縮小して再キューする)
    const opts = options || {};
    if (res.error === "network" || res.error === "runtime") return true;
    if (res.error !== "http") return false;
    if (Number(res.status) >= 500) return true;
    return Number(res.status) === 429 && !opts.isNmt && opts.quotaScope !== "day";
  }

  function isOversizeTranslation(res) {
    if (!res || res.error !== "http") return false;
    if (Number(res.status) === 413) return true;
    if (Number(res.status) !== 400) return false;
    const message = String(res.message || "").toLowerCase();
    return message.includes("context_length") || message.includes("context length") ||
      message.includes("maximum context") || message.includes("too large") ||
      message.includes("too long") ||
      message.includes("reduce the length");
  }

  // 日本語にはない簡体字 (日本の新字体と字形が違うものだけ)。かなを含まない漢字列にこれがあれば中国語と判定する。
  // 「当・会・号・与・没・区」など日本語でも同じ字形のものは入れない。
  const SIMPLIFIED_ONLY = new Set(Array.from(
    "这个们为应该说时对还过进动让给话请选项库创录读执击确认规则获载总结况显优码构测试证误责权协议灵连续标签发层终样验块节货较赞钮键单户间关开见问题顺设计检统视频务态组语页类惯变业边实现经长门东车电从种无"));
  const SCRIPTS_OTHER_THAN_JA = [/\p{sc=Hangul}/u, /\p{sc=Cyrillic}/u, /\p{sc=Arabic}/u, /\p{sc=Thai}/u, /\p{sc=Devanagari}/u];

  // LLM が翻訳先 (日本語) 以外の言語で返した訳か。Haiku 等が原文の隣の文や context につられて中国語などで
  // 返すことがあり、そのまま適用・キャッシュすると 30 日残るため、呼び出し側で再試行・原文維持・キャッシュ除外に使う。
  // 判定は日本語だけ。原文と同じ値 (訳せなかった/固有名詞) と、かなを含む訳は対象外 (迷うものは false)。
  function isWrongLanguageTranslation(targetLang, source, translation) {
    if (targetLang !== "ja" || typeof translation !== "string" || !translation || translation === source) return false;
    const src = String(source || "");
    if (SCRIPTS_OTHER_THAN_JA.some((re) => re.test(translation) && !re.test(src))) return true;
    if (/[\p{sc=Hiragana}\p{sc=Katakana}]/u.test(translation)) return false;
    return Array.from(translation).some((ch) => SIMPLIFIED_ONLY.has(ch));
  }

  function wrongLanguageIndices(targetLang, sources, translations) {
    const out = [];
    for (let i = 0; i < translations.length; i++) {
      if (isWrongLanguageTranslation(targetLang, sources[i], translations[i])) out.push(i);
    }
    return out;
  }

  function translationCacheKey(scope, settings, promptVersion, text, context) {
    if (typeof text !== "string") return null;
    const s = settings && typeof settings === "object" ? settings : {};
    const provider = typeof s.provider === "string" ? s.provider : "";
    const model = s.models && typeof s.models[provider] === "string" ? s.models[provider] : "";
    const reasoningEffort = s.reasoningEfforts && s.reasoningEfforts[provider] &&
      typeof s.reasoningEfforts[provider][model] === "string" ? s.reasoningEfforts[provider][model] : "";
    return JSON.stringify([
      String(scope || ""), provider, model, reasoningEffort,
      typeof s.sourceLang === "string" ? s.sourceLang : "",
      typeof s.targetLang === "string" ? s.targetLang : "",
      // 言い換えモードは既存のスタイル枠へ "soften:<言い換えスタイル>:<翻訳スタイル>" を入れて分ける。配列要素を
      // 増やすと通常翻訳のキーまで変わり、既存の永続キャッシュが全て外れるため要素数は維持する。
      // v1.0.34 の "rewrite:<style>" (ページ全体を同じ言語のまま書き換える旧方式) とは接頭辞を変え、
      // 旧方式の結果 (他言語の文も翻訳せず言い換えたもの) が永続キャッシュから当たらないようにする。
      (s.rewriteMode === true ? "soften:" + (typeof s.rewriteStyle === "string" ? s.rewriteStyle : "mild") + ":" : "")
        + (typeof s.translationStyle === "string" ? s.translationStyle : "natural"),
      // 言い換え中も翻訳部分にはカスタム指示を送るので、通常翻訳と同じくキーに含める。
      s.translationStyle === "custom" && typeof s.customPrompt === "string" ? s.customPrompt : "",
      Number(promptVersion) || 0,
      text,
      typeof context === "string" ? context : "",
    ]);
  }

  // storage はユーザー/旧版/同期競合で壊れた値を含み得るため、cache record を純粋関数で検証する。
  // 文字列は完全一致のまま保持し、正規化・trim はしない。重複 key は保存順で後勝ち (LRU の新しい側) とする。
  function normalizeTranslationCacheRecords(stored, now, maxEntryChars, maxTtlMs) {
    const input = Array.isArray(stored) ? stored : [];
    const currentTime = Number.isFinite(Number(now)) ? Number(now) : Date.now();
    const maxChars = Number.isFinite(Number(maxEntryChars)) && Number(maxEntryChars) > 0
      ? Number(maxEntryChars)
      : Number.POSITIVE_INFINITY;
    const maxExpiry = Number.isFinite(Number(maxTtlMs)) && Number(maxTtlMs) > 0
      ? currentTime + Number(maxTtlMs)
      : Number.POSITIVE_INFINITY;
    const byKey = new Map();
    let needsRewrite = stored != null && !Array.isArray(stored);
    for (const record of input) {
      if (!Array.isArray(record) || record.length !== 3) { needsRewrite = true; continue; }
      const [key, translation, expiresAt] = record;
      const expiry = Number(expiresAt);
      const valid = typeof key === "string" && key && typeof translation === "string" && translation &&
        Number.isFinite(expiry) && expiry > currentTime && expiry <= maxExpiry &&
        key.length + translation.length <= maxChars;
      if (!valid) { needsRewrite = true; continue; }
      if (byKey.has(key)) { byKey.delete(key); needsRewrite = true; }
      byKey.set(key, [key, translation, expiry]);
    }
    if (byKey.size !== input.length) needsRewrite = true;
    return { records: Array.from(byKey.values()), needsRewrite };
  }

  function attemptedTextCount(res, total) {
    const count = res && Number(res.attemptedTextCount);
    return Number.isInteger(count) && count > 0 && count <= total ? count : total;
  }

  // 429 本文が「1 日上限 (RPD)」または「残高切れ (insufficient_quota)」を示すか。どちらもその日は待っても
  // 並列を下げても解けないため、content は全体中断 (fatal)、popup は専用文言 (statusQuotaDaily) に使う。
  // 小文字化して部分一致で判定する。per-minute を先に除外する判定は呼び出し側 (translator.js の quotaScope) に残す
  // (popup は従来どおり per-minute を見ずにこの語だけで表示を決める = 表示条件を変えない)。
  function isDailyQuotaMessage(message) {
    const m = String(message || "").toLowerCase();
    return m.includes("perday") || m.includes("per day") || m.includes("per-day") || m.includes("daily") ||
      m.includes("insufficient_quota"); // OpenAI 互換: 残高切れ = リトライ無駄
  }

  // content (translator.js の flush worker) が TRANSLATE_BATCH の応答をどう扱うかを判定だけ行う純関数。
  // 副作用 (訳文の適用・再キュー・attemptedTextCount による縮小・incompleteRetry・droppedTransient の加算) は
  // 呼び出し側に残し、ここは分岐の「順序と条件」だけを固定する (テスト可能にするため切り出した)。
  // 返り値の kind:
  //   "apply"   = 完全な正常応答。訳文を適用しメモに登録する
  //   "fatal"   = 全体中断して理由を通知する (キー未設定・LLM の恒久 4xx・1 日上限・全件失敗)
  //   "partial" = 一時エラーだが部分訳文あり (MyMemory の一部 429 等)。成功分だけ適用する
  //   "requeue" = 出力切れ / 入力サイズ超過。未訳ノードを小さい batch で再キューする
  //   "timeout" = 非ストリーム LLM の 60 秒タイムアウト。縮小 (res.nextBatchSize) して再キューする (同サイズの再試行はしない)
  //   "drop"    = 訳文を伴わない失敗。処理済み扱いで飛ばす。transient=true のときだけ未訳数を partial 通知に数える。
  //               retryLater=true は後で再試行する価値のある一時エラー
  // options.isNmt = NMT プロバイダ (MyMemory 等) か。options.quotaScope = 呼び出し側の 429 種別判定 ("day"/"minute"/null)。
  function classifyBatchResult(res, options) {
    const opts = options || {};
    // ok でも translations が配列でない応答は末尾の drop (transient でない) に落とす (旧 else-if 連鎖と同じ)。
    if (res && res.ok && Array.isArray(res.translations)) return { kind: "apply" };
    if (res && res.error === "no_api_key") return { kind: "fatal" };
    // LLM の恒久エラー (400 リクエスト不正 / 401・403 キー無効 / 404 モデル無し) は全バッチ同型に失敗するので fatal。
    // 入力サイズ起因の 400 (isOversize) はバッチ固有なので除外し、下の requeue へ流す。NMT は per-text 制限なので除外。
    // status は厳密比較 (=== 400 等) のまま保つ (文字列 "400" は fatal にしない = 旧挙動)。
    if (res && res.error === "http" &&
        ((res.status === 400 && !isOversizeTranslation(res)) || res.status === 401 || res.status === 403 || res.status === 404) &&
        !opts.isNmt) return { kind: "fatal" };
    // 1 日上限 / 残高切れの 429 は何度投げても失敗するので fatal (statusQuotaDaily 表示)。NMT の 429 は除外。
    if (res && res.error === "http" && res.status === 429 && opts.quotaScope === "day" && !opts.isNmt) return { kind: "fatal" };
    if (res && res.allFailed) return { kind: "fatal" }; // バッチ全件失敗 (MyMemory クォータ枯渇等)
    if (res && Array.isArray(res.translations)) return { kind: "partial" };
    // 非ストリーム LLM の 60 秒タイムアウト: 同サイズの再キューは同じ結果になるので、呼び出し側が縮小 (capAfterTimeout) して再キューする。
    if (res && res.timeout && !opts.isNmt) return { kind: "timeout" };
    if (res && (res.error === "incomplete" || isOversizeTranslation(res))) return { kind: "requeue" };
    // 残りは drop。訳文を伴わず、このバッチのノードは今回の実行では訳せなかったものとして扱う。
    // transient=true は「未訳として数える」: レート制限・混雑・通信・SW 再起動 (stale_session)・
    // 空応答 (empty)・JSON 解析失敗 (parse)・リクエスト構築失敗 (build)・SW 例外 (exception)・ok なのに translations が配列でない応答。
    // aborted (ユーザー中断) と context (拡張コンテキスト無効化) は数えない。
    // retryLater=true は「後で再試行する価値がある」一時エラー (LLM の network / runtime / 429 (1 日上限以外) / 5xx)。
    // NMT・ambiguous (配信結果不明のストリーム失敗。二重送信を避ける)・stale_session は対象外。
    // >= 500 は旧実装どおり緩い比較のまま (Number() で整形しない)。
    const err = res ? res.error : "empty"; // null 応答は content の "empty" 応答と同じ扱い
    const http = err === "http";
    const countedError = err === "network" || err === "runtime" || err === "stale_session" ||
      err === "empty" || err === "parse" || err === "build" || err === "exception" ||
      (http && (res.status === 429 || res.status >= 500));
    const okWithoutArray = Boolean(res && res.ok);
    const transient = countedError || okWithoutArray;
    const retryLater = Boolean(res) && !opts.isNmt && !res.ambiguous &&
      (err === "network" || err === "runtime" ||
        (http && ((res.status === 429 && opts.quotaScope !== "day") || res.status >= 500)));
    return { kind: "drop", transient, retryLater };
  }

  // runtime message の送信元を「content script」と「拡張ページ」へ分類する。
  // sender.id の自拡張照合は chrome.runtime.id が必要なため SW 側で行い、ここでは分類と対象 tab 固定だけを純粋化する。
  function isExtensionPageSender(sender, extensionBase) {
    return Boolean(sender && typeof sender.url === "string" && typeof extensionBase === "string" && extensionBase &&
      sender.url.startsWith(extensionBase));
  }
  function isContentScriptSender(sender, extensionBase) {
    return Boolean(sender && !isExtensionPageSender(sender, extensionBase) && sender.tab &&
      Number.isInteger(sender.tab.id) && sender.tab.id >= 0);
  }
  function runtimeTargetTabId(msg, sender, extensionBase) {
    // 拡張ページだけが明示 tabId を指定できる。content の msg.tabId は信用せず sender.tab.id へ固定する。
    if (isExtensionPageSender(sender, extensionBase)) {
      return msg && Number.isInteger(msg.tabId) && msg.tabId >= 0 ? msg.tabId : null;
    }
    return isContentScriptSender(sender, extensionBase) ? sender.tab.id : null;
  }
  function canInvokeRuntimeAction(action, msg, sender, extensionBase) {
    const fromExtensionPage = isExtensionPageSender(sender, extensionBase);
    const fromContent = isContentScriptSender(sender, extensionBase);
    switch (action) {
      case Actions.APPLY_SETTINGS:
      case Actions.GET_STATE:
      case Actions.GET_MODELS:
        return fromExtensionPage;
      case Actions.TRANSLATION_PROGRESS:
      case Actions.LOAD_IMAGE_RENDERER:
      case Actions.TRANSLATE_IMAGE:
        return fromContent;
      case Actions.TRANSLATE_BATCH:
        // popup のクイック翻訳だけは拡張ページから直接 1 件送る。通常ページバッチは content 限定。
        return fromContent || (fromExtensionPage && msg && msg.quick === true);
      case Actions.TRANSLATE_PAGE:
      case Actions.RESTORE_PAGE:
        return fromContent || fromExtensionPage;
      default:
        // 未知 action は既知の自拡張 context だけ switch の unknown_action 応答へ通す。
        return fromContent || fromExtensionPage;
    }
  }
  const MessagePolicy = Object.freeze({
    isExtensionPageSender,
    targetTabId: runtimeTargetTabId,
    canInvoke: canInvokeRuntimeAction,
  });

  // IPv4 がループバック/プライベート/リンクローカル/CGNAT かどうか (先頭2オクテットで判定)
  function isPrivateV4(a, b) {
    return a === 0 || a === 127 || a === 10 ||
      (a === 192 && b === 168) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 169 && b === 254) ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 198 && (b === 18 || b === 19));
  }
  function hasEmbeddedPrivateV4(hostname) {
    const parts = hostname.split(/[.-]/u);
    for (let i = 0; i <= parts.length - 4; i += 1) {
      const raw = parts.slice(i, i + 4);
      if (!raw.every((part) => /^\d{1,3}$/.test(part))) continue;
      const octets = raw.map(Number);
      if (octets.every((n) => n >= 0 && n <= 255) && isPrivateV4(octets[0], octets[1])) return true;
    }
    return false;
  }
  function parseIpv6Words(hostname) {
    const halves = hostname.split("::");
    if (halves.length > 2) return null;
    const parseHalf = (half) => {
      if (!half) return [];
      const parts = half.split(":");
      if (!parts.every((part) => /^[0-9a-f]{1,4}$/i.test(part))) return null;
      return parts.map((part) => parseInt(part, 16));
    };
    const left = parseHalf(halves[0]);
    const right = parseHalf(halves[1] || "");
    if (!left || !right) return null;
    if (halves.length === 1) return left.length === 8 ? left : null;
    const missing = 8 - left.length - right.length;
    return missing >= 1 ? [...left, ...new Array(missing).fill(0), ...right] : null;
  }
  function isForbiddenIpv6Literal(hostname) {
    const words = parseIpv6Words(hostname);
    if (!words) return true;
    const first = words[0];
    if (words.every((word) => word === 0) || words.slice(0, 7).every((word) => word === 0) && words[7] === 1) return true;
    if ((first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 || (first & 0xffc0) === 0xfec0) return true;
    // RFC 8215 の 64:ff9b:1::/48 はローカル用途で、公開画像取得先として扱わない。
    if (words[0] === 0x64 && words[1] === 0xff9b && words[2] === 1) return true;

    let v4WordIndex = -1;
    if (words.slice(0, 6).every((word) => word === 0)) v4WordIndex = 6; // IPv4-compatible
    else if (words.slice(0, 5).every((word) => word === 0) && words[5] === 0xffff) v4WordIndex = 6; // IPv4-mapped
    else if (words[0] === 0x64 && words[1] === 0xff9b && words.slice(2, 6).every((word) => word === 0)) v4WordIndex = 6; // NAT64 WKP
    else if (words[0] === 0x2002) v4WordIndex = 1; // 6to4
    if (v4WordIndex < 0) return false;
    const hi = words[v4WordIndex];
    return isPrivateV4((hi >> 8) & 0xff, hi & 0xff);
  }
  function isForbiddenImageUrl(rawUrl) {
    let u;
    try { u = new URL(rawUrl); } catch (_e) { return true; }
    if (u.protocol !== "https:" || u.username || u.password) return true;
    let h = u.hostname.toLowerCase();
    if (h.startsWith("[") && h.endsWith("]")) h = h.slice(1, -1);
    // FQDN の終端ドットは DNS 上同じホストを表すため、ポリシー判定前に除く。
    // URL parser が既に正規化する IPv4 リテラルにも同じ判定を適用できる。
    h = h.replace(/\.+$/u, "");
    if (!h || h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local")) return true;
    // nip.io / sslip.io 型の wildcard DNS や任意ドメインに埋め込まれた private IPv4 を拒否する。
    // Chrome stable には content script/SW から最終 DNS 解決先を検査する API が無いため、文字列表現で
    // 判定できる rebinding helper をここで塞ぎ、リダイレクト先は SW 側の manual redirect ループで再検証する。
    if (hasEmbeddedPrivateV4(h)) return true;
    const privateDnsSuffixes = ["localtest.me", "lvh.me", "vcap.me", "nip.io", "sslip.io", "xip.io"];
    if (privateDnsSuffixes.some((suffix) => h === suffix || h.endsWith(`.${suffix}`))) return true;
    const looksIp = h.includes(":") || /^\d{1,3}(\.\d{1,3}){3}$/.test(h);
    if (!looksIp && (!h.includes(".") || /\.(internal|intranet|corp|home|lan|private|test|example|invalid|localdomain)$/.test(h))) {
      return true;
    }
    if (h.includes(":") && isForbiddenIpv6Literal(h)) return true;
    const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    return Boolean(m && isPrivateV4(+m[1], +m[2]));
  }
  // decoderへ渡す前に拒否する画像画素数上限。byte数だけでは高圧縮pixel bombを防げない。
  const MAX_IMAGE_PIXELS = RuntimeLimits.MAX_IMAGE_PIXELS;

  // 本拡張が画像入力として扱う PNG/JPEG/GIF/WebP だけをマジックバイトで確定する。
  // SVG や寸法パーサを持たない形式は、展開後サイズを検証できないまま decoder/API へ渡さない。
  function sniffSupportedImageMime(bytes) {
    if (!bytes || bytes.length < 4) return null;
    if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
        bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) return "image/png";
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
    if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 &&
        bytes[3] === 0x38 && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) return "image/gif";
    if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
        bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return "image/webp";
    return null;
  }

  function readSupportedImageDimensions(bytes, mime) {
    if (!bytes || bytes.length < 10) return null;
    if (mime === "image/png" && bytes.length >= 24 && bytes[8] === 0x00 && bytes[9] === 0x00 &&
        bytes[10] === 0x00 && bytes[11] === 0x0d && bytes[12] === 0x49 && bytes[13] === 0x48 &&
        bytes[14] === 0x44 && bytes[15] === 0x52) {
      const u32 = (i) => (((bytes[i] * 0x100 + bytes[i + 1]) * 0x100 + bytes[i + 2]) * 0x100 + bytes[i + 3]);
      return { width: u32(16), height: u32(20) };
    }
    if (mime === "image/gif") {
      return { width: bytes[6] | (bytes[7] << 8), height: bytes[8] | (bytes[9] << 8) };
    }
    if (mime === "image/webp" && bytes.length >= 16) {
      const type = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);
      if (type === "VP8X" && bytes.length >= 30) {
        return {
          width: 1 + bytes[24] + (bytes[25] << 8) + (bytes[26] << 16),
          height: 1 + bytes[27] + (bytes[28] << 8) + (bytes[29] << 16),
        };
      }
      if (type === "VP8 " && bytes.length >= 30 && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
        return { width: (bytes[26] | (bytes[27] << 8)) & 0x3fff, height: (bytes[28] | (bytes[29] << 8)) & 0x3fff };
      }
      if (type === "VP8L" && bytes.length >= 25 && bytes[20] === 0x2f) {
        const b = (bytes[21] | (bytes[22] << 8) | (bytes[23] << 16) | (bytes[24] << 24)) >>> 0;
        return { width: (b & 0x3fff) + 1, height: ((b >>> 14) & 0x3fff) + 1 };
      }
      return null;
    }
    if (mime === "image/jpeg" && bytes[0] === 0xff && bytes[1] === 0xd8) {
      let i = 2;
      while (i + 1 < bytes.length) {
        if (bytes[i] !== 0xff) { i += 1; continue; }
        while (i < bytes.length && bytes[i] === 0xff) i += 1;
        if (i >= bytes.length) break;
        const marker = bytes[i++];
        if (marker === 0x00 || marker === 0xd8 || marker === 0xd9 || marker === 0x01 ||
            (marker >= 0xd0 && marker <= 0xd7)) continue;
        if (i + 1 >= bytes.length) break;
        const size = (bytes[i] << 8) | bytes[i + 1];
        if (size < 2 || i + size > bytes.length) break;
        const isSof = (marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) ||
          (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf);
        if (isSof && size >= 7) {
          return { height: (bytes[i + 3] << 8) | bytes[i + 4], width: (bytes[i + 5] << 8) | bytes[i + 6] };
        }
        if (marker === 0xda) break;
        i += size;
      }
    }
    return null;
  }

  function inspectImageBytes(bytes, declaredMime) {
    const declared = String(declaredMime || "").toLowerCase().split(";")[0].trim();
    const mime = sniffSupportedImageMime(bytes);
    if (!mime) return { ok: false, error: "not_image", mime: declared };
    const dims = readSupportedImageDimensions(bytes, mime);
    if (!dims || !Number.isFinite(dims.width) || !Number.isFinite(dims.height) || dims.width <= 0 || dims.height <= 0) {
      return { ok: false, error: "not_image", mime };
    }
    if (dims.width > MAX_IMAGE_PIXELS / dims.height) {
      return { ok: false, error: "image_too_large", mime, width: dims.width, height: dims.height };
    }
    return { ok: true, mime, width: dims.width, height: dims.height };
  }

  const ImageRequestPolicy = Object.freeze({
    isForbiddenUrl: isForbiddenImageUrl,
    inspectBytes: inspectImageBytes,
  });

  // ---- globalThis 公開 (ExtUtil は IIFE 冒頭・ガード前で定義済み) ----
  globalThis.Providers = Providers;
  globalThis.SettingsSchema = SettingsSchema;
  globalThis.AutoTranslateBlacklist = AutoTranslateBlacklist;
  globalThis.TokenUsage = TokenUsage;
  globalThis.BatchTuner = BatchTuner;
  globalThis.MessagePolicy = MessagePolicy;
  globalThis.ImageRequestPolicy = ImageRequestPolicy;
})();
