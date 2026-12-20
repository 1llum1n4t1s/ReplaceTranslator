"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = path.join(__dirname, "..");
const IMAGE_SOURCE = fs.readFileSync(path.join(ROOT, "src/content/image-translator.js"), "utf8") + "\n" + fs.readFileSync(path.join(ROOT, "src/content/image-renderer.js"), "utf8");
const FAB_SOURCE = fs.readFileSync(path.join(ROOT, "src/content/fab.js"), "utf8");
const TRANSLATOR_SOURCE = fs.readFileSync(path.join(ROOT, "src/content/translator.js"), "utf8");
const SELECTION_SOURCE = fs.readFileSync(path.join(ROOT, "src/content/selection-translator.js"), "utf8");
const MAX_SEL_CHARS = Number(SELECTION_SOURCE.match(/const MAX_SEL_CHARS = (\d+);/)[1]);
const WORKER_SOURCE = fs.readFileSync(path.join(ROOT, "src/service_worker.js"), "utf8");

// IIFE の content script は直接 import できないため、対象の関数宣言だけを実ソースから切り出して評価する。
// 切り出し規則は他のテストと共有する (test/_source.js の functionSource。失敗時は関数名付きで落ちる)。
const { functionSource } = require("./_source.js");

const loadImageFunctions = (names, context, prelude = "") => {
  const declarations = names.map((name) => functionSource(IMAGE_SOURCE, name)).join("\n");
  return vm.runInNewContext(`(() => { ${prelude}\n${declarations}\nreturn { ${names.join(", ")} }; })()`, context);
};

test("画像renderer待機中の重複操作・復元・差替・旧contextはAPI送信を増やさない", async () => {
  for (const change of ["restore", "url", "context"]) {
    let finish, sends = 0, alive = true, restore;
    const img = { src: "https://example.com/a.png", isConnected: true };
    const api = loadImageFunctions(["translateImg", "isStaleImg"], {
      img, btn: null, dead: false, contextAlive: () => alive, shutdown() {},
      chrome: { runtime: { sendMessage() { sends++; } } },
      loadRenderer: () => new Promise(resolve => { finish = resolve; }),
      setRestore: fn => { restore = fn; },
    }, 'let imgRunId = 0, imageRequestSeq = 0; const imageRequestIds = new WeakMap(), inflightImgs = new WeakSet(), MAX_IMAGE_PIXELS = 25000000; const A = {}; const target = img; setRestore(() => { imgRunId++; });');
    const first = api.translateImg(img);
    await api.translateImg(img);
    if (change === "restore") {
      // 世代更新はclearAllImagesと同じ境界を通す。
      restore();
    } else if (change === "url") img.src = "https://example.com/b.png";
    else alive = false;
    finish({ filterBlocks() {}, renderTranslated() {} });
    await first;
    assert.equal(sends, 0, change);
  }
});

test("選択翻訳の初回注入は明示ackを使い、並行操作は最新だけ送る", async () => {
  let finish, injections = 0, translations = 0, pings = 0;
  const chrome = { tabs: { sendMessage: async (_tab, msg) => {
    if (msg.action === "ping") { pings++; return undefined; }
    if (msg.action === "css") return { cssReady: true };
    translations++;
  } }, scripting: {
    executeScript: () => { injections++; return new Promise(resolve => { finish = resolve; }); },
    insertCSS: async () => {},
  } };
  const trigger = vm.runInNewContext(`(() => {
    const selectionInjections = new Map();
    ${functionSource(WORKER_SOURCE, "triggerSelectionTranslate")}
    return triggerSelectionTranslate;
  })()`, { chrome, Actions: { PING_SELECTION_CS: "ping", TRANSLATE_SELECTION_CS: "translate", SELECTION_CSS_READY: "css" } });
  const first = trigger(1), second = trigger(1);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(injections, 1);
  finish();
  await Promise.all([first, second]);
  assert.equal(pings, 2);
  assert.equal(translations, 1);
  chrome.tabs.sendMessage = async (_tab, msg) => msg.action === "ping" ? { selectionReady: true, cssReady: true } : translations++;
  await trigger(1);
  assert.equal(injections, 1);
  assert.equal(translations, 2);
});

test("選択翻訳は初回設定を待ち、最新選択だけ実行し復元・変更を捨てる", async () => {
  for (const cancel of ["latest", "changed", "restore", "context"]) {
    let finish, alive = true, sent = 0;
    const node = {};
    const selection = { anchorNode: node, focusNode: node, anchorOffset: 0, focusOffset: 4, text: "text" };
    const context = { deepSelection: () => selection, selText: sel => sel.text,
      contextAlive: () => alive, shutdown() {}, isEditableSelection: () => false,
      triggerInline: () => { sent++; }, Promise };
    const api = vm.runInNewContext(`(() => {
      let triggerSeq = 0, preparedSelection = { text: "text", nodes: [deepSelection().anchorNode, 0, deepSelection().focusNode, 4] }, dead = false, mode = "inline";
      const MAX_SEL_CHARS = ${MAX_SEL_CHARS};
      const flagsReady = new Promise(resolve => { finish = resolve; });
      ${functionSource(SELECTION_SOURCE, "matchesPrepared")}
      ${functionSource(SELECTION_SOURCE, "trigger")}
      return { trigger, ready: () => finish(), restore: () => { triggerSeq++; } };
    })()`, { ...context, finish });
    const first = api.trigger();
    assert.equal(sent, 0);
    let second;
    if (cancel === "latest") second = api.trigger();
    if (cancel === "changed") selection.text = "changed";
    if (cancel === "restore") api.restore();
    if (cancel === "context") alive = false;
    api.ready();
    await Promise.all([first, second]);
    assert.equal(sent, cancel === "latest" ? 1 : 0, cancel);
  }
});

test("選択注入待機中の復元は対象タブだけ無効化し、復元後の操作を受け付けてentryを解放する", async () => {
  for (const newRequest of [false, true]) {
    let finish;
    const sent = [];
    const chrome = { tabs: { sendMessage: async (tabId, msg) => {
      if (msg.action === "translate") sent.push(tabId);
      if (msg.action === "css") return { cssReady: true };
    } }, scripting: {
      executeScript: () => new Promise(resolve => { finish = resolve; }), insertCSS: async () => {},
    } };
    const api = vm.runInNewContext(`(() => {
      const selectionInjections = new Map(), pageSessions = new Map();
      ${functionSource(WORKER_SOURCE, "triggerSelectionTranslate")}
      ${functionSource(WORKER_SOURCE, "restorePage")}
      return { triggerSelectionTranslate, restorePage, size: () => selectionInjections.size };
    })()`, { chrome, Actions: { PING_SELECTION_CS: "ping", TRANSLATE_SELECTION_CS: "translate", SELECTION_CSS_READY: "css" },
      ensurePageSessions: async () => {}, bumpTabGen() {}, abortTab() {}, persistPageSessions() {}, resetFrameProgress() {}, relayProgress() {} });
    const first = api.triggerSelectionTranslate(1);
    await new Promise(resolve => setImmediate(resolve));
    await api.restorePage(2); // 他タブの復元では保留選択を中断しない。
    await api.restorePage(1);
    const second = newRequest ? api.triggerSelectionTranslate(1) : undefined;
    finish();
    await Promise.all([first, second]);
    assert.deepEqual(sent, newRequest ? [1] : []);
    assert.equal(api.size(), 0);
  }
});

test("選択翻訳は注入時・ping時の選択を保持し、CSS待機中の選択変更や消去を送らない", async () => {
  let sent = 0;
  const node = {};
  const selection = { text: "first", anchorNode: node, focusNode: node, anchorOffset: 0, focusOffset: 5 };
  const api = vm.runInNewContext(`(() => {
    let triggerSeq = 0, preparedSelection = null, dead = false, mode = "inline";
    const flagsReady = Promise.resolve(), MAX_SEL_CHARS = ${MAX_SEL_CHARS};
    ${functionSource(SELECTION_SOURCE, "prepareSelection")}
    ${functionSource(SELECTION_SOURCE, "matchesPrepared")}
    ${functionSource(SELECTION_SOURCE, "onPendingSelectionChange")}
    ${functionSource(SELECTION_SOURCE, "trigger")}
    return { prepareSelection, onPendingSelectionChange, trigger };
  })()`, { deepSelection: () => selection, selText: sel => sel.text, contextAlive: () => true,
    isEditableSelection: () => false, triggerInline: () => { sent++; } });
  for (const next of ["second", ""]) {
    selection.text = "first";
    api.prepareSelection(); // 初回評価またはping。
    selection.text = next;
    api.onPendingSelectionChange();
    selection.text = "first"; // 戻しても明示操作がなければ再開しない。
    await api.trigger();
    assert.equal(sent, 0);
  }
  selection.text = "second";
  api.prepareSelection(); // 待機中の後続の明示操作は現在の選択を採用。
  await api.trigger();
  assert.equal(sent, 1);
});

test("選択CSSだけの注入失敗は次回再試行し、成功後は重複挿入しない", async () => {
  let injected = false, styled = false, cssCalls = 0, jsCalls = 0, translations = 0;
  const chrome = { tabs: { sendMessage: async (_tab, msg) => {
    if (msg.action === "ping") return injected ? { selectionReady: true, cssReady: styled } : undefined;
    if (msg.action === "css") { styled = true; return { cssReady: true }; }
    if (msg.action === "translate") translations++;
  } }, scripting: {
    executeScript: async () => { injected = true; jsCalls++; },
    insertCSS: async () => { if (++cssCalls === 1) throw new Error("css_failure"); },
  } };
  const trigger = vm.runInNewContext(`(() => {
    const selectionInjections = new Map();
    ${functionSource(WORKER_SOURCE, "triggerSelectionTranslate")}
    return triggerSelectionTranslate;
  })()`, { chrome, Actions: { PING_SELECTION_CS: "ping", TRANSLATE_SELECTION_CS: "translate", SELECTION_CSS_READY: "css" } });
  await trigger(1);
  assert.equal(translations, 0);
  await trigger(1);
  await trigger(1);
  assert.equal(cssCalls, 2);
  assert.equal(jsCalls, 1);
  assert.equal(translations, 2);
});

test("画像ロード失敗の旧エラータイマーは再試行・復元・差替後のボタンを上書きしない", () => {
  for (const change of ["retry", "restore", "url", "context"]) {
    let timer, alive = true, restore;
    const img = { src: "https://example.com/a.png", isConnected: true };
    const btn = { textContent: "…", title: "" };
    const ids = new WeakMap();
    ids.set(img, 1);
    const api = loadImageFunctions(["showImageError", "isStaleImg"], {
      img, btn, imageRequestIds: ids, dead: false, contextAlive: () => alive,
      imgErrorText: () => "error", tr: (_key, fallback) => fallback,
      window: { setTimeout: fn => { timer = fn; } }, setRestore: fn => { restore = fn; },
    }, 'let imgRunId = 0; const target = img; const markTranslate = () => tr("imgMarkTranslate", "訳"); setRestore(() => { imgRunId++; });');
    api.showImageError(img, "renderer_load");
    if (change === "retry") ids.set(img, 2);
    if (change === "restore") restore();
    if (change === "url") img.src = "https://example.com/b.png";
    if (change === "context") alive = false;
    btn.textContent = "…";
    timer();
    assert.equal(btn.textContent, "…", change);
  }
});

test("renderer待機中の復元は同期で表示を戻し、復元・差替後のロード失敗は古いエラーを出さない", async () => {
  for (const change of ["restore", "url", "hidden"]) {
    let reject, errors = 0;
    const img = { src: "https://example.com/a.png", isConnected: true };
    const btn = { textContent: "…", title: "", style: { display: "block" } };
    const api = loadImageFunctions(["translateImg", "isStaleImg", "clearAllImages"], {
      img, btn, dead: false, contextAlive: () => true, shutdown() {},
      showImageError: () => { errors++; }, setBtnMode: () => { btn.textContent = "訳"; },
      loadRenderer: () => new Promise((_resolve, fail) => { reject = fail; }),
      // clearAllImages は open root を 1 回だけ列挙して queryOpenRoots へ渡すため、両方をスタブする。
      openRoots: () => [], queryOpenRoots: () => [], unwrapImage() {}, restorePrevStyle() {},
    }, `let imgRunId = 0, imageRequestSeq = 0; const target = img, imageRequestIds = new WeakMap(), inflightImgs = new WeakSet();
      const MAX_IMAGE_PIXELS = 25000000, showImageButton = ${change !== "hidden"}, imageCapable = true, animatedImgs = new WeakSet();`);
    const pending = api.translateImg(img);
    if (change === "restore" || change === "hidden") {
      api.clearAllImages();
      assert.equal(btn.textContent, "訳", "復元自体が同期で待機表示を消す");
    } else img.src = "https://example.com/b.png";
    reject(new Error("renderer_load"));
    await pending;
    assert.equal(errors, 0);
    if (change === "hidden") assert.equal(btn.style.display, "none");
    else assert.equal(btn.textContent, "訳");
  }
});

test("選択翻訳のコピーは成功時だけ表示し、古い完了やタイマーは新しい状態を変更しない", async () => {
  const timers = [];
  const navigator = {};
  const api = vm.runInNewContext(`(() => {
    let reqId = 0, bubble = null, textEl = null, copyBtn = null, copySeq = 0, selRaf = 0, posRaf = 0;
    const tr = (_key, fallback) => fallback;
    const detachListeners = () => {};
    const reposition = () => {};
    ${functionSource(SELECTION_SOURCE, "removeBubble")}
    ${functionSource(SELECTION_SOURCE, "setState")}
    ${functionSource(SELECTION_SOURCE, "onCopy")}
    return {
      open: (btn) => { copyBtn = btn; textEl = { textContent: "訳文" }; bubble = { classList: { add() {}, remove() {} }, remove() {} }; },
      copy: () => onCopy({ stopPropagation() {} }), setState, removeBubble,
    };
  })()`, { navigator, window: { setTimeout: (fn) => { timers.push(fn); return timers.length; } }, clearTimeout() {} });
  const button = () => ({ textContent: "Copy", style: {}, classList: { add() {}, remove() {} } });
  let btn = button();
  api.open(btn);
  navigator.clipboard = { writeText() { throw new Error("denied"); } };
  await api.copy();
  assert.equal(btn.textContent, "Copy");
  navigator.clipboard = { writeText: () => Promise.reject(new Error("denied")) };
  await api.copy();
  assert.equal(btn.textContent, "Copy");
  delete navigator.clipboard;
  await api.copy();
  assert.equal(btn.textContent, "Copy");

  let resolveOld;
  navigator.clipboard = { writeText: () => new Promise((resolve) => { resolveOld = resolve; }) };
  const old = api.copy();
  api.setState("result", "新しい訳文");
  resolveOld();
  await old;
  assert.equal(btn.textContent, "Copy", "再翻訳前のコピー完了を無視する");

  const beforeClose = api.copy();
  api.removeBubble();
  btn = button();
  api.open(btn);
  resolveOld();
  await beforeClose;
  assert.equal(btn.textContent, "Copy", "閉じたバブルの完了は新バブルに影響しない");

  const pending = [];
  navigator.clipboard = { writeText: () => new Promise((resolve) => { pending.push(resolve); }) };
  const first = api.copy();
  const second = api.copy();
  pending[0]();
  await first;
  assert.equal(btn.textContent, "Copy", "古いコピーの完了は新しい操作の完了を示さない");
  pending[1]();
  await second;
  assert.equal(btn.textContent, "✓ Copied");

  navigator.clipboard = { writeText: () => Promise.resolve() };
  await api.copy();
  assert.equal(btn.textContent, "✓ Copied");
  const oldTimer = timers.at(-1);
  await api.copy();
  oldTimer();
  assert.equal(btn.textContent, "✓ Copied", "前回のタイマーは新しいコピー表示を消さない");
  timers.at(-1)();
  assert.equal(btn.textContent, "Copy");
});

test("1件の長さ上限を超えた未翻訳ノードは強参照せず、更新と復元後に再評価する (件数・文字数の予算は enqueue で数えない)", () => {
  const api = vm.runInNewContext(`(() => {
    const translatedNodes = new Set(), originalMap = new WeakMap(), writtenValue = new WeakMap();
    let budgetSkippedNodes = new WeakSet(), originalReapplyAt = new WeakMap(), recentScopeWrites = new WeakMap();
    let scopeConflictRetries = new WeakMap(), pendingScopeRetries = [], scopeRetryTimer = null;
    const translationMemo = new Map(), memoTexts = new Set(), queuedNodes = new WeakSet(), queue = [];
    const retryWaiting = new Map();
    const PAGE_MAX_SINGLE_CHARS = 10;
    ${functionSource(TRANSLATOR_SOURCE, "clearScopeRetries")}
    let droppedTransient = 0, translating = true;
    const handleLocationChange = () => false;
    const blockAncestor = () => null, isNmtProvider = () => true, alreadyInTarget = () => false;
    const ingest = (node) => enqueue(node, 0);
    ${functionSource(TRANSLATOR_SOURCE, "enqueue")}
    ${functionSource(TRANSLATOR_SOURCE, "onMutate")}
    ${functionSource(TRANSLATOR_SOURCE, "revertTranslations")}
    return { enqueue, onMutate, revertTranslations, translatedNodes, originalMap, writtenValue, queue,
      retryWaiting, count: () => droppedTransient };
  })()`);
  const skipped = { nodeValue: "長すぎる原文のテキストです", isConnected: false };
  const translated = { nodeValue: "訳文", isConnected: false };
  api.translatedNodes.add(translated);
  api.originalMap.set(translated, "元の文");
  api.writtenValue.set(translated, "訳文");
  api.enqueue(skipped, 0);
  api.enqueue(skipped, 0);
  assert.equal(api.count(), 1, "同じ上限超過ノードは重複計上しない");
  assert.equal(api.translatedNodes.has(skipped), false, "未翻訳ノードを復元用Setに保持しない");
  const otherSkipped = [{ nodeValue: "別の長すぎる文のテキスト" }, { nodeValue: "さらに別の長すぎる文のテキスト" }];
  for (const node of otherSkipped) api.enqueue(node, 0);
  assert.equal(api.count(), 3);
  assert.equal(api.translatedNodes.size, 1, "上限超過ノードが増えても復元用Setは増えない");
  for (let i = 0; i < 3; i++) api.enqueue({ nodeValue: "短い" + i }, 0);
  assert.equal(api.queue.length, 3, "件数・文字数の予算は flush の送信時に数えるので、enqueue は件数で弾かない");
  skipped.nodeValue = "変更後";
  api.onMutate([{ type: "characterData", target: skipped }]);
  assert.equal(api.queue.length, 4, "文字更新後は再評価する");
  api.revertTranslations();
  assert.equal(translated.nodeValue, "元の文", "切断済みの翻訳ノードも復元する");
  const skippedAgain = { nodeValue: "長すぎる文章のテキストです" };
  api.enqueue(skippedAgain, 0);
  api.revertTranslations();
  skippedAgain.nodeValue = "短い";
  api.enqueue(skippedAgain, 0);
  assert.equal(api.queue.length, 5, "復元後はスキップ済み印を破棄する");
  const waiting = { nodeValue: "再送待ち" };
  api.retryWaiting.set(waiting, { node: waiting, text: "再送待ち" });
  api.enqueue(waiting, 0);
  assert.equal(api.queue.length, 5, "再送待ちのノードは enqueue しない");
  waiting.nodeValue = "書き換え後";
  api.onMutate([{ type: "characterData", target: waiting }]);
  assert.equal(api.retryWaiting.has(waiting), false, "ページが書き換えたら待機を捨てる");
  assert.equal(api.queue.length, 6, "書き換え後の文言は新規に取り込む");
});

// ingest の文脈計算はメモに当たり得る原文 (memoTexts) と enqueue する分岐だけで行い、block ごとの snapshot を共有する。
const loadIngest = () => vm.runInNewContext(`(() => {
  const calls = { snapshot: 0, context: [], enqueue: [], apply: [], observe: [], promote: 0, flush: 0 };
  const translationMemo = new Map(), memoTexts = new Set(), translatedNodes = new Set(), queue = [];
  let observedBlocks = new WeakSet(), flushedBlocks = new WeakSet(), zeroSizedBlocks = new Set(), queuedNodes = new WeakSet();
  const io = { observe: (block) => calls.observe.push(block) }, ro = null, ZEROSIZE_CAP = 10, rtDebug = false;
  const dbg = () => {};
  const isNmtProvider = () => false;
  const memoKey = (text, context) => text + "\\u0000" + context;
  function* collectNodes(root) { yield* root.nodes; }
  const blockAncestor = (node) => node.block;
  const blockMeta = (block) => block.meta;
  const blockContextSnapshot = () => { calls.snapshot++; return { before: "", after: "" }; };
  const translationContext = (node) => { calls.context.push(node.nodeValue); return "ctx:" + node.nodeValue; };
  const enqueue = (node, y, context) => calls.enqueue.push([node.nodeValue, y, context]);
  const applyOne = (item, memo) => calls.apply.push([item.text, item.context, memo]);
  const scopeWriteIsRecent = () => false, scheduleScopeRetry = () => {};
  const promoteSizedBlock = () => { calls.promote++; return false; };
  const scheduleFlush = () => { calls.flush++; };
  ${["ingest", "createIngestPass", "ingestNode", "commitIngestPass"].map((name) => functionSource(TRANSLATOR_SOURCE, name)).join("\n  ")}
  return { ingest, calls, translationMemo, memoTexts, memoKey,
    observe: (block) => observedBlocks.add(block), flushed: (block) => flushedBlocks.add(block),
    queued: (node) => queuedNodes.add(node) };
})()`);

test("ingest は流し済みブロック内のキュー中ノードで rect・文脈を計算せず、flush だけ従来どおり予約する", () => {
  const api = loadIngest();
  let rectReads = 0;
  const flushed = { get meta() { rectReads++; return { near: true, y: 20, zeroSized: false }; } };
  api.flushed(flushed);
  const node = { nodeValue: "送信中", block: flushed };
  api.queued(node);
  api.ingest({ nodes: [node] });
  assert.equal(rectReads, 0, "blockMeta を読まない");
  assert.equal(api.calls.snapshot, 0);
  assert.deepEqual([...api.calls.context], []);
  assert.deepEqual([...api.calls.enqueue], []);
  assert.equal(api.calls.flush, 1);
});

test("ingest はメモに当たらない画面外ノードで文脈を計算せず、enqueue する分岐だけ block 単位の snapshot で計算する", () => {
  const api = loadIngest();
  const offscreen = { meta: { near: false, y: 900, zeroSized: false } };
  const watched = { meta: { near: false, y: 1800, zeroSized: false } };
  const near = { meta: { near: true, y: 10, zeroSized: false } };
  const flushed = { meta: { near: true, y: 20, zeroSized: false } };
  api.observe(watched);
  api.flushed(flushed);
  const nodes = [
    { nodeValue: "画面外1", block: offscreen }, { nodeValue: "画面外2", block: offscreen },
    { nodeValue: "監視中", block: watched },
    { nodeValue: "近傍1", block: near }, { nodeValue: "近傍2", block: near },
    { nodeValue: "流し済み", block: flushed },
  ];
  api.ingest({ nodes });
  assert.deepEqual([...api.calls.context], ["近傍1", "近傍2", "流し済み"], "画面外・監視中のノードでは文脈を計算しない");
  assert.equal(api.calls.snapshot, 2, "snapshot は文脈が要る block ごとに 1 回だけ");
  assert.deepEqual(Array.from(api.calls.enqueue, (entry) => [...entry]), [
    ["近傍1", 10, "ctx:近傍1"], ["近傍2", 10, "ctx:近傍2"], ["流し済み", 20, "ctx:流し済み"],
  ], "enqueue へは必ず計算済みの文字列文脈を渡す (enqueue 内蔵のノード単位フォールバックを使わない)");
  assert.deepEqual([...api.calls.observe], [offscreen]);
  assert.equal(api.calls.flush, 1);
});

test("ingest はメモ登録済みの原文だけ文脈を計算してメモを引き、外れたら同じ文脈で enqueue する", () => {
  const api = loadIngest();
  const watched = { meta: { near: false, y: 500, zeroSized: false } };
  const near = { meta: { near: true, y: 5, zeroSized: false } };
  api.observe(watched);
  api.memoTexts.add("Hello").add("Bank");
  api.translationMemo.set(api.memoKey("Hello", "ctx:Hello"), "こんにちは");
  api.translationMemo.set(api.memoKey("Bank", "ctx:other"), "銀行"); // 原文は同じでも文脈違い → メモ外れ
  api.ingest({ nodes: [
    { nodeValue: "Hello", block: watched }, // 監視中ブロックでもメモ一致は従来どおり同期適用する
    { nodeValue: "Bank", block: near },
    { nodeValue: "New", block: watched },
  ] });
  assert.deepEqual(Array.from(api.calls.apply, (entry) => [...entry]), [["Hello", "ctx:Hello", "こんにちは"]]);
  assert.deepEqual([...api.calls.context], ["Hello", "Bank"], "メモ照会で計算した文脈を enqueue で再計算しない");
  assert.deepEqual(Array.from(api.calls.enqueue, (entry) => [...entry]), [["Bank", 5, "ctx:Bank"]]);
  assert.equal(api.calls.snapshot, 2);
});

// 古い run の flush が await 中に新 run が始まっても、古い完了で flushing を下ろさない (T-D1)。
// 下ろすと新 run の 1.5 秒保険タイマー (maybeAnnounceDone) が、新 flush の走行中に done を通知してしまう。
const loadFlush = (translationBatch, opts = {}) => vm.runInNewContext(`(() => {
  const progress = [], events = [], sends = [], timers = [], calls = { schedule: 0, sorted: false };
  const clock = { t: 0 };
  const Date = { now: () => clock.t };
  const window = {
    setTimeout: (fn, ms) => { timers.push({ fn, ms, cleared: false }); return timers.length; },
    clearTimeout: (id) => { if (timers[id - 1]) timers[id - 1].cleared = true; },
  };
  let flushTimer = null, flushing = false, translating = true, fatal = null, runId = 1, announced = false, announcedPartial = false;
  let currentBatchSize = 0, warmupLeft = ${opts.warmupLeft || 0}, droppedTransient = 0, pageTextCount = 0, pageCharCount = 0;
  let nmt = false, throwInSort = false, throwInApply = false, retryTimer = null, retryTimerDue = 0, firstFlush = false;
  let consecutiveTimeouts = 0, stallUntil = 0, stallProbe = false, answerSeq = 0, concurrency = ${opts.concurrency || 1};
  globalThis.BatchTuner = { DEFAULT: 25, MIN: 5 };
  const WARMUP_BATCH_SIZE = ${opts.warmupSize || 1}, INCOMPLETE_REQUEUE_MAX = 2, TIMEOUT_REQUEUE_MAX = 1, STALL_MS = 30000;
  const TRANSIENT_RETRY_DELAYS_MS = [30000, 90000];
  const PAGE_MAX_TEXTS = ${opts.maxTexts || 5000}, PAGE_MAX_CHARS = ${opts.maxChars || 500000};
  let budgetSkippedNodes = new WeakSet(), budgetCharged = new WeakMap(), retryWaiting = new Map();
  const queue = [], translatedNodes = new Set(), queuedNodes = new Set(), translationMemo = new Map();
  const contextAlive = () => true, shutdown = () => {}, dbg = () => {}, isNmtProvider = () => nmt;
  const memoKey = (text, context) => text + "\\u0000" + context;
  const quotaScope = () => null, concurrencyFor = () => concurrency;
  // 本物の enqueue と同じガード (queuedNodes・訳済み・再送待ち) と積み方。context は計算しない。
  const enqueue = (node, y) => {
    if (!node || queuedNodes.has(node) || translatedNodes.has(node) || retryWaiting.has(node)) return;
    queuedNodes.add(node);
    queue.push({ node, text: String(node.nodeValue || ""), context: "", _y: y || 0 });
  };
  ${opts.realSchedule ? functionSource(TRANSLATOR_SOURCE, "scheduleFlush") : "const scheduleFlush = () => { calls.schedule++; };"}
  const sortTopDown = () => { if (throwInSort) throw new Error("boom"); }, rememberTranslations = () => {};
  // 応答解放 (実装は queuedNodes を外す)。throwInApply のときは解放より前 (最初の 1 件目) で例外を起こす。
  const releaseBatchItem = (item) => { if (throwInApply) throw new Error("boom"); for (const m of item.members) queuedNodes.delete(m.node); };
  const markFailedTranslations = () => 0;
  const applyOne = (item, t) => { translatedNodes.add(item.node); item.node.nodeValue = t; };
  const applyTranslations = (batch, translations) => {
    if (throwInApply) throw new Error("boom");
    batch.forEach((group, i) => group.members.forEach((m) => applyOne(m, translations[i])));
  };
  const notifyProgress = (state, extra) => { progress.push(state); events.push({ state, extra }); };
  const batches = [];
  ${opts.realRetry
    ? `const MAX_RETRY = 3, sleep = () => Promise.resolve();
  const sendBatch = (batch) => new Promise((resolve) => { batches.push(batch); sends.push(resolve); });
  ${functionSource(TRANSLATOR_SOURCE, "sendBatchWithRetry")}`
    : "const sendBatchWithRetry = (batch) => new Promise((resolve) => { batches.push(batch); sends.push(resolve); });"}
  ${["noteProviderAnswered", "batchMembers", "groupBatchItems", "claimImmediateResend", "requeueIncompleteBatch", "requeueTimedOutBatch", "returnUnsent", "giveUpPending", "isRewritten", "isPendingOriginal", "providerAnswered",
    "dropBatch", "holdForRetry", "armRetryTimer", "clearRetryWaiting",
    "fireRetryWaiting", "chargePageBudget", "refundCacheHits", "handleBatchResult", "flushQueued", "flush", "maybeAnnounceDone"]
    .map((name) => functionSource(TRANSLATOR_SOURCE, name)).join("\n  ")}
  const push = (text, context = "") => { const node = { nodeValue: text, isConnected: true }; queue.push({ node, text, context, _y: 0 }); queuedNodes.add(node); return node; };
  return {
    flush, maybeAnnounceDone, requeueIncompleteBatch, giveUpPending, fireRetryWaiting, dropBatch, chargePageBudget, scheduleFlush, progress, events, sends, batches, timers, calls, clock, push,
    queue, translatedNodes, queuedNodes, translationMemo, memoKey,
    setBatchSize: (n) => { currentBatchSize = n; },
    setNmt: (v) => { nmt = v; },
    setThrow: (sort, apply) => { throwInSort = sort; throwInApply = apply; },
    get batchSize() { return currentBatchSize; },
    get warmupLeft() { return warmupLeft; },
    get stall() { return { consecutiveTimeouts, stallUntil, stallProbe }; },
    get flushTimer() { return flushTimer; },
    setFlushTimer: (v) => { flushTimer = v; },
    get droppedTransient() { return droppedTransient; },
    get pageTextCount() { return pageTextCount; },
    get pageCharCount() { return pageCharCount; },
    get waiting() { return retryWaiting; },
    get budgetSkipped() { return budgetSkippedNodes; },
    get fatal() { return fatal; },
    // startTranslate の run 切り替え (runId 更新と flushing / announced のリセット) と同じ状態遷移。
    newRun: () => { runId += 1; flushing = false; announced = false; announcedPartial = false; clearRetryWaiting(); consecutiveTimeouts = 0; stallUntil = 0; stallProbe = false; answerSeq++; return runId; },
    get runId() { return runId; },
    get flushing() { return flushing; },
  };
})()`, { TranslationBatch: translationBatch });

test("古い run の flush 完了は新 run の flushing を下ろさず、新 run の早すぎる done 通知を防ぐ", async () => {
  const { TranslationBatch } = require("./_load-actions.js");
  const api = loadFlush(TranslationBatch);
  api.push("old");
  const oldFlush = api.flush();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(api.sends.length, 1, "旧 run のバッチが送信待ち");

  const run2 = api.newRun();
  api.push("new");
  const newFlush = api.flush();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(api.sends.length, 2, "新 run のバッチも送信待ち");

  api.sends[0]({ ok: true, translations: ["旧"] }); // 旧 run の遅れた応答
  await oldFlush;
  assert.equal(api.flushing, true, "旧 flush の完了で新 flush の走行中フラグを下ろさない");
  api.maybeAnnounceDone(run2); // startTranslate の 1.5 秒保険タイマー
  assert.deepEqual([...api.progress].filter((state) => state === "done"), [], "新 flush の走行中に done を通知しない");

  api.sends[1]({ ok: true, translations: ["新"] });
  await newFlush;
  assert.equal(api.flushing, false);
  assert.deepEqual([...api.progress].filter((state) => state === "done"), ["done"], "新 flush の完了で 1 回だけ done");
});

// 再キュー/drop は flush から切り出した同期関数。ノードの扱いと未訳の数え方を直接確かめる。
const makeGroup = (text, extra = {}) => ({ members: [{ node: { nodeValue: text, isConnected: true }, text, ...extra }] });

test("requeueIncompleteBatch は未訳ノードを再キューしてバッチサイズを半分以下へ縮める", () => {
  const { TranslationBatch } = require("./_load-actions.js");
  const api = loadFlush(TranslationBatch);
  api.setBatchSize(20);
  const done = makeGroup("done"), pending = makeGroup("pending"), changed = makeGroup("changed");
  api.translatedNodes.add(done.members[0].node);
  changed.members[0].node.nodeValue = "訳済み";
  api.requeueIncompleteBatch([done, pending, changed, makeGroup("p2"), makeGroup("p3"), makeGroup("p4")], { attemptedTextCount: 6 });
  assert.equal(api.batchSize, 3, "attempted の半分へ縮める");
  assert.deepEqual(Array.from(api.queue, (b) => b.text), ["pending", "p2", "p3", "p4"], "処理済み・書換え済みは戻さない");
  assert.equal(api.queue[0].incompleteRetry, 1);
  assert.equal(api.queuedNodes.size, 4);
  assert.equal(api.droppedTransient, 0);
  api.setBatchSize(2);
  api.requeueIncompleteBatch([makeGroup("x"), makeGroup("y")], null);
  assert.equal(api.batchSize, 1, "既に小さい場合も attempted/2 まで縮める");
});

test("requeueIncompleteBatch は再キュー上限・単一要素で諦め、未訳として数える", () => {
  const { TranslationBatch } = require("./_load-actions.js");
  const api = loadFlush(TranslationBatch);
  api.setBatchSize(10);
  const exhausted = makeGroup("exhausted", { incompleteRetry: 2 }), fresh = makeGroup("fresh", { incompleteRetry: 1 });
  api.requeueIncompleteBatch([exhausted, fresh], { attemptedTextCount: 2 });
  assert.deepEqual(Array.from(api.queue, (b) => b.text), ["fresh"]);
  assert.equal(api.queue[0].incompleteRetry, 2);
  assert.equal(api.translatedNodes.has(exhausted.members[0].node), true);
  assert.equal(api.droppedTransient, 1);
  const single = makeGroup("single");
  api.setBatchSize(5);
  api.requeueIncompleteBatch([single], { attemptedTextCount: 1 });
  assert.equal(api.batchSize, 5, "1 要素では縮めない");
  assert.equal(api.queue.length, 1, "1 要素は再送せず諦める");
  assert.equal(api.droppedTransient, 2);
});

test("dropBatch は全ノードを処理済みにし、transient のときだけ未訳として数える", () => {
  const { TranslationBatch } = require("./_load-actions.js");
  const api = loadFlush(TranslationBatch);
  const a = makeGroup("a"), b = makeGroup("b");
  api.dropBatch([a], false);
  assert.equal(api.translatedNodes.has(a.members[0].node), true);
  assert.equal(api.droppedTransient, 0);
  api.dropBatch([b, makeGroup("c")], true);
  assert.equal(api.translatedNodes.has(b.members[0].node), true);
  assert.equal(api.droppedTransient, 2);
});

test("groupPitch は行送りの median を取り、見出しと外れ値を除外し、単独行は box.h から外挿する", () => {
  const { groupPitch } = vm.runInNewContext(`(() => {
    const PITCH_FROM_H = 1.30;
    ${functionSource(IMAGE_SOURCE, "median")}
    ${functionSource(IMAGE_SOURCE, "groupPitch")}
    return { groupPitch };
  })()`);
  const row = (cyPx, h = 10) => ({ pb: { cyPx, h } });
  assert.equal(groupPitch([row(0, 20)]), 20 * 1.3);
  assert.equal(groupPitch([row(0), row(14), row(28), row(42)]), 14);
  assert.equal(groupPitch([row(0), row(14), row(28), row(100), row(114)]), 14, "外れ値の間隔を除く");
  assert.equal(groupPitch([row(0, 40), row(30, 10), row(44, 10)]), 14, "高さ比の外の見出しは pitch ソースにしない");
  assert.equal(groupPitch([row(0, 40), row(30, 10)]), 30, "有効な差分が無ければ全差分へフォールバック");
});

test("flush はキー未設定の応答で全体中断し、done ではなく error を通知する", async () => {
  const { TranslationBatch } = require("./_load-actions.js");
  for (const error of ["no_api_key"]) {
    const api = loadFlush(TranslationBatch);
    api.push("text");
    const pending = api.flush();
    await new Promise((resolve) => setImmediate(resolve));
    api.sends[0]({ ok: false, error, translations: ["text"] }); // 訳文付きでも部分適用せず中断する
    await pending;
    assert.deepEqual([...api.progress].filter((state) => state !== "progress"), ["error"], error);
    assert.equal(api.flushing, false, error);
  }
});

// ---- 入力予算 (送信時に一意要素単位で数える) ----
const tick = () => new Promise((resolve) => setImmediate(resolve));
const loadBatch = () => require("./_load-actions.js").TranslationBatch;
const doneExtras = (api) => Array.from(api.events).filter((e) => e.state === "done").map((e) => JSON.stringify(e.extra || null));
const http = (status) => ({ ok: false, error: "http", status, message: "rate" });

test("入力予算は API へ送る一意要素で数え、同じ原文・文脈の複数ノードは 1 要素として両方訳される", async () => {
  const api = loadFlush(loadBatch(), { maxTexts: 1 });
  const a = api.push("same"), b = api.push("same");
  const pending = api.flush();
  await tick();
  assert.equal(api.sends.length, 1);
  api.sends[0]({ ok: true, translations: ["訳"] });
  await pending;
  assert.equal(a.nodeValue, "訳");
  assert.equal(b.nodeValue, "訳");
  assert.equal(api.droppedTransient, 0);
  assert.equal(api.pageTextCount, 1);
});

test("陳腐化ノードとメモ命中は入力予算を減らさない", async () => {
  const api = loadFlush(loadBatch(), { maxTexts: 1 });
  const stale = api.push("stale");
  stale.isConnected = false;
  api.translationMemo.set(api.memoKey("cached", ""), "キャッシュ");
  const hit = api.push("cached");
  const fresh = api.push("fresh");
  const pending = api.flush();
  await tick();
  assert.equal(api.pageTextCount, 1, "送る 1 要素だけ数える");
  api.sends[0]({ ok: true, translations: ["新"] });
  await pending;
  assert.equal(hit.nodeValue, "キャッシュ");
  assert.equal(fresh.nodeValue, "新");
  assert.equal(api.droppedTransient, 0);
});

test("予算超過の一意要素は上から下の順に判定し、全メンバーを原文のまま未訳に数えて done を partial にする", async () => {
  const api = loadFlush(loadBatch(), { maxTexts: 1 });
  const first = api.push("first"), second = api.push("second"), third = api.push("second");
  const pending = api.flush();
  await tick();
  api.sends[0]({ ok: true, translations: ["一"] });
  await pending;
  assert.equal(first.nodeValue, "一");
  assert.equal(second.nodeValue, "second");
  assert.equal(api.budgetSkipped.has(second) && api.budgetSkipped.has(third), true);
  assert.equal(api.queuedNodes.has(second), false, "超過ノードは queuedNodes から外す");
  assert.equal(api.droppedTransient, 2, "ノード数だけ数える");
  assert.deepEqual(doneExtras(api), ['{"partial":true}']);
});

test("chargePageBudget は同じ原文を数え直さず、文言が変わったノードと文字数上限は数える", () => {
  const api = loadFlush(loadBatch(), { maxTexts: 5, maxChars: 6 });
  const node = { nodeValue: "ab" };
  const group = () => ({ text: node.nodeValue, context: "", members: [{ node, text: node.nodeValue }] });
  assert.equal(api.chargePageBudget([group()]).length, 1);
  assert.equal(api.chargePageBudget([group()]).length, 1, "requeue・再送待ちからの再投入は同じ原文なので数え直さない");
  assert.equal(api.pageTextCount, 1);
  node.nodeValue = "abcd";
  assert.equal(api.chargePageBudget([group()]).length, 1, "文言が変わったノードは数え直す");
  assert.equal(api.pageTextCount, 2);
  assert.equal(api.pageCharCount, 6);
  const over = { nodeValue: "x" };
  assert.equal(api.chargePageBudget([{ text: "x", context: "", members: [{ node: over, text: "x" }] }]).length, 0, "文字数上限を超える要素は送らない");
  assert.equal(api.droppedTransient, 1);
});

test("SW のキャッシュ命中 (cacheHitIndices) で今回数えた分の予算を戻し、再投入分は戻さない", async () => {
  const api = loadFlush(loadBatch(), { maxTexts: 2 });
  api.push("a"); api.push("b");
  let pending = api.flush();
  await tick();
  api.sends[0]({ ok: true, translations: ["A", "B"], cacheHitIndices: [0] });
  await pending;
  assert.equal(api.pageTextCount, 1, "API を使っていない a の分を戻す");
  const c = api.push("c");
  pending = api.flush();
  await tick();
  assert.equal(api.sends.length, 2, "戻した分で c を送れる");
  api.sends[1](http(429));
  await pending;
  api.clock.t = 30000;
  api.timers[0].fn();
  pending = api.flush();
  await tick();
  api.sends[2]({ ok: true, translations: ["C"], cacheHitIndices: [0] });
  await pending;
  assert.equal(c.nodeValue, "C");
  assert.equal(api.pageTextCount, 2, "再投入は今回数えていないので戻さない");
});

test("done の後に予算を超過した未訳は done{partial} で再通知し、遷移のない done は繰り返さない", async () => {
  const api = loadFlush(loadBatch(), { maxTexts: 1 });
  api.push("a");
  let pending = api.flush();
  await tick();
  api.sends[0]({ ok: true, translations: ["A"] });
  await pending;
  assert.deepEqual(doneExtras(api), ["null"]);
  api.push("b"); // done の後にスクロール等で増えた分 (予算超過)
  await api.flush();
  assert.deepEqual(doneExtras(api), ["null", '{"partial":true}']);
  assert.deepEqual([...api.progress], ["progress", "done", "done"], "done の後に progress を送らない");
  api.maybeAnnounceDone(api.runId);
  api.push("c");
  await api.flush();
  assert.equal(doneExtras(api).length, 2, "partial が変わらなければ再通知しない");
});

// ---- タイムアウトの分割と一時エラーの再送待ち ----
const timeoutRes = (nextBatchSize = 5) => ({ ok: false, error: "network", timeout: true, nextBatchSize });
// 送信待ちの応答を answer(index, batch) の返す値で返し続け、flush が終わるまで待つ。
const pumpUntilSettled = async (api, pending, answer, from = 0) => {
  let settled = false;
  let next = from;
  const done = pending.then(() => { settled = true; });
  while (!settled) {
    await tick();
    while (next < api.sends.length) { const i = next++; api.sends[i](answer(i, api.batches[i])); }
  }
  await done;
};
const flushTimersOf = (api) => Array.from(api.timers).filter((t) => t.fn.name === "flush" && !t.cleared);

test("非ストリームのタイムアウトは半分で 1 回送り直し、半分のバッチがまた止まったら打ち切って恒久未訳にする", async () => {
  const api = loadFlush(loadBatch());
  const nodes = Array.from({ length: 12 }, (_, i) => api.push("t" + i));
  let pending = api.flush();
  await tick();
  assert.equal(api.batches[0].suspect, false);
  api.sends[0](timeoutRes(6));
  await pending;
  assert.equal(api.queue.length, 12, "MIN より多いバッチは半分のサイズで送り直すため再キュー");
  assert.equal(api.batchSize, 6);
  assert.equal(api.translatedNodes.size, 0);
  pending = api.flush();
  await tick();
  assert.equal(api.batches[1].suspect, true, "直前もタイムアウトだった送信は疑わしい");
  api.sends[1](timeoutRes(5)); // 半分で送り直したバッチがまた止まった
  await pending;
  assert.equal(api.sends.length, 2, "打ち切った後は同じ flush で新しい送信を始めない (未送信の 6 件は送らない)");
  assert.equal(api.waiting.size, 0, "再送待ちには回さない");
  assert.equal(api.queue.length, 0);
  assert.equal(api.translatedNodes.size, 12, "送信済みも未送信も恒久未訳");
  assert.equal(api.droppedTransient, 12);
  assert.equal(api.batchSize >= 5, true, "共有のバッチサイズを MIN 未満へ下げない");
  assert.equal(nodes.every((n) => !api.queuedNodes.has(n)), true);
  assert.deepEqual(doneExtras(api), ['{"partial":true}']);
  assert.deepEqual({ ...api.stall },{ consecutiveTimeouts: 2, stallUntil: 0, stallProbe: false }, "停止は解除、連続回数は戻さない");
});

test("プロバイダが全リクエストをタイムアウトさせても、送信数は修正前 (同サイズ x 3 回) 以下で done まで届く", async () => {
  const api = loadFlush(loadBatch());
  for (let i = 0; i < 60; i++) api.push("t" + i);
  const originalSends = 3 * 3; // 25 件ずつ 3 バッチ x 3 回
  await pumpUntilSettled(api, api.flush(), () => timeoutRes());
  assert.equal(doneExtras(api).length, 1, "done まで到達する");
  assert.equal(api.sends.length <= originalSends, true);
  assert.equal(api.waiting.size, 0);
  assert.equal(api.droppedTransient, 60);
  assert.equal(api.clock.t, 0, "待たずに終わる (修正前は 1 バッチ約 182 秒)");
  assert.equal(api.queue.length, 0);
});

test("タイムアウト後の warm-up は終わり、次の flush のバッチは半分以下になる (固定の 12 件を繰り返さない)", async () => {
  const api = loadFlush(loadBatch(), { warmupLeft: 24, warmupSize: 12, concurrency: 3, realSchedule: true });
  for (let i = 0; i < 12; i++) api.push("t" + i);
  let pending = api.flush();
  await tick();
  assert.equal(api.batches[0].length, 12);
  api.sends[0](timeoutRes(12));
  await pending;
  assert.equal(api.warmupLeft, 0);
  assert.equal(api.queue.length, 12);
  pending = api.flush();
  await tick();
  assert.equal(api.batches.slice(1).every((b) => b.length <= 6), true, "次の flush のバッチは 6 件以下");
  assert.equal(api.batches.slice(1).reduce((n, b) => n + b.length, 0), 12);
  for (let i = 1; i < api.sends.length; i++) api.sends[i]({ ok: true, translations: Array(6).fill("訳") });
  await pending;
});

test("incomplete で縮めたときも warm-up を終える", async () => {
  const api = loadFlush(loadBatch(), { warmupLeft: 24, warmupSize: 12 });
  for (let i = 0; i < 12; i++) api.push("t" + i);
  const pending = api.flush();
  await tick();
  api.sends[0]({ ok: false, error: "incomplete", nextBatchSize: 6 });
  await pending;
  assert.equal(api.warmupLeft, 0);
});

test("形式だけ崩れた応答は縮めず同じ flush で直ちに 1 回送り直し、2 回目は分割して再キューする", async () => {
  const api = loadFlush(loadBatch());
  api.setBatchSize(4);
  for (let i = 0; i < 8; i++) api.push("t" + i);
  const pending = api.flush();
  await tick();
  const broken = { ok: false, error: "incomplete", resend: true, nextBatchSize: 4 };
  api.sends[0](broken);
  await tick();
  assert.deepEqual(Array.from(api.batches[1], (g) => g.text), ["t0", "t1", "t2", "t3"], "未送信の t4 以降より先に同じ内容を送る");
  api.sends[1](broken);
  await tick();
  assert.equal(api.batchSize, 2, "2 回目の失敗は半分に分割する");
  assert.deepEqual(Array.from(api.queue, (b) => [b.text, b.incompleteRetry]), [["t0", 1], ["t1", 1], ["t2", 1], ["t3", 1]]);
  await pumpUntilSettled(api, pending, (i) => i < 2 ? broken : { ok: true, translations: Array(api.batches[i].length).fill("訳") });
  assert.equal(api.droppedTransient, 0);
});

test("件数ずれは半分に分けて、未送信より先に直ちに送り直す", async () => {
  const api = loadFlush(loadBatch());
  api.setBatchSize(4);
  for (let i = 0; i < 8; i++) api.push("t" + i);
  const pending = api.flush();
  await tick();
  await pumpUntilSettled(api, pending, (i) => i === 0
    ? { ok: false, error: "incomplete", resend: true, got: 3, want: 4, nextBatchSize: 4 }
    : { ok: true, translations: Array(api.batches[i].length).fill("訳") });
  assert.deepEqual(Array.from(api.batches, (b) => Array.from(b, (g) => g.text).join()), ["t0,t1,t2,t3", "t0,t1", "t2,t3", "t4,t5,t6,t7"]);
  assert.equal(api.droppedTransient, 0);
});

test("1 本だけ遅いバッチ (MIN 以下) は再送待ちへ回すだけで、同じ flush の未送信と他の worker は止まらない", async () => {
  const api = loadFlush(loadBatch(), { concurrency: 3, realSchedule: true });
  api.setBatchSize(5);
  const nodes = Array.from({ length: 30 }, (_, i) => api.push("t" + i));
  const pending = api.flush();
  await pumpUntilSettled(api, pending, (i) => i === 0 ? timeoutRes(5) : { ok: true, translations: Array(5).fill("訳") });
  assert.equal(api.sends.length, 6, "未送信も送り続ける");
  assert.equal(api.waiting.size, 5, "再送待ちは遅かった 1 バッチだけ");
  assert.equal(nodes.slice(0, 5).every((n) => api.waiting.has(n)), true);
  assert.equal(nodes.slice(5).every((n) => api.translatedNodes.has(n) && !api.waiting.has(n)), true);
  assert.deepEqual({ ...api.stall },{ consecutiveTimeouts: 0, stallUntil: 0, stallProbe: false }, "成功で回数が戻る");
  assert.equal(api.droppedTransient, 0);
});

test("連続 2 回目のタイムアウトで停止し、未送信は queue に戻して待機回数を使わず、疑わしい送信が再び止まったら打ち切る", async () => {
  // 並列 3 / 5 バッチ (12 件ずつ + 末尾 12 件)。1 本目の応答で worker が次のバッチを疑わしい送信として切り出す。
  const api = loadFlush(loadBatch(), { concurrency: 3, realSchedule: true });
  api.setBatchSize(12);
  const nodes = Array.from({ length: 60 }, (_, i) => api.push("t" + i));
  const pending = api.flush();
  await tick();
  assert.equal(api.sends.length, 3);
  api.sends[0](timeoutRes(5));
  await tick();
  assert.equal(api.sends.length, 4, "1 本目の後に切り出した送信");
  assert.equal(api.batches[3].suspect, true);
  assert.equal(api.batches[3].length, 5, "半分に縮めたサイズ");
  api.sends[1](timeoutRes(5));
  await tick();
  assert.equal(api.stall.stallUntil, 30000);
  assert.equal(api.stall.stallProbe, true);
  assert.equal(api.waiting.size, 0, "未送信を再送待ちへ移さない");
  assert.equal(api.sends.length, 4, "停止後は新しい送信を始めない");
  assert.equal(nodes.slice(41).every((n) => api.queuedNodes.has(n) && !api.waiting.has(n)), true, "未送信は queuedNodes を保ったまま queue へ");
  assert.equal(api.queue.some((x) => x.transientRetry), false);
  api.sends[2](timeoutRes(5)); // 3 本目 (非 suspect) は queue へ戻る
  await tick();
  assert.equal(api.queue.length >= 12 + 12 + 12, true);
  assert.equal(api.waiting.size, 0);
  assert.equal(api.droppedTransient, 0);
  api.sends[3](timeoutRes(5)); // 疑わしい送信が再びタイムアウト → 打ち切り
  await pending;
  assert.equal(api.sends.length, 4, "C + 1 回で打ち切る");
  assert.equal(api.queue.length, 0);
  assert.equal(nodes.every((n) => api.translatedNodes.has(n) && !api.queuedNodes.has(n)), true);
  assert.equal(api.droppedTransient, 60);
  assert.equal(api.waiting.size, 0);
  assert.equal(api.stall.stallUntil, 0);
  assert.equal(flushTimersOf(api).length, 0);
  assert.deepEqual(doneExtras(api), ['{"partial":true}']);
});

test("B=1 のバッチは 3 回の送信で打ち切る (半分に割った 2 本が続けて止まる)", async () => {
  const api = loadFlush(loadBatch(), { concurrency: 24, realSchedule: true });
  api.setBatchSize(10);
  for (let i = 0; i < 10; i++) api.push("t" + i);
  await pumpUntilSettled(api, api.flush(), () => timeoutRes(5));
  assert.equal(api.queue.length, 10, "1 回目のタイムアウトは半分で送り直すため再キュー");
  const from = api.sends.length;
  await pumpUntilSettled(api, api.flush(), () => timeoutRes(5), from);
  assert.equal(api.sends.length, 3,"修正前の 3 回 (1 バッチ x 3) 以下");
  assert.equal(api.droppedTransient, 10, "二重に数えない");
  assert.equal(api.queue.length, 0);
  assert.deepEqual(doneExtras(api), ['{"partial":true}']);
});

test("停止中は停止明けまで送らず、停止明けは MIN 件だけの試し送信 1 本で、それがタイムアウトなら打ち切る", async () => {
  const api = loadFlush(loadBatch(), { concurrency: 3, realSchedule: true });
  api.setBatchSize(12);
  const nodes = Array.from({ length: 36 }, (_, i) => api.push("t" + i));
  let pending = api.flush();
  await tick();
  assert.equal(api.sends.length, 3);
  for (let i = 0; i < 3; i++) api.sends[i](timeoutRes(5));
  await pending;
  assert.equal(api.sends.length, 3, "追加の送信なし");
  assert.equal(api.queue.length, 36);
  assert.equal(api.waiting.size, 0);
  assert.equal(nodes.every((n) => api.queuedNodes.has(n)), true);
  assert.deepEqual(flushTimersOf(api).map((t) => t.ms), [30000], "停止明けの遅延で flush を予約");
  assert.deepEqual(doneExtras(api), [], "未訳が残るので done を出さない");
  api.setFlushTimer(null);
  api.clock.t = 10000;
  api.scheduleFlush(); // 停止中の取り込みも期限までの遅延
  assert.equal(flushTimersOf(api).at(-1).ms, 20000);
  await api.flush(); // 期限前の flush は送らず張り直す
  assert.equal(api.sends.length, 3);
  assert.equal(flushTimersOf(api).at(-1).ms, 20000);
  api.clock.t = 30000;
  pending = api.flush();
  await tick();
  assert.equal(api.sends.length, 4, "試し送信は 1 本");
  assert.equal(api.batches[3].length, 5, "MIN 件");
  assert.equal(api.batches[3].suspect, true);
  assert.equal(api.queue.length, 31, "残りは queue へ戻す");
  api.sends[3](timeoutRes(5));
  await pending;
  assert.equal(api.sends.length <= 3 + 1, true, "送信数は B + 1 以下");
  assert.equal(api.droppedTransient, 36);
  assert.equal(api.translatedNodes.size, 36);
  assert.equal(api.queue.length, 0);
  assert.deepEqual(doneExtras(api), ['{"partial":true}']);
  assert.equal(api.clock.t, 30000, "修正前の約 182 秒より短い");
});

test("試し送信が成功したら停止を解き、残りは通常の並列とサイズで続ける", async () => {
  const api = loadFlush(loadBatch(), { concurrency: 3, realSchedule: true });
  api.setBatchSize(12);
  for (let i = 0; i < 36; i++) api.push("t" + i);
  let pending = api.flush();
  await tick();
  for (let i = 0; i < 3; i++) api.sends[i](timeoutRes(5));
  await pending;
  api.clock.t = 30000;
  const from = api.sends.length;
  pending = api.flush();
  await pumpUntilSettled(api, pending, (i, batch) => ({ ok: true, translations: batch.map(() => "訳"), nextBatchSize: 25 }), from);
  assert.deepEqual({ ...api.stall },{ consecutiveTimeouts: 0, stallUntil: 0, stallProbe: false });
  assert.deepEqual(flushTimersOf(api).map((t) => t.ms).slice(-1), [200], "通常の遅延で再開");
  assert.equal(api.queue.length, 31);
  const next = api.sends.length;
  pending = api.flush();
  await pumpUntilSettled(api, pending, (i, batch) => ({ ok: true, translations: batch.map(() => "訳") }), next);
  assert.equal(api.translatedNodes.size, 36);
  assert.equal(api.batches[next].suspect, false);
});

test("停止中に別の送信が成功したら停止を解き、flush の最後は通常の遅延で再開する", async () => {
  const api = loadFlush(loadBatch(), { concurrency: 3, realSchedule: true });
  api.setBatchSize(12);
  for (let i = 0; i < 60; i++) api.push("t" + i);
  const pending = api.flush();
  await tick();
  api.sends[0](timeoutRes(5));
  await tick();
  api.sends[1](timeoutRes(5));
  await tick();
  assert.equal(api.stall.stallProbe, true);
  api.sends[2](timeoutRes(5));
  await tick();
  api.sends[3]({ ok: true, translations: Array(5).fill("訳") }); // 疑わしい送信が成功
  await pending;
  assert.deepEqual({ ...api.stall },{ consecutiveTimeouts: 0, stallUntil: 0, stallProbe: false });
  assert.deepEqual(flushTimersOf(api).map((t) => t.ms), [200]);
  assert.equal(api.droppedTransient, 0);
});

test("停止中に待機タイマーが発火して積んだノードは queue に残り、待機にも戻らず待機回数も増えない", async () => {
  const api = loadFlush(loadBatch(), { concurrency: 3, realSchedule: true });
  api.setBatchSize(12);
  const waiter = { nodeValue: "wait", isConnected: true };
  api.dropBatch([{ members: [{ node: waiter, text: "wait", context: "", _y: 0 }] }], true, true);
  for (let i = 0; i < 36; i++) api.push("t" + i);
  const pending = api.flush();
  await tick();
  api.clock.t = 30000;
  api.fireRetryWaiting(api.runId); // 送信中に待機が期限を迎える
  assert.equal(api.waiting.size, 0);
  const item = api.queue.find((x) => x.node === waiter);
  assert.equal(item.transientRetry, 1);
  for (let i = 0; i < 3; i++) api.sends[i](timeoutRes(5));
  await pending;
  assert.equal(api.queue.includes(item), true, "停止しても積んだ item は queue に残る");
  assert.equal(api.waiting.size, 0);
  assert.equal(item.transientRetry, 1, "待機回数はそれ以上増えない");
  assert.equal(api.queuedNodes.has(waiter), true);
});

test("停止中に文言が変わった未送信ノードは、停止明けに新しい文言で送られる", async () => {
  const api = loadFlush(loadBatch(), { concurrency: 3, realSchedule: true });
  api.setBatchSize(12);
  const nodes = Array.from({ length: 36 }, (_, i) => api.push("t" + i));
  let pending = api.flush();
  await tick();
  for (let i = 0; i < 3; i++) api.sends[i](timeoutRes(5));
  await pending;
  nodes[30].nodeValue = "changed"; // 停止中にページが書き換える
  api.clock.t = 30000;
  const from = api.sends.length;
  pending = api.flush();
  await pumpUntilSettled(api, pending, (i, batch) => ({ ok: true, translations: batch.map(() => "訳") }), from);
  assert.equal(api.queue.some((x) => x.node === nodes[30] && x.text === "changed"), true, "陳腐化した古い項目を捨てず、新しい文言で積み直す");
  assert.equal(api.queuedNodes.has(nodes[30]), true);
  const next = api.sends.length;
  pending = api.flush();
  await pumpUntilSettled(api, pending, (i, batch) => ({ ok: true, translations: batch.map(() => "訳") }), next);
  const sent = api.batches.slice(from).flat().map((g) => g.text);
  assert.equal(sent.includes("changed"), true);
  assert.equal(sent.includes("t30"), false, "古い文言は送らない");
  assert.equal(api.translatedNodes.has(nodes[30]), true);
  assert.equal(api.queue.length, 0);
});

test("打ち切りは、文言が変わったノードを新しい文言で 1 本だけ積み直し、応答解放が積んだ項目も恒久にしない", () => {
  const api = loadFlush(loadBatch());
  const mk = (text) => ({ nodeValue: text, isConnected: true });
  const entry = (node, text) => ({ node, text, context: "", _y: 0 });
  const unchanged = mk("a"), inQueue = mk("c"), rewrittenInQueue = mk("d"), gone = { nodeValue: "e", isConnected: false }, inFlight = mk("x");
  const group = { members: [entry(unchanged, "a"), entry(inFlight, "x")] };
  inFlight.nodeValue = "x2"; // 送信中に書き換わり、応答解放が新しい文言で積み直し済み
  api.queue.push(entry(inFlight, "x2"));
  api.queue.push(entry(inQueue, "c"), entry(rewrittenInQueue, "d"), entry(gone, "e"));
  rewrittenInQueue.nodeValue = "d2";
  for (const n of [unchanged, inFlight, inQueue, rewrittenInQueue, gone]) api.queuedNodes.add(n);
  api.giveUpPending([group]);
  assert.equal(api.droppedTransient, 2, "未変更の a と c だけ数える恒久未訳");
  assert.equal(api.translatedNodes.has(unchanged) && api.translatedNodes.has(inQueue), true);
  assert.equal(api.translatedNodes.has(inFlight) || api.translatedNodes.has(rewrittenInQueue) || api.translatedNodes.has(gone), false);
  assert.deepEqual(Array.from(api.queue, (x) => [x.text]).sort(), [["d2"], ["x2"]],"新しい文言で 1 本ずつ");
  assert.equal(api.queuedNodes.has(inFlight) && api.queuedNodes.has(rewrittenInQueue), true);
  assert.equal(api.queuedNodes.has(unchanged) || api.queuedNodes.has(inQueue) || api.queuedNodes.has(gone), false);
});

test("flush 冒頭の陳腐化フィルターは、切断も訳済みでもないのに文言が変わったノードを捨てずに積み直す", async () => {
  const api = loadFlush(loadBatch(), { realSchedule: true });
  const node = api.push("old");
  node.nodeValue = "new"; // 200ms デバウンス中の書き換え
  const pending = api.flush();
  await tick();
  assert.equal(api.sends.length, 0, "古い項目は送らない");
  await pending;
  assert.equal(api.queue.length, 1);
  assert.equal(api.queue[0].text, "new");
  assert.equal(api.queuedNodes.has(node), true);
  assert.equal(flushTimersOf(api).length, 1, "次の flush を予約");
  const done = api.flush();
  await tick();
  assert.equal(api.batches[0][0].text, "new");
  api.sends[0]({ ok: true, translations: ["訳"] });
  await done;
});

test("再送待ちから戻したノードを含むバッチは、タイムアウトしても半分にせず再送待ちへ回し、それだけでは停止とみなさない", async () => {
  const api = loadFlush(loadBatch());
  for (let i = 0; i < 40; i++) api.push("t" + i);
  api.queue[0].transientRetry = 1; // 待機から戻した 1 件を含む
  let settled = false;
  const pending = api.flush().then(() => { settled = true; });
  await tick();
  api.sends[0]({ ok: false, error: "network", timeout: true, nextBatchSize: 12 });
  await tick();
  assert.equal(api.waiting.size, 25, "戻したノードを含む先頭の 25 件はそのまま再送待ち (半分にしない)");
  assert.equal(api.sends.length, 2, "停止とみなさないので残りの送信は続く");
  let answered = 1;
  while (!settled) {
    while (answered < api.sends.length) api.sends[answered++]({ ok: true, translations: Array(12).fill("訳") });
    await tick();
  }
  await pending;
  assert.equal(Array.from(api.waiting.values()).every((it) => it.timeoutRetry === undefined), true, "半分での再送を経ていない");
  assert.equal(api.waiting.size, 25);
});

test("再送待ちは期限の早いノードが入ったらタイマーを張り直し、切断済みノードは待機に入れない", () => {
  const api = loadFlush(loadBatch());
  const group = (text, extra, connected = true) => ({ members: [{ node: { nodeValue: text, isConnected: connected }, text, ...extra }] });
  api.dropBatch([group("late", { transientRetry: 1 })], true, true); // 90 秒後
  assert.equal(api.timers[0].ms, 90000);
  api.dropBatch([group("early", {})], true, true); // 30 秒後
  assert.equal(api.timers.length, 2);
  assert.equal(api.timers[0].cleared, true, "遅いタイマーは破棄して");
  assert.equal(api.timers[1].ms, 30000, "早い期限へ張り直す");
  api.dropBatch([group("gone", {}, false)], true, true);
  assert.equal(api.waiting.size, 2, "切断済みノードは待機に入れない");
  assert.equal(api.timers.length, 2);
});

test("一時エラーは再送待ちに入り、予算を数え直さず再投入され、成功で done{partialResolved} を通知する", async () => {
  const api = loadFlush(loadBatch(), { maxTexts: 1 });
  const node = api.push("hello");
  let pending = api.flush();
  await tick();
  api.sends[0](http(429));
  await pending;
  assert.equal(api.waiting.has(node), true);
  assert.equal(api.translatedNodes.has(node), false);
  assert.equal(api.droppedTransient, 0);
  assert.equal(api.timers[0].ms, 30000);
  assert.deepEqual(doneExtras(api), ['{"partial":true}']);
  api.clock.t = 30000;
  api.timers[0].fn();
  assert.equal(api.waiting.size, 0);
  assert.equal(api.queue.length, 1);
  assert.equal(api.queuedNodes.has(node), true);
  assert.equal(api.calls.schedule, 1);
  pending = api.flush();
  await tick();
  api.sends[1]({ ok: true, translations: ["こんにちは"] });
  await pending;
  assert.equal(node.nodeValue, "こんにちは");
  assert.equal(api.pageTextCount, 1, "再投入は予算を数え直さない");
  assert.deepEqual(doneExtras(api), ['{"partial":true}', '{"partialResolved":true}']);
  assert.deepEqual([...api.progress].filter((s) => s === "progress").length, 1, "done の後に progress を送らない");
});

test("再送待ちは 30 秒・90 秒の最大 2 回で、上限を超えたら恒久未訳に数える", async () => {
  const api = loadFlush(loadBatch());
  const node = api.push("hello");
  for (let round = 0; round < 3; round++) {
    const pending = api.flush();
    await tick();
    api.sends[round](http(503));
    await pending;
    if (round < 2) {
      assert.equal(api.timers[round].ms, [30000, 90000][round]);
      api.clock.t += api.timers[round].ms;
      api.timers[round].fn();
    }
  }
  assert.equal(api.waiting.size, 0);
  assert.equal(api.translatedNodes.has(node), true);
  assert.equal(api.droppedTransient, 1);
  assert.equal(api.timers.length, 2, "3 回目の失敗では新しいタイマーを張らない");
  assert.deepEqual(doneExtras(api), ['{"partial":true}'], "待機から恒久未訳へは partial のまま (遷移なし)");
});

test("再送待ちに入らない失敗は恒久未訳 (数える/数えない) のまま扱う", async () => {
  const cases = [
    ["NMT の通信エラー", { ok: false, error: "network" }, { nmt: true }, 1],
    ["stale_session", { ok: false, error: "stale_session" }, {}, 1],
    ["ambiguous network", { ok: false, error: "network", ambiguous: true }, {}, 1],
    ["empty", { ok: false, error: "empty" }, {}, 1],
    ["null 応答", null, {}, 1],
    ["parse", { ok: false, error: "parse" }, {}, 1],
    ["build", { ok: false, error: "build" }, {}, 1],
    ["exception", { ok: false, error: "exception" }, {}, 1],
    ["ok だが配列なし", { ok: true }, {}, 1],
    ["aborted", { ok: false, error: "aborted" }, {}, 0],
    ["context", { ok: false, error: "context" }, {}, 0],
  ];
  for (const [name, res, flags, counted] of cases) {
    const api = loadFlush(loadBatch());
    if (flags.nmt) api.setNmt(true);
    const node = api.push("text");
    const pending = api.flush();
    await tick();
    api.sends[0](res);
    await pending;
    assert.equal(api.waiting.size, 0, name);
    assert.equal(api.timers.length, 0, name);
    assert.equal(api.translatedNodes.has(node), true, name);
    assert.equal(api.droppedTransient, counted, name);
    assert.deepEqual(doneExtras(api), [counted ? '{"partial":true}' : "null"], name);
  }
});

test("fatal は再送待ちとタイマーを捨て、error だけを通知する", async () => {
  const api = loadFlush(loadBatch());
  api.setBatchSize(1);
  api.push("a"); api.push("b");
  const pending = api.flush();
  await tick();
  api.sends[0](http(503));
  await tick();
  assert.equal(api.waiting.size, 1);
  api.sends[1](http(401));
  await pending;
  assert.equal(api.waiting.size, 0);
  assert.equal(api.timers[0].cleared, true);
  assert.deepEqual([...api.progress].filter((s) => s !== "progress"), ["error"]);
  api.maybeAnnounceDone(api.runId);
  assert.equal(doneExtras(api).length, 0, "fatal の後は done を出さない");
});

test("run 切替後に発火した再送タイマーは何もせず、旧 run の待機を新 run へ持ち込まない", async () => {
  const api = loadFlush(loadBatch());
  const node = api.push("hello");
  const pending = api.flush();
  await tick();
  api.sends[0](http(429));
  await pending;
  api.newRun();
  assert.equal(api.timers[0].cleared, true);
  api.clock.t = 30000;
  api.waiting.set(node, { node, text: node.nodeValue, retryDue: 0 }); // 新 run 側の期限切れの待機
  api.timers[0].fn(); // すでに発火待ちだった旧 run のタイマーが遅れて走っても、新 run の待機に触れない
  assert.equal(api.waiting.size, 1);
  assert.equal(api.queue.length, 0);
  assert.equal(api.queuedNodes.has(node), false);
  assert.equal(api.calls.schedule, 0);
  assert.deepEqual(doneExtras(api), ['{"partial":true}'], "新 run へ旧 run の partial/resolved を出さない");
});

test("stopObservers は再送待ちとそのタイマーも破棄する", () => {
  const api = vm.runInNewContext(`(() => {
    let io = null, mo = null, ro = null, zeroSizedBlocks = new Set(), flushTimer = null, attrTimer = null, countTimer = null;
    let lastAttrFullScan = 0, pendingAttrRoots = new Set(), reingestTimers = [], observedShadowRoots = new WeakSet();
    const queue = [], pendingBatches = new Map(), window = { removeEventListener() {}, clearTimeout() {} };
    const onPopState = () => {};
    let cleared = 0, consecutiveTimeouts = 3, stallUntil = 99999, stallProbe = true, answerSeq = 0;
    const clearRetryWaiting = () => { cleared++; };
    ${functionSource(TRANSLATOR_SOURCE, "stopObservers")}
    return { stopObservers, get cleared() { return cleared; }, get stall() { return { consecutiveTimeouts, stallUntil, stallProbe }; } };
  })()`);
  api.stopObservers();
  assert.equal(api.cleared, 1);
  assert.deepEqual({ ...api.stall }, { consecutiveTimeouts: 0, stallUntil: 0, stallProbe: false }, "古い停止状態を持ち越さない");
});

test("startTranslate は新しい run の開始時に連続タイムアウトと停止の状態を初期化する", async () => {
  const api = vm.runInNewContext(`(() => {
    let requestedSettings = null, settings = null, sessionId = null, manualRun = false;
    let translating = false, runId = 0, announced = true, fatal = "old", droppedTransient = 3;
    let flushing = true, firstFlush = false, currentBatchSize = 9, warmupLeft = 0;
    let queuedNodes = null, pageTextCount = 7, pageCharCount = 70, announcedPartial = true, budgetCharged = null;
    let consecutiveTimeouts = 3, stallUntil = 99999, stallProbe = true, answerSeq = 4;
    const clearRetryWaiting = () => {};
    let observedBlocks = null, flushedBlocks = null, observedShadowRoots = null, zeroSizedBlocks = null;
    let io = null, mo = null, ro = null;
    const reingestTimers = [], queue = [], pendingBatches = new Map();
    const RT_BUILD = "test", WARMUP_BATCHES = 2, MIXED_LANG_THRESHOLD = 50;
    const location = { href: "https://example.test/" };
    const window = { setTimeout: () => 0 };
    window.top = window; window.self = window;
    const document = { body: {} };
    const dbg = () => {}, revertTranslations = () => {}, frameHasEnoughText = () => true;
    const stopObservers = () => {}, startObservers = () => {}, ingest = () => {}, scheduleReingest = () => {};
    const maybeAnnounceDone = () => {}, notifyProgress = () => {};
    const detectPageLang = async () => ({ lang: "en", langs: [{ code: "en", pct: 100 }] });
    const isNmtProvider = () => false;
    ${functionSource(TRANSLATOR_SOURCE, "startTranslate")}
    return { startTranslate, get state() { return { consecutiveTimeouts, stallUntil, stallProbe, answerSeq, translating }; } };
  })()`, { Lang: require("./_load-actions.js").Lang || globalThis.Lang, Map, WeakSet, Set, Object, JSON });
  await api.startTranslate({ sourceLang: "auto", targetLang: "ja" }, 1, false);
  assert.equal(api.state.translating, true);
  const { answerSeq, ...rest } = api.state;
  assert.deepEqual(rest, { consecutiveTimeouts: 0, stallUntil: 0, stallProbe: false, translating: true });
  assert.equal(answerSeq > 4, true, "世代も進める");
});

test("送信後に別のバッチで応答があれば、そのバッチのタイムアウトは打ち切らず連続 1 回目として再送に回す", async () => {
  const api = loadFlush(loadBatch(), { concurrency: 2, realSchedule: true });
  api.setBatchSize(12);
  // 1 回タイムアウトさせて以後の送信を疑わしくする。
  for (let i = 0; i < 12; i++) api.push("t" + i);
  let pending = api.flush();
  await tick();
  api.sends[0](timeoutRes(6));
  await pending;
  assert.equal(api.stall.consecutiveTimeouts, 1);
  // A と B を同時送信 (どちらも疑わしい)。B が応答してから A がタイムアウトする。
  api.setBatchSize(6);
  const from = api.sends.length;
  pending = api.flush();
  await tick();
  assert.equal(api.sends.length - from, 2);
  assert.equal(api.batches[from].suspect && api.batches[from + 1].suspect, true);
  api.sends[from + 1]({ ok: true, translations: api.batches[from + 1].map(() => "訳") });
  await tick();
  assert.equal(api.stall.consecutiveTimeouts, 0);
  api.sends[from](timeoutRes(5));
  await pending;
  assert.equal(api.droppedTransient, 0, "打ち切らない");
  assert.equal(api.queue.length + api.waiting.size > 0, true, "再送 (または再送待ち) に回る");
  assert.equal(api.stall.consecutiveTimeouts, 1);
});

test("疑わしいバッチの 1 回目が 503 で、送り直しがタイムアウトしても打ち切らず連続 1 回目として扱う", async () => {
  const api = loadFlush(loadBatch(), { realRetry: true });
  api.setBatchSize(12);
  for (let i = 0; i < 12; i++) api.push("t" + i);
  let pending = api.flush();
  await tick();
  api.sends[0](timeoutRes(6));
  await pending;
  assert.equal(api.stall.consecutiveTimeouts, 1);
  const from = api.sends.length;
  pending = api.flush();
  await tick();
  assert.equal(api.batches[from].suspect, true);
  api.sends[from](http(503)); // 応答あり (HTTP) → 内部で送り直す
  await tick();
  assert.equal(api.sends.length, from + 2, "同じバッチを送り直す");
  assert.equal(api.stall.consecutiveTimeouts, 0, "途中の HTTP 応答で計数を戻す");
  api.sends[from + 1](timeoutRes(5));
  await tick();
  assert.equal(api.droppedTransient, 0, "打ち切らない");
  assert.equal(api.stall.consecutiveTimeouts, 1);
  assert.equal(api.sends.length, from + 3, "同じ flush の次のバッチへ進む (打ち切りなら送らない)");
  await pumpUntilSettled(api, pending, (i, batch) => ({ ok: true, translations: batch.map(() => "訳") }), from + 2);
});

test("試し送信が network で終わったら、次の送信は通常サイズに戻り、疑わしいままで連続回数は戻らない", async () => {
  const api = loadFlush(loadBatch(), { concurrency: 3, realSchedule: true });
  api.setBatchSize(12);
  for (let i = 0; i < 36; i++) api.push("t" + i);
  let pending = api.flush();
  await tick();
  for (let i = 0; i < 3; i++) api.sends[i](timeoutRes(25));
  await pending;
  assert.equal(api.stall.stallProbe, true);
  api.clock.t = 30000;
  const probeAt = api.sends.length;
  pending = api.flush();
  await tick();
  assert.equal(api.batches[probeAt].length, 5, "試し送信は MIN 件");
  api.sends[probeAt]({ ok: false, error: "network", nextBatchSize: 25 });
  await pending;
  assert.equal(api.stall.stallProbe, false);
  assert.equal(api.stall.consecutiveTimeouts >= 2, true, "応答ではないので回数は戻さない");
  api.clock.t = 60000;
  const next = api.sends.length;
  pending = api.flush();
  await tick();
  assert.equal(api.batches[next].length > 5, true, "通常サイズ");
  assert.equal(api.batches[next].suspect, true);
  for (let i = next; i < api.sends.length; i++) api.sends[i]({ ok: true, translations: api.batches[i].map(() => "訳") });
  await pumpUntilSettled(api, pending, (i, batch) => ({ ok: true, translations: batch.map(() => "訳") }), api.sends.length);
});

test("accept は再送待ちのノードを対象から外す", () => {
  const api = vm.runInNewContext(`(() => {
    const translatedNodes = new Set(), budgetSkippedNodes = new WeakSet(), retryWaiting = new Map();
    let markerCalls = 0;
    const SKIP_PARENT_TAGS = new Set(), shouldTranslateText = () => true;
    const skippedByMarker = () => { markerCalls++; return false; };
    ${functionSource(TRANSLATOR_SOURCE, "accept")}
    return { accept, retryWaiting, get markerCalls() { return markerCalls; } };
  })()`);
  const node = { nodeValue: "text", parentNode: { nodeType: 1, nodeName: "P", isContentEditable: false } };
  assert.equal(api.accept(node), true);
  assert.equal(api.markerCalls, 1);
  assert.equal(api.accept(node, true), true);
  assert.equal(api.markerCalls, 1, "走査側が確認済みなら除外マーカーを判定し直さない");
  api.retryWaiting.set(node, {});
  assert.equal(api.accept(node), false);
});

// ---- 走査の起点と属性駆動の再走査 ----

// 除外マーカーは marked フラグで表す偽 DOM。closest は親を、getRootNode は所属する shadow root を辿る。
const fakeElement = (kids = [], { marked = false, shadow = null, editable = false } = {}) => {
  const el = {
    nodeType: 1, nodeName: "DIV", isContentEditable: editable, parentNode: null, isConnected: true, marked,
    childNodes: kids, shadowRoot: shadow,
    matches() { return this.marked; },
    closest() {
      for (let cur = this; cur && cur.nodeType === 1; cur = cur.parentNode) if (cur.marked) return cur;
      return null;
    },
    getRootNode() {
      let cur = this;
      while (cur.parentNode) cur = cur.parentNode;
      return cur;
    },
  };
  for (const kid of kids) kid.parentNode = el;
  if (shadow) shadow.host = el;
  return el;
};
const fakeText = (value) => ({ nodeType: 3, nodeValue: value, parentNode: null, isConnected: true });
const fakeShadow = (kids) => {
  const root = { nodeType: 11, childNodes: kids, parentNode: null, getRootNode() { return this; } };
  for (const kid of kids) kid.parentNode = root;
  return root;
};

const loadCollect = () => vm.runInNewContext(`(() => {
    const translatedNodes = new Set(), budgetSkippedNodes = new WeakSet(), retryWaiting = new Map();
    const SKIP_PARENT_TAGS = new Set(), shouldTranslateText = () => true, SKIP_CLOSEST = "marker";
    const COLLECT_MAX_TEXTS = 100, COLLECT_MAX_VISITS = 100, PAUSE_EVERY = 2, MO_OPTS = {};
    let droppedTransient = 0, markerCalls = 0;
    const observed = [], mo = { observe: (root) => observed.push(root) }, observedShadowRoots = new WeakSet();
    ${functionSource(TRANSLATOR_SOURCE, "skippedByMarker")}
    ${functionSource(TRANSLATOR_SOURCE, "accept")}
    ${functionSource(TRANSLATOR_SOURCE, "collectNodes")}
    const original = skippedByMarker;
    skippedByMarker = (el) => { markerCalls++; return original(el); };
    return {
      collect: (root) => [...collectNodes(root)].map((n) => n.nodeValue),
      walk: (root) => collectNodes(root, true),
      observed, get markerCalls() { return markerCalls; },
    };
  })()`);

test("分割する collectNodes は区切り用の null を返し、譲った後に付いた除外マーカーも候補ごとに確かめる", () => {
  const api = loadCollect();
  const box = fakeElement([fakeElement([fakeText("a")]), fakeElement([fakeText("b")])]);
  const root = fakeElement([box]);
  const walk = api.walk(root);
  const got = [];
  for (const node of walk) {
    got.push(node && node.nodeValue);
    if (node) box.marked = true; // 1 件返した後、展開済みの祖先へマーカーが付く
  }
  assert.equal(got.includes(null), true, "受理ノードと無関係に区切りを返す");
  assert.deepEqual(got.filter(Boolean), ["a"]);
});

// 定期再走査の分割。yield は手動で解決し、時刻は 1 件ごとに区切り予算を超えるように進める。
const loadRescan = () => vm.runInNewContext(`(() => {
  let translating = true, runId = 1, rescanSeq = 0, io = {}, alive = true, t = 0;
  const RESCAN_SLICE_MS = 8, ingested = [], commits = [], syncScans = [], resolvers = [];
  const document = { body: {}, visibilityState: "visible" };
  const performance = { now: () => (t += 10) };
  const contextAlive = () => alive, ingest = (root, full) => syncScans.push(full);
  let nodes = [];
  function* collectNodes() { yield* nodes; }
  const createIngestPass = () => ({ items: [] });
  const ingestNode = (pass, node) => { pass.items.push(node.name); ingested.push(node.name); };
  const commitIngestPass = (pass) => commits.push([...pass.items]);
  const yieldToMain = () => new Promise((resolve) => resolvers.push(resolve));
  ${functionSource(TRANSLATOR_SOURCE, "rescan")}
  return {
    rescan, ingested, commits, syncScans, document,
    setNodes: (list) => { nodes = list; },
    resume: async () => { resolvers.shift()(); await null; await null; },
    get waiting() { return resolvers.length; },
    stop: (kind) => {
      if (kind === "translating") translating = false;
      if (kind === "run") runId += 1;
      if (kind === "io") io = null;
      if (kind === "context") alive = false;
    },
  };
})()`);

const named = (name, isConnected = true) => ({ name, isConnected });

test("定期再走査は区切りごとに確定して譲り、外れたノードを飛ばす", async () => {
  const api = loadRescan();
  const removed = named("b");
  api.setNodes([named("a"), removed, null, named("c")]);
  const done = api.rescan();
  assert.deepEqual(Array.from(api.commits, (c) => [...c]), [["a"]], "譲る前に区切りを確定する");
  removed.isConnected = false;
  while (api.waiting) await api.resume();
  await done;
  assert.deepEqual([...api.ingested], ["a", "c"]);
  assert.deepEqual(Array.from(api.commits, (c) => [...c]).flat(), ["a", "c"]);
});

test("定期再走査は譲っている間に停止・run 切替・新しい再走査があれば打ち切る", async () => {
  for (const kind of ["translating", "run", "io", "context", "newer"]) {
    const api = loadRescan();
    api.setNodes([named("a"), named("b")]);
    const done = api.rescan();
    let newer = null;
    if (kind === "newer") { api.setNodes([]); newer = api.rescan(); } else api.stop(kind);
    await api.resume();
    await done;
    await newer;
    assert.deepEqual([...api.ingested], ["a"], kind);
    assert.equal(api.waiting, 0, kind);
  }
});

test("非表示タブの定期再走査は分割せず同期で取り込む", async () => {
  const api = loadRescan();
  api.document.visibilityState = "hidden";
  api.setNodes([named("a")]);
  await api.rescan();
  assert.deepEqual([...api.syncScans], [true]);
  assert.deepEqual([...api.ingested], []);
});

test("collectNodes は除外マーカーの確認を走査の起点で1回だけ行う", () => {
  const api = loadCollect();
  const inner = fakeShadow([fakeElement([fakeText("shadow")])]);
  const root = fakeElement([fakeElement([fakeText("a")]), fakeElement([fakeText("b")], { shadow: inner })]);
  assert.deepEqual([...api.collect(root)], ["shadow", "b", "a"].reverse());
  assert.equal(api.markerCalls, 1);
});

test("collectNodes は起点より上が除外なら何も返さず、shadow root の監視は登録する", () => {
  const api = loadCollect();
  const shadow = fakeShadow([fakeElement([fakeText("shadow")])]);
  const root = fakeElement([fakeElement([fakeText("a")], { shadow })]);
  fakeElement([root], { marked: true });
  assert.deepEqual([...api.collect(root)], []);
  assert.deepEqual([...api.observed], [shadow]);
  assert.deepEqual([...api.collect(shadow)], [], "shadow root 起点は host 側のマーカーを辿る");
});

test("collectNodes は除外マーカーの付いた shadow host を枝刈りし、編集中の文は拾わない", () => {
  const api = loadCollect();
  const shadow = fakeShadow([fakeElement([fakeText("shadow")])]);
  const root = fakeElement([
    fakeElement([], { shadow, marked: true }),
    fakeElement([fakeText("edit")], { editable: true }),
    fakeElement([fakeText("ok")]),
  ]);
  assert.deepEqual([...api.collect(root)], ["ok"]);
  assert.deepEqual([...api.observed], []);
});

test("collectNodes は起点が text のとき祖先の除外マーカーを確かめる", () => {
  const api = loadCollect();
  const plain = fakeText("plain");
  fakeElement([plain]);
  const excluded = fakeText("excluded");
  fakeElement([fakeElement([excluded])], { marked: true });
  assert.deepEqual([...api.collect(plain)], ["plain"]);
  assert.deepEqual([...api.collect(excluded)], []);
});

const loadAttr = () => vm.runInNewContext(`(() => {
    let translating = true, attrTimer = null, lastAttrFullScan = 0, pendingAttrRoots = new Set();
    const zeroSizedBlocks = new Set(), clock = { t: 5000 }, timers = [], ingested = [], promoted = [];
    let scheduled = 0, shadowScans = 0;
    const Date = { now: () => clock.t };
    const window = { setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; } };
    const body = { nodeType: 1, parentNode: null, isConnected: true };
    const document = { body, documentElement: { nodeType: 1, parentNode: null, isConnected: true } };
    body.parentNode = document.documentElement;
    const contextAlive = () => true, ingest = (el) => ingested.push(el), scheduleFlush = () => { scheduled++; };
    const promoteSizedBlock = (block) => { promoted.push(block); return true; };
    const ingestUnwatchedShadowHosts = () => { shadowScans++; };
    ${functionSource(TRANSLATOR_SOURCE, "scheduleAttrReingest")}
    ${functionSource(TRANSLATOR_SOURCE, "outermostConnected")}
    ${functionSource(TRANSLATOR_SOURCE, "runAttrReingest")}
    return {
      body, clock, timers, ingested, promoted, zeroSizedBlocks,
      add: scheduleAttrReingest,
      fire: () => timers.shift().fn(),
      stop: () => { translating = false; },
      get scheduled() { return scheduled; }, get shadowScans() { return shadowScans; },
    };
  })()`);

const attrChild = (api, parentNode = api.body, isConnected = true) => ({ nodeType: 1, parentNode, isConnected });

test("属性の再走査は接続中の最も外側の要素だけを取り込む (shadow は host まで辿る)", () => {
  const api = loadAttr();
  const outer = attrChild(api);
  const inner = attrChild(api, attrChild(api, outer));
  const host = attrChild(api);
  const inShadow = attrChild(api, { nodeType: 11, parentNode: null, host });
  for (const el of [inner, outer, inShadow, host, attrChild(api, api.body, false)]) api.add(el);
  assert.equal(api.timers.length, 1);
  api.fire();
  assert.deepEqual([...api.ingested], [outer, host]);
  assert.equal(api.shadowScans, 0, "少数の変化では全体を確かめない");
});

test("大量の属性変化は body を走査せず各要素を取り込み、0×0 block と後付け shadow host を確かめる", () => {
  const api = loadAttr();
  const block = {};
  api.zeroSizedBlocks.add(block);
  const parent = attrChild(api);
  const els = [parent, ...Array.from({ length: 30 }, () => attrChild(api, parent))];
  for (const el of els) api.add(el);
  api.fire();
  assert.deepEqual([...api.ingested], [parent], "判定は絞り込み前の件数なので子孫を除いても重い経路");
  assert.deepEqual([...api.promoted], [block]);
  assert.equal(api.scheduled, 1);
  assert.equal(api.shadowScans, 1);
});

test("毎秒1回の上限で待つ間は対象を捨てず、予約側でまとめて取り込む", () => {
  const api = loadAttr();
  const first = Array.from({ length: 31 }, () => attrChild(api));
  for (const el of first) api.add(el);
  api.fire();
  api.clock.t += 400;
  const second = Array.from({ length: 31 }, () => attrChild(api));
  for (const el of second) api.add(el);
  api.fire();
  assert.equal(api.ingested.length, 31);
  assert.equal(api.timers[0].ms, 600);
  const late = attrChild(api);
  api.add(late);
  assert.equal(api.timers.length, 1, "予約中は重ねて張らない");
  api.clock.t += 600;
  api.fire();
  assert.deepEqual([...api.ingested.slice(31)], [...second, late]);
  assert.equal(api.shadowScans, 2);
});

test("body の属性変化は件数が少なくても body 走査を毎秒1回にする", () => {
  const api = loadAttr();
  api.add(api.body);
  api.fire();
  api.add(api.body);
  api.add(attrChild(api));
  api.fire();
  assert.deepEqual([...api.ingested], [api.body]);
  api.clock.t += 1000;
  api.fire();
  assert.deepEqual([...api.ingested], [api.body, api.body], "子は body 走査に含まれる");
  api.add(attrChild(api));
  api.stop();
  api.fire();
  assert.equal(api.ingested.length, 2, "停止後は取り込まない");
});

// ---- flush の例外耐性 ----
test("flush は前処理の例外でも flushing を下ろし、未訳を数えて以後の flush を止めない", async () => {
  const api = loadFlush(loadBatch());
  api.push("a");
  api.setThrow(true, false);
  await api.flush();
  assert.equal(api.flushing, false);
  assert.equal(api.droppedTransient, 1, "件数不明の例外でも partial にする");
  api.setThrow(false, false);
  api.push("b");
  const pending = api.flush();
  await tick();
  assert.equal(api.sends.length, 1, "次の flush が動く");
  api.sends[0]({ ok: true, translations: ["B"] });
  await pending;
});

test("content 側の例外が起きたバッチは数える恒久未訳にし、flushing を戻す", async () => {
  const api = loadFlush(loadBatch());
  const node = api.push("a");
  api.setThrow(false, true);
  const pending = api.flush();
  await tick();
  api.sends[0]({ ok: true, translations: ["A"] });
  await pending;
  assert.equal(api.flushing, false);
  assert.equal(api.translatedNodes.has(node), true);
  assert.equal(api.queuedNodes.has(node), false, "後で文言が変わっても取り込めるよう queuedNodes を外す");
  assert.equal(api.droppedTransient, 1);
  assert.deepEqual(doneExtras(api), ['{"partial":true}']);
});

test("ページ全体を包むcustom element内で一度だけ作り直された原文ノードは、クールダウン後に訳文へ戻す", () => {
  const api = vm.runInNewContext(`(() => {
    const clock = { t: 1000 }, timers = [];
    const Date = { now: () => clock.t };
    const window = { setTimeout: (fn) => { timers.push(fn); return timers.length; }, clearTimeout: () => {} };
    const translatedNodes = new Set(), originalMap = new WeakMap(), writtenValue = new WeakMap();
    let recentScopeWrites = new WeakMap(), scopeConflictRetries = new WeakMap(), pendingScopeRetries = [], scopeRetryTimer = null;
    const translationMemo = new Map();
    const ORIGINAL_REAPPLY_COOLDOWN_MS = 1000, SCOPE_WRITE_MAX_TEXTS = 128;
    const SCOPE_CONFLICT_MAX_RETRIES = 3, SCOPE_RETRY_PENDING_MAX = 2000;
    let translating = true, runId = 1;
    const contextAlive = () => true, ingest = () => {};
    const memoKey = (text, context) => text + "\\u0000" + context;
    ${functionSource(TRANSLATOR_SOURCE, "rewriteScope")}
    ${functionSource(TRANSLATOR_SOURCE, "noteScopeWrite")}
    ${functionSource(TRANSLATOR_SOURCE, "scopeWriteIsRecent")}
    ${functionSource(TRANSLATOR_SOURCE, "scopeTextIsRecent")}
    ${functionSource(TRANSLATOR_SOURCE, "scopeRetryState")}
    ${functionSource(TRANSLATOR_SOURCE, "scheduleScopeRetry")}
    ${functionSource(TRANSLATOR_SOURCE, "armScopeRetryTimer")}
    ${functionSource(TRANSLATOR_SOURCE, "flushScopeRetries")}
    ${functionSource(TRANSLATOR_SOURCE, "applyOne")}
    const noteReplaced = () => {}; // 件数通知はこの再現の対象外
    // ingest のメモ一致経路と同じ判定 (競合中はページ側を優先し、再適用を予約する)。
    function ingestMemoHit(node) {
      const memo = translationMemo.get(memoKey(node.nodeValue, ""));
      if (scopeWriteIsRecent(node, node.nodeValue)) {
        translatedNodes.add(node);
        scheduleScopeRetry(node, node.nodeValue, "");
      } else applyOne({ node, text: node.nodeValue, context: "" }, memo);
    }
    function runTimers() { while (timers.length) timers.shift()(); }
    return { clock, translationMemo, applyOne, ingestMemoHit, runTimers, pending: () => pendingScopeRetries.length };
  })()`);
  const scope = { localName: "react-app", parentElement: null };
  const textNode = (value) => ({ nodeValue: value, parentElement: scope, isConnected: true });
  api.translationMemo.set("Hello\u0000", "こんにちは");

  const first = textNode("Hello");
  api.applyOne({ node: first, text: "Hello", context: "" }, "こんにちは");
  assert.equal(first.nodeValue, "こんにちは");

  // React が本文 subtree を一度だけ作り直し、同じ原文の新しい Text ノードが来る。
  const rerendered = textNode("Hello");
  api.clock.t += 100;
  api.ingestMemoHit(rerendered);
  assert.equal(rerendered.nodeValue, "Hello", "競合直後はページ側を優先して即時には書き換えない");
  api.clock.t += 1100;
  api.runTimers();
  assert.equal(rerendered.nodeValue, "こんにちは", "クールダウン後は作り直された原文ノードも訳文へ戻す");

  // 時間をおいた別の再描画で、同じ原文のノードが一度に複数作り直されても全て訳文へ戻す。
  api.clock.t += 5000;
  const firstWrite = textNode("Hello");
  api.applyOne({ node: firstWrite, text: "Hello", context: "" }, "こんにちは");
  const siblings = [textNode("Hello"), textNode("Hello"), textNode("Hello"), textNode("Hello")];
  api.clock.t += 50;
  for (const node of siblings) api.ingestMemoHit(node);
  api.clock.t += 1100;
  api.runTimers();
  assert.deepEqual(siblings.map((node) => node.nodeValue), ["こんにちは", "こんにちは", "こんにちは", "こんにちは"],
    "同じ再描画ラウンドの同一原文ノードは予算を1回分だけ使い、全て再適用する");

  // 訳文を書くたびに原文ノードを作り直し続けるコンポーネントは、再適用を上限回数で打ち切る。
  let current = rerendered;
  let writes = 0;
  for (let i = 0; i < 10; i++) {
    if (current.nodeValue !== "こんにちは") break; // ページは訳文を書かれたときだけ原文ノードを作り直す
    const recreated = textNode("Hello");
    api.clock.t += 10;
    api.ingestMemoHit(recreated);
    api.clock.t += 1100;
    api.runTimers();
    if (recreated.nodeValue === "こんにちは") writes++;
    current = recreated;
  }
  assert.ok(writes <= 3, `相互書き換えの再適用は上限内に収める (writes=${writes})`);
  assert.equal(current.nodeValue, "Hello", "上限到達後はページ側の原文で確定する");
  assert.equal(api.pending(), 0);
});

test("画像の旧エラー・空結果タイマーは、再翻訳の一部成功表示を上書きしない", async () => {
  for (const response of [{ ok: true, blocks: [] }, { ok: false, error: "parse" }, { ok: false, error: "output_truncated" }]) {
    const timers = [], state = { response, translated: false };
    const wrap = { querySelector: () => state.translated ? {} : null };
    const img = { src: "https://example.com/text.png", isConnected: true, closest: () => wrap };
    const btn = { textContent: "訳", title: "", classList: { toggle: () => {} } };
    const api = loadImageFunctions(["translateImg", "setBtnMode", "isTranslated", "isStaleImg", "imgErrorText"], {
      img, btn, chrome: { runtime: { sendMessage: (_msg, cb) => cb(state.response) } },
      window: { setTimeout: fn => timers.push(fn) }, tr: (key, fallback) => key === "imgPartial" ? "partial" : key === "imgMarkRevert" ? "原" : key === "imgMarkTranslate" ? "訳" : fallback,
      contextAlive: () => true, dbg: () => {}, rtDebug: false, filterBlocks: blocks => blocks,
      renderTranslated: async () => { state.translated = true; },
      loadRenderer: async () => ({ filterBlocks: blocks => blocks, renderTranslated: async () => { state.translated = true; } }), dead: false,
    }, `let imgRunId = 0, imageRequestSeq = 0; const target = img, MAX_IMAGE_PIXELS = 25000000;
      const markTranslate = () => tr("imgMarkTranslate", "Tr"), markRevert = () => tr("imgMarkRevert", "Or");
      const imageRequestIds = new WeakMap(), inflightImgs = new WeakSet(), A = { TRANSLATE_IMAGE: "TRANSLATE_IMAGE" };`);
    await api.translateImg(img);
    assert.equal(timers.length, 1);
    state.response = { ok: true, partial: true, blocks: [{ translation: "訳文" }] };
    await api.translateImg(img);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(btn.textContent, "原");
    assert.equal(btn.title, "partial");
    timers[0]();
    assert.equal(btn.textContent, "原");
    assert.equal(btn.title, "partial");
  }
});

test("画像の「×」表示中の再クリックが失敗・破棄・描画失敗で終わっても、ボタンの文字・title・aria名は未翻訳へ揃って戻る", async () => {
  for (const path of ["lastError", "stale", "renderFail"]) {
    const runtime = {};
    const img = { src: "https://example.com/text.png", isConnected: true, closest: () => ({ querySelector: () => null }) };
    // 直前の失敗で「×」と旧エラー文が出ている状態から再クリックする
    const btn = { textContent: "×", title: "旧エラー", ariaLabel: "旧エラー", classList: { toggle: () => {} } };
    const api = loadImageFunctions(["translateImg", "setBtnMode", "isTranslated", "isStaleImg", "imgErrorText"], {
      img, btn, chrome: { runtime },
      window: { setTimeout: () => 0 }, tr: (key, fallback) => key === "imgMarkTranslate" ? "訳" : fallback,
      contextAlive: () => true, dbg: () => {}, rtDebug: false, dead: false,
      loadRenderer: async () => ({ filterBlocks: blocks => blocks, renderTranslated: async () => { throw new Error("render"); } }),
    }, `let imgRunId = 0, imageRequestSeq = 0; const target = img, MAX_IMAGE_PIXELS = 25000000;
      const markTranslate = () => tr("imgMarkTranslate", "Tr"), markRevert = () => tr("imgMarkRevert", "Or");
      const imageRequestIds = new WeakMap(), inflightImgs = new WeakSet(), A = { TRANSLATE_IMAGE: "TRANSLATE_IMAGE" };`);
    runtime.sendMessage = (_msg, cb) => {
      if (path === "lastError") runtime.lastError = { message: "closed" };
      if (path === "stale") img.src = "https://example.com/other.png";
      cb(path === "lastError" ? undefined : { ok: true, blocks: [{ translation: "訳文" }] });
    };
    await api.translateImg(img);
    for (let i = 0; i < 5; i++) await Promise.resolve();
    assert.equal(btn.textContent, "訳", path);
    assert.equal(btn.title, "Translate text in image", path);
    assert.equal(btn.ariaLabel, "Translate text in image", path);
  }
});

test("画像のcover/contain座標はobject-positionとCSS pxのオフセットを反映する", () => {
  const api = loadImageFunctions(["objectPositionOffset", "fitDrawRect"], {});
  const top = api.fitDrawRect("cover", 200, 400, 200, 200, "50% 0%");
  assert.equal(top.dy, 0);
  const bottom = api.fitDrawRect("contain", 400, 200, 200, 200, "right bottom");
  assert.equal(bottom.dy, 100);
  assert.equal(api.objectPositionOffset("calc(100% - 10px)", -100, 2), -120);
});

const imageTextContext = () => ({
  font: "600 12px sans-serif", strokeText: () => {}, fillText: () => {},
  measureText(text) {
    const size = Number(this.font.match(/([\d.]+)px/)[1]);
    return { width: Array.from(text).length * size * 0.6, actualBoundingBoxAscent: size * 0.7, actualBoundingBoxDescent: size * 0.15 };
  },
});

test("画像の最小文字サイズは表示上12pxを保ち、改行と実際の文字面で中央を測る", () => {
  const api = loadImageFunctions(["wrapCanvasText", "canvasLineMetrics", "fitCanvasFont", "imageContentBounds",
    "blockPixelRect", "layoutInpaintText"], {}, 'const MIN_IMAGE_FONT_SIZE = 12, ABS_MAX = 40, CANVAS_FONT = "sans-serif"; let inpaintFit = null;');
  for (const scale of [0.5, 1, 2, 3]) {
    const ctx = imageTextContext();
    const blk = { translation: "短い訳文", box: { x: 0.2, y: 0.4, w: 0.3, h: 0.02 }, cy: 0.41 };
    const layout = api.layoutInpaintText(ctx, blk, 400 * scale, 200 * scale, 4 * scale, scale);
    assert.ok(layout.fontSize / scale >= 12);
    assert.ok(Math.abs(layout.cy - 82 * scale) < 0.01);
    const fit = api.fitCanvasFont(ctx, "one\ntwo", 400 * scale, 100 * scale, "sans-serif", 12 * scale, 12 * scale);
    assert.deepEqual(Array.from(fit.lines), ["one", "two"]);
  }
});

test("画像のインク位置と、原文を覆う消去領域を独立して保持する", () => {
  const ctx = { getImageData(x, y, w, h) {
    const data = new Uint8ClampedArray(w * h * 4).fill(255);
    for (let py = 0; py < h; py++) for (let px = 0; px < w; px++) {
      if (x + px >= 24 && x + px < 56 && y + py >= 24 && y + py < 32) {
        const offset = (py * w + px) * 4; data[offset] = data[offset + 1] = data[offset + 2] = 0;
      }
    }
    return { data };
  } };
  const api = loadImageFunctions(["imageContentBounds", "snapToInk", "blockPixelRect", "pixelBoxOf"], {
    ringStats: () => ({ color: [255, 255, 255], std: 0, alpha: 1 }),
  }, "let inpaintFit = null;");
  const blk = { translation: "訳文", box: { x: 0.1, y: 0.1, w: 0.25, h: 0.1 }, cy: 0.15 };
  api.pixelBoxOf(ctx, blk, 200, 200);
  assert.equal(blk.__rtTextBox.x, 24);
  assert.equal(blk.__rtTextBox.h, 8);
  assert.equal(blk.__rtEraseBox.x, 20);
  assert.equal(blk.__rtEraseBox.w, 50);
});

test("行間の塗りつぶし判定は pixelBoxOf が塗る前に測った背景を再利用し、未計測のときだけ画素を読む", () => {
  let reads = 0;
  const api = loadImageFunctions(["blockPixelRect", "flatBoxOf"], {
    ringStats: () => { reads++; return { color: [1, 2, 3], std: 0, alpha: 1 }; },
  });
  const block = () => ({ translation: "訳文", box: { x: 0.1, y: 0.1, w: 0.5, h: 0.1 }, cy: 0.15 });
  const measured = Object.assign(block(), { __rtBackground: { color: [9, 9, 9], std: 0, alpha: 1 } });
  assert.deepEqual([...api.flatBoxOf({}, measured, 200, 200).color], [9, 9, 9]);
  const textured = Object.assign(block(), { __rtBackground: { color: [9, 9, 9], std: 40, alpha: 1 } });
  assert.equal(api.flatBoxOf({}, textured, 200, 200), null);
  const noResult = Object.assign(block(), { __rtBackground: null }); // 計測済みで結果なし
  assert.equal(api.flatBoxOf({}, noResult, 200, 200), null);
  assert.equal(reads, 0, "計測済み (null を含む) の block は画素を読み直さない");
  assert.deepEqual([...api.flatBoxOf({}, block(), 200, 200).color], [1, 2, 3]);
  assert.equal(reads, 1, "未計測の block だけ ringStats を呼ぶ");
});

test("open root の画像をURLフォールバックで解決する", () => {
  const lightImg = {
    currentSrc: "https://example.com/shared.png",
    getBoundingClientRect: () => ({ top: 20, left: 20, bottom: 60, right: 60, width: 40, height: 40 }),
  };
  const shadowImg = {
    currentSrc: "https://example.com/shared.png",
    getBoundingClientRect: () => ({ top: 10, left: 10, bottom: 210, right: 310, width: 300, height: 200 }),
  };
  const shadowRoot = {
    querySelectorAll: (selector) => selector === "img" ? [shadowImg] : [],
  };
  const host = { shadowRoot };
  const document = {
    querySelectorAll: (selector) => selector === "*" ? [host] : selector === "img" ? [lightImg] : [],
  };
  const { openRoots, queryOpenRoots, findBySrcUrl } = loadImageFunctions(
    ["openRoots", "queryOpenRoots", "findBySrcUrl"],
    { document, window: { innerWidth: 1280, innerHeight: 720 } },
  );

  assert.deepEqual([...openRoots()], [document, shadowRoot]);
  assert.deepEqual([...queryOpenRoots("img")], [lightImg, shadowImg]);
  assert.equal(findBySrcUrl("https://example.com/shared.png"), shadowImg);
});

test("point hit-test がShadow Root内のオーバーレイ下の画像へ降りる", () => {
  const shadowImg = { tagName: "IMG", clientWidth: 320, clientHeight: 180, currentSrc: "https://example.com/image.png" };
  const shadowOverlay = { tagName: "A" };
  const shadowRoot = {
    contains: (node) => node === shadowOverlay || node === shadowImg,
    elementsFromPoint: () => [shadowOverlay, shadowImg],
  };
  const host = { tagName: "X-CARD", shadowRoot };
  const document = { elementsFromPoint: () => [host] };
  const { elementsFromPointDeep, imgAtPoint } = loadImageFunctions(
    ["elementsFromPointDeep", "imgAtPoint"],
    { document, Set },
    "let btn = null; const eligible = (el) => Boolean(el && el.tagName === 'IMG' && el.clientWidth >= 80 && el.clientHeight >= 60 && (el.currentSrc || el.src)); const coversVideo = () => false;",
  );

  assert.deepEqual([...elementsFromPointDeep(document, 10, 10)], [shadowOverlay, shadowImg, host]);
  assert.equal(imgAtPoint({ target: host, clientX: 10, clientY: 10, composedPath: () => [shadowOverlay, host] }), shadowImg);
  assert.equal(imgAtPoint({ target: host, clientX: 10, clientY: 10, composedPath: () => [shadowImg, host] }), shadowImg);
});

test("Shadow DOM内の画像オーバーレイもページ復元で除去する", () => {
  const wrapper = {};
  const styledImg = {};
  const layer = { removed: false, remove() { this.removed = true; } };
  const shadowRoot = {
    querySelectorAll(selector) {
      if (selector === ".__rt-img-wrap") return [wrapper];
      if (selector === "img[style*='100%']") return [styledImg];
      if (selector === ".__rt-img-layer") return [layer];
      return [];
    },
  };
  const host = { shadowRoot };
  // open root の全 DOM 走査 (querySelectorAll("*")) は 3 段の後始末で共有し、root ごとに 1 回だけ行う。
  const walks = { document: 0, shadow: 0 };
  const shadowQuery = shadowRoot.querySelectorAll;
  shadowRoot.querySelectorAll = (selector) => { if (selector === "*") walks.shadow++; return shadowQuery(selector); };
  const document = { querySelectorAll: (selector) => { if (selector === "*") { walks.document++; return [host]; } return []; } };
  const restored = [];
  const { clearAllImages } = loadImageFunctions(
    ["openRoots", "queryOpenRoots", "clearAllImages"],
    { document, restored, btn: null },
    "let imgRunId = 0; const unwrapImage = (node) => restored.push(['wrap', node]); const restorePrevStyle = (node) => restored.push(['style', node]);",
  );

  clearAllImages();
  assert.equal(restored.length, 2);
  assert.equal(restored[0][0], "wrap");
  assert.equal(restored[0][1], wrapper);
  assert.equal(restored[1][0], "style");
  assert.equal(restored[1][1], styledImg);
  assert.equal(layer.removed, true);
  assert.deepEqual(walks, { document: 1, shadow: 1 });
});

test("SPA URL変化は新しいpage runとして自動再評価または手動再開始する", async () => {
  const routeHandler = functionSource(TRANSLATOR_SOURCE, "handleLocationChange");
  // startTranslate が新 run でページ上限カウンターと done 通知状態を初期化することは、
  // rewrite-mode.test.js の startTranslate 挙動テストで実関数を評価して確認する。

  const fabRoute = vm.runInNewContext(`(() => {
    const A = { TRANSLATE_PAGE: "TRANSLATE_PAGE" };
    const location = { href: "https://example.test/one" };
    const window = { clearInterval: () => {} };
    const sent = [];
    let autoRouteInterval = 1;
    let lastRouteHref = location.href;
    let lastFlags = { autoTranslate: true };
    let state = "on";
    let errText = "old error";
    let partialText = "old partial";
    let renders = 0;
    const contextAlive = () => true;
    const render = () => { renders += 1; };
    const send = (message) => { sent.push(message); };
    ${functionSource(FAB_SOURCE, "checkAutoRoute")}
    return {
      checkAutoRoute,
      navigate: (href) => { location.href = href; },
      setAuto: (enabled) => { lastFlags = { autoTranslate: enabled }; },
      snapshot: () => ({ sent, state, errText, partialText, renders }),
    };
  })()`);

  fabRoute.checkAutoRoute();
  assert.equal(fabRoute.snapshot().sent.length, 0);
  fabRoute.navigate("https://example.test/two");
  fabRoute.checkAutoRoute();
  assert.deepEqual(JSON.parse(JSON.stringify(fabRoute.snapshot())), {
    sent: [{ action: "TRANSLATE_PAGE", routeChange: true }],
    state: "loading",
    errText: "",
    partialText: "",
    renders: 1,
  });
  fabRoute.checkAutoRoute();
  assert.equal(fabRoute.snapshot().sent.length, 1, "同じURLをpollしても再送しない");
  fabRoute.setAuto(false);
  fabRoute.navigate("https://example.test/three");
  fabRoute.checkAutoRoute();
  assert.equal(fabRoute.snapshot().sent.length, 1, "自動翻訳OFFでは送らない");

  const translatorRoute = vm.runInNewContext(`(() => {
    const location = { href: "https://example.test/one" };
    const topWindow = {};
    const frameWindow = { top: topWindow };
    topWindow.top = topWindow;
    topWindow.self = topWindow;
    frameWindow.self = frameWindow;
    let window = topWindow;
    let lastHref = location.href;
    let settings = { autoTranslate: true };
    let requestedSettings = { sourceLang: "auto", targetLang: "ja" };
    let manualRun = false;
    let translating = true;
    let runId = 4;
    let sessionId = 9;
    let stopped = 0;
    let restored = 0;
    const starts = [];
    const stopObservers = () => { stopped += 1; };
    const restore = () => { restored += 1; };
    const shutdown = () => {};
    const startTranslate = (...args) => { starts.push(args); return Promise.resolve(); };
    ${routeHandler}
    return {
      handleLocationChange,
      navigate: (href) => { location.href = href; },
      setMode: (autoTranslate, manual) => {
        settings = { autoTranslate };
        manualRun = manual;
        translating = true;
        lastHref = location.href;
      },
      setTopFrame: (top) => { window = top ? topWindow : frameWindow; },
      snapshot: () => ({ translating, runId, stopped, restored, starts }),
    };
  })()`);

  translatorRoute.navigate("https://example.test/auto");
  assert.equal(translatorRoute.handleLocationChange(), true);
  assert.deepEqual(JSON.parse(JSON.stringify(translatorRoute.snapshot())), {
    translating: false, runId: 5, stopped: 1, restored: 0, starts: [],
  });
  translatorRoute.setMode(true, false);
  translatorRoute.setTopFrame(false);
  translatorRoute.navigate("https://example.test/iframe-auto");
  translatorRoute.handleLocationChange();
  assert.equal(translatorRoute.snapshot().starts.length, 1, "iframe内SPAは同じsessionで自動再開始する");
  assert.equal(translatorRoute.snapshot().starts[0][2], false);
  translatorRoute.setMode(false, true);
  translatorRoute.setTopFrame(true);
  translatorRoute.navigate("https://example.test/manual");
  translatorRoute.handleLocationChange();
  assert.equal(translatorRoute.snapshot().starts.length, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(translatorRoute.snapshot().starts[1])), [
    { sourceLang: "auto", targetLang: "ja" }, 9, true,
  ]);
  translatorRoute.setMode(false, false);
  translatorRoute.navigate("https://example.test/off");
  translatorRoute.handleLocationChange();
  assert.equal(translatorRoute.snapshot().restored, 1);

  const loadAutoGate = (autoTranslate, blacklisted) => vm.runInNewContext(`(() => {
    const settingsWriteChain = Promise.resolve();
    const getSettingsCached = async () => ({ autoTranslate, autoTranslateBlacklist: ["blocked.test"] });
    ${functionSource(WORKER_SOURCE, "settingsAfterPendingSaves")}
    const chrome = { tabs: { get: async () => ({ url: "https://blocked.test/route" }) } };
    const AutoTranslateBlacklist = { matches: () => blacklisted };
    let restores = 0;
    const restorePage = async () => { restores += 1; };
    ${functionSource(WORKER_SOURCE, "translatePage")}
    return { translatePage, restores: () => restores };
  })()`, { autoTranslate, blacklisted });

  const disabledGate = loadAutoGate(false, false);
  assert.deepEqual(JSON.parse(JSON.stringify(await disabledGate.translatePage(1, false, true))), {
    ok: true, autoTranslateDisabled: true,
  });
  assert.equal(disabledGate.restores(), 0);

  const initialBlacklistGate = loadAutoGate(true, true);
  assert.deepEqual(JSON.parse(JSON.stringify(await initialBlacklistGate.translatePage(1, false, false))), {
    ok: true, blacklisted: true,
  });
  assert.equal(initialBlacklistGate.restores(), 0, "初回gateは既存の手動runを中断しない");

  const spaBlacklistGate = loadAutoGate(true, true);
  assert.deepEqual(JSON.parse(JSON.stringify(await spaBlacklistGate.translatePage(1, false, true))), {
    ok: true, blacklisted: true,
  });
  assert.equal(spaBlacklistGate.restores(), 1, "SPAで除外URLへ移ったときだけ旧runを復元する");
});

test("NMT部分失敗は明示された要素だけを未翻訳として数える", () => {
  const failedNode = { nodeValue: "too long" };
  const unchangedSuccessNode = { nodeValue: "proper noun" };
  const batch = [
    { node: failedNode, text: "too long" },
    { node: unchangedSuccessNode, text: "proper noun" },
  ];
  const { markFailedTranslations } = vm.runInNewContext(`(() => {
    let droppedTransient = 0;
    const translatedNodes = new Set(batch.map((item) => item.node));
    const batchMembers = (item) => item.members || [item];
    ${functionSource(TRANSLATOR_SOURCE, "markFailedTranslations")}
    return { markFailedTranslations };
  })()`, { batch, Set });

  assert.equal(markFailedTranslations(batch, [0]), 1);
  assert.equal(markFailedTranslations(batch, [99, "0"]), 0);
});

const loadTranslateEach = (fetchImpl) => vm.runInNewContext(`(() => {
  ${functionSource(WORKER_SOURCE, "translateEach")}
  return translateEach;
})()`, {
  TextEncoder,
  fetch: fetchImpl,
  withTimeout: (signal) => signal,
  ProviderApi: {
    buildRequest: (_providerId, { texts }) => ({ url: `https://example.test/?text=${encodeURIComponent(texts[0])}`, method: "GET", headers: {} }),
    parseResponse: (_providerId, json) => [json.translation],
  },
});

// 500 バイト超過 (too_long) の失敗 index と原文保持は persistent-cache.test.js の実 SW 経由テストで検証する。
test("MyMemoryの途中quota失敗は成功分を保ち失敗indexだけを返す", async () => {
  const translateEach = loadTranslateEach(async (url) => {
    const text = new URL(url).searchParams.get("text");
    return {
      ok: true,
      json: async () => text === "quota"
        ? { responseStatus: 429, responseDetails: "limit" }
        : { responseStatus: 200, translation: `訳:${text}` },
    };
  });
  const result = await translateEach(
    { sourceLang: "en", targetLang: "ja" },
    { id: "mymemory", maxBytes: 500 },
    ["ok", "quota"],
    "",
  );

  assert.equal(result.ok, false);
  assert.equal(result.error, "quota");
  assert.deepEqual([...result.failedIndices], [1]);
  assert.deepEqual([...result.translations], ["訳:ok", "quota"]);
});

test("画像ホバー: coversVideo は VIDEO / shadow host 以外では style を読まず、可視の動画だけを覆いとみなす", () => {
  let styleReads = 0;
  const styles = new Map();
  const view = { getComputedStyle: (node) => { styleReads += 1; return styles.get(node) || { visibility: "visible", opacity: "1" }; } };
  const doc = { defaultView: view };
  const el = (tagName, extra = {}) => ({ tagName, ownerDocument: doc, parentElement: null, getRootNode: () => ({ host: null }), ...extra });
  const api = vm.runInNewContext(`(() => {
    ${functionSource(IMAGE_SOURCE, "isShown")}
    ${functionSource(IMAGE_SOURCE, "coversVideo")}
    return { coversVideo };
  })()`);

  // 通常の要素 (動画でも shadow host でもない) は可視判定をせず false。
  assert.equal(api.coversVideo(el("DIV"), 1, 1), false);
  assert.equal(api.coversVideo(el("SPAN", { shadowRoot: null }), 1, 1), false);
  assert.equal(styleReads, 0, "対象外の要素では getComputedStyle を読まない");

  // 見えている動画は覆いとみなす。
  assert.equal(api.coversVideo(el("VIDEO"), 1, 1), true);
  // opacity 0 の祖先の下にある動画は透明レイヤーとして無視する (奥のサムネを生かす)。
  const wrapper = el("DIV");
  styles.set(wrapper, { visibility: "visible", opacity: "0" });
  assert.equal(api.coversVideo(el("VIDEO", { parentElement: wrapper }), 1, 1), false);

  // shadow host の内側に見えている動画があれば覆いとみなす (root の外の要素へは再帰しない)。
  const inner = el("VIDEO");
  const outside = el("VIDEO");
  const host = el("MY-PLAYER");
  host.shadowRoot = { elementsFromPoint: () => [inner, host, outside], contains: (n) => n === inner };
  assert.equal(api.coversVideo(host, 1, 1), true);
  const emptyHost = el("MY-CARD");
  emptyHost.shadowRoot = { elementsFromPoint: () => [emptyHost, outside], contains: () => false };
  assert.equal(api.coversVideo(emptyHost, 1, 1), false);
});

test("置換件数は間引いて累積値を送り、done 後と fatal 後は送らない", () => {
  const sent = [], timers = [];
  const api = vm.runInNewContext(`(() => {
    let replacedCount = 0, countTimer = null, announced = false, fatal = null, translating = true;
    const COUNT_REPORT_MS = 500, A = { TRANSLATION_PROGRESS: "TRANSLATION_PROGRESS" };
    ${functionSource(TRANSLATOR_SOURCE, "noteReplaced")}
    ${functionSource(TRANSLATOR_SOURCE, "notifyProgress")}
    return { noteReplaced, done() { announced = true; notifyProgress("done"); }, restart() { announced = false; }, fail() { fatal = {}; } };
  })()`, {
    window: { setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimeout: id => { timers[id - 1] = null; } },
    chrome: { runtime: { sendMessage: message => { sent.push([message.state, message.count]); } } },
  });
  api.noteReplaced();
  api.noteReplaced();
  assert.equal(timers.length, 1, "送信予約は 1 つだけ");
  assert.equal(timers[0].ms, 500);
  timers[0].fn();
  assert.deepEqual(sent, [["count", 2]]);
  api.noteReplaced();
  api.done();
  assert.deepEqual(sent.slice(1), [["count", 3], ["done", undefined]], "未送信分は done の前に送る");
  api.noteReplaced();
  assert.equal(timers.length, 2, "done 後は予約しない");
  api.restart();
  api.fail();
  api.noteReplaced();
  assert.equal(timers.length, 2, "fatal 後は予約しない");
});
