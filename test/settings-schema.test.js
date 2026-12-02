"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { SettingsSchema, Providers, TranslationBatch } = require("./_load-actions.js");

const normalize = (raw) => SettingsSchema.normalize(raw);
const OPT_IN_FLAGS = ["showFab", "showImageButton", "persistentTranslationCache", "rewriteMode", "syncSettings"];

describe("SettingsSchema.DEFAULTS", () => {
  it("lists every provider id in the saved order", () => {
    assert.deepStrictEqual([...Providers.ids],
      ["openai", "anthropic", "gemini", "xai", "openrouter", "deepseek", "groq", "fugu", "mymemory"]);
  });

  it("derives apiKeys keys from Providers.ids", () => {
    assert.deepStrictEqual(Object.keys(SettingsSchema.DEFAULTS.apiKeys), [...Providers.ids]);
  });

  it("derives models keys from Providers.ids", () => {
    assert.deepStrictEqual(Object.keys(SettingsSchema.DEFAULTS.models), [...Providers.ids]);
  });

  it("starts every apiKey empty", () => {
    for (const id of Providers.ids) assert.equal(SettingsSchema.DEFAULTS.apiKeys[id], "", id);
  });

  it("starts every model at the provider default", () => {
    for (const id of Providers.ids) assert.equal(SettingsSchema.DEFAULTS.models[id], Providers.get(id).defaultModel, id);
  });

  it("gives NMT no default model", () => {
    assert.equal(SettingsSchema.DEFAULTS.models.mymemory, null);
  });

  it("is deeply frozen", () => {
    const d = SettingsSchema.DEFAULTS;
    assert.deepStrictEqual([Object.isFrozen(d), Object.isFrozen(d.apiKeys), Object.isFrozen(d.models)], [true, true, true]);
  });
});

describe("SettingsSchema.normalize", () => {
  describe("provider", () => {
    it("a valid provider", () => {
      assert.equal(normalize({ provider: "openai" }).provider, "openai");
    });

    it("an unknown provider", () => {
      assert.equal(normalize({ provider: "nope" }).provider, SettingsSchema.DEFAULTS.provider);
    });

    it("a null input", () => {
      assert.equal(normalize(null).provider, SettingsSchema.DEFAULTS.provider);
    });
  });

  describe("defaults and unknown keys", () => {
    it("an empty object gets the default languages", () => {
      const s = normalize({});
      assert.deepStrictEqual([s.sourceLang, s.targetLang], ["auto", "ja"]);
    });

    it("an unknown key is dropped", () => {
      assert.equal("bogus" in normalize({ bogus: 1 }), false);
    });

    it("the retired selectionTranslate flag is dropped", () => {
      assert.equal("selectionTranslate" in normalize({ selectionTranslate: false }), false);
    });
  });

  describe("apiKeys", () => {
    it("a provided key is kept and the rest are empty", () => {
      const s = normalize({ apiKeys: { openai: "sk-x" } });
      assert.deepStrictEqual([s.apiKeys.openai, s.apiKeys.anthropic], ["sk-x", ""]);
    });

    it("a non-string key becomes empty", () => {
      assert.equal(normalize({ apiKeys: { openai: 123 } }).apiKeys.openai, "");
    });

    it("a non-object apiKeys becomes all empty", () => {
      assert.equal(normalize({ apiKeys: "sk-x" }).apiKeys.openai, "");
    });
  });

  describe("models", () => {
    const defaultOf = (id) => Providers.get(id).defaultModel;

    it("a provided model is kept", () => {
      assert.equal(normalize({ models: { gemini: "gemini-2.5-flash" } }).models.gemini, "gemini-2.5-flash");
    });

    it("an unspecified model gets the provider default", () => {
      assert.equal(normalize({ models: { gemini: "gemini-2.5-flash" } }).models.openai, defaultOf("openai"));
    });

    it("an empty model string gets the provider default", () => {
      assert.equal(normalize({ models: { openai: "" } }).models.openai, defaultOf("openai"));
    });

    it("a non-string model gets the provider default", () => {
      assert.equal(normalize({ models: { openai: 5 } }).models.openai, defaultOf("openai"));
    });

    it("a retired model migrates to the provider default", () => {
      assert.equal(normalize({ models: { gemini: "gemini-2.0-flash" } }).models.gemini, defaultOf("gemini"));
    });

    it("a current model is kept", () => {
      assert.equal(normalize({ models: { gemini: "gemini-3.5-flash" } }).models.gemini, "gemini-3.5-flash");
    });

    it("a gpt-live voice model on openai migrates to the default", () => {
      assert.equal(normalize({ models: { openai: "gpt-live-1" } }).models.openai, defaultOf("openai"));
    });

    it("a prefixed gpt-live voice model on openrouter migrates to the default", () => {
      assert.equal(normalize({ models: { openrouter: "openai/gpt-live" } }).models.openrouter, defaultOf("openrouter"));
    });

    it("a gpt-live-like id on another provider is kept", () => {
      assert.equal(normalize({ models: { gemini: "gpt-live-1" } }).models.gemini, "gpt-live-1");
    });

    it("a default or vision model is never retired itself", () => {
      // 廃止期日で RETIRED に足したのに defaultModel/visionModel を更新し忘れると、ここが赤くなる。
      const roundTripped = [];
      for (const id of Providers.ids) {
        const p = Providers.get(id);
        for (const m of [p.defaultModel, p.visionModel]) {
          if (m) roundTripped.push([id, m, normalize({ models: { [id]: m } }).models[id]]);
        }
      }
      assert.deepStrictEqual(roundTripped.filter(([, m, out]) => m !== out), []);
    });
  });

  describe("languages", () => {
    it("an empty sourceLang falls back to the default", () => {
      assert.equal(normalize({ sourceLang: "" }).sourceLang, "auto");
    });

    it("a non-string targetLang falls back to the default", () => {
      assert.equal(normalize({ targetLang: 5 }).targetLang, "ja");
    });

    it("quick languages migrate from the page languages", () => {
      const s = normalize({ sourceLang: "ja", targetLang: "en" });
      assert.deepStrictEqual([s.quickSourceLang, s.quickTargetLang], ["ja", "en"]);
    });

    it("explicit quick languages win over the page languages", () => {
      const s = normalize({ sourceLang: "ja", targetLang: "en", quickSourceLang: "fr", quickTargetLang: "de" });
      assert.deepStrictEqual([s.quickSourceLang, s.quickTargetLang], ["fr", "de"]);
    });

    it("quick languages default when nothing is given", () => {
      const s = normalize({});
      assert.deepStrictEqual([s.quickSourceLang, s.quickTargetLang], ["auto", "ja"]);
    });
  });

  describe("reasoningEfforts", () => {
    const efforts = (value) => normalize({ reasoningEfforts: value }).reasoningEfforts;

    it("a valid effort is kept", () => {
      assert.deepStrictEqual(efforts({ openai: { "gpt-5.4-mini": "high" } }).openai, { "gpt-5.4-mini": "high" });
    });

    it("a budget effort is kept", () => {
      assert.deepStrictEqual(efforts({ gemini: { "gemini-2.5-pro": "budget:4096" } }).gemini, { "gemini-2.5-pro": "budget:4096" });
    });

    it("an invalid effort is dropped", () => {
      assert.deepStrictEqual(efforts({ openai: { "gpt-5.5": "bogus" } }).openai, {});
    });

    it("an unknown provider is dropped", () => {
      assert.equal("unknown" in efforts({ unknown: { model: "max" } }), false);
    });

    it("a missing value leaves every provider empty", () => {
      assert.deepStrictEqual(efforts(undefined).mymemory, {});
    });

    it("a non-object value leaves every provider empty", () => {
      assert.deepStrictEqual(efforts("high").openai, {});
    });

    it("a non-object provider entry is empty", () => {
      assert.deepStrictEqual(efforts({ openai: "high" }).openai, {});
    });

    it("an own __proto__ key is dropped", () => {
      assert.deepStrictEqual(efforts(JSON.parse('{"openai":{"__proto__":"low","ok":"low"}}')).openai, { ok: "low" });
    });

    it("constructor and prototype keys are dropped", () => {
      assert.deepStrictEqual(efforts({ openai: { constructor: "low", prototype: "low", ok: "low" } }).openai, { ok: "low" });
    });

    it("an empty model name is dropped", () => {
      assert.deepStrictEqual(efforts({ openai: { "": "low" } }).openai, {});
    });

    it("a 300-char model name is kept", () => {
      const name = "m".repeat(300);
      assert.deepStrictEqual(efforts({ openai: { [name]: "low" } }).openai, { [name]: "low" });
    });

    it("a 301-char model name is dropped", () => {
      assert.deepStrictEqual(efforts({ openai: { ["m".repeat(301)]: "low" } }).openai, {});
    });

    it("only the first 50 models of a provider are kept", () => {
      const many = Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`m${i}`, "low"]));
      assert.deepStrictEqual(Object.keys(efforts({ openai: many }).openai), Array.from({ length: 50 }, (_, i) => `m${i}`));
    });
  });

  describe("translationStyle and customPrompt", () => {
    it("the default style is natural", () => {
      assert.equal(normalize({}).translationStyle, "natural");
    });

    it("every listed style is kept", () => {
      const kept = SettingsSchema.TRANSLATION_STYLES.map((style) => normalize({ translationStyle: style }).translationStyle);
      assert.deepStrictEqual(kept, [...SettingsSchema.TRANSLATION_STYLES]);
    });

    it("an unknown style becomes natural", () => {
      assert.equal(normalize({ translationStyle: "unknown" }).translationStyle, "natural");
    });

    it("the retired casual style becomes natural", () => {
      assert.equal(normalize({ translationStyle: "casual" }).translationStyle, "natural");
    });

    it("the retired literal style becomes natural", () => {
      assert.equal(normalize({ translationStyle: "literal" }).translationStyle, "natural");
    });

    it("a missing customPrompt is empty", () => {
      assert.equal(normalize({}).customPrompt, "");
    });

    it("a non-string customPrompt is empty", () => {
      assert.equal(normalize({ customPrompt: {} }).customPrompt, "");
    });

    it("a padded customPrompt is trimmed", () => {
      assert.equal(normalize({ customPrompt: "  短く訳す  " }).customPrompt, "短く訳す");
    });

    it("a customPrompt of 2000 chars is kept", () => {
      assert.equal(normalize({ customPrompt: "あ".repeat(2000) }).customPrompt.length, 2000);
    });

    it("a customPrompt of 2001 chars is cut to 2000", () => {
      assert.equal(normalize({ customPrompt: "あ".repeat(2001) }).customPrompt.length, 2000);
    });
  });

  describe("rewriteStyle", () => {
    it("a listed style is kept", () => {
      assert.equal(normalize({ rewriteStyle: "gyaru" }).rewriteStyle, "gyaru");
    });

    it("an unknown style becomes mild", () => {
      assert.equal(normalize({ rewriteStyle: "casual" }).rewriteStyle, "mild");
    });
  });

  describe("selectionMode", () => {
    it("inline is kept", () => {
      assert.equal(normalize({ selectionMode: "inline" }).selectionMode, "inline");
    });

    it("an unknown mode becomes bubble", () => {
      assert.equal(normalize({ selectionMode: "popup" }).selectionMode, "bubble");
    });

    it("a missing mode is bubble", () => {
      assert.equal(normalize({}).selectionMode, "bubble");
    });
  });

  describe("fabOpacity", () => {
    const opacity = (v) => normalize({ fabOpacity: v }).fabOpacity;

    it("a missing value is 1", () => {
      assert.equal(normalize({}).fabOpacity, 1);
    });

    it("null is 1", () => {
      assert.equal(opacity(null), 1);
    });

    it("a blank string is 1", () => {
      assert.equal(opacity("  "), 1);
    });

    it("a value inside the range is kept", () => {
      assert.equal(opacity(0.5), 0.5);
    });

    it("exactly the lower bound is kept", () => {
      assert.equal(opacity(0.2), 0.2);
    });

    it("just below the lower bound is raised to 0.2", () => {
      assert.equal(opacity(0.19), 0.2);
    });

    it("zero is raised to 0.2", () => {
      assert.equal(opacity(0), 0.2);
    });

    it("a negative value is raised to 0.2", () => {
      assert.equal(opacity(-3), 0.2);
    });

    it("exactly the upper bound is kept", () => {
      assert.equal(opacity(1), 1);
    });

    it("above the upper bound is cut to 1", () => {
      assert.equal(opacity(2), 1);
    });

    it("a numeric string is converted", () => {
      assert.equal(opacity("0.5"), 0.5);
    });

    it("a non-numeric string becomes 1", () => {
      assert.equal(opacity("x"), 1);
    });
  });

  describe("boolean flags", () => {
    for (const flag of OPT_IN_FLAGS) {
      it(`${flag} is off when missing`, () => {
        assert.equal(normalize({})[flag], false);
      });

      it(`${flag} is off for every non-true value`, () => {
        const on = [undefined, null, false, 0, 1, "x", "yes", "true"].filter((v) => normalize({ [flag]: v })[flag] !== false);
        assert.deepStrictEqual(on, []);
      });

      it(`${flag} is on only for true`, () => {
        assert.equal(normalize({ [flag]: true })[flag], true);
      });
    }

    it("autoTranslate coerces a truthy string to true", () => {
      assert.equal(normalize({ autoTranslate: "yes" }).autoTranslate, true);
    });

    it("autoTranslate coerces 0 to false", () => {
      assert.equal(normalize({ autoTranslate: 0 }).autoTranslate, false);
    });
  });

  describe("autoTranslateBlacklist", () => {
    it("a multiline string is split, trimmed and deduplicated", () => {
      const s = normalize({ autoTranslateBlacklist: " x.com \n192.168.*\n\nx.com\nhttps://photos.google.com/" });
      assert.deepStrictEqual(s.autoTranslateBlacklist, ["x.com", "192.168.*", "https://photos.google.com/"]);
    });

    it("a non-list value becomes empty", () => {
      assert.deepStrictEqual(normalize({ autoTranslateBlacklist: 42 }).autoTranslateBlacklist, []);
    });
  });
});

describe("SettingsSchema.mergePatch", () => {
  const base = () => normalize({
    provider: "openai", apiKeys: { openai: "sk-old", gemini: "g-old" }, models: { openai: "gpt-old", gemini: "gemini-3.5-flash" },
    reasoningEfforts: { openai: { a: "low", b: "high" }, gemini: { c: "low" } },
    autoTranslateBlacklist: ["x.com", "y.com"],
    sourceLang: "ja", targetLang: "en",
  });
  const merge = (patch) => SettingsSchema.mergePatch(base(), patch);

  it("a top-level field overrides the base", () => {
    assert.equal(merge({ provider: "gemini" }).provider, "gemini");
  });

  it("a null patch returns the normalized base", () => {
    assert.deepStrictEqual(merge(null), base());
  });

  it("a non-object patch is ignored", () => {
    assert.deepStrictEqual(merge("x"), base());
  });

  it("a partial models patch keeps the other models", () => {
    const s = merge({ models: { openai: "gpt-new" } });
    assert.deepStrictEqual([s.models.openai, s.models.gemini], ["gpt-new", "gemini-3.5-flash"]);
  });

  it("a partial apiKeys patch keeps the other keys", () => {
    const s = merge({ apiKeys: { openai: "sk-new" } });
    assert.deepStrictEqual([s.apiKeys.openai, s.apiKeys.gemini], ["sk-new", "g-old"]);
  });

  it("a reasoningEfforts patch merges per model within the provider", () => {
    assert.deepStrictEqual(merge({ reasoningEfforts: { openai: { a: "medium" } } }).reasoningEfforts.openai, { a: "medium", b: "high" });
  });

  it("a reasoningEfforts patch leaves other providers untouched", () => {
    assert.deepStrictEqual(merge({ reasoningEfforts: { openai: { a: "medium" } } }).reasoningEfforts.gemini, { c: "low" });
  });

  it("a null effort resets that model to automatic", () => {
    assert.deepStrictEqual(merge({ reasoningEfforts: { openai: { a: null } } }).reasoningEfforts.openai, { b: "high" });
  });

  it("an unknown provider in reasoningEfforts is dropped", () => {
    assert.equal("bogus" in merge({ reasoningEfforts: { bogus: { a: "low" } } }).reasoningEfforts, false);
  });

  it("blacklist changes remove and add rules", () => {
    const s = merge({ autoTranslateBlacklistChanges: { remove: "x.com", add: ["z.com"] } });
    assert.deepStrictEqual(s.autoTranslateBlacklist, ["y.com", "z.com"]);
  });

  it("a blacklist change with only add appends", () => {
    assert.deepStrictEqual(merge({ autoTranslateBlacklistChanges: { add: "z.com" } }).autoTranslateBlacklist, ["x.com", "y.com", "z.com"]);
  });

  it("a non-object blacklist change is ignored", () => {
    assert.deepStrictEqual(merge({ autoTranslateBlacklistChanges: "z.com" }).autoTranslateBlacklist, ["x.com", "y.com"]);
  });

  it("an invalid value in the patch is normalized", () => {
    assert.equal(merge({ provider: "nope" }).provider, SettingsSchema.DEFAULTS.provider);
  });

  it("changing the page languages keeps the quick languages", () => {
    const pageChanged = SettingsSchema.mergePatch(base(), { sourceLang: "auto", targetLang: "fr" });
    assert.deepStrictEqual([pageChanged.quickSourceLang, pageChanged.quickTargetLang], ["ja", "en"]);
  });

  it("changing the quick language keeps the page languages", () => {
    const quickChanged = merge({ quickTargetLang: "fr" });
    assert.deepStrictEqual([quickChanged.sourceLang, quickChanged.targetLang, quickChanged.quickTargetLang], ["ja", "en", "fr"]);
  });
});

describe("SettingsSchema settings changes and the translation cache", () => {
  const key = (settings) => TranslationBatch.cacheKey("https://example.com", settings, 2, "Hello", "");
  const base = () => normalize({});

  it("a different style uses a different cache key", () => {
    assert.notEqual(key(base()), key(SettingsSchema.mergePatch(base(), { translationStyle: "cute" })));
  });

  it("the mild style is kept and differs from natural", () => {
    const mild = SettingsSchema.mergePatch(base(), { translationStyle: "mild" });
    assert.deepStrictEqual([mild.translationStyle, key(base()) !== key(mild)], ["mild", true]);
  });

  it("rewrite mode differs from plain mild", () => {
    const mild = SettingsSchema.mergePatch(base(), { translationStyle: "mild" });
    assert.notEqual(key(mild), key(SettingsSchema.mergePatch(mild, { rewriteMode: true })));
  });

  it("customPrompt is ignored unless the style is custom", () => {
    assert.equal(key(base()), key(SettingsSchema.mergePatch(base(), { customPrompt: "短く訳す" })));
  });

  it("customPrompt changes the key for the custom style", () => {
    const custom = SettingsSchema.mergePatch(base(), { translationStyle: "custom" });
    assert.notEqual(key(custom), key(SettingsSchema.mergePatch(custom, { customPrompt: "短く訳す" })));
  });
});
