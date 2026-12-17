"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const workerHarness = require("./_worker-harness");
// content script の関数は共有ヘルパーで宣言単位に切り出す (失敗時は関数名付きで落ちる)。
const { functionSource } = require("./_source.js");

const root = path.join(__dirname, "..");
const read = (relative) => fs.readFileSync(path.join(root, relative), "utf8");

const pageSender = url => ({ id: "translation-test", url, tab: { id: 1 } });

const pageHarness = (options = {}) => {
  const h = workerHarness(options);
  h.session.pageSessionsV1 = { 1: { id: 1, settings: h.context.SettingsSchema.normalize(h.disk.settings) } };
  return h;
};

const translate = (h, { url = "https://example.com/page", texts = ["Hello"], contexts = ["context"] } = {}) => {
  return h.send({ action: "TRANSLATE_BATCH", sessionId: 1, batchId: 1, texts, contexts }, pageSender(url));
};

test("cache hits and failed misses retain their original batch indices", async () => {
  const h = pageHarness({ initial: { provider: "mymemory" }, fetchResponse: async url =>
    new URL(url).hostname === "api.mymemory.translated.net"
      ? Response.json({ responseStatus: 200, responseData: { translatedText: "成功" } }) : null });
  const s = h.context.SettingsSchema.normalize(h.disk.settings);
  const key = h.context.TranslationBatch.cacheKey("https://example.com/page", s, h.context.ProviderApi.promptVersion, "cached text", "");
  h.session[h.context.StorageKeys.TRANSLATION_CACHE] = [[key, "キャッシュ訳", Date.now() + 600000]];
  const longText = "x".repeat(501);
  const result = await translate(h, { texts: ["cached text", longText, "new short text"] });
  assert.equal(result.ok, false);
  assert.equal(result.error, "too_long");
  assert.deepEqual(result.translations, ["キャッシュ訳", longText, "成功"]);
  assert.deepEqual(result.failedIndices, [1]);
  assert.equal(result.cacheHits, 1);
  assert.equal(result.attemptedTextCount, 2);
  assert.deepEqual(h.partials.map(p => [p.index, p.text]), [[0, "キャッシュ訳"]]);
});

test("opt-in persists translations across worker restart; opt-out clears both caches even with queued writes", async () => {
  const initial = { provider: "anthropic", apiKeys: { anthropic: "test-key" } };
  const h = pageHarness({ initial });
  const localKey = h.context.StorageKeys.PERSISTENT_TRANSLATION_CACHE;
  const sessionKey = h.context.StorageKeys.TRANSLATION_CACHE;
  assert.equal((await translate(h)).translations[0], "test translation");
  await h.suspend();
  assert.equal(h.disk[localKey], undefined);
  assert.equal((await h.send({ action: "APPLY_SETTINGS", patch: { persistentTranslationCache: true } })).ok, true);
  assert.equal(h.disk[localKey].length, 1);

  const restarted = pageHarness({ disk: h.disk });
  const restored = await translate(restarted);
  assert.equal(restored.translations[0], "test translation");
  assert.deepEqual(restored.usage, { input: 0, output: 0 });
  assert.equal(restored.cacheHits, 1);
  assert.equal(restarted.requests.length, 0);
  await restarted.suspend();
  assert.equal(restarted.session[sessionKey].length, 1);
  assert.equal((await translate(restarted)).cacheHits, 1); // suspend が書き込むのは変更がある時だけなので、命中で LRU を更新しておく

  const storage = restarted.context.chrome.storage.session;
  const originalSet = storage.set;
  let release, started;
  const blocked = new Promise(resolve => { release = resolve; });
  const entered = new Promise(resolve => { started = resolve; });
  storage.set = async values => { started(); await blocked; return originalSet(values); };
  const write = restarted.suspend();
  await entered;
  const queuedWrite = restarted.suspend();
  const disable = restarted.send({ action: "APPLY_SETTINGS", patch: { persistentTranslationCache: false } });
  release();
  await Promise.all([write, queuedWrite]);
  assert.equal((await disable).ok, true);
  assert.equal(restarted.disk[localKey], undefined);
  assert.equal(restarted.session[sessionKey], undefined);
  assert.equal((await translate(restarted)).translations[0], "test translation");
  assert.equal(restarted.requests.length, 1);
});

test("suspend writes nothing when unchanged and retries a failed persistent write", async () => {
  const h = pageHarness({ initial: { provider: "anthropic", apiKeys: { anthropic: "test-key" }, persistentTranslationCache: true } });
  const { local, session } = h.context.chrome.storage;
  const localKey = h.context.StorageKeys.PERSISTENT_TRANSLATION_CACHE;
  const localSet = local.set, sessionSet = session.set;
  let fail = true, writes = 0;
  local.set = async values => {
    if (localKey in values) {
      writes++;
      if (fail) throw new Error("quota");
    }
    return localSet(values);
  };
  session.set = async values => { if (h.context.StorageKeys.TRANSLATION_CACHE in values) writes++; return sessionSet(values); };
  await translate(h);
  await h.suspend();
  assert.equal(h.disk[localKey], undefined);
  fail = false;
  await h.suspend();
  assert.equal(h.disk[localKey].length, 1);
  writes = 0;
  await h.suspend();
  assert.equal(writes, 0);
});

test("a failed session removal on opt-out is overwritten at the next suspend", async () => {
  const h = pageHarness({ initial: { provider: "anthropic", apiKeys: { anthropic: "test-key" }, persistentTranslationCache: true } });
  const { session } = h.context.chrome.storage;
  const sessionKey = h.context.StorageKeys.TRANSLATION_CACHE;
  await translate(h);
  await h.suspend();
  assert.equal(h.session[sessionKey].length, 1);
  session.remove = async () => { throw new Error("remove failed"); };
  assert.equal((await h.send({ action: "APPLY_SETTINGS", patch: { persistentTranslationCache: false } })).ok, true);
  assert.equal(h.session[sessionKey].length, 1);
  await h.suspend();
  assert.deepEqual(h.session[sessionKey], []);
});

// SW が TRANSLATE_BATCH で直接起こされると、起動時の設定プリロードより先にバッチが届き得る。
// 同意 (persistentTranslationCache) が未確定の false のまま進むと永続層を読まずに API を呼んでいたため、
// 設定の読込を遅らせた順序でも最初のバッチが永続キャッシュに当たることを固定する。
test("worker woken by a batch reads the opt-in before the first lookup and hits the persistent cache", async () => {
  const seed = pageHarness({ initial: { provider: "anthropic", apiKeys: { anthropic: "test-key" }, persistentTranslationCache: true } });
  assert.equal((await translate(seed)).translations[0], "test translation");
  await seed.suspend();
  assert.equal(seed.disk[seed.context.StorageKeys.PERSISTENT_TRANSLATION_CACHE].length, 1);
  for (const delay of [5, 30]) {
    const restarted = pageHarness({ disk: structuredClone(seed.disk), localGet: async (keys, get) => {
      if ((Array.isArray(keys) ? keys : [keys]).includes(seed.context.StorageKeys.SETTINGS)) {
        await new Promise(resolve => setTimeout(resolve, delay));
      }
      return get(keys);
    } });
    const res = await translate(restarted);
    assert.equal(res.cacheHits, 1, `settings delay ${delay}ms`);
    assert.equal(restarted.requests.length, 0, `settings delay ${delay}ms`);
  }
});

test("cache reuses only matching context and page scope", async () => {
  const h = pageHarness({ initial: { provider: "anthropic", apiKeys: { anthropic: "test-key" } } });
  const a = { url: "https://example.com/page?first#one", contexts: ["bank of a river"] };
  assert.equal((await translate(h, a)).translations[0], "test translation");
  assert.equal((await translate(h, { ...a, url: "https://example.com/page?second#two" })).translations[0], "test translation");
  assert.equal(h.requests.length, 1);
  assert.equal((await translate(h, { ...a, contexts: ["bank for money"] })).translations[0], "test translation");
  assert.equal((await translate(h, { ...a, url: "https://example.com/other" })).translations[0], "test translation");
  assert.equal(h.requests.length, 3);
  assert.match(JSON.stringify(h.requests[0].body), /bank of a river/);
  assert.match(JSON.stringify(h.requests[1].body), /bank for money/);
});

test("content grouping and batch sending carry context to the provider request", async () => {
  let body;
  const h = pageHarness({ initial: { provider: "anthropic", apiKeys: { anthropic: "test-key" } },
    fetchResponse: async (url, options) => {
      if (new URL(url).hostname !== "api.anthropic.com") return null;
      body = JSON.parse(options.body);
      return Response.json({ content: [{ type: "text", text: JSON.stringify({ translations: ["川岸", "銀行"] }) }] });
    } });
  const source = read("src/content/translator.js");
  const content = vm.runInNewContext(`(() => {
    let batchSeq = 0;
    const pendingBatches = new Map(), sessionId = 1, settings = {};
    const A = { TRANSLATE_BATCH: "TRANSLATE_BATCH" };
    const isNmtProvider = () => false;
    const shutdown = () => {};
    ${functionSource(source, "sendBatch")}
    ${functionSource(source, "groupBatchItems")}
    return { sendBatch, groupBatchItems };
  })()`, { TranslationBatch: h.context.TranslationBatch, chrome: { runtime: {
    sendMessage: (message, callback) => h.send(message, pageSender("https://example.com/page")).then(callback),
  } } });
  const grouped = content.groupBatchItems([
    { text: "bank", context: "river" }, { text: "bank", context: "river" },
    { text: "bank", context: "money" },
  ]);
  assert.equal(grouped.length, 2);
  assert.equal(grouped[0].members.length, 2);
  const result = await content.sendBatch(grouped);
  assert.equal(result.ok, true);
  assert.deepEqual(result.translations, ["川岸", "銀行"]);
  assert.deepEqual(JSON.parse(body.messages[0].content), [
    { text: "bank", context: "river" }, { text: "bank", context: "money" },
  ]);
});

// 拡張の更新後も開いたままのタブには、旧版の読み込み済み目印 (__rtActionsLoaded) と旧 TranslationBatch が残る。
// そこへ lib を注入し直したとき、読み込みガードで return する前に公開ヘルパーが現行版へ置き換わることを確かめる
// (claimScript 単体のテストでは、actions.js / translation-core.js が実際にそのガード順で代入することまでは検査できない)。
test("an already-open tab upgrades an older TranslationBatch helper before the load guard returns", () => {
  const sandbox = {
    __rtActionsLoaded: true,
    TranslationBatch: Object.freeze({ legacyHelper() { return []; } }), // 旧版にだけある任意のメソッドの模擬
  };
  vm.runInNewContext(read("src/lib/actions.js"), sandbox);
  vm.runInNewContext(read("src/lib/translation-core.js"), sandbox);
  assert.equal(typeof sandbox.TranslationBatch.groupContextualTexts, "function");
  assert.equal(typeof sandbox.TranslationBatch.contextKey, "function");
  assert.equal(sandbox.TranslationBatch.legacyHelper, undefined, "旧版のヘルパーを持ち越さない");
});
