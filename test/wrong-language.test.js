"use strict";

// LLM が翻訳先 (日本語) 以外の言語で返した訳の判定と、SW での再試行・原文維持・キャッシュ除外。
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const workerHarness = require("./_worker-harness");
const { TranslationBatch } = require("./_load-actions.js");

describe("TranslationBatch.isWrongLanguage", () => {
  const wrong = (source, translation, target = "ja") => TranslationBatch.isWrongLanguage(target, source, translation);

  it("flags Chinese for a Japanese target (実際に Haiku が返した訳)", () => {
    assert.equal(wrong("Type", "类型"), true);
    assert.equal(wrong("needs triage", "需要分类"), true);
    assert.equal(wrong("should", "应当"), true);
    assert.equal(wrong("New or reopened issue awaiting maintainer triage", "新建或重新打开的问题，等待维护者分类"), true);
  });

  it("flags other scripts the source did not contain", () => {
    assert.equal(wrong("Type", "유형"), true);
    assert.equal(wrong("Type", "Тип"), true);
    assert.equal(wrong("유형", "유형 입니다"), false);
  });

  it("accepts Japanese, including kanji-only labels and kana-bearing text", () => {
    assert.equal(wrong("Assignees", "担当者"), false);
    assert.equal(wrong("Relationships", "人間関係"), false);
    assert.equal(wrong("Type", "種類"), false);
    assert.equal(wrong("Type", "类型の種類"), false);
  });

  it("ignores unchanged values, non-Japanese targets and empty or non-string translations", () => {
    assert.equal(wrong("类型", "类型"), false);
    assert.equal(wrong("Type", "类型", "zh-Hans"), false);
    assert.equal(wrong("Type", "类型", "en"), false);
    assert.equal(wrong("Type", ""), false);
    assert.equal(wrong("Type", undefined), false);
  });
});

describe("service worker wrong-language handling", () => {
  const anthropicOrigin = "https://api.anthropic.com";
  const reply = translations => {
    const text = JSON.stringify({ translations });
    return Response.json({ content: [{ type: "text", text }] });
  };
  const setup = (answers, extra = {}) => {
    const calls = [], systems = [];
    const h = workerHarness({
      initial: { provider: "anthropic", apiKeys: { anthropic: "test-key" }, targetLang: "ja", ...extra },
      fetchResponse: async (url, options) => {
        if (new URL(url).origin !== anthropicOrigin) return null;
        const items = JSON.parse(JSON.parse(options.body).messages[0].content);
        calls.push(items.length);
        systems.push(JSON.parse(options.body).system);
        return reply(answers.shift()(items));
      },
    });
    h.session.pageSessionsV1 = { 1: { id: 1, settings: h.context.SettingsSchema.normalize(h.disk.settings) } };
    return { h, calls, systems };
  };
  const send = (h, texts) => h.send(
    { action: "TRANSLATE_BATCH", sessionId: 1, batchId: 1, texts, contexts: texts.map(() => "") },
    { id: "translation-test", url: "https://example.com/page", tab: { id: 1 } });

  it("retries only the wrong-language elements and caches the corrected result", async () => {
    const { h, calls, systems } = setup([() => ["类型", "通知"], () => ["種類"]]);
    const res = await send(h, ["Type", "Notifications"]);
    assert.deepEqual(res.translations, ["種類", "通知"]);
    assert.deepEqual(calls, [2, 1]);
    assert.deepEqual(h.partials.map(p => [p.index, p.text]), [[1, "通知"]], "正常な訳は送り直しの前に先に届ける");
    assert.doesNotMatch(systems[0], /IMPORTANT/, "通常の指示文は変えない");
    assert.match(systems[1], /IMPORTANT: Write every translation in Japanese only/, "送り直しだけ言語を念押しする");
    const again = await send(h, ["Type", "Notifications"]);
    assert.deepEqual(again.translations, ["種類", "通知"]);
    assert.equal(again.cacheHits, 2);
  });

  it("keeps the original text and skips the cache when the retry is still wrong", async () => {
    const { h, calls } = setup([() => ["类型"], () => ["类型"], () => ["種類"]]);
    const res = await send(h, ["Type"]);
    assert.deepEqual(res.translations, ["Type"]);
    assert.deepEqual(calls, [1, 1]);
    const next = await send(h, ["Type"]);
    assert.deepEqual(next.translations, ["種類"], "誤訳はキャッシュされず、次回あらためて取り直す");
  });

  it("treats a wrong-language cache entry as a miss and overwrites it", async () => {
    const { h } = setup([() => ["種類"]]);
    const s = h.context.SettingsSchema.normalize(h.disk.settings);
    const key = h.context.TranslationBatch.cacheKey("https://example.com/page", s, h.context.ProviderApi.promptVersion, "Type", "");
    h.session[h.context.StorageKeys.TRANSLATION_CACHE] = [[key, "类型", Date.now() + 600000]];
    const res = await send(h, ["Type"]);
    assert.deepEqual(res.translations, ["種類"]);
    assert.equal(res.cacheHits, 0);
  });

  // キャッシュ対象外の経路 (シークレット・file://・quick) も、誤言語の訳を最終応答へ入れない。
  describe("routes without a translation cache", () => {
    const content = { id: "translation-test", url: "https://example.com/page" };
    const routes = {
      incognito: { sender: { ...content, tab: { id: 1, incognito: true } }, message: { sessionId: 1, batchId: 1 } },
      "file URL": { sender: { id: "translation-test", url: "file:///C:/page.html", tab: { id: 1 } }, message: { sessionId: 1, batchId: 1 } },
      quick: { sender: { ...content, tab: { id: 1 } }, message: { quick: true } },
      "incognito without batchId": { sender: { ...content, tab: { id: 1, incognito: true } }, message: { sessionId: 1 } },
    };
    const sendVia = (h, route, texts) => h.send(
      { action: "TRANSLATE_BATCH", ...route.message, texts, contexts: texts.map(() => "") }, route.sender);

    for (const [name, route] of Object.entries(routes)) {
      it(`${name}: retries only the wrong-language elements`, async () => {
        const { h, calls, systems } = setup([() => ["类型", "通知"], () => ["種類"]]);
        const res = await sendVia(h, route, ["Type", "Notifications"]);
        assert.deepEqual(res.translations, ["種類", "通知"]);
        assert.deepEqual(calls, [2, 1]);
        assert.match(systems[1], /IMPORTANT: Write every translation in Japanese only/);
        const early = route.message.batchId == null ? [] : [[1, "通知"]];
        assert.deepEqual(h.partials.map(p => [p.index, p.text]), early, "正常な訳の先行配送は batchId があるときだけ");
      });

      it(`${name}: keeps the original text when the retry is still wrong`, async () => {
        const { h, calls } = setup([() => ["类型"], () => ["类型"]]);
        const res = await sendVia(h, route, ["Type"]);
        assert.deepEqual(res.translations, ["Type"]);
        assert.deepEqual(calls, [1, 1]);
        assert.deepEqual(h.partials, []);
      });
    }
  });
});
