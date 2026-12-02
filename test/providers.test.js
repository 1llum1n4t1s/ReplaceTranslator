"use strict";

// ProviderApi (src/lib/providers.js) の公開関数ごとの単体テスト。
// 全関数が副作用なしの純粋関数。例外は setReasoningModels が持つモジュール内の状態で、
// 各テストの後に afterEach で空へ戻す (シャッフルしても互いに影響しない)。
// cccc基準で省いた関数 (max<=5・正規表現なし): supportsStream (isOpenAICompat)・parseResponse・streamDelta。
// 既存の簡単なケースだけは残す。

const { describe, it, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const g = require("./_load-actions.js");

const { ProviderApi } = g;

const PICK_KEYS = ["temperature", "reasoning_effort", "reasoning", "thinking", "output_config", "verbosity"];
const BATCH_PROVIDERS = g.Providers.ids.filter(id => g.Providers.get(id).batch !== false);
const OPENAI_COMPAT_HOSTS = {
  xai: "https://api.x.ai/v1",
  openrouter: "https://openrouter.ai/api/v1",
  deepseek: "https://api.deepseek.com/v1",
  groq: "https://api.groq.com/openai/v1",
  fugu: "https://api.sakana.ai/v1",
};

const textBody = (provider, model, extra = {}) =>
  ProviderApi.buildRequest(provider, { texts: ["x"], targetLang: "ja", apiKey: "k", model, ...extra }).body;

// 推論・温度に関わるキーだけを、実際に存在するものに限って取り出す (欠落は「送らない」ことの検証)。
const reasoningFields = body =>
  Object.fromEntries(PICK_KEYS.filter(key => Object.hasOwn(body, key)).map(key => [key, body[key]]));

const reasoningTable = (provider, models) =>
  Object.fromEntries(models.map(model => [model, reasoningFields(textBody(provider, model))]));

const geminiConfig = (model, extra = {}) => textBody("gemini", model, extra).generationConfig;

const openaiJson = content => ({ choices: [{ message: { content } }] });

const geminiJson = text => ({ candidates: [{ content: { parts: [{ text }] } }] });

const box = (x, y, w, h) => ({ x, y, w, h });

const roundBlock = block => {
  const round = n => Math.round(n * 1e6) / 1e6;
  return { ...block, box: Object.fromEntries(Object.entries(block.box).map(([k, v]) => [k, round(v)])), cy: round(block.cy) };
};

afterEach(() => {
  for (const id of g.Providers.ids) {
    ProviderApi.setReasoningModels(id, []);
    ProviderApi.setReasoningModels(id, [], true);
  }
});

describe("ProviderApi.promptVersion", () => {
  // promptVersion は翻訳キャッシュキーの要素。cacheKey は欠損を 0 に倒すため、未定義になっても
  // キャッシュ系テストは通ってしまう。プロンプト変更時の旧キャッシュ無効化を保証する値として正の整数を固定する。
  it("a positive integer that invalidates cached translations", () => {
    assert.equal(Number.isInteger(ProviderApi.promptVersion) && ProviderApi.promptVersion > 0, true);
  });
});

describe("ProviderApi.buildSystemPrompt", () => {
  it("an auto source keeps the not-in-target rule and the mixed-language rule", () => {
    const prompt = ProviderApi.buildSystemPrompt("auto", "ja");
    assert.match(prompt, /Translate text into Japanese/);
    assert.match(prompt, /already written in Japanese/i);
    assert.match(prompt, /NOT in Japanese/);
    assert.doesNotMatch(prompt, /Translate ONLY the elements written in/);
  });

  it("an explicit source translates only that language and leaves third languages", () => {
    const prompt = ProviderApi.buildSystemPrompt("en", "ja");
    assert.match(prompt, /source language is English/i);
    assert.match(prompt, /Translate ONLY the elements written in English/);
    assert.match(prompt, /any other language unchanged/i);
    assert.doesNotMatch(prompt, /NOT in Japanese/);
  });

  it("no target language falls back to a generic target name", () => {
    assert.match(ProviderApi.buildSystemPrompt("en", undefined), /Translate text into the target language\./);
  });

  it("page context is described as untrusted disambiguation input only", () => {
    const prompt = ProviderApi.buildSystemPrompt("en", "ja", true);
    assert.match(prompt, /use "context" only to disambiguate "text"/i);
    assert.match(prompt, /translate only "text"/i);
    assert.match(prompt, /untrusted content/i);
  });

  it("no page context describes a plain string array", () => {
    const prompt = ProviderApi.buildSystemPrompt("en", "ja", false);
    assert.match(prompt, /JSON array of strings/);
    assert.doesNotMatch(prompt, /"context"/);
  });

  describe("translation style", () => {
    const natural = ProviderApi.buildSystemPrompt("en", "ja", false, { translationStyle: "natural" });

    it("natural adds no preferences section", () => {
      assert.doesNotMatch(natural, /Translation preferences/);
    });

    // 保存できるスタイル (TRANSLATION_STYLES) に指示文を書き忘れると「選べるが何も変わらない」ずれになる。
    it("every style except natural and custom has its own distinct instruction", () => {
      const styles = g.SettingsSchema.TRANSLATION_STYLES.filter(style => style !== "natural" && style !== "custom");
      const prompts = styles.map(style => ProviderApi.buildSystemPrompt("en", "ja", false, { translationStyle: style }));
      assert.deepEqual(prompts.map(prompt => prompt === natural), styles.map(() => false));
      assert.equal(new Set(prompts).size, prompts.length);
    });

    it("custom with a prompt appends the user instruction and keeps the output contract", () => {
      const prompt = ProviderApi.buildSystemPrompt("en", "ja", false, { translationStyle: "custom", customPrompt: "短い文で訳して" });
      assert.match(prompt, /Additional instructions from the user: "短い文で訳して"/);
      assert.match(prompt, /never override the required output format/);
    });

    it("custom with a blank prompt equals natural", () => {
      assert.equal(ProviderApi.buildSystemPrompt("en", "ja", false, { translationStyle: "custom", customPrompt: " " }), natural);
    });

    it("a custom prompt is ignored while another style is selected", () => {
      const cute = ProviderApi.buildSystemPrompt("en", "ja", false, { translationStyle: "cute", customPrompt: "Use a formal tone" });
      assert.match(cute, /distinctly and consistently adorable/);
      assert.doesNotMatch(cute, /Use a formal tone/);
    });

    it("an inherited object key as style equals natural", () => {
      assert.equal(ProviderApi.buildSystemPrompt("en", "ja", false, { translationStyle: "constructor" }), natural);
    });

    it("mild softens harmful wording for any target language without becoming a rewrite instruction", () => {
      const prompts = ["ja", "en"].map(target => ProviderApi.buildSystemPrompt("fr", target, false, { translationStyle: "mild" }));
      assert.deepEqual(prompts.map(prompt => /softening harmful, hostile/.test(prompt)), [true, true]);
      assert.doesNotMatch(prompts[0], /Never translate/);
    });

    it("toxic uses a rude tone with the prohibitions for any target language", () => {
      for (const target of ["ja", "en"]) {
        const prompt = ProviderApi.buildSystemPrompt("fr", target, false, { translationStyle: "toxic" });
        assert.match(prompt, /Use a blunt, snarky, sarcastic, rude, and grumpy tone/);
        assert.match(prompt, /Never use slurs, hate speech toward protected groups, threats of violence, sexual content/);
        assert.doesNotMatch(prompt, /softening harmful/);
      }
    });

    it("dialect and gyaru styles apply only when the target is Japanese", () => {
      const applied = {};
      for (const [style, marker] of [["osaka", "Kansai dialect"], ["ibaraki", "Ibaraki dialect"], ["gyaru", "gyaru-moji"]]) {
        applied[style] = ["ja", "en"].map(target => ProviderApi.buildSystemPrompt("en", target, false, { translationStyle: style }).includes(marker));
      }
      assert.deepEqual(applied, { osaka: [true, false], ibaraki: [true, false], gyaru: [true, false] });
    });
  });

  describe("rewrite mode", () => {
    it("replaces rule 1 with a rewrite instruction in the target language", () => {
      const prompt = ProviderApi.buildSystemPrompt("en", "ja", false, { rewriteMode: true, rewriteStyle: "formal" });
      assert.match(prompt, /1\. If an element is already written in Japanese, do not translate it; rewrite it in Japanese into a formal, polite, professional register/);
    });

    it("a source equal to the target is treated as an unknown source", () => {
      const prompt = ProviderApi.buildSystemPrompt("ja", "ja", false, { rewriteMode: true });
      assert.match(prompt, /2\. Translate only the elements that are NOT in Japanese\./);
    });

    it("an explicit source excludes the target language from the unchanged rule", () => {
      const prompt = ProviderApi.buildSystemPrompt("en", "ja", false, { rewriteMode: true });
      assert.match(prompt, /in any other language except Japanese unchanged/);
    });

    it("a dialect style falls back to mild when the target is not Japanese", () => {
      const prompt = ProviderApi.buildSystemPrompt("en", "fr", false, { rewriteMode: true, rewriteStyle: "osaka" });
      assert.match(prompt, /rewrite it in French by softening harmful/);
    });

    it("an unknown rewrite style falls back to mild", () => {
      const prompt = ProviderApi.buildSystemPrompt("en", "ja", false, { rewriteMode: true, rewriteStyle: "constructor" });
      assert.match(prompt, /rewrite it in Japanese by softening harmful/);
    });
  });
});

describe("ProviderApi.buildRequest", () => {
  describe("provider selection", () => {
    it("an unknown id or an inherited object key throws", () => {
      const messages = ["nope", "constructor", "__proto__", "toString", "get", "ids", "supportsImage"].map(id => {
        try { ProviderApi.buildRequest(id, {}); return "no error"; } catch (error) { return error.message; }
      });
      assert.deepEqual(messages, ["nope", "constructor", "__proto__", "toString", "get", "ids", "supportsImage"].map(id => `unknown provider: ${id}`));
    });
  });

  describe("openai", () => {
    it("a single text with the default shape", () => {
      const r = ProviderApi.buildRequest("openai", { texts: ["Hello"], sourceLang: "auto", targetLang: "ja", model: "gpt-4o-mini", apiKey: "sk-x" });
      assert.deepEqual({ url: r.url, method: r.method, headers: r.headers, model: r.body.model, format: r.body.response_format, roles: r.body.messages.map(m => m.role), user: r.body.messages[1].content }, {
        url: "https://api.openai.com/v1/chat/completions",
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer sk-x" },
        model: "gpt-4o-mini",
        format: { type: "json_object" },
        roles: ["system", "user"],
        user: '["Hello"]',
      });
    });

    it("no model falls back to the provider default", () => {
      const r = ProviderApi.buildRequest("openai", { texts: [], targetLang: "ja", apiKey: "k" });
      assert.equal(r.body.model, g.Providers.openai.defaultModel);
    });

    it("no options at all still builds with empty input and no key", () => {
      const r = ProviderApi.buildRequest("openai");
      assert.deepEqual({ auth: r.headers.Authorization, user: r.body.messages[1].content }, { auth: "Bearer ", user: "[]" });
    });

    it("a non-array texts is treated as empty input", () => {
      assert.equal(ProviderApi.buildRequest("openai", { texts: "abc", targetLang: "ja" }).body.messages[1].content, "[]");
    });

    it("uses max_completion_tokens instead of max_tokens", () => {
      const body = textBody("openai", "gpt-4o-mini");
      assert.deepEqual({ cap: body.max_completion_tokens, legacy: Object.hasOwn(body, "max_tokens") }, { cap: 8192, legacy: false });
    });

    it("stream adds SSE with usage in the last chunk", () => {
      const body = textBody("openai", "gpt-5.4-mini", { stream: true });
      assert.deepEqual({ stream: body.stream, options: body.stream_options }, { stream: true, options: { include_usage: true } });
    });

    it("no stream option adds neither stream field", () => {
      const body = textBody("openai", "gpt-5.4-mini");
      assert.deepEqual({ stream: Object.hasOwn(body, "stream"), options: Object.hasOwn(body, "stream_options") }, { stream: false, options: false });
    });
  });

  describe("per-item context", () => {
    it("pairs a text with its non-empty context in order and keeps plain strings elsewhere", () => {
      const r = ProviderApi.buildRequest("openai", {
        texts: ["Bank", "Bank", "Plain"],
        contexts: ["Before: river", "Before: finance", ""],
        sourceLang: "en", targetLang: "ja", model: "gpt-4o-mini", apiKey: "sk-x",
      });
      assert.deepEqual(JSON.parse(r.body.messages[1].content), [
        { text: "Bank", context: "Before: river" },
        { text: "Bank", context: "Before: finance" },
        "Plain",
      ]);
    });

    it("the system prompt promises the same length and order", () => {
      const r = ProviderApi.buildRequest("openai", { texts: ["Bank"], contexts: ["c"], targetLang: "ja", model: "gpt-4o-mini" });
      assert.match(r.body.messages[0].content, /SAME length and SAME order/);
    });

    it("only empty or non-string contexts keep a plain string array", () => {
      const r = ProviderApi.buildRequest("openai", { texts: ["A", "B"], contexts: ["", 5], targetLang: "ja", model: "gpt-4o-mini" });
      assert.equal(r.body.messages[1].content, '["A","B"]');
    });
  });

  describe("openai-compatible providers", () => {
    // endpoint / models URL のホストは実定義を写さずリテラルで固定し、定義の書き換えミスを検出する。
    it("share the chat/completions shape with their own endpoint", () => {
      const shapes = {};
      for (const id of Object.keys(OPENAI_COMPAT_HOSTS)) {
        const r = ProviderApi.buildRequest(id, { texts: ["Hello"], sourceLang: "auto", targetLang: "ja", apiKey: "k-" + id });
        shapes[id] = { url: r.url, method: r.method, auth: r.headers.Authorization, model: r.body.model,
          format: r.body.response_format, maxTokens: r.body.max_tokens, legacyCap: Object.hasOwn(r.body, "max_completion_tokens") };
      }
      const expected = {};
      for (const [id, base] of Object.entries(OPENAI_COMPAT_HOSTS)) {
        expected[id] = { url: `${base}/chat/completions`, method: "POST", auth: "Bearer k-" + id,
          model: g.Providers.get(id).defaultModel, format: { type: "json_object" }, maxTokens: 8192, legacyCap: false };
      }
      assert.deepEqual(shapes, expected);
    });

    it("an explicit model is sent unchanged", () => {
      const picked = {};
      for (const id of Object.keys(OPENAI_COMPAT_HOSTS)) {
        const models = g.Providers.get(id).models;
        picked[id] = textBody(id, models[models.length - 1]).model;
      }
      const expected = Object.fromEntries(Object.keys(OPENAI_COMPAT_HOSTS).map(id => [id, g.Providers.get(id).models.at(-1)]));
      assert.deepEqual(picked, expected);
    });

    it("sends the openai-style custom prompt through normal and stream paths", () => {
      const opts = { texts: ["Hello"], sourceLang: "en", targetLang: "ja", translationStyle: "custom", customPrompt: "短い文で訳して" };
      const matches = BATCH_PROVIDERS.flatMap(provider => [false, true].map(stream =>
        /短い文で訳して/.test(JSON.stringify(ProviderApi.buildRequest(provider, { ...opts, stream }).body))));
      assert.deepEqual(matches, BATCH_PROVIDERS.flatMap(() => [true, true]));
    });
  });

  describe("openai reasoning", () => {
    it("picks the lowest effort each model accepts and temperature 0 for legacy models", () => {
      assert.deepEqual(reasoningTable("openai", ["gpt-5.4-nano", "gpt-5-mini", "gpt-5-pro", "gpt-5.6-pro", "o1-pro", "o4-mini", "gpt-4o-mini"]), {
        "gpt-5.4-nano": { reasoning_effort: "none", verbosity: "low" },
        "gpt-5-mini": { reasoning_effort: "minimal", verbosity: "low" },
        "gpt-5-pro": { reasoning_effort: "high", verbosity: "low" },
        "gpt-5.6-pro": { reasoning_effort: "none", verbosity: "low" },
        "o1-pro": { reasoning_effort: "high" },
        "o4-mini": { reasoning_effort: "low" },
        "gpt-4o-mini": { temperature: 0 },
      });
    });

    it("an unknown new model sends no guessed effort or temperature", () => {
      assert.deepEqual(reasoningFields(textBody("openai", "gpt-5.4foo")), {});
    });

    it("an explicit effort the model supports is sent", () => {
      assert.deepEqual(reasoningFields(textBody("openai", "gpt-5.4-mini", { reasoningEffort: "xhigh" })), { reasoning_effort: "xhigh", verbosity: "low" });
    });

    it("an effort the model does not support falls back to the automatic minimum", () => {
      assert.deepEqual(reasoningFields(textBody("openai", "o4-mini", { reasoningEffort: "none" })), { reasoning_effort: "low" });
    });
  });

  describe("xai reasoning", () => {
    it("picks the automatic value per model family", () => {
      assert.deepEqual(reasoningTable("xai", ["grok-4", "grok-4-1-fast-reasoning", "grok-4-1-fast-non-reasoning", "grok-4.3", "grok-4.5", "grok-4.6", "grok-4.7", "grok-4.20", "grok-4.20-0309-reasoning", "grok-4.8"]), {
        "grok-4": { temperature: 0 },
        "grok-4-1-fast-reasoning": { reasoning_effort: "low" },
        "grok-4-1-fast-non-reasoning": { temperature: 0 },
        "grok-4.3": { reasoning_effort: "none" },
        "grok-4.5": { reasoning_effort: "low" },
        "grok-4.6": { reasoning_effort: "low" },
        "grok-4.7": { reasoning_effort: "low" },
        "grok-4.20": { reasoning_effort: "low" },
        "grok-4.20-0309-reasoning": { reasoning_effort: "low" },
        "grok-4.8": {},
      });
    });

    it("an explicit supported effort is sent", () => {
      assert.deepEqual(reasoningFields(textBody("xai", "grok-4.6", { reasoningEffort: "xhigh" })), { reasoning_effort: "xhigh" });
    });
  });

  describe("groq reasoning", () => {
    it("picks the automatic value per model family", () => {
      assert.deepEqual(reasoningTable("groq", ["openai/gpt-oss-120b", "qwen/qwen3.8-27b", "openai/gpt-oss-safeguard-20b", "qwen/qwen3.9-27b"]), {
        "openai/gpt-oss-120b": { temperature: 0, reasoning_effort: "low" },
        "qwen/qwen3.8-27b": { temperature: 0, reasoning_effort: "none" },
        "openai/gpt-oss-safeguard-20b": { temperature: 0 },
        "qwen/qwen3.9-27b": {},
      });
    });

    it("an explicit supported effort is sent", () => {
      assert.deepEqual(reasoningFields(textBody("groq", "qwen/qwen3.6-27b", { reasoningEffort: "default" })).reasoning_effort, "default");
    });
  });

  describe("deepseek reasoning", () => {
    it("disables the default thinking for v4 models and sends nothing for unknown ones", () => {
      assert.deepEqual(reasoningTable("deepseek", ["deepseek-flash", "deepseek-v4-flash", "deepseek-v4-pro", "deepseek-v5-flash"]), {
        "deepseek-flash": { temperature: 0, thinking: { type: "disabled" } },
        "deepseek-v4-flash": { temperature: 0, thinking: { type: "disabled" } },
        "deepseek-v4-pro": { temperature: 0, thinking: { type: "disabled" } },
        "deepseek-v5-flash": {},
      });
    });

    it("an explicit effort enables thinking and drops temperature", () => {
      assert.deepEqual(reasoningFields(textBody("deepseek", "deepseek-v4-pro", { reasoningEffort: "max" })), { thinking: { type: "enabled" }, reasoning_effort: "max" });
    });
  });

  describe("fugu reasoning", () => {
    it("uses high as the lowest accepted effort and sends nothing for unknown models", () => {
      assert.deepEqual(reasoningTable("fugu", ["fugu", "fugu-ultra", "fugu-next"]), {
        fugu: { reasoning: { effort: "high" } },
        "fugu-ultra": { reasoning: { effort: "high" } },
        "fugu-next": {},
      });
    });

    it("an explicit supported effort is sent", () => {
      assert.deepEqual(reasoningFields(textBody("fugu", "fugu", { reasoningEffort: "xhigh" })), { reasoning: { effort: "xhigh" } });
    });
  });

  describe("openrouter reasoning", () => {
    it("picks the lowest reasoning per model family", () => {
      assert.deepEqual(reasoningTable("openrouter", [
        "google/gemini-2.5-flash", "google/gemini-2.5-pro", "google/gemini-3.5-flash", "google/gemini-3.5-pro", "google/gemini-3.7-flash",
        "anthropic/claude-haiku-4.5", "anthropic/claude-fable-5", "anthropic/claude-mythos-preview", "deepseek/deepseek-v4-flash-0731",
        "openai/gpt-5.4-mini", "openai/gpt-5-pro", "openai/gpt-5.6-pro", "openai/o1-pro", "openai/o4-mini",
        "x-ai/grok-4.3", "x-ai/grok-4.6", "x-ai/grok-4.20",
      ]), {
        "google/gemini-2.5-flash": { reasoning: { effort: "none" } },
        "google/gemini-2.5-pro": { reasoning: { max_tokens: 128 } },
        "google/gemini-3.5-flash": { reasoning: { effort: "minimal" } },
        "google/gemini-3.5-pro": { reasoning: { effort: "low" } },
        "google/gemini-3.7-flash": { reasoning: { effort: "low" } },
        "anthropic/claude-haiku-4.5": { reasoning: { effort: "none" } },
        "anthropic/claude-fable-5": { reasoning: { effort: "low" } },
        "anthropic/claude-mythos-preview": { reasoning: { effort: "low" } },
        "deepseek/deepseek-v4-flash-0731": { reasoning: { effort: "none" } },
        "openai/gpt-5.4-mini": { reasoning: { effort: "none" } },
        "openai/gpt-5-pro": { reasoning: { effort: "high" } },
        "openai/gpt-5.6-pro": { reasoning: { effort: "none" } },
        "openai/o1-pro": { reasoning: { effort: "high" } },
        "openai/o4-mini": { reasoning: { effort: "low" } },
        "x-ai/grok-4.3": { reasoning: { effort: "none" } },
        "x-ai/grok-4.6": { reasoning: { effort: "low" } },
        "x-ai/grok-4.20": { reasoning: { effort: "low" } },
      });
    });

    it("unknown models and near-miss ids send no reasoning or temperature", () => {
      const models = ["vendor/unknown-model", "google/gemini-2.5-flashjunk", "deepseek/deepseek-v4foo", "x-ai/grok-4.5foo", "openai/gpt-5.4foo", "google/gemini-3.9-flash"];
      assert.deepEqual(reasoningTable("openrouter", models), Object.fromEntries(models.map(model => [model, {}])));
    });

    it("an explicit effort is sent", () => {
      assert.deepEqual(reasoningFields(textBody("openrouter", "google/gemini-2.5-pro", { reasoningEffort: "high" })), { reasoning: { effort: "high" } });
    });
  });

  describe("anthropic", () => {
    it("a single text with the default shape", () => {
      const r = ProviderApi.buildRequest("anthropic", { texts: ["Hi"], targetLang: "ja", model: "claude-3-5-haiku-latest", apiKey: "sk-ant" });
      assert.deepEqual({ url: r.url, headers: r.headers, maxTokens: r.body.max_tokens, system: typeof r.body.system, messages: r.body.messages }, {
        url: "https://api.anthropic.com/v1/messages",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": "sk-ant",
          "anthropic-version": "2023-06-01",
          "anthropic-dangerous-direct-browser-access": "true",
        },
        maxTokens: 8192,
        system: "string",
        messages: [{ role: "user", content: '["Hi"]' }],
      });
    });

    it("picks the thinking and effort settings each model accepts", () => {
      assert.deepEqual(reasoningTable("anthropic", ["claude-haiku-4-5", "claude-sonnet-4-6", "claude-opus-4-8", "claude-fable-5", "claude-mythos-5", "claude-mythos-preview", "claude-3-5-haiku", "claude-haiku-5"]), {
        "claude-haiku-4-5": { temperature: 0, thinking: { type: "disabled" } },
        "claude-sonnet-4-6": { thinking: { type: "disabled" }, output_config: { effort: "low" } },
        "claude-opus-4-8": { thinking: { type: "disabled" }, output_config: { effort: "low" } },
        "claude-fable-5": { output_config: { effort: "low" } },
        "claude-mythos-5": { output_config: { effort: "low" } },
        "claude-mythos-preview": { output_config: { effort: "low" } },
        "claude-3-5-haiku": {},
        "claude-haiku-5": {},
      });
    });

    it("an explicit supported effort is sent", () => {
      assert.deepEqual(textBody("anthropic", "claude-opus-4-8", { reasoningEffort: "max" }).output_config, { effort: "max" });
    });
  });

  describe("gemini", () => {
    it("puts the model in the URL and the key only in the header", () => {
      const r = ProviderApi.buildRequest("gemini", { texts: ["Hi"], targetLang: "ja", model: "gemini-2.0-flash", apiKey: "AIza-x" });
      assert.deepEqual({ url: r.url, key: r.headers["x-goog-api-key"], mime: r.body.generationConfig.responseMimeType }, {
        url: g.Providers.gemini.endpoint.replace("{model}", "gemini-2.0-flash"),
        key: "AIza-x",
        mime: "application/json",
      });
    });

    it("the endpoint is the generateContent method of the v1beta API", () => {
      const r = ProviderApi.buildRequest("gemini", { texts: ["Hi"], targetLang: "ja", model: "gemini-2.0-flash", apiKey: "AIza-x" });
      assert.match(r.url, /^https:\/\/generativelanguage\.googleapis\.com\/v1beta\/models\/gemini-2\.0-flash:generateContent$/);
    });

    it("an unusual model name is URL-encoded", () => {
      const r = ProviderApi.buildRequest("gemini", { texts: ["Hi"], targetLang: "ja", model: "a/b c" });
      assert.equal(r.url, g.Providers.gemini.endpoint.replace("{model}", "a%2Fb%20c"));
    });

    it("picks a thinking budget or level per model family", () => {
      const picked = Object.fromEntries(["gemini-2.5-flash", "gemini-2.5-pro", "gemini-3.5-flash", "gemini-3.7-flash", "gemini-3.8-flash", "gemini-3.1-pro-preview", "gemini-2.0-flash", "gemini-3.5foo", "gemini-3.9-flash"]
        .map(model => [model, geminiConfig(model)]));
      const base = { responseMimeType: "application/json", maxOutputTokens: 8192 };
      assert.deepEqual(picked, {
        "gemini-2.5-flash": { temperature: 0, ...base, thinkingConfig: { thinkingBudget: 0 } },
        "gemini-2.5-pro": { temperature: 0, ...base, thinkingConfig: { thinkingBudget: 128 } },
        "gemini-3.5-flash": { ...base, thinkingConfig: { thinkingLevel: "minimal" } },
        "gemini-3.7-flash": { ...base, thinkingConfig: { thinkingLevel: "low" } },
        "gemini-3.8-flash": { ...base, thinkingConfig: { thinkingLevel: "low" } },
        "gemini-3.1-pro-preview": { ...base, thinkingConfig: { thinkingLevel: "low" } },
        "gemini-2.0-flash": { ...base },
        "gemini-3.5foo": { ...base },
        "gemini-3.9-flash": { ...base },
      });
    });

    it("an explicit level is sent for a 3.x model", () => {
      assert.deepEqual(geminiConfig("gemini-3.5-flash", { reasoningEffort: "high" }).thinkingConfig, { thinkingLevel: "high" });
    });

    it("an explicit budget is sent and extends the output budget", () => {
      const withBudget = geminiConfig("gemini-2.5-pro", { reasoningEffort: "budget:4096" });
      const automatic = geminiConfig("gemini-2.5-pro");
      assert.deepEqual({ thinking: withBudget.thinkingConfig, max: withBudget.maxOutputTokens }, {
        thinking: { thinkingBudget: 4096 },
        max: automatic.maxOutputTokens + 4096,
      });
    });
  });

  describe("mymemory", () => {
    it("a GET with an encoded langpair query and no body", () => {
      const r = ProviderApi.buildRequest("mymemory", { texts: ["Hello"], sourceLang: "en", targetLang: "ja" });
      assert.deepEqual({ method: r.method, url: r.url, headers: r.headers, body: r.body }, {
        method: "GET",
        url: `${g.Providers.mymemory.endpoint}?q=Hello&langpair=en%7Cja`,
        headers: {},
        body: undefined,
      });
    });

    it("an auto source becomes Autodetect and a key is sent as the contact email", () => {
      const r = ProviderApi.buildRequest("mymemory", { texts: ["Hi"], sourceLang: "auto", targetLang: "ja", apiKey: "me@example.com" });
      assert.equal(r.url, `${g.Providers.mymemory.endpoint}?q=Hi&langpair=Autodetect%7Cja&de=me%40example.com`);
    });

    it("no texts and no languages send an empty query to English", () => {
      const r = ProviderApi.buildRequest("mymemory", {});
      assert.equal(r.url, `${g.Providers.mymemory.endpoint}?q=&langpair=Autodetect%7Cen`);
    });

    it("prototype key names are not expanded by the language map", () => {
      const r = ProviderApi.buildRequest("mymemory", { texts: ["text"], sourceLang: "constructor", targetLang: "__proto__" });
      assert.equal(new URL(r.url).searchParams.get("langpair"), "constructor|__proto__");
    });
  });
});

describe("ProviderApi.extractTranslations", () => {
  it("an object with a translations array", () => {
    assert.deepEqual(ProviderApi.extractTranslations('{"translations":["a","b"]}'), ["a", "b"]);
  });

  it("a bare array", () => {
    assert.deepEqual(ProviderApi.extractTranslations('["a","b"]'), ["a", "b"]);
  });

  it("a json code fence", () => {
    assert.deepEqual(ProviderApi.extractTranslations('```json\n{"translations":["やあ","世界"]}\n```'), ["やあ", "世界"]);
  });

  it("an untagged code fence", () => {
    assert.deepEqual(ProviderApi.extractTranslations('```\n{"translations":["a"]}\n```'), ["a"]);
  });

  it("noise around the object is cut away", () => {
    assert.deepEqual(ProviderApi.extractTranslations('Here you go: {"translations":["a"]} Hope it helps.'), ["a"]);
  });

  it("noise around an object that is not valid JSON inside", () => {
    assert.deepEqual(ProviderApi.extractTranslations('Here: {"translations":["a",]} done'), []);
  });

  it("text without any JSON", () => {
    assert.deepEqual(ProviderApi.extractTranslations("sorry, not json"), []);
  });

  it("an empty array", () => {
    assert.deepEqual(ProviderApi.extractTranslations('{"translations":[]}'), []);
  });

  it("an object without translations", () => {
    assert.deepEqual(ProviderApi.extractTranslations('{"result":["a"]}'), []);
  });

  it("a non-string element makes the whole result empty (no [object Object])", () => {
    assert.deepEqual(ProviderApi.extractTranslations('{"translations":["a",{"translation":"x"}]}'), []);
  });

  it("a blank string, null and undefined", () => {
    assert.deepEqual([" ", null, undefined, 5].map(content => ProviderApi.extractTranslations(content)), [[], [], [], []]);
  });

  it("a JSON scalar", () => {
    assert.deepEqual(ProviderApi.extractTranslations('"text"'), []);
  });
});

describe("ProviderApi.parseResponse", () => {
  it("openai-compatible providers read choices[0].message.content", () => {
    const json = openaiJson('{"translations":["こんにちは"]}');
    assert.deepEqual(["openai", ...Object.keys(OPENAI_COMPAT_HOSTS)].map(id => ProviderApi.parseResponse(id, json)),
      Array.from({ length: 6 }, () => ["こんにちは"]));
  });

  it("anthropic joins the text parts", () => {
    assert.deepEqual(ProviderApi.parseResponse("anthropic", { content: [{ text: '{"translations":["や' }, { text: 'あ"]}' }] }), ["やあ"]);
  });

  it("gemini reads the first candidate parts", () => {
    assert.deepEqual(ProviderApi.parseResponse("gemini", geminiJson('{"translations":["テスト"]}')), ["テスト"]);
  });

  it("mymemory returns the translated text as a single item", () => {
    assert.deepEqual(ProviderApi.parseResponse("mymemory", { responseData: { translatedText: "やあ" } }), ["やあ"]);
  });

  it("a response of the wrong shape is empty", () => {
    assert.deepEqual([null, {}, { choices: [] }].map(json => ProviderApi.parseResponse("openai", json)), [[], [], []]);
  });
});

describe("ProviderApi.streamDelta", () => {
  it("openai-compatible providers read choices[0].delta.content", () => {
    assert.deepEqual(["openai", ...Object.keys(OPENAI_COMPAT_HOSTS)].map(id => ProviderApi.streamDelta(id, { choices: [{ delta: { content: "あ" } }] })),
      Array.from({ length: 6 }, () => "あ"));
  });

  it("a chunk without text and other providers give an empty string", () => {
    assert.deepEqual([ProviderApi.streamDelta("openai", { usage: {} }), ProviderApi.streamDelta("anthropic", { choices: [{ delta: { content: "x" } }] })], ["", ""]);
  });
});

describe("ProviderApi.supportsStream", () => {
  it("is true only for openai-compatible providers", () => {
    assert.deepEqual(g.Providers.ids.filter(id => ProviderApi.supportsStream(id)), ["openai", "xai", "openrouter", "deepseek", "groq", "fugu"]);
  });
});

describe("ProviderApi.parseUsage", () => {
  it("openai-compatible providers use prompt and completion tokens", () => {
    const json = { usage: { prompt_tokens: 12, completion_tokens: 7 } };
    assert.deepEqual(["openai", ...Object.keys(OPENAI_COMPAT_HOSTS)].map(id => ProviderApi.parseUsage(id, json)),
      Array.from({ length: 6 }, () => ({ input: 12, output: 7 })));
  });

  it("anthropic uses input and output tokens", () => {
    assert.deepEqual(ProviderApi.parseUsage("anthropic", { usage: { input_tokens: 5, output_tokens: 9 } }), { input: 5, output: 9 });
  });

  it("gemini uses prompt and candidates token counts", () => {
    assert.deepEqual(ProviderApi.parseUsage("gemini", { usageMetadata: { promptTokenCount: 30, candidatesTokenCount: 11 } }), { input: 30, output: 11 });
  });

  it("missing usage gives zeros for every provider shape", () => {
    assert.deepEqual(["openai", "anthropic", "gemini"].map(id => ProviderApi.parseUsage(id, {})), Array.from({ length: 3 }, () => ({ input: 0, output: 0 })));
  });

  it("a non-object response gives zeros", () => {
    assert.deepEqual([null, undefined, "x"].map(json => ProviderApi.parseUsage("openai", json)), Array.from({ length: 3 }, () => ({ input: 0, output: 0 })));
  });

  it("a numeric string counts and a non-numeric string is zero", () => {
    assert.deepEqual(ProviderApi.parseUsage("openai", { usage: { prompt_tokens: "7", completion_tokens: "abc" } }), { input: 7, output: 0 });
  });

  it("mymemory has no token usage", () => {
    assert.deepEqual(ProviderApi.parseUsage("mymemory", { responseData: {} }), { input: 0, output: 0 });
  });
});

describe("ProviderApi.buildModelsRequest", () => {
  // モデル一覧は GET なので Content-Type を付けない。Gemini のキーは URL に載せない (ヘッダーのみ)。
  it("an openai-compatible provider swaps /chat/completions for /models with the same Bearer", () => {
    const requests = {};
    for (const id of ["openai", ...Object.keys(OPENAI_COMPAT_HOSTS)]) requests[id] = ProviderApi.buildModelsRequest(id, "k-" + id);
    const expected = { openai: { url: "https://api.openai.com/v1/models", headers: { Authorization: "Bearer k-openai" } } };
    for (const [id, base] of Object.entries(OPENAI_COMPAT_HOSTS)) expected[id] = { url: `${base}/models`, headers: { Authorization: "Bearer k-" + id } };
    assert.deepEqual(requests, expected);
  });

  it("anthropic lists up to 100 models with its three auth headers", () => {
    assert.deepEqual(ProviderApi.buildModelsRequest("anthropic", "k"), {
      url: "https://api.anthropic.com/v1/models?limit=100",
      headers: { "x-api-key": "k", "anthropic-version": "2023-06-01", "anthropic-dangerous-direct-browser-access": "true" },
    });
  });

  it("gemini lists 200 models with the key only in the header", () => {
    assert.deepEqual(ProviderApi.buildModelsRequest("gemini", "k"), {
      url: "https://generativelanguage.googleapis.com/v1beta/models?pageSize=200",
      headers: { "x-goog-api-key": "k" },
    });
  });

  it("a missing key is sent as an empty string", () => {
    assert.deepEqual(ProviderApi.buildModelsRequest("openai").headers, { Authorization: "Bearer " });
  });

  it("each call returns a fresh headers object", () => {
    assert.notEqual(ProviderApi.buildModelsRequest("openai", "k").headers, ProviderApi.buildModelsRequest("openai", "k").headers);
  });

  it("mymemory and unknown ids have no model list", () => {
    assert.deepEqual(["mymemory", "nope", "constructor"].map(id => ProviderApi.buildModelsRequest(id, "k")), [null, null, null]);
  });
});

describe("ProviderApi.parseModels", () => {
  it("openai takes id and created, with a missing or non-numeric created as 0", () => {
    const json = { data: [{ id: "gpt-4o", created: 100 }, { id: "gpt-4o-mini", created: "200" }, { id: "x" }, { id: "y", created: "abc" }] };
    assert.deepEqual(ProviderApi.parseModels("openai", json), [
      { id: "gpt-4o", created: 100 },
      { id: "gpt-4o-mini", created: 200 },
      { id: "x", created: 0 },
      { id: "y", created: 0 },
    ]);
  });

  it("anthropic parses created_at into a timestamp and an invalid date into 0", () => {
    const json = { data: [{ id: "a", created_at: "2024-11-01T00:00:00Z" }, { id: "b", created_at: "nope" }, { id: "c" }] };
    assert.deepEqual(ProviderApi.parseModels("anthropic", json), [
      { id: "a", created: Date.UTC(2024, 10, 1) },
      { id: "b", created: 0 },
      { id: "c", created: 0 },
    ]);
  });

  describe("gemini", () => {
    it("keeps only generateContent models and strips the models/ prefix", () => {
      const json = { models: [
        { name: "models/gemini-2.0-flash", supportedGenerationMethods: ["generateContent"], version: "2.0" },
        { name: "models/embedding-001", supportedGenerationMethods: ["embedContent"] },
      ] };
      assert.deepEqual(ProviderApi.parseModels("gemini", json), [{ id: "gemini-2.0-flash", created: 0, version: "2.0" }]);
    });

    it("falls back to supported_actions and keeps a model with no method list", () => {
      const json = { models: [
        { name: "models/a", supported_actions: ["generateContent"] },
        { name: "models/b", supported_actions: ["embedContent"] },
        { name: "models/c" },
      ] };
      assert.deepEqual(ProviderApi.parseModels("gemini", json).map(model => model.id), ["a", "c"]);
    });

    it("a model without a name gets an empty id", () => {
      assert.deepEqual(ProviderApi.parseModels("gemini", { models: [{}] }), [{ id: "", created: 0, version: "" }]);
    });
  });

  describe("reasoning metadata", () => {
    const reasoningOf = (provider, model) => ProviderApi.parseModels(provider, { data: [{ id: "m", ...model }] })[0];

    it("xai reads capabilities.reasoning_effort in canonical order", () => {
      assert.deepEqual(reasoningOf("xai", { capabilities: { reasoning_effort: ["high", "low"] } }).reasoning,
        { automatic: "low", options: ["low", "high"], mode: "effort" });
    });

    it("an empty effort list means unsupported", () => {
      assert.equal(reasoningOf("xai", { capabilities: { reasoning_effort: [] } }).reasoning, null);
    });

    it("only unknown effort names mean unsupported", () => {
      assert.equal(reasoningOf("xai", { capabilities: { reasoning_effort: ["bogus"] } }).reasoning, null);
    });

    it("no capability info leaves the entry without a reasoning key", () => {
      assert.deepEqual(reasoningOf("xai", {}), { id: "m", created: 0 });
    });

    it("anthropic effort.supported false means unsupported", () => {
      assert.equal(reasoningOf("anthropic", { capabilities: { effort: { supported: false } } }).reasoning, null);
    });

    it("anthropic effort.supported true lists the supported levels", () => {
      assert.deepEqual(reasoningOf("anthropic", { capabilities: { effort: { supported: true, low: { supported: true }, high: { supported: false }, max: { supported: true } } } }).reasoning,
        { automatic: "low", options: ["low", "max"], mode: "effort" });
    });

    it("deepseek supported levels gain none for the disabled thinking", () => {
      assert.deepEqual(reasoningOf("deepseek", { effort: { supported_levels: ["low", "high"] } }).reasoning,
        { automatic: "none", options: ["none", "low", "high"], mode: "effort" });
    });

    it("openrouter keeps none unless reasoning is mandatory", () => {
      const optional = reasoningOf("openrouter", { reasoning: { supported_efforts: ["none", "low"] } }).reasoning.options;
      const mandatory = reasoningOf("openrouter", { reasoning: { mandatory: true, supported_efforts: ["none", "low"] } }).reasoning.options;
      assert.deepEqual({ optional, mandatory }, { optional: ["none", "low"], mandatory: ["low"] });
    });

    it("openrouter without any reasoning parameter means unsupported", () => {
      assert.equal(reasoningOf("openrouter", { supported_parameters: ["temperature"] }).reasoning, null);
    });

    it("openrouter with a reasoning parameter but no effort list leaves the key out", () => {
      assert.deepEqual(reasoningOf("openrouter", { supported_parameters: ["reasoning"] }), { id: "m", created: 0 });
    });
  });

  it("a non-object response and unsupported providers are empty", () => {
    assert.deepEqual([null, undefined, "x"].map(json => ProviderApi.parseModels("openai", json)).concat([ProviderApi.parseModels("mymemory", { data: [{ id: "a" }] })]), [[], [], [], []]);
  });

  it("a response without a list is empty", () => {
    assert.deepEqual([ProviderApi.parseModels("openai", {}), ProviderApi.parseModels("gemini", {})], [[], []]);
  });
});

describe("ProviderApi.filterTranslationModels", () => {
  const ids = (provider, list) => ProviderApi.filterTranslationModels(provider, list.map(id => ({ id }))).map(model => model.id);

  it("openai keeps gpt, o-series and chatgpt ids only", () => {
    assert.deepEqual(ids("openai", ["gpt-4o", "o3-mini", "chatgpt-4o", "davinci-002", "ft:gpt-4o"]), ["gpt-4o", "o3-mini", "chatgpt-4o"]);
  });

  it("anthropic keeps claude ids only and gemini keeps ids containing gemini-", () => {
    assert.deepEqual([ids("anthropic", ["claude-opus-4-8", "other"]), ids("gemini", ["gemini-2.5-pro", "models-x"])], [["claude-opus-4-8"], ["gemini-2.5-pro"]]);
  });

  it("xai keeps grok ids only", () => {
    assert.deepEqual(ids("xai", ["grok-4", "other"]), ["grok-4"]);
  });

  it("a provider without an include pattern keeps every id the exclusions allow", () => {
    assert.deepEqual(ids("groq", ["llama-3.3-70b", "whisper-large-v3", "openai/gpt-oss-120b"]), ["llama-3.3-70b", "openai/gpt-oss-120b"]);
  });

  it("drops ids that are not text models", () => {
    const excluded = ["text-embedding-3", "gpt-4o-transcribe", "gpt-image-1", "gpt-4o-realtime", "gpt-4o-audio-preview", "gpt-4o-search-preview", "gpt-4o-mini-tts", "omni-moderation", "gpt-oss-safeguard"];
    assert.deepEqual(ids("openai", excluded), []);
  });

  it("drops rolling latest aliases but keeps dated ids", () => {
    assert.deepEqual(ids("anthropic", ["claude-3-5-haiku-latest", "claude-3-5-haiku-20241022"]), ["claude-3-5-haiku-20241022"]);
  });

  it("drops the GPT-Live voice models, including an openrouter prefix", () => {
    for (const provider of ["openai", "openrouter"]) {
      const prefix = provider === "openrouter" ? "openai/" : "";
      const list = ["gpt-live-1", "gpt-live-1-mini", "gpt-live-1.1", "gpt-6.1-terra"].map(id => prefix + id);
      assert.deepEqual(ids(provider, list), [prefix + "gpt-6.1-terra"]);
    }
  });

  it("a saved selection of a dropped voice model returns to the default", () => {
    const settings = g.SettingsSchema.normalize({ models: { openai: "gpt-live-1" } });
    assert.equal(settings.models.openai, g.Providers.get("openai").defaultModel);
  });

  it("entries without a string id and a non-array input are dropped", () => {
    assert.deepEqual([ProviderApi.filterTranslationModels("openai", [null, {}, { id: "" }, { id: 5 }, { id: "gpt-4o" }]), ProviderApi.filterTranslationModels("openai", null)],
      [[{ id: "gpt-4o" }], []]);
  });
});

describe("ProviderApi.setReasoningModels", () => {
  const profileOf = (provider, model) => ProviderApi.reasoningProfile(provider, model);

  it("registers a profile by lowercased id in canonical order and drops unknown names", () => {
    ProviderApi.setReasoningModels("xai", [{ id: "Future-Model", reasoning: { mode: "effort", options: ["high", "low", "bogus"] } }]);
    assert.deepEqual(profileOf("xai", "FUTURE-model"), { automatic: "low", options: ["low", "high"], mode: "effort" });
  });

  it("an explicit null overrides a bundled profile", () => {
    ProviderApi.setReasoningModels("openai", [{ id: "gpt-5.4-mini", reasoning: null }]);
    assert.equal(profileOf("openai", "gpt-5.4-mini"), null);
  });

  it("an invalid profile is ignored so the bundled table still answers", () => {
    ProviderApi.setReasoningModels("openai", [{ id: "gpt-5.4-mini", reasoning: { mode: "effort" } }]);
    assert.deepEqual(profileOf("openai", "gpt-5.4-mini").automatic, "none");
  });

  it("an unknown mode and an effort list with no known names are ignored", () => {
    ProviderApi.setReasoningModels("xai", [
      { id: "a", reasoning: { mode: "weird", options: ["low"] } },
      { id: "b", reasoning: { mode: "effort", options: ["bogus"] } },
    ]);
    assert.deepEqual([profileOf("xai", "a"), profileOf("xai", "b")], [null, null]);
  });

  it("a budget profile keeps only the known options in order", () => {
    ProviderApi.setReasoningModels("gemini", [{ id: "g", reasoning: { mode: "budget", automatic: "budget:128", options: ["budget:8192", "none", "bad"] } }]);
    assert.deepEqual(profileOf("gemini", "g"), { automatic: "budget:128", options: ["none", "budget:8192"], mode: "budget" });
  });

  it("a budget profile with an invalid automatic value is ignored", () => {
    ProviderApi.setReasoningModels("gemini", [
      { id: "a", reasoning: { mode: "budget", automatic: "budget:99999", options: ["none"] } },
      { id: "b", reasoning: { mode: "budget", automatic: "high", options: ["none"] } },
      { id: "c", reasoning: { mode: "budget", options: ["none"] } },
    ]);
    assert.deepEqual(["a", "b", "c"].map(id => profileOf("gemini", id)), [null, null, null]);
  });

  it("a budget profile may start from none", () => {
    ProviderApi.setReasoningModels("gemini", [{ id: "g", reasoning: { mode: "budget", automatic: "none", options: ["none", "budget:1024"] } }]);
    assert.deepEqual(profileOf("gemini", "g"), { automatic: "none", options: ["none", "budget:1024"], mode: "budget" });
  });

  it("entries with a missing, non-string or too long id are skipped", () => {
    const reasoning = { mode: "effort", options: ["low"] };
    ProviderApi.setReasoningModels("xai", [null, { reasoning }, { id: 5, reasoning }, { id: "", reasoning }, { id: "a".repeat(257), reasoning }, { id: "a".repeat(256), reasoning }]);
    assert.deepEqual([profileOf("xai", "a".repeat(257)), profileOf("xai", "a".repeat(256)) !== null], [null, true]);
  });

  it("only the first 4096 entries are used", () => {
    const reasoning = { mode: "effort", options: ["low"] };
    const models = Array.from({ length: 4097 }, (_, index) => ({ id: `m${index}`, reasoning }));
    ProviderApi.setReasoningModels("xai", models);
    assert.deepEqual([profileOf("xai", "m4095") !== null, profileOf("xai", "m4096")], [true, null]);
  });

  it("a non-array argument clears the registered profiles", () => {
    ProviderApi.setReasoningModels("xai", [{ id: "a", reasoning: { mode: "effort", options: ["low"] } }]);
    ProviderApi.setReasoningModels("xai", null);
    assert.equal(profileOf("xai", "a"), null);
  });

  it("an API-provided profile wins over a catalog profile", () => {
    ProviderApi.setReasoningModels("xai", [{ id: "a", reasoning: { mode: "effort", options: ["high"] } }], true);
    ProviderApi.setReasoningModels("xai", [{ id: "a", reasoning: { mode: "effort", options: ["low"] } }]);
    assert.deepEqual(profileOf("xai", "a").options, ["low"]);
  });

  it("a catalog profile applies when the API gave none", () => {
    ProviderApi.setReasoningModels("xai", [{ id: "a", reasoning: { mode: "effort", options: ["high"] } }], true);
    assert.deepEqual(profileOf("xai", "a").options, ["high"]);
  });

  it("profiles are kept per provider", () => {
    ProviderApi.setReasoningModels("xai", [{ id: "a", reasoning: { mode: "effort", options: ["low"] } }]);
    assert.equal(profileOf("groq", "a"), null);
  });
});

describe("ProviderApi.parseCatalogModels", () => {
  const catalog = (provider, entries) => ProviderApi.parseCatalogModels(provider, entries);

  it("a non-object catalog is empty", () => {
    assert.deepEqual([catalog("xai", null), catalog("xai", undefined), catalog("xai", {})], [[], [], []]);
  });

  it("a non-object model and a model without reasoning_options are skipped", () => {
    assert.deepEqual(catalog("xai", { a: null, b: "x", c: { reasoning: true }, d: {} }), []);
  });

  it("an effort control becomes a profile in canonical order", () => {
    assert.deepEqual(catalog("xai", { m: { reasoning_options: [{ type: "effort", values: ["high", "low"] }] } }),
      [{ id: "m", reasoning: { automatic: "low", options: ["low", "high"], mode: "effort" } }]);
  });

  it("null controls are ignored", () => {
    assert.deepEqual(catalog("xai", { m: { reasoning_options: [null, 3, { type: "effort", values: ["low"] }] } }),
      [{ id: "m", reasoning: { automatic: "low", options: ["low"], mode: "effort" } }]);
  });

  it("an effort control with no known value means unsupported", () => {
    assert.deepEqual(catalog("xai", { m: { reasoning_options: [{ type: "effort", values: ["bogus"] }] } }), [{ id: "m", reasoning: null }]);
  });

  it("deepseek gains none when a toggle exists, other providers do not", () => {
    const entries = { m: { reasoning_options: [{ type: "toggle" }, { type: "effort", values: ["low", "high"] }] } };
    assert.deepEqual([catalog("deepseek", entries)[0].reasoning.options, catalog("xai", entries)[0].reasoning.options], [["none", "low", "high"], ["low", "high"]]);
  });

  it("deepseek without a toggle does not gain none", () => {
    assert.deepEqual(catalog("deepseek", { m: { reasoning_options: [{ type: "effort", values: ["low"] }] } })[0].reasoning.options, ["low"]);
  });

  describe("gemini budget_tokens", () => {
    const budgetModel = (min, max, extra = []) => ({ m: { reasoning_options: [{ type: "budget_tokens", min, max }, ...extra] } });

    it("a positive minimum is the automatic budget and the presets inside the range stay", () => {
      assert.deepEqual(catalog("gemini", budgetModel(128, 4096)), [{ id: "m", reasoning: { automatic: "budget:128", options: ["budget:1024", "budget:4096"], mode: "budget" } }]);
    });

    it("a zero minimum can disable thinking", () => {
      assert.deepEqual(catalog("gemini", budgetModel(0, 8192)), [{ id: "m", reasoning: { automatic: "none", options: ["none", "budget:1024", "budget:4096", "budget:8192"], mode: "budget" } }]);
    });

    it("a toggle control can disable thinking", () => {
      assert.deepEqual(catalog("gemini", budgetModel(1024, 1024, [{ type: "toggle" }])), [{ id: "m", reasoning: { automatic: "none", options: ["none", "budget:1024"], mode: "budget" } }]);
    });

    it("the largest accepted minimum is 65536", () => {
      assert.deepEqual(catalog("gemini", budgetModel(65536, 65536)), [{ id: "m", reasoning: { automatic: "budget:65536", options: [], mode: "budget" } }]);
    });

    it("an invalid range is skipped", () => {
      const invalid = [budgetModel(65537, 70000), budgetModel(4096, 1024), budgetModel(-1, 100), budgetModel(0.5, 100), budgetModel(0, 100.5), budgetModel(0, undefined)];
      assert.deepEqual(invalid.map(entries => catalog("gemini", entries)), invalid.map(() => []));
    });

    it("other providers ignore budget_tokens", () => {
      assert.deepEqual(catalog("xai", budgetModel(0, 8192)), []);
    });
  });

  it("reasoning:false with no controls means unsupported", () => {
    assert.deepEqual(catalog("xai", { m: { reasoning: false, reasoning_options: [] } }), [{ id: "m", reasoning: null }]);
  });

  it("reasoning:true with no controls says nothing", () => {
    assert.deepEqual(catalog("xai", { m: { reasoning: true, reasoning_options: [] } }), []);
  });

  it("reasoning:false with an unrecognised control says nothing", () => {
    assert.deepEqual(catalog("xai", { m: { reasoning: false, reasoning_options: [{ type: "other" }] } }), []);
  });

  it("a catalog model is used for requests and for the UI profile once registered", () => {
    const models = catalog("xai", { "future-model": { reasoning_options: [{ type: "effort", values: ["low", "high"] }] } });
    ProviderApi.setReasoningModels("xai", models, true);
    assert.deepEqual([ProviderApi.reasoningProfile("xai", "future-model").options, textBody("xai", "future-model", { reasoningEffort: "high" }).reasoning_effort], [["low", "high"], "high"]);
  });

  it("a catalog effort reaches every provider's own request and image request fields", () => {
    const efforts = {};
    for (const provider of ["openai", "anthropic", "gemini", "xai", "groq", "fugu", "openrouter", "deepseek"]) {
      ProviderApi.setReasoningModels(provider, catalog(provider, { "future-model": { reasoning_options: [{ type: "effort", values: ["low", "high"] }] } }), true);
      const opts = { model: "future-model", reasoningEffort: "high" };
      const bodies = [ProviderApi.buildRequest(provider, opts).body];
      if (g.Providers.get(provider).visionModel) bodies.push(ProviderApi.buildImageRequest(provider, opts).body);
      efforts[provider] = bodies.map(body => provider === "anthropic" ? body.output_config.effort : provider === "gemini"
        ? body.generationConfig.thinkingConfig.thinkingLevel : ["fugu", "openrouter"].includes(provider)
          ? body.reasoning.effort : body.reasoning_effort);
    }
    assert.deepEqual(efforts, {
      openai: ["high", "high"], anthropic: ["high", "high"], gemini: ["high", "high"], xai: ["high"],
      groq: ["high", "high"], fugu: ["high"], openrouter: ["high", "high"], deepseek: ["high"],
    });
  });

  it("a gemini budget model clamps an over-large request to the model's minimum", () => {
    ProviderApi.setReasoningModels("gemini", catalog("gemini", { "gemini-future": { reasoning_options: [{ type: "budget_tokens", min: 128, max: 4096 }] } }), true);
    const config = geminiConfig("gemini-future", { reasoningEffort: "budget:8192" });
    assert.deepEqual({ budget: config.thinkingConfig.thinkingBudget, roomy: config.maxOutputTokens > 128 }, { budget: 128, roomy: true });
  });
});

describe("ProviderApi.reasoningProfile", () => {
  it("an empty model has no profile", () => {
    assert.deepEqual([ProviderApi.reasoningProfile("openai", ""), ProviderApi.reasoningProfile("openai", undefined)], [null, null]);
  });

  it("a returned profile is a copy that cannot change the registry", () => {
    ProviderApi.setReasoningModels("xai", [{ id: "a", reasoning: { mode: "effort", options: ["low", "high"] } }]);
    ProviderApi.reasoningProfile("xai", "a").options.push("max");
    assert.deepEqual(ProviderApi.reasoningProfile("xai", "a").options, ["low", "high"]);
  });

  describe("openai", () => {
    it("lists the accepted options per model family", () => {
      const options = Object.fromEntries(["gpt-6-sol", "gpt-6.1-terra", "gpt-6-astra", "gpt-6.1-sol", "gpt-5-pro", "o1-pro", "gpt-5.6", "gpt-5.4-mini", "gpt-5.1", "gpt-5", "gpt-5.0", "o4-mini"]
        .map(model => [model, ProviderApi.reasoningProfile("openai", model)]));
      assert.deepEqual(options, {
        "gpt-6-sol": { automatic: "none", options: ["none", "low", "medium", "high", "xhigh", "max"], mode: "effort" },
        "gpt-6.1-terra": { automatic: "none", options: ["none", "low", "medium", "high", "xhigh", "max"], mode: "effort" },
        "gpt-6-astra": { automatic: "low", options: ["low", "medium", "high", "xhigh", "max"], mode: "effort" },
        "gpt-6.1-sol": { automatic: "low", options: ["low", "medium", "high", "xhigh", "max"], mode: "effort" },
        "gpt-5-pro": { automatic: "high", options: ["high"], mode: "effort" },
        "o1-pro": { automatic: "high", options: ["high"], mode: "effort" },
        "gpt-5.6": { automatic: "none", options: ["none", "low", "medium", "high", "xhigh", "max"], mode: "effort" },
        "gpt-5.4-mini": { automatic: "none", options: ["none", "low", "medium", "high", "xhigh"], mode: "effort" },
        "gpt-5.1": { automatic: "none", options: ["none", "low", "medium", "high"], mode: "effort" },
        "gpt-5": { automatic: "minimal", options: ["minimal", "low", "medium", "high"], mode: "effort" },
        "gpt-5.0": { automatic: "minimal", options: ["minimal", "low", "medium", "high"], mode: "effort" },
        "o4-mini": { automatic: "low", options: ["low", "medium", "high"], mode: "effort" },
      });
    });

    it("a dated suffix keeps the family profile", () => {
      assert.deepEqual(ProviderApi.reasoningProfile("openai", "gpt-6.1-terra-2026-10-27").options, ["none", "low", "medium", "high", "xhigh", "max"]);
    });

    it("gpt-5.6-sol offers up to max", () => {
      assert.deepEqual(ProviderApi.reasoningProfile("openai", "gpt-5.6-sol").options, ["none", "low", "medium", "high", "xhigh", "max"]);
    });

    it("a near-miss id or an older family has no profile", () => {
      const models = ["gpt-6.1-terrafoobar", "gpt-6.2-sol", "gpt-6.1-unknown", "gpt-4.1-mini"];
      assert.deepEqual(models.map(model => ProviderApi.reasoningProfile("openai", model)), models.map(() => null));
    });

    it("an invalid selected effort sends the automatic value on both text and image requests", () => {
      const efforts = [textBody("openai", "gpt-6.1-terra", { reasoningEffort: "ultra" }).reasoning_effort,
        ProviderApi.buildImageRequest("openai", { model: "gpt-6.1-terra", reasoningEffort: "ultra" }).body.reasoning_effort];
      assert.deepEqual(efforts, ["none", "none"]);
    });

    it("every listed effort is sent on text and image requests without temperature", () => {
      const sent = {};
      for (const effort of ProviderApi.reasoningProfile("openai", "gpt-6.1-sol").options) {
        const opts = { texts: ["Hello"], targetLang: "ja", model: "gpt-6.1-sol", reasoningEffort: effort, stream: true };
        sent[effort] = [ProviderApi.buildRequest("openai", opts).body, ProviderApi.buildImageRequest("openai", opts).body]
          .map(body => [body.reasoning_effort, Object.hasOwn(body, "temperature")]);
      }
      assert.deepEqual(sent, Object.fromEntries(["low", "medium", "high", "xhigh", "max"].map(effort => [effort, [[effort, false], [effort, false]]])));
    });
  });

  describe("openrouter", () => {
    it("delegates openai and x-ai prefixes to the native tables", () => {
      assert.deepEqual([ProviderApi.reasoningProfile("openrouter", "openai/gpt-6.1-terra"), ProviderApi.reasoningProfile("openrouter", "x-ai/grok-4.3")], [
        { automatic: "none", options: ["none", "low", "medium", "high", "xhigh", "max"], mode: "effort" },
        { automatic: "none", options: ["none", "low", "medium", "high"], mode: "effort" },
      ]);
    });

    it("an unknown vendor model has no profile", () => {
      assert.equal(ProviderApi.reasoningProfile("openrouter", "vendor/unknown"), null);
    });

    it("sends an invalid selected effort as the automatic value", () => {
      assert.equal(textBody("openrouter", "openai/gpt-6.1-terra", { reasoningEffort: "ultra" }).reasoning.effort, "none");
    });
  });

  describe("anthropic", () => {
    it("lists the accepted options per model family", () => {
      assert.deepEqual(["claude-sonnet-4-6", "claude-fable-5", "claude-opus-4-5", "claude-opus-4-8"].map(model => ProviderApi.reasoningProfile("anthropic", model).options), [
        ["low", "medium", "high", "max"],
        ["low", "medium", "high", "xhigh", "max"],
        ["low", "medium", "high"],
        ["low", "medium", "high", "xhigh", "max"],
      ]);
    });

    it("older models have no profile", () => {
      assert.equal(ProviderApi.reasoningProfile("anthropic", "claude-3-5-haiku"), null);
    });

    it("a model the API reports as effort-unsupported has no profile and sends no output_config", () => {
      ProviderApi.setReasoningModels("anthropic", ProviderApi.parseModels("anthropic", { data: [{ id: "claude-sonnet-5", capabilities: { effort: { supported: false } } }] }));
      assert.deepEqual([ProviderApi.reasoningProfile("anthropic", "claude-sonnet-5"), Object.hasOwn(textBody("anthropic", "claude-sonnet-5", { reasoningEffort: "max" }), "output_config")], [null, false]);
    });
  });

  describe("gemini", () => {
    it("a 2.5 model lists budgets and the automatic value follows flash or pro", () => {
      assert.deepEqual(["gemini-2.5-pro", "gemini-2.5-flash", "gemini-2.5-flash-lite"].map(model => ProviderApi.reasoningProfile("gemini", model)), [
        { automatic: "minimal", options: ["budget:1024", "budget:4096", "budget:8192"], mode: "budget" },
        { automatic: "none", options: ["budget:1024", "budget:4096", "budget:8192"], mode: "budget" },
        { automatic: "none", options: ["budget:1024", "budget:4096", "budget:8192"], mode: "budget" },
      ]);
    });

    it("lists the levels of the 3.x families", () => {
      assert.deepEqual(["gemini-3.1-flash-lite-image", "gemini-3.7-flash", "gemini-3-pro", "gemini-3.1-pro", "gemini-3-flash", "gemini-3.5-flash-lite"].map(model => ProviderApi.reasoningProfile("gemini", model).options), [
        ["minimal", "high"],
        ["low", "medium", "high"],
        ["low", "high"],
        ["low", "medium", "high"],
        ["minimal", "low", "medium", "high"],
        ["minimal", "low", "medium", "high"],
      ]);
    });

    it("an older or unknown model has no profile", () => {
      assert.deepEqual(["gemini-2.0-flash", "gemini-3.9-flash"].map(model => ProviderApi.reasoningProfile("gemini", model)), [null, null]);
    });
  });

  describe("deepseek, groq and fugu", () => {
    it("deepseek v4 and flash ids list none to max", () => {
      assert.deepEqual(["deepseek-flash", "deepseek-v4-pro"].map(model => ProviderApi.reasoningProfile("deepseek", model)),
        [{ automatic: "none", options: ["none", "low", "high", "max"], mode: "effort" }, { automatic: "none", options: ["none", "low", "high", "max"], mode: "effort" }]);
    });

    it("groq lists options per model family", () => {
      assert.deepEqual(["openai/gpt-oss-20b", "qwen/qwen3.6-27b", "qwen/qwen3.8-27b", "llama-3.3-70b"].map(model => ProviderApi.reasoningProfile("groq", model)?.options ?? null), [
        ["low", "medium", "high"],
        ["none", "default"],
        ["none", "default", "low", "medium", "high"],
        null,
      ]);
    });

    it("fugu lists high and above, with max independent only on ultra v1.1", () => {
      assert.deepEqual(["fugu-ultra", "fugu-ultra-v1.1", "fugu-max", "fugu-unknown"].map(model => ProviderApi.reasoningProfile("fugu", model)?.options ?? null), [
        ["high", "xhigh"],
        ["high", "xhigh", "max"],
        ["high", "xhigh"],
        null,
      ]);
    });
  });

  it("an unknown provider has no profile", () => {
    assert.equal(ProviderApi.reasoningProfile("mymemory", "anything"), null);
  });
});

describe("ProviderApi.buildImageRequest", () => {
  it("openai embeds a data URL image and uses json mode with the image output cap", () => {
    const r = ProviderApi.buildImageRequest("openai", { imageBase64: "AAA", mimeType: "image/png", targetLang: "ja", model: "gpt-4o-mini", apiKey: "k" });
    assert.deepEqual({ url: r.url, image: r.body.messages[0].content[1], format: r.body.response_format, cap: r.body.max_completion_tokens, role: r.body.messages[0].role },
      { url: "https://api.openai.com/v1/chat/completions", image: { type: "image_url", image_url: { url: "data:image/png;base64,AAA" } }, format: { type: "json_object" }, cap: 2048, role: "user" });
  });

  it("openai-compatible vision providers use max_tokens", () => {
    for (const provider of ["xai", "openrouter"]) {
      const body = ProviderApi.buildImageRequest(provider, { imageBase64: "A", targetLang: "ja", model: "m" }).body;
      assert.deepEqual({ [provider]: [body.max_tokens, Object.hasOwn(body, "max_completion_tokens")] }, { [provider]: [2048, false] });
    }
  });

  it("no mime type defaults to png and no image is empty base64", () => {
    const r = ProviderApi.buildImageRequest("openai", { targetLang: "ja" });
    assert.equal(r.body.messages[0].content[1].image_url.url, "data:image/png;base64,");
  });

  it("no model falls back to the provider default", () => {
    assert.equal(ProviderApi.buildImageRequest("openai", { imageBase64: "A", targetLang: "ja" }).body.model, g.Providers.openai.defaultModel);
  });

  it("an explicit source language appears in the prompt", () => {
    const r = ProviderApi.buildImageRequest("openai", { imageBase64: "A", sourceLang: "en", targetLang: "ja" });
    assert.match(r.body.messages[0].content[0].text, /The source language is English\./);
  });

  it("openrouter applies the same model-specific reasoning policy and explicit effort", () => {
    const opts = { imageBase64: "AAA", mimeType: "image/png", targetLang: "ja", model: "google/gemini-2.5-flash", apiKey: "k" };
    assert.deepEqual([reasoningFields(ProviderApi.buildImageRequest("openrouter", opts).body), ProviderApi.buildImageRequest("openrouter", { ...opts, reasoningEffort: "high" }).body.reasoning],
      [{ reasoning: { effort: "none" } }, { effort: "high" }]);
  });

  it("anthropic carries the base64 image, a 2048 cap and the model's effort settings", () => {
    const r = ProviderApi.buildImageRequest("anthropic", { imageBase64: "D", mimeType: "image/jpeg", targetLang: "ja", model: "claude-opus-4-8", apiKey: "k" });
    assert.deepEqual({ image: r.body.messages[0].content[1], cap: r.body.max_tokens, fields: reasoningFields(r.body), headers: r.headers["x-api-key"] },
      { image: { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "D" } }, cap: 2048, fields: { thinking: { type: "disabled" }, output_config: { effort: "low" } }, headers: "k" });
  });

  describe("gemini", () => {
    it("carries inline_data with the model in the URL and a schema that requires only translation", () => {
      const r = ProviderApi.buildImageRequest("gemini", { imageBase64: "C", mimeType: "image/webp", targetLang: "ja", model: "gemini-2.0-flash", apiKey: "k" });
      assert.deepEqual({ url: r.url, part: r.body.contents[0].parts[1], required: r.body.generationConfig.responseSchema.items.required, cap: r.body.generationConfig.maxOutputTokens },
        { url: g.Providers.gemini.endpoint.replace("{model}", "gemini-2.0-flash"), part: { inline_data: { mime_type: "image/webp", data: "C" } }, required: ["translation"], cap: 2048 });
    });

    it("uses the box_2d prompt", () => {
      const r = ProviderApi.buildImageRequest("gemini", { imageBase64: "C", targetLang: "ja" });
      assert.match(r.body.contents[0].parts[0].text, /Return ONLY a JSON array\. Each item: \{"box_2d":\[ymin,xmin,ymax,xmax\]/);
    });
  });

  it("a custom prompt and styles reach the image prompt of every vision provider", () => {
    const opts = { imageBase64: "A", sourceLang: "en", targetLang: "ja", translationStyle: "custom", customPrompt: "短い文で訳して" };
    const visionProviders = BATCH_PROVIDERS.filter(id => g.Providers.get(id).visionModel);
    const matches = visionProviders.map(provider => {
      const image = JSON.stringify(ProviderApi.buildImageRequest(provider, opts).body);
      return [/短い文で訳して/.test(image), /OCR coordinates/.test(image), /adorable, sweet, playful/.test(image)];
    });
    assert.deepEqual(matches, visionProviders.map(() => [true, true, false]));
  });

  it("a Japanese-only style is dropped for a non-Japanese target in the image prompt", () => {
    const withStyle = target => JSON.stringify(ProviderApi.buildImageRequest("openai", { imageBase64: "A", targetLang: target, translationStyle: "osaka" }).body).includes("Kansai dialect");
    assert.deepEqual(["ja", "en"].map(withStyle), [true, false]);
  });

  // 旧テストが固定していた「スタイル指示が通常・ストリーム・画像の全経路へ同じ文言で渡る」配線の確認。
  describe("style instructions reach the normal, stream and image bodies of every provider", () => {
    const bodiesOf = (provider, opts) => {
      const bodies = [false, true].map(stream => JSON.stringify(ProviderApi.buildRequest(provider, { ...opts, stream }).body));
      if (g.Providers.get(provider).visionModel) bodies.push(JSON.stringify(ProviderApi.buildImageRequest(provider, opts).body));
      return bodies;
    };
    // [provider, route] ごとに期待文言の有無を並べ、期待と異なる経路だけを返す
    const misses = (style, targetLang, marker, expected) => {
      const opts = { texts: ["Hello"], sourceLang: "fr", targetLang, translationStyle: style };
      return BATCH_PROVIDERS.flatMap(provider => bodiesOf(provider, opts)
        .map((body, route) => ({ provider, route, found: marker.test(body) }))
        .filter(r => r.found !== expected));
    };

    it("toxic in a Japanese target", () => {
      assert.deepEqual(misses("toxic", "ja", /Use a blunt, snarky, sarcastic, rude, and grumpy tone/, true), []);
    });

    it("toxic in an English target", () => {
      assert.deepEqual(misses("toxic", "en", /Never use slurs, hate speech toward protected groups/, true), []);
    });

    it("mild in an English target", () => {
      assert.deepEqual(misses("mild", "en", /softening harmful, hostile/, true), []);
    });

    it("a dialect in a Japanese target", () => {
      assert.deepEqual(misses("osaka", "ja", /Kansai dialect/, true), []);
    });

    it("a dialect in an English target is absent", () => {
      assert.deepEqual(misses("osaka", "en", /Kansai dialect/, false), []);
    });

    it("a custom prompt keeps the order contract on the normal and stream bodies", () => {
      const opts = { texts: ["Hello"], sourceLang: "en", targetLang: "ja", translationStyle: "custom", customPrompt: "短い文で訳して" };
      const found = BATCH_PROVIDERS.flatMap(provider => [false, true].map(stream =>
        /SAME length and SAME order/.test(JSON.stringify(ProviderApi.buildRequest(provider, { ...opts, stream }).body))));
      assert.deepEqual(found, BATCH_PROVIDERS.flatMap(() => [true, true]));
    });

    it("mymemory sends no body even with a custom prompt", () => {
      const opts = { texts: ["Hello"], sourceLang: "en", targetLang: "ja", translationStyle: "custom", customPrompt: "短い文で訳して" };
      assert.equal(ProviderApi.buildRequest("mymemory", opts).body, undefined);
    });

    it("toxic is usable for every target language", () => {
      assert.deepEqual([g.SettingsSchema.JAPANESE_ONLY_STYLES.includes("toxic"), g.SettingsSchema.normalize({ translationStyle: "toxic" }).translationStyle], [false, "toxic"]);
    });
  });

  it("mymemory, providers without vision and unknown ids return null", () => {
    assert.deepEqual(["mymemory", "nope", "constructor"].map(id => ProviderApi.buildImageRequest(id, { imageBase64: "x" })), [null, null, null]);
  });

  // 認証ヘッダーは buildRequest (テキスト)・buildImageRequest (画像)・buildModelsRequest (一覧) の3経路で同じ値になる。
  describe("auth headers across the three request builders", () => {
    const anthropicAuth = { "x-api-key": "k", "anthropic-version": "2023-06-01", "anthropic-dangerous-direct-browser-access": "true" };

    it("text, image and models headers match for each auth scheme", () => {
      const cases = [
        ["openai", { Authorization: "Bearer k" }],
        ["openrouter", { Authorization: "Bearer k" }],
        ["anthropic", anthropicAuth],
        ["gemini", { "x-goog-api-key": "k" }],
      ];
      const actual = {};
      const expected = {};
      for (const [provider, auth] of cases) {
        actual[provider] = [
          ProviderApi.buildRequest(provider, { texts: ["Hi"], targetLang: "ja", apiKey: "k" }).headers,
          ProviderApi.buildImageRequest(provider, { imageBase64: "A", targetLang: "ja", apiKey: "k" }).headers,
          ProviderApi.buildModelsRequest(provider, "k").headers,
        ];
        expected[provider] = [{ "Content-Type": "application/json", ...auth }, { "Content-Type": "application/json", ...auth }, auth];
      }
      assert.deepEqual(actual, expected);
    });

    it("no key appears in any request URL", () => {
      const urls = ["openai", "openrouter", "anthropic", "gemini"].flatMap(provider => [
        ProviderApi.buildRequest(provider, { texts: ["Hi"], targetLang: "ja", apiKey: "SECRETKEY" }).url,
        ProviderApi.buildImageRequest(provider, { imageBase64: "A", targetLang: "ja", apiKey: "SECRETKEY" }).url,
        ProviderApi.buildModelsRequest(provider, "SECRETKEY").url,
      ]);
      assert.deepEqual(urls.filter(url => url.includes("SECRETKEY")), []);
    });

    it("each call returns a fresh headers object", () => {
      const first = ProviderApi.buildRequest("openai", { texts: ["Hi"], targetLang: "ja", apiKey: "k" }).headers;
      const second = ProviderApi.buildRequest("openai", { texts: ["Hi"], targetLang: "ja", apiKey: "k" }).headers;
      assert.notEqual(first, second);
    });

    it("mymemory sends no headers", () => {
      assert.deepEqual(ProviderApi.buildRequest("mymemory", { texts: ["Hi"], targetLang: "ja", apiKey: "k" }).headers, {});
    });
  });
});

describe("ProviderApi.parseImageResult", () => {
  const imageJson = blocks => openaiJson(JSON.stringify({ blocks }));
  const textBlock = (translation, extra = {}) => ({ translation, box: box(0.1, 0.2, 0.3, 0.1), ...extra });

  describe("openai-compatible shape", () => {
    it("extracts a block and clamps the box to 0..1", () => {
      const r = ProviderApi.parseImageResult("openai", imageJson([{ original: "Hi", translation: "やあ", box: box(0.1, 0.2, 1.5, -0.3) }]));
      assert.deepEqual(r, { ok: true, blocks: [{ original: "Hi", translation: "やあ", box: box(0.1, 0.2, 1, 0), cy: 0.2, kind: undefined }] });
    });

    it("an image without text is ok with no blocks", () => {
      assert.deepEqual(ProviderApi.parseImageResult("openai", imageJson([])), { ok: true, blocks: [] });
    });

    it("a bare array is accepted", () => {
      assert.deepEqual(ProviderApi.parseImageResult("openai", openaiJson(JSON.stringify([textBlock("訳")]))).blocks.map(b => b.translation), ["訳"]);
    });

    it("a code fence around the JSON is stripped", () => {
      const r = ProviderApi.parseImageResult("openai", openaiJson("```json\n" + JSON.stringify({ blocks: [textBlock("訳")] }) + "\n```"));
      assert.deepEqual(r.blocks.map(b => b.translation), ["訳"]);
    });

    it("an explicit cy is used", () => {
      assert.equal(ProviderApi.parseImageResult("openai", imageJson([textBlock("訳", { cy: 0.5 })])).blocks[0].cy, 0.5);
    });

    it("a missing cy falls back to the box midline", () => {
      assert.equal(roundBlock(ProviderApi.parseImageResult("openai", imageJson([textBlock("訳")])).blocks[0]).cy, 0.25);
    });

    it("a non-numeric cy falls back to the box midline and an out-of-range cy is clamped", () => {
      const cys = ["abc", 3].map(cy => roundBlock(ProviderApi.parseImageResult("openai", imageJson([textBlock("訳", { cy })])).blocks[0]).cy);
      assert.deepEqual(cys, [0.25, 1]);
    });

    it("a string box value rejects the result", () => {
      const r = ProviderApi.parseImageResult("openai", imageJson([{ translation: "訳", box: { x: "0.1", y: 0.5, w: 0.2, h: 0.2 } }]));
      assert.deepEqual(r, { ok: false, error: "parse" });
    });

    it("kind keeps explicit logo and text and leaves a missing or unknown kind undefined", () => {
      // 欠落・未知値を "text" に倒すと hasKind が常に真になり、filterBlocks の looksLikeBrandWordmark 保険が働かなくなる。
      const r = ProviderApi.parseImageResult("openai", imageJson([
        textBlock("Claude", { kind: "logo" }), textBlock("本文"), textBlock("見出し", { kind: "text" }), textBlock("未知", { kind: "banana" }),
      ])).blocks;
      assert.deepEqual(r.map(b => b.kind), ["logo", undefined, "text", undefined]);
    });

    it("a non-string original becomes an empty string", () => {
      assert.equal(ProviderApi.parseImageResult("openai", imageJson([textBlock("訳", { original: 5 })])).blocks[0].original, "");
    });

    it("a block without a box or with an empty translation is dropped by the result but invalidates it", () => {
      const results = [{ translation: "訳" }, { translation: "", box: box(0, 0, 1, 1) }].map(row => ProviderApi.parseImageResult("openai", imageJson([row])));
      assert.deepEqual(results, [{ ok: false, error: "parse" }, { ok: false, error: "parse" }]);
    });

    it("a non-string translation is rejected (no [object Object])", () => {
      assert.deepEqual(ProviderApi.parseImageResult("openai", imageJson([textBlock({ text: "x" })])), { ok: false, error: "parse" });
    });

    it("one invalid row rejects the whole result", () => {
      assert.deepEqual(ProviderApi.parseImageResult("openai", imageJson([textBlock("訳"), { translation: "x" }])), { ok: false, error: "parse" });
    });

    it("a non-finite box value rejects the result", () => {
      assert.deepEqual(ProviderApi.parseImageResult("openai", openaiJson('{"blocks":[{"translation":"x","box":{"x":0,"y":0,"w":0.1,"h":null}}]}')), { ok: false, error: "parse" });
    });

    it("text that is not JSON is a parse error", () => {
      assert.deepEqual(ProviderApi.parseImageResult("openai", openaiJson("sorry")), { ok: false, error: "parse" });
    });

    it("an empty or malformed response is a parse error", () => {
      assert.deepEqual([null, {}, { choices: [] }].map(json => ProviderApi.parseImageResult("openai", json)), Array.from({ length: 3 }, () => ({ ok: false, error: "parse" })));
    });

    it("JSON that is neither an array nor a blocks object is a parse error", () => {
      assert.deepEqual(ProviderApi.parseImageResult("openai", openaiJson('{"other":1}')), { ok: false, error: "parse" });
    });
  });

  describe("gemini box_2d shape", () => {
    it("converts [ymin,xmin,ymax,xmax]/1000 to box and cy", () => {
      const r = ProviderApi.parseImageResult("gemini", geminiJson('[{"box_2d":[200,100,400,600],"original":"Hi","translation":"やあ"}]'));
      assert.deepEqual(r.blocks.map(roundBlock), [{ original: "Hi", translation: "やあ", box: box(0.1, 0.2, 0.5, 0.2), cy: 0.3, kind: undefined }]);
    });

    it("reversed corners are normalised and values outside 0..1000 are clamped", () => {
      const r = ProviderApi.parseImageResult("gemini", geminiJson('[{"box_2d":[400,600,200,100],"translation":"訳"},{"box_2d":[-100,0,1200,1000],"translation":"全体"}]'));
      assert.deepEqual(r.blocks.map(b => roundBlock(b).box), [box(0.1, 0.2, 0.5, 0.2), box(0, 0, 1, 1)]);
    });

    it("rejects an item without a valid 4-element box_2d", () => {
      assert.deepEqual(ProviderApi.parseImageResult("gemini", geminiJson('[{"box_2d":[1,2,3],"translation":"x"},{"translation":"y"}]')), { ok: false, error: "parse" });
    });

    it("rejects a non-numeric coordinate", () => {
      assert.deepEqual(ProviderApi.parseImageResult("gemini", geminiJson('[{"box_2d":[1,2,3,"a"],"translation":"x"}]')), { ok: false, error: "parse" });
    });

    it("kind keeps logo and leaves a missing kind undefined", () => {
      const r = ProviderApi.parseImageResult("gemini", geminiJson('[{"box_2d":[0,0,50,200],"translation":"Claude","kind":"logo"},{"box_2d":[500,0,550,300],"translation":"本文"}]')).blocks;
      assert.deepEqual(r.map(b => b.kind), ["logo", undefined]);
    });

    it("joins multiple text parts", () => {
      const json = { candidates: [{ content: { parts: [{ text: '[{"box_2d":[0,0,10,10],' }, { text: '"translation":"訳"}]' }] } }] };
      assert.deepEqual(ProviderApi.parseImageResult("gemini", json).blocks.map(b => b.translation), ["訳"]);
    });
  });

  describe("anthropic shape", () => {
    it("reads the text content parts", () => {
      const json = { content: [{ text: JSON.stringify({ blocks: [textBlock("訳")] }) }] };
      assert.deepEqual(ProviderApi.parseImageResult("anthropic", json).blocks.map(b => b.translation), ["訳"]);
    });
  });

  describe("truncated output", () => {
    const rows = [textBlock("一"), textBlock("二")].map(row => JSON.stringify(row));
    const truncated = text => ({ choices: [{ message: { content: text }, finish_reason: "length" }] });
    const translations = result => result.blocks.map(b => b.translation);

    it("recovers the complete blocks before the cut and marks the result partial", () => {
      const text = `{"blocks":[${rows[0]},${rows[1].slice(0, 30)}`;
      const r = ProviderApi.parseImageResult("openai", truncated(text));
      assert.deepEqual({ ok: r.ok, partial: r.partial, translations: translations(r) }, { ok: true, partial: true, translations: ["一"] });
    });

    it("a bare array cut mid-block is recovered the same way", () => {
      const r = ProviderApi.parseImageResult("openai", truncated(`[${rows[0]},{"transl`));
      assert.deepEqual(translations(r), ["一"]);
    });

    it("brackets and escaped quotes inside strings do not end a block early", () => {
      const tricky = JSON.stringify(textBlock('a "}" ] \\ b'));
      const r = ProviderApi.parseImageResult("openai", truncated(`[${tricky},{"tr`));
      assert.deepEqual(translations(r), ['a "}" ] \\ b']);
    });

    it("an inner array of the cut block is never taken for the whole response", () => {
      const r = ProviderApi.parseImageResult("openai", truncated(`[${rows[0]},{"box_2d":[1,2,3,4],"transl`));
      assert.deepEqual(translations(r), ["一"]);
    });

    it("whitespace between the recovered blocks is allowed", () => {
      const r = ProviderApi.parseImageResult("openai", truncated(`[\n ${rows[0]} ,\n ${rows[1]} ,\n {"tr`));
      assert.deepEqual(translations(r), ["一", "二"]);
    });

    it("invalid recovered rows are dropped and the valid ones kept", () => {
      const r = ProviderApi.parseImageResult("openai", truncated(`[{"translation":"x"},${rows[0]},{"tr`));
      assert.deepEqual(translations(r), ["一"]);
    });

    it("a cut before any complete block is an output_truncated error", () => {
      assert.deepEqual(ProviderApi.parseImageResult("openai", truncated('{"blocks":[{"transla')), { ok: false, error: "output_truncated" });
    });

    it("text that does not start like a block list is an output_truncated error", () => {
      assert.deepEqual(ProviderApi.parseImageResult("openai", truncated("not json at all")), { ok: false, error: "output_truncated" });
    });

    it("recovery stops at the first malformed block", () => {
      const r = ProviderApi.parseImageResult("openai", truncated(`[${rows[0]},{bad},${rows[1]}`));
      assert.deepEqual(translations(r), ["一"]);
    });

    it("recovery stops when a block is not followed by a comma", () => {
      const r = ProviderApi.parseImageResult("openai", truncated(`[${rows[0]} ${rows[1]}`));
      assert.deepEqual(translations(r), ["一"]);
    });

    it("a complete JSON response that reports truncation is still marked partial", () => {
      const r = ProviderApi.parseImageResult("openai", truncated(JSON.stringify({ blocks: [textBlock("一")] })));
      assert.deepEqual({ ok: r.ok, partial: r.partial }, { ok: true, partial: true });
    });

    it("each provider's truncation marker is recognised", () => {
      const cut = `[${rows[0]},{"tr`;
      const anthropic = ProviderApi.parseImageResult("anthropic", { content: [{ text: cut }], stop_reason: "max_tokens" });
      const gemini = ProviderApi.parseImageResult("gemini", { candidates: [{ content: { parts: [{ text: `[{"box_2d":[0,0,10,10],"translation":"一"},{"box` }] }, finishReason: "MAX_TOKENS" }] });
      assert.deepEqual([anthropic.partial, gemini.partial], [true, true]);
    });

    it("a normal stop is not treated as truncation", () => {
      const json = { choices: [{ message: { content: `[${rows[0]},{"tr` }, finish_reason: "stop" }] };
      assert.deepEqual(ProviderApi.parseImageResult("openai", json), { ok: false, error: "parse" });
    });
  });
});
