"use strict";

// 非ストリーム LLM の 60 秒タイムアウト (translateBatch) と、cache 命中位置 (translateWithCache) を実 SW で検証する。
const test = require("node:test");
const assert = require("node:assert/strict");
const workerHarness = require("./_worker-harness");

const pageSender = { id: "translation-test", url: "https://example.com/page", tab: { id: 1 } };

const pageHarness = (options = {}) => {
  const h = workerHarness(options);
  h.session.pageSessionsV1 = { 1: { id: 1, settings: h.context.SettingsSchema.normalize(h.disk.settings) } };
  return h;
};
const translate = (h, texts) =>
  h.send({ action: "TRANSLATE_BATCH", sessionId: 1, batchId: 1, texts, contexts: texts.map(() => "") }, pageSender);

const timeoutError = () => new DOMException("The operation timed out.", "TimeoutError");

test("fetch が TimeoutError で失敗すると timeout:true と半分以下の nextBatchSize を返し、縮小を学習状態へ残す", async () => {
  const h = pageHarness({
    initial: { provider: "anthropic", apiKeys: { anthropic: "test-key" } },
    fetchResponse: async url => {
      if (new URL(url).pathname.endsWith("/messages")) throw timeoutError();
      return null;
    },
  });
  const texts = Array.from({ length: 40 }, (_, i) => `text ${i}`);
  const res = await translate(h, texts);
  assert.equal(res.ok, false);
  assert.equal(res.error, "network"); // 互換のため error は network のまま
  assert.equal(res.timeout, true);
  assert.equal(res.nextBatchSize, 20);
  // 縮小は学習状態 (tuningMem) に残り、保存予約の flush で永続化される。
  await h.suspend();
  const tuning = h.disk[h.context.StorageKeys.BATCH_TUNING];
  assert.equal(tuning.anthropic.size, 20);
  assert.equal(tuning.anthropic.throughput, 0);
  // 同時に何本タイムアウトしても同じサイズ (半減を重ねない)。
  const again = await translate(h, texts);
  assert.equal(again.nextBatchSize, 20);
});

test("res.json() が TimeoutError で失敗しても timeout:true を返す", async () => {
  const h = pageHarness({
    initial: { provider: "anthropic", apiKeys: { anthropic: "test-key" } },
    fetchResponse: async url => {
      if (!new URL(url).pathname.endsWith("/messages")) return null;
      return { ok: true, status: 200, json: async () => { throw timeoutError(); } };
    },
  });
  const res = await translate(h, Array.from({ length: 10 }, (_, i) => `t${i}`));
  assert.equal(res.timeout, true);
  assert.equal(res.nextBatchSize, 5);
});

test("TimeoutError 以外の通信失敗は timeout を付けない", async () => {
  const h = pageHarness({
    initial: { provider: "anthropic", apiKeys: { anthropic: "test-key" } },
    fetchResponse: async url => {
      if (new URL(url).pathname.endsWith("/messages")) throw new TypeError("Failed to fetch");
      return null;
    },
  });
  const res = await translate(h, ["a", "b"]);
  assert.equal(res.error, "network");
  assert.equal(res.timeout, undefined);
});

test("translateWithCache は L2/L3 cache 命中の元 batch 位置を cacheHitIndices で返す", async () => {
  const h = pageHarness({ initial: { provider: "mymemory" }, fetchResponse: async url =>
    new URL(url).hostname === "api.mymemory.translated.net"
      ? Response.json({ responseStatus: 200, responseData: { translatedText: "成功" } }) : null });
  const s = h.context.SettingsSchema.normalize(h.disk.settings);
  const key = text => h.context.TranslationBatch.cacheKey("https://example.com/page", s, h.context.ProviderApi.promptVersion, text, "");
  h.session[h.context.StorageKeys.TRANSLATION_CACHE] = [
    [key("cached a"), "訳A", Date.now() + 600000],
    [key("cached c"), "訳C", Date.now() + 600000],
  ];
  // 一部命中 (miss は成功)。
  const partial = await translate(h, ["cached a", "new b", "cached c"]);
  assert.deepEqual(partial.cacheHitIndices, [0, 2]);
  // miss が失敗 (too_long) でも命中位置は返る。
  const failed = await translate(h, ["cached a", "x".repeat(501)]);
  assert.equal(failed.ok, false);
  assert.deepEqual(failed.cacheHitIndices, [0]);
  // 全件命中。
  const all = await translate(h, ["cached a", "cached c"]);
  assert.deepEqual(all.cacheHitIndices, [0, 1]);
  assert.equal(all.cacheHits, 2);
});

test("正常終了した件数ずれは学習サイズを縮めず resend を返し、出力切れは従来どおり縮める", async () => {
  let stopReason = "end_turn";
  const h = pageHarness({
    initial: { provider: "anthropic", apiKeys: { anthropic: "test-key" }, models: { anthropic: "claude-sonnet-5-5" } },
    fetchResponse: async url => {
      if (!new URL(url).pathname.endsWith("/messages")) return null;
      return { ok: true, status: 200, json: async () => ({ stop_reason: stopReason, content: [{ text: '{"translations":["a"]}' }] }) };
    },
  });
  const texts = Array.from({ length: 40 }, (_, i) => `text ${i}`);
  const format = await translate(h, texts);
  assert.equal(format.error, "incomplete");
  assert.equal(format.resend, true);
  const again = await h.send({ action: "TRANSLATE_BATCH", sessionId: 1, batchId: 2, texts, contexts: [], resent: true }, pageSender);
  assert.equal(again.resend, false);
  assert.ok(again.nextBatchSize < format.nextBatchSize);
  stopReason = "max_tokens";
  const truncated = await translate(h, texts);
  assert.equal(truncated.resend, false);
  assert.ok(truncated.nextBatchSize <= again.nextBatchSize);
});
