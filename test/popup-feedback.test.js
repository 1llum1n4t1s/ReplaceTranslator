"use strict";

// popup の状態欄 (翻訳中の件数・失敗と再試行) と、モデル一覧の更新失敗表示を実ソースから切り出して検証する。
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { sourceBetween } = require("./_source.js");

const popup = fs.readFileSync(path.join(__dirname, "../src/popup/popup.js"), "utf8");

const elements = () => {
  const map = new Map();
  return id => {
    if (!map.has(id)) {
      const classes = new Set();
      map.set(id, { textContent: "", dataset: {}, replaced: 0, replaceChildren() { this.replaced++; },
        classList: { add: n => classes.add(n), remove: n => classes.delete(n), contains: n => classes.has(n),
          toggle(n, force) { if (force) classes.add(n); else classes.delete(n); } } });
    }
    return map.get(id);
  };
};

test("翻訳中は件数つきで表示し、失敗だけに再試行を出す", () => {
  const $ = elements();
  const source = sourceBetween(popup, "  const setStatus = ", "  // 翻訳エラーの「理由」");
  const api = vm.runInNewContext(`(() => { ${source} activeTabId = 7; return { showProgress }; })()`, {
    $, msg: (key, fallback) => fallback, formatNumber: n => `#${n}`, errorText: detail => `error:${detail.error}`,
  });
  const view = () => [$("status").textContent, $("status-box").classList.contains("is-error"),
    !$("status-retry").classList.contains("hidden")];
  $("status-retry").classList.add("hidden"); // HTML の初期状態
  api.showProgress({ state: "progress", tabId: 8 });
  assert.deepEqual(view(), ["", false, false], "別タブの翻訳中は出さない");
  api.showProgress({ state: "progress", tabId: 7 });
  assert.deepEqual(view(), ["Translating…", false, false]);
  api.showProgress({ state: "count", tabId: 8, count: 99 });
  assert.deepEqual(view(), ["Translating…", false, false]);
  api.showProgress({ state: "count", tabId: 7, count: 12 });
  assert.deepEqual(view(), ["Translating… #12 replaced", false, false]);
  assert.equal($("status-announce").textContent, "Translating…", "件数の更新は読み上げ文言を変えない");
  for (const state of ["done", "error", "restored", "skipped"]) {
    api.showProgress({ state, tabId: 8, detail: { error: "other" } });
    assert.deepEqual(view(), ["Translating… #12 replaced", false, false], `別タブの ${state} は出さない`);
  }
  api.showProgress({ state: "error", tabId: 7, detail: { error: "network" } });
  assert.deepEqual(view(), ["error:network", true, true]);
  api.showProgress({ state: "done", tabId: 7 });
  assert.deepEqual(view(), ["Done", false, false]);
  assert.equal($("status-announce").textContent, "Done", "完了は読み上げる");
  api.showProgress({ state: "restored", tabId: 7 });
  assert.deepEqual(view(), ["", false, false]);
});

test("キーの確認結果は、拒否と通信失敗を分け、古い応答と確かめられない応答は控えない", () => {
  const state = { settings: { apiKeys: { openai: "sk-a", openrouter: "sk-b" } } };
  const popupSession = { verified: {} };
  let writes = 0;
  const source = sourceBetween(popup, "  function recordKeyCheck(", "  function updateKeyWarning()");
  const record = vm.runInNewContext(`(() => { ${source} return recordKeyCheck; })()`, {
    state, popupSession, KEY_UNCHECKABLE: new Set(["openrouter"]), rememberPopup: () => { writes++; }, renderProviderList: () => {},
  });
  const check = (res, id = "openai", key = state.settings.apiKeys[id]) => {
    delete popupSession.verified[id];
    record(id, key, res);
    return popupSession.verified[id];
  };
  assert.equal(check({ ok: true }), "ok");
  assert.equal(check({ ok: true, stale: true, error: "http", status: 401 }), "rejected");
  assert.equal(check({ ok: true, error: "http", status: 403 }), "rejected");
  assert.equal(check({ ok: true, error: "http", status: 500 }), "failed");
  assert.equal(check({ ok: true, error: "network" }), "failed");
  assert.equal(check(null), "failed");
  assert.equal(check({ ok: true, fallback: true }), undefined, "取得していない同梱一覧は確認にしない");
  assert.equal(check({ ok: true }, "openrouter"), undefined, "キーを確かめられないサービス");
  assert.equal(check({ ok: true }, "openai", "sk-old"), undefined, "取得中にキーが変わった");
  writes = 0;
  record("openai", "sk-a", { ok: true });
  record("openai", "sk-a", { ok: true });
  assert.deepEqual([popupSession.verified.openai, writes], ["ok", 2], "同じ応答を重ねても結果は変わらない");
});

test("モデル一覧の更新失敗を、表示中の一覧の種類と一緒に知らせる", () => {
  const $ = elements();
  const requests = [], rendered = [];
  const chrome = { runtime: { lastError: null, sendMessage: (message, callback) => requests.push(callback) } };
  const state = { settings: { provider: "openai", models: { openai: "m1" } } };
  const source = sourceBetween(popup, "  function loadModels(force) {", "  function updateKeyWarning()");
  const loadModels = vm.runInNewContext(`(() => { ${source} return loadModels; })()`, {
    $, chrome, state, msg: key => key, Actions: { GET_MODELS: "GET_MODELS" }, Providers: { get: () => ({}) },
    ProviderApi: { setReasoningModels: () => {} }, hideReasoningEffort: () => {},
    renderModelList: models => rendered.push(models.length),
    shownProvider: () => state.settings.provider,
  });
  const models = [{ id: "m1" }];
  const request = (force, res) => { loadModels(force); requests.at(-1)(res); return $("model-refresh-state").textContent; };
  assert.equal(request(false, { ok: true, models, error: "http" }), "", "更新ボタン以外では出さない");
  assert.equal(request(true, { ok: true, models, stale: true, error: "http" }), "modelsRefreshStale");
  assert.equal(request(true, { ok: true, models, error: "http" }), "modelsRefreshBundled");
  assert.equal(request(true, { ok: true, models, fallback: true }), "", "キー未設定の同梱一覧は失敗にしない");
  const before = [rendered.length, $("model-list").replaced];
  assert.equal(request(true, undefined), "modelsRefreshFailed");
  assert.deepEqual([rendered.length, $("model-list").replaced], before, "表示中の一覧を消さない");
  assert.equal($("model-row").classList.contains("hidden"), false);
});
