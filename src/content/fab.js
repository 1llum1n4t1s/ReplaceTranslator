"use strict";

/**
 * fab.js — 画面右端の翻訳タブ (content script・全ページ常駐)
 *
 * レール型タブの形状 (右端に貼り付き・ホバーでページ側へ「にょき！」とせり出す) を踏まえつつ、表面の
 * デザインはこのアプリ専用 (生成りの和紙 × 墨 × 朱の「栞」。詳細は fab.css)。せり出しは fab.css の
 * :hover が担当。クリックで翻訳 ON/OFF をトグル
 * (地球儀=翻訳前 / 戻る矢印=翻訳済み、処理中は呼吸を速める)。
 * 縦方向にドラッグで移動でき、縦位置の比率(ratio)を chrome.storage.local に保存してリサイズにも追従する。
 * actions.js が先に注入される前提。実翻訳は background 経由で translator.js が行う。
 */

(function () {
  const SCRIPT_MARKER = "__rtFabLoaded";
  if (!globalThis.ExtUtil || !ExtUtil.claimScript(SCRIPT_MARKER)) return;
  const scriptOwner = globalThis[SCRIPT_MARKER];
  const contextAlive = () => ExtUtil.contextAlive(SCRIPT_MARKER, scriptOwner);
  if (window.top !== window.self) return; // トップフレームのみ
  // 動画/音声ファイルを直接開いたメディアページは翻訳対象テキストが無いので出さない
  if (/^(video|audio)\//.test(document.contentType || "")) return;

  const A = globalThis.Actions;
  const POS_KEY = (globalThis.StorageKeys && globalThis.StorageKeys.FAB_POSITION) || "fabPosition";
  // content には API キーを入れない: 全体 settings ではなく非機密フラグ (CONTENT_FLAGS) だけ読む
  const CFLAGS_KEY = (globalThis.StorageKeys && globalThis.StorageKeys.CONTENT_FLAGS) || "contentFlags";
  const AUTO_ROUTE_POLL_MS = 250; // pushState/replaceState はイベントを発火しないため、自動翻訳ON中だけ軽量に URL を監視
  if (!A) return;

  // 拡張 context 失効時 (Extension context invalidated) は静かに無視する送信ラッパ
  function send(msg) {
    const seq = ++sendSeq;
    const fail = () => {
      if (seq !== sendSeq) return;
      if (msg && msg.action === A.TRANSLATE_PAGE) {
        state = "off";
        errText = tr("fabError", "Translation failed");
        render();
      }
    };
    const complete = (res) => {
      if (seq !== sendSeq) return;
      // 初回ページが除外対象、または自動翻訳OFFへの切替と競合した場合は translator から進捗が来ない。
      // 応答を正本に loading を解除し、次の SPA URL 変化を再度自動翻訳できる状態へ戻す。
      if (msg && msg.action === A.TRANSLATE_PAGE && msg.manual !== true && res && (res.blacklisted || res.autoTranslateDisabled)) {
        state = "off";
        errText = "";
        partialText = "";
        render();
      }
    };
    if (!contextAlive()) { fail(); return; }
    try {
      const p = chrome.runtime.sendMessage(msg); // callback 省略時は Promise。受信側不在の reject も無視する
      if (p && typeof p.then === "function") p.then(complete, fail);
    } catch (_e) { fail(); }
  }

  const clamp01 = (v) => Math.min(1, Math.max(0, v));

  let state = "off"; // "off" | "loading" | "on"
  let errText = ""; // 直近の翻訳エラーの理由 (FAB の title に出す。空なら通常表示。無言失敗の可視化)
  let partialText = ""; // 一部未翻訳の注記 (partial done)。エラーではないので __rt-error は付けず title にだけ出す
  let posRatio = 0.82; // 縦位置の比率 (0=最上 / 1=最下)。初期は右下寄り。保存値で上書きする
  let sendSeq = 0; // 後発の進捗/操作後に古い自動翻訳応答が FAB 状態を巻き戻さないための世代

  const fab = document.createElement("button");
  fab.id = "__rt_fab";
  fab.type = "button";

  // 中央のアイコン (文字は描かない)。地球儀 = 翻訳前 / 戻る矢印 = 原文に戻す。
  // stroke=currentColor で fab.css の .__rt-spine 色 (状態別 --ink) をそのまま継承し、出し分けは .__rt-on で行う。
  const SVG_NS = "http://www.w3.org/2000/svg";
  function buildIcon(cls, parts) {
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "1.7");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("class", `__rt-ico ${cls}`);
    parts.forEach((p) => {
      const el = document.createElementNS(SVG_NS, p.t);
      Object.keys(p).forEach((k) => { if (k !== "t") el.setAttribute(k, p[k]); });
      svg.appendChild(el);
    });
    return svg;
  }
  // 背(spine) = ドラッグ取っ手 + 中央アイコン入れ
  const spine = document.createElement("span");
  spine.className = "__rt-spine";
  spine.append(
    buildIcon("__rt-ico-tr", [ // 地球儀 (翻訳前)
      { t: "circle", cx: "12", cy: "12", r: "9" },
      { t: "path", d: "M3.6 9h16.8" },
      { t: "path", d: "M3.6 15h16.8" },
      { t: "path", d: "M11.5 3a17 17 0 0 0 0 18" },
      { t: "path", d: "M12.5 3a17 17 0 0 1 0 18" },
    ]),
    buildIcon("__rt-ico-og", [ // 戻る矢印 (原文に戻す)
      { t: "path", d: "M9 14l-4 -4l4 -4" },
      { t: "path", d: "M5 10h11a4 4 0 1 1 0 8h-1" },
    ]),
  );
  fab.append(spine);

  const tr = ExtUtil.tr; // i18n 取得 (actions.js の共有実装)

  // 翻訳エラーの理由を FAB の title 用に短くまとめる。popup の errorText と同じ i18n キーを再利用し、
  // detail({error,status,provider}) からキー無効/quota/通信/HTTP を出し分ける (popup を開かなくても原因が読める)。
  function errSummary(detail) {
    const base = tr("fabError", "Translation failed");
    if (!detail || typeof detail !== "object") return base;
    const prov = detail.provider ? `${detail.provider}: ` : "";
    let why = "";
    if (detail.error === "no_api_key") why = tr("statusNoKey", "API key is not set for this service");
    else if (detail.error === "network") why = tr("statusNetwork", "Network error — check your connection");
    else if (detail.error === "http") {
      if (detail.status === 401 || detail.status === 403) why = tr("statusBadKey", "API key is invalid or unauthorized");
      else if (detail.status === 429) why = tr("statusQuotaDaily", "API quota reached (free daily limit or out of credit). Wait, upgrade, or switch provider (e.g. Groq).");
      else why = `HTTP ${detail.status || ""}`;
    }
    if (why) return `${base} (${prov}${why})`;
    return prov ? `${base} (${prov.replace(/: $/, "")})` : base;
  }

  function render() {
    const isOn = state === "on";
    const isLoading = state === "loading";
    const isErr = Boolean(errText);
    fab.classList.toggle("__rt-on", isOn);
    fab.classList.toggle("__rt-loading", isLoading);
    fab.classList.toggle("__rt-error", isErr);
    // アイコンの出し分けは fab.css が .__rt-on で行う (文字は描かない)。ここでは説明文だけ更新する。
    // loading 中もクリックで中止できる (fab.css の pointer-events を殺さない方針) ので、その旨を伝える。
    let base;
    if (isLoading) base = tr("fabCancel", "Translating… (click to cancel)");
    else if (isOn) base = tr("fabRestore", "Restore original");
    else base = tr("fabTranslate", "Translate this page");
    // エラー時は失敗理由を title/aria に出す (popup を開かなくてもホバーで原因が読める = 無言失敗の可視化)。
    // partial は成功扱い (state=on のまま)。__rt-error を併用すると .__rt-on の朱地に --ink が朱で
    // 上書きされアイコンが消えるため、注記は title/aria にだけ載せる
    const label = isErr ? errText : (partialText ? `${base} (${partialText})` : base);
    fab.title = (isErr || isLoading) ? label : `${label}${tr("fabDragHint", " (drag to move)")}`;
    fab.setAttribute("aria-label", label);
  }

  // ---- 位置 (右端固定・縦ドラッグ。比率で保存しリサイズに追従) ----
  // 右側から離れないよう水平位置は CSS の right:0 に固定し、ドラッグでは縦 (top) だけ動かす。
  function clampTop(top) {
    const h = fab.offsetHeight || 32;
    const maxT = Math.max(0, window.innerHeight - h);
    return Math.min(Math.max(0, top), maxT);
  }
  function applyTop(top) {
    fab.style.top = `${clampTop(top)}px`;
    fab.style.bottom = "auto"; // top 基準に切替 (CSS の right:0 はそのまま = 右端固定)
  }
  function applyRatio(ratio) {
    const h = fab.offsetHeight || 32;
    const maxT = Math.max(0, window.innerHeight - h);
    applyTop(ratio * maxT);
  }
  function ratioFromTop(top) {
    const h = fab.offsetHeight || 32;
    const maxT = Math.max(1, window.innerHeight - h);
    return clamp01(top / maxT);
  }

  let dragging = false;
  let moved = false;
  let startX = 0;
  let startY = 0;
  let originTop = 0;

  fab.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    dragging = true;
    moved = false;
    startX = e.clientX;
    startY = e.clientY;
    originTop = fab.getBoundingClientRect().top;
    try { fab.setPointerCapture(e.pointerId); } catch (_e) { /* noop */ }
  });

  fab.addEventListener("pointermove", (e) => {
    if (!dragging) return;
    const dx = e.clientX - startX;
    const dy = e.clientY - startY;
    // 斜め/横移動も「ドラッグ」と見なしてクリック誤発火を抑止するが、位置は縦 (dy) だけ反映する (右端固定)
    if (!moved && Math.hypot(dx, dy) > 4) {
      moved = true;
      fab.classList.add("__rt-dragging");
    }
    if (moved) applyTop(originTop + dy);
  });

  // pointerup と pointercancel で後始末を共有する。pointercancel (ブラウザがジェスチャを横取り等) は
  // 後続の click が来ないため moved を即解除し、次の正規クリックを誤って握り潰さないようにする。
  function endDrag(e, cancelled) {
    if (!dragging) return;
    dragging = false;
    fab.classList.remove("__rt-dragging");
    try { fab.releasePointerCapture(e.pointerId); } catch (_e) { /* noop */ }
    if (moved) {
      posRatio = ratioFromTop(fab.getBoundingClientRect().top);
      try {
        const pending = chrome.storage.local.set({ [POS_KEY]: { ratio: posRatio } });
        if (pending && pending.catch) pending.catch(() => { /* 保存失敗時もドラッグの後始末を続ける */ });
      } catch (_e) { /* noop */ }
      if (cancelled) moved = false;
    }
  }
  fab.addEventListener("pointerup", (e) => endDrag(e, false));
  fab.addEventListener("pointercancel", (e) => endDrag(e, true));

  // クリックはトグル。ただしドラッグ直後のクリックは抑制する
  fab.addEventListener("click", (e) => {
    if (!e.isTrusted) return; // 合成 click (悪意サイトの __rt_fab.click()) を無視。ユーザー操作なしの翻訳開始=ページ文章送信を防ぐ
    if (moved) {
      e.preventDefault();
      e.stopImmediatePropagation();
      moved = false;
      return;
    }
    if (state === "off") {
      errText = ""; partialText = ""; // 再翻訳で前回のエラー/一部未翻訳表示をクリア
      state = "loading";
      render();
      send({ action: A.TRANSLATE_PAGE, manual: true });
    } else {
      // on (翻訳済み) も loading (翻訳中) も、クリックで原文へ戻す = 復元/中止。
      // loading 中のクリックを無視すると、autoTranslate で重い/詰まったページでは FAB が
      // ずっと無反応に見え中止すらできないため、いつでも止められるようにする (RESTORE_PAGE が runId を進めて進行中ループも中断する)。
      send({ action: A.RESTORE_PAGE });
      state = "off";
      render();
    }
  });

  // 画面リサイズで画面外に出ないよう、保持中の比率から縦位置を再計算する (右端は CSS の right:0 固定)。
  // resize は連続発火し applyRatio→clampTop が offsetHeight(forced layout) を読むため、rAF で 1 フレーム 1 回に
  // coalesce してドラッグリサイズ中の reflow 連打を抑える (全ページ常駐コストの軽減)。
  let resizeRaf = 0;
  window.addEventListener("resize", () => {
    if (!contextAlive()) return;
    if (resizeRaf) return;
    resizeRaf = window.requestAnimationFrame(() => {
      resizeRaf = 0;
      if (fab.isConnected) applyRatio(posRatio);
    });
  });

  // translator の進捗で状態同期
  chrome.runtime.onMessage.addListener((m, _sender, sendResponse) => {
    if (!contextAlive()) return;
    // popup の開き直し用。このページと寿命が同じ fab の状態を返す (失敗後は一部だけ訳文のことがあるので不明)。
    if (m && m.action === A.GET_PAGE_STATE) { sendResponse({ state: errText ? "unknown" : state }); return; }
    if (!m || m.action !== A.TRANSLATION_PROGRESS) return;
    sendSeq += 1; // progress は send() の応答より強い最新状態。遅着した抑止/失敗応答を無効化する
    if (m.state === "progress") { errText = ""; partialText = ""; state = "loading"; render(); }
    else if (m.state === "done") { errText = ""; partialText = m.partial ? tr("statusPartial", "Some text could not be translated (input limit, rate limit, or overload). Shorten it or wait a bit and retry.") : ""; state = "on"; render(); }
    else if (m.state === "error") { errText = errSummary(m.detail); partialText = ""; state = "off"; render(); } // 失敗理由を title に出す
    else if (m.state === "restored") { errText = ""; partialText = ""; state = "off"; render(); }
    else if (m.state === "skipped") { errText = ""; partialText = ""; state = "off"; render(); } // ページ言語=翻訳先 → 訳すものが無いので未翻訳状態へ戻す
  });

  render();

  let lastFlags = null; // 直近の CONTENT_FLAGS (showFab/autoTranslate 判定を再利用する)
  let lastRouteHref = location.href;
  let autoRouteInterval = null;

  function checkAutoRoute() {
    if (!contextAlive()) {
      if (autoRouteInterval) window.clearInterval(autoRouteInterval);
      autoRouteInterval = null;
      return;
    }
    const href = location.href;
    if (href === lastRouteHref) return;
    lastRouteHref = href;
    if (!(lastFlags && lastFlags.autoTranslate)) return;
    errText = "";
    partialText = "";
    state = "loading";
    render();
    // SW が最新設定と blacklist を再評価し、許可URLだけを新しい page session として開始する。
    send({ action: A.TRANSLATE_PAGE, routeChange: true });
  }

  function updateAutoRouteWatch(flags) {
    lastRouteHref = location.href;
    if (!(flags && flags.autoTranslate)) {
      if (autoRouteInterval) window.clearInterval(autoRouteInterval);
      autoRouteInterval = null;
      return;
    }
    if (!autoRouteInterval) autoRouteInterval = window.setInterval(checkAutoRoute, AUTO_ROUTE_POLL_MS);
  }

  // 戻る/進む・hash は即時、pushState/replaceState は上の bounded polling で拾う。
  window.addEventListener("popstate", checkAutoRoute);
  window.addEventListener("hashchange", checkAutoRoute);

  // 動画 <video> がブラウザ全画面表示中はページ操作の妨げになるため隠す。標準 Fullscreen API ベースなので
  // YouTube/Twitch/U-NEXT/Prime Video 等、動画サイトを問わず汎用的に効く (サイト別の判定を持たない)。
  function isFullscreenVideo() {
    const el = document.fullscreenElement;
    if (!el) return false;
    // querySelector は shadow 境界を越えないため、カスタムプレイヤー/Web Components で <video> が
    // open shadow DOM 内にあると検出できない。translator.js の collectNodes と同方針で shadow root も辿る
    // (closed shadow は仕様上不可)。
    function hasVideo(node) {
      if (!node) return false;
      if (node.tagName === "VIDEO") return true;
      if (node.shadowRoot && hasVideo(node.shadowRoot)) return true;
      const kids = node.children;
      if (kids) {
        for (let i = 0; i < kids.length; i++) {
          if (hasVideo(kids[i])) return true;
        }
      }
      return false;
    }
    return hasVideo(el);
  }
  // FAB の表示可否 (showFab 設定 + 動画全画面表示)。インライン display は fab.css (#__rt_fab) より優先されるので確実に消せる。
  // showFab は既定 OFF: 明示的に ON のフラグを読めたときだけ表示する (フラグ未取得/欠損は非表示に倒す)。
  function refreshVisibility() {
    const hidden = !(lastFlags && lastFlags.showFab === true) || isFullscreenVideo();
    fab.style.display = hidden ? "none" : "";
  }
  document.addEventListener("fullscreenchange", () => {
    if (!contextAlive()) return;
    // 全画面化で FAB が非表示になる瞬間にドラッグ中だと、非表示要素への pointerup 配送がブラウザによっては
    // 行われず dragging=true が残留しうる (以後 pointermove が誤反応する) ため、先にドラッグを終了させる。
    if (dragging) endDrag({}, true); // pointerId 無しの空オブジェクト (e.pointerId は undefined になるだけで例外を投げない)
    refreshVisibility();
  });

  // ユーザー設定の不透明度乗数を CSS 変数 --fab-alpha に載せる (fab.css の opacity: calc(--rest * --fab-alpha))。
  // 欠損 / 非数値 / 範囲外は 1 (既定の見た目) に丸める。インライン style は fab.css の既定値より優先される。
  function applyOpacity(flags) {
    const raw = flags && Number(flags.fabOpacity);
    const alpha = Number.isFinite(raw) ? Math.min(1, Math.max(0.2, raw)) : 1;
    fab.style.setProperty("--fab-alpha", String(alpha));
  }
  function applyVisibility(flags) {
    lastFlags = flags;
    updateAutoRouteWatch(flags);
    refreshVisibility();
    applyOpacity(flags);
  }
  function mount() {
    const staleFab = document.getElementById("__rt_fab");
    if (staleFab && staleFab !== fab) staleFab.remove();
    (document.body || document.documentElement).appendChild(fab);
    applyRatio(posRatio); // mount 後は offsetHeight が取れるので縦位置を確定する
  }

  // 保存済みの縦位置比率を復元 (旧 {top}/{left,top} 形式なら現在のビューポートで ratio へ換算)。
  try {
    chrome.storage.local.get(POS_KEY, (d) => {
      if (!contextAlive()) return;
      const pos = d && d[POS_KEY];
      if (pos && typeof pos.ratio === "number") posRatio = clamp01(pos.ratio);
      else if (pos && typeof pos.top === "number") posRatio = ratioFromTop(pos.top);
      if (fab.isConnected) applyRatio(posRatio); // mount 済みなら即反映 (未 mount なら mount() 側で反映)
    });
  } catch (_e) { /* noop */ }

  // 非機密フラグを読んでから DOM に載せる (showFab=OFF 設定でのチラつき防止)。
  // グローバル翻訳 ON (autoTranslate) なら開いたページを自動で翻訳する (FAB 非表示でも独立して動く)。
  // 注入 UI は Localizer.ready の後に作る (言語の読み込み前だとブラウザ標準の言語で一瞬出るため)。
  const localizerReady = (globalThis.Localizer && globalThis.Localizer.ready) || Promise.resolve();
  localizerReady.catch(() => {}).then(() => {
    try {
      chrome.storage.local.get(CFLAGS_KEY, (d) => {
        if (!contextAlive()) return;
        const f = d && d[CFLAGS_KEY];
        applyVisibility(f);
        mount();
        render(); // 選択言語の文言で title / aria-label を確定する
        if (f && f.autoTranslate) {
          state = "loading";
          render();
          send({ action: A.TRANSLATE_PAGE });
        }
      });
    } catch (_e) { mount(); }
  });
  // popup で UI 言語を変えたら、開いているページの FAB の文言も更新する
  try { if (globalThis.Localizer) globalThis.Localizer.onChange(() => { if (contextAlive()) render(); }); } catch (_e) { /* noop */ }

  // popup でトグルされたら開いているページにも即時反映する
  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (!contextAlive()) return;
      if (area === "local" && changes[CFLAGS_KEY]) applyVisibility(changes[CFLAGS_KEY].newValue);
    });
  } catch (_e) { /* noop */ }
})();
