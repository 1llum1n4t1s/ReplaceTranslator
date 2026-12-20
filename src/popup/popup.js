"use strict";

/**
 * popup.js — ポップアップ UI (翻訳 / クイック翻訳 / API設定 / 自動翻訳除外)
 *
 * - 翻訳タブ: 自動翻訳トグル / 言語(元・先) / オプション / 翻訳・復元 / status
 * - クイック翻訳タブ: 入力テキストの翻訳 (言語はページ翻訳と独立した quickSourceLang / quickTargetLang)
 * - API設定タブ: サービス切替(状態) + キー入力 + 動的モデル一覧(新しい順10件 + コスト相対バー)
 * - 除外リストタブ: 自動翻訳しないURL/ホストglobを複数行で編集
 * モデルは GET_MODELS で動的取得し、選択中が消えていれば background がマイグレーションする。
 */

Localizer.applyDocumentLang(); // <html lang> を同期で合わせる (module script の共有サポート部品より前に実行)

(function () {
  const $ = (id) => document.getElementById(id);
  const state = { settings: SettingsSchema.normalize({}) };
  const msg = ExtUtil.tr; // i18n 取得 (actions.js の共有実装)

  // 線画アイコン (popup.css の .ico: stroke 1.5・16px・currentColor)。innerHTML を使わず createElementNS で組む。
  const ICON_CHECK = "M3.5 8.5l3 3 6-6.5";
  const ICON_CHEVRON = "M4 6l4 4 4-4";
  function svgIcon(pathData) {
    const NS = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(NS, "svg");
    svg.setAttribute("class", "ico");
    svg.setAttribute("viewBox", "0 0 16 16");
    svg.setAttribute("aria-hidden", "true");
    const path = document.createElementNS(NS, "path");
    path.setAttribute("d", pathData);
    svg.appendChild(path);
    return svg;
  }

  // 数値は表示言語で整形する。引数なしの toLocaleString() はブラウザ既定ロケールを使い、popup で選んだ
  // 表示言語とずれる。ui-localizer.js が差し替えた chrome.i18n.getUILanguage() は選択中の表示言語を返す。
  function formatNumber(value) {
    try { return new Intl.NumberFormat(chrome.i18n.getUILanguage()).format(value); } catch (_e) { return String(value); }
  }

  function applyI18n() {
    // data-i18n / data-i18n-attr の置換は共通モジュール (ui-localizer.js) が行う。
    // <html lang> は applyDocumentLang() が選択言語に合わせる (共有サポート部品 src/shared/kagayoi-support-*.js が
    // documentElement.lang で表示言語を決めるため、module script より前の classic script 先頭で確定させる)。
    Localizer.localizeDocument();
  }

  // ---- タブ ----
  function moveInk(tabEl) {
    const ink = document.querySelector(".tab-ink");
    if (!ink || !tabEl) return;
    // 幅 1px のインクを translateX + scaleX で動かす (left/width の transition はレイアウトを動かすため使わない)
    ink.style.transform = `translateX(${tabEl.offsetLeft}px) scaleX(${tabEl.offsetWidth})`;
  }
  function switchTab(name) {
    popupSession.tab = name;
    rememberPopup();
    document.querySelectorAll(".tab").forEach((t) => {
      const active = t.dataset.tab === name;
      t.classList.toggle("is-active", active);
      t.setAttribute("aria-selected", active ? "true" : "false");
      t.setAttribute("tabindex", active ? "0" : "-1"); // roving tabindex: Tab で入れるのは選択中のタブだけ
      if (active) moveInk(t);
    });
    document.querySelectorAll(".pane").forEach((p) => {
      p.classList.toggle("is-active", p.dataset.pane === name);
    });
  }
  // WAI-ARIA APG の Tabs パターン: ←/→ で前後 (端は反対側へ循環)、Home/End で先頭/末尾のタブへ移り、そのまま選択する。
  const TAB_STEP = { ArrowLeft: -1, ArrowRight: 1 };
  function tabKeyTarget(key, index, count) {
    if (key === "Home") return 0;
    if (key === "End") return count - 1;
    return Object.hasOwn(TAB_STEP, key) ? (index + TAB_STEP[key] + count) % count : -1;
  }
  function onTabKeydown(e) {
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return; // ブラウザの戻る (Alt+←) などを奪わない
    const tabs = [...document.querySelectorAll(".tab")];
    const next = tabKeyTarget(e.key, tabs.indexOf(e.currentTarget), tabs.length);
    if (next < 0) return;
    e.preventDefault();
    tabs[next].focus();
    tabChosen = true;
    switchTab(tabs[next].dataset.tab);
  }
  // radiogroup の矢印キー (APG): 前後の項目へ焦点を移して選択する (端は反対側へ循環)。順序は画面の並び。
  const RADIO_STEP = { ArrowUp: -1, ArrowLeft: -1, ArrowDown: 1, ArrowRight: 1 };
  function onRadioKeydown(e, selector) {
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || !Object.hasOwn(RADIO_STEP, e.key)) return;
    e.preventDefault();
    const items = [...document.querySelectorAll(selector)];
    const next = items[(items.indexOf(e.currentTarget) + RADIO_STEP[e.key] + items.length) % items.length];
    next.focus();
    next.click();
  }

  function option(value, label) {
    const o = document.createElement("option");
    o.value = value;
    o.textContent = label;
    return o;
  }
  function fillLangSelect(sel, includeAuto) {
    sel.replaceChildren();
    // 各言語はその言語自身の表記 (native) で並べるが、"auto" だけは言語名ではなく操作名なので UI 言語で出す
    // (lang.js の native は「自動判定」固定のため、英語 UI でも日本語が出ていた)。lang.js の表は変えない。
    (includeAuto ? Lang.LANGUAGES : Lang.targets()).forEach((l) =>
      sel.appendChild(option(l.code, l.code === "auto" ? msg("langSourceAuto", l.native) : l.native)));
  }

  // ---- 翻訳タブ: サービス一覧 ----
  // 各プロバイダの静的カード(選択ヘッダ + キー入力を合体)の状態を in-place 更新する。
  // 入力欄は再生成しない (blur 自動保存中に値が消えないようにするため)。
  const providerCards = new Map(Providers.ids.map((id) => {
    const card = document.querySelector(`.provider-card[data-provider="${id}"]`);
    const head = card?.querySelector(".pc-head");
    const body = card?.querySelector(".pc-body");
    if (!card) return [id, {}];
    // 使うサービスを変えずにキー欄とモデルを開くボタン (ラジオの button には入れ子にできないので兄弟にする)
    const row = document.createElement("div");
    row.className = "pc-row";
    const expand = document.createElement("button");
    expand.type = "button";
    expand.className = "pc-expand";
    expand.dataset.provider = id;
    expand.appendChild(svgIcon(ICON_CHEVRON));
    card.insertBefore(row, head);
    row.append(head, expand);
    // キーの確認状態 (保存しただけ / 一覧を取得できた / 取得できなかった)
    const keyState = document.createElement("div");
    keyState.className = "pc-verify hidden";
    body.appendChild(keyState);
    return [id, { card, head, expand, keyState, badge: card.querySelector("[data-badge]"), body }];
  }));
  // 開いているカードは 1 枚だけ。null は使用中のサービスを開く
  let openProviderId = null;
  const shownProvider = () => openProviderId || state.settings.provider;
  // モデル一覧の取得にキーが要らないサービスは、取得できてもキーの確認にならない
  const KEY_UNCHECKABLE = new Set(["openrouter", "fugu"]);
  const KEY_STATE_TEXT = {
    saved: ["keyStateSaved", "Key saved, not yet checked. Refresh the model list to check it."],
    uncheckable: ["keyStateUncheckable", "Key saved. The model list cannot confirm the key for this service."],
    ok: ["keyStateVerified", "Checked: the model list was fetched with the saved key."],
    failed: ["keyStateFailed", "Key saved, but it could not be checked. Check the connection and the key, then refresh the model list."],
    rejected: ["keyStateRejected", "Key saved, but the service refused it. The key may be invalid or lack permission."],
  };
  function renderKeyBadge(badge, status) {
    badge.removeAttribute("role");
    badge.removeAttribute("aria-label");
    if (status === "ok") {
      badge.className = "pi-badge ok";
      badge.replaceChildren(svgIcon(ICON_CHECK));
      badge.setAttribute("role", "img");
      badge.setAttribute("aria-label", msg("badgeKeyVerified", "API key checked"));
    } else if (status === "none") { badge.className = "pi-badge free"; badge.textContent = msg("badgeFree", "No key"); }
    else if (status === "missing") { badge.className = "pi-badge warn"; badge.textContent = msg("badgeKeyRequired", "Key"); }
    else if (status === "failed" || status === "rejected") { badge.className = "pi-badge warn"; badge.textContent = msg("badgeKeyUnchecked", "Unconfirmed"); }
    else { badge.className = "pi-badge free"; badge.textContent = msg("badgeKeySaved", "Saved"); }
  }
  function keyStatus(id) {
    if (Providers.get(id).requiresKey === false) return "none";
    if (!(state.settings.apiKeys && state.settings.apiKeys[id])) return "missing";
    return popupSession.verified[id] || (KEY_UNCHECKABLE.has(id) ? "uncheckable" : "saved");
  }
  function renderProviderList() {
    const cur = state.settings.provider;
    const shown = shownProvider();
    Providers.ids.forEach((id) => {
      const { card, head, expand, keyState, badge } = providerCards.get(id);
      if (!card) return;
      const selected = id === cur;
      const open = id === shown;
      card.classList.toggle("selected", selected);
      card.classList.toggle("open", open);
      head.setAttribute("aria-checked", selected ? "true" : "false");
      head.tabIndex = selected ? 0 : -1; // roving tabindex: Tab で入れるのは使用中のラジオだけ

      // 開いている使用中サービスには閉じる先が無いのでボタンを隠す
      expand.classList.toggle("hidden", open && selected);
      expand.setAttribute("aria-expanded", open ? "true" : "false");
      const label = (open ? msg("providerClose", "Close the settings of {name}") : msg("providerOpen", "Open the key and models of {name} without switching"))
        .replace("{name}", () => $(`pname-${id}`).textContent);
      expand.title = label;
      expand.setAttribute("aria-label", label);

      const status = keyStatus(id);
      const text = KEY_STATE_TEXT[status];
      keyState.textContent = text ? msg(text[0], text[1]) : "";
      keyState.classList.toggle("hidden", !text);
      keyState.classList.toggle("is-warn", status === "failed" || status === "rejected");
      if (badge) renderKeyBadge(badge, status);
    });
    placeModelRow();
  }

  function toggleProviderCard(id) {
    const reopen = id !== shownProvider();
    openProviderId = reopen && id !== state.settings.provider ? id : null;
    renderProviderList();
    const { head, expand } = providerCards.get(id);
    if (expand.classList.contains("hidden")) head.focus(); // 押したボタンが隠れるときは焦点をラジオへ
    loadModels(false);
  }

  // モデル一覧 (#model-row) を開いているプロバイダのカード内 (アコーディオンの中) に移動する。
  // 「そのサービスのキー + モデル」を 1 枚のカードにまとめて見やすくするため。
  // 単一要素を appendChild で移すだけ (id 重複を避け、loadModels の参照 #model-list/#refresh-models も追従する)。
  function placeModelRow() {
    const body = providerCards.get(shownProvider())?.body;
    const row = $("model-row");
    if (body && row && row.parentElement !== body) body.appendChild(row);
  }

  // ---- API設定タブ: 動的モデル一覧 (新しい順10件 + コスト相対バー) ----
  function reasoningEffortLabel(value) {
    if (/^budget:\d+$/.test(value)) {
      return `${formatNumber(Number(value.slice("budget:".length)))} ${msg("effortTokenUnit", "tokens")}`;
    }
    const labels = {
      none: ["effortNone", "Reasoning off"], minimal: ["effortMinimal", "Minimal"], low: ["effortLow", "Low"],
      medium: ["effortMedium", "Medium"], high: ["effortHigh", "High"], xhigh: ["effortXHigh", "Extra high"],
      max: ["effortMax", "Maximum"], default: ["effortDefault", "Provider default"],
    };
    const entry = labels[value];
    return entry ? msg(entry[0], entry[1]) : value;
  }

  function hideReasoningEffort() {
    $("reasoning-effort-default").classList.add("hidden");
    const row = $("reasoning-effort-row");
    row.classList.add("hidden");
    row.dataset.provider = "";
    row.dataset.model = "";
    $("reasoning-effort").replaceChildren();
  }

  function renderReasoningEffort(providerId, modelId, modelName = modelId) {
    const profile = ProviderApi.reasoningProfile(providerId, modelId);
    if (!profile || !Array.isArray(profile.options)) {
      hideReasoningEffort();
      $("reasoning-effort-default").classList.remove("hidden");
      return;
    }
    $("reasoning-effort-default").classList.add("hidden");
    // 推論OFF は自動値と同じでも明示して選べるようにする。
    const selectableEfforts = profile.options.filter((effort) =>
      effort !== profile.automatic || (effort === "none" && profile.options.length > 1));
    if (selectableEfforts.length === 0) {
      hideReasoningEffort();
      return;
    }
    const row = $("reasoning-effort-row");
    const select = $("reasoning-effort");
    const savedByProvider = state.settings.reasoningEfforts && state.settings.reasoningEfforts[providerId];
    const saved = savedByProvider && selectableEfforts.includes(savedByProvider[modelId]) ? savedByProvider[modelId] : "";
    select.replaceChildren(option("", `${msg("effortAuto", "Auto (recommended)")}: ${reasoningEffortLabel(profile.automatic)}`));
    selectableEfforts.forEach((effort) => select.appendChild(option(effort, reasoningEffortLabel(effort))));
    select.value = saved;
    row.dataset.provider = providerId;
    row.dataset.model = modelId;
    row.dataset.modelName = modelName;
    $("reasoning-effort-model").textContent = modelName;
    row.classList.remove("hidden");
  }

  function renderModelList(models, currentId) {
    const providerId = shownProvider();
    const list = $("model-list");
    // 選択のたびに一覧を作り直すので、一覧にあった焦点は同じモデルへ戻す (他へ移っていれば奪わない)
    const focusedId = list.contains(document.activeElement) ? document.activeElement.dataset.id : null;
    list.replaceChildren();
    let maxCost = 0;
    let currentModelName = currentId;
    models.forEach((m) => { if (m.name) modelNames.set(`${providerId}:${m.id}`, m.name); });
    renderActiveService();
    models.forEach((m) => { if (m.price && m.price.total > maxCost) maxCost = m.price.total; });
    // 価格を持つモデルがあるときだけ凡例を出す (バーと金額の意味)
    const legend = $("model-price-legend");
    legend.textContent = maxCost > 0 ? `USD ${msg("costPerMillionTitle", "per 1M tokens (in / out)")}` : "";
    legend.classList.toggle("hidden", !(maxCost > 0));
    models.forEach((m) => {
      const item = document.createElement("button");
      item.type = "button";
      item.className = "model-item" + (m.id === currentId ? " selected" : "");
      // 単一選択の一覧なので、プロバイダカードと同じ radio (button + role="radio" + aria-checked) で選択状態を伝える。
      // 選択のたびに renderModelList が一覧を作り直すため、aria-checked もここで毎回確定する。
      item.setAttribute("role", "radio");
      item.setAttribute("aria-checked", m.id === currentId ? "true" : "false");
      item.dataset.id = m.id;
      item.tabIndex = m.id === currentId ? 0 : -1;
      item.addEventListener("keydown", (e) => onRadioKeydown(e, "#model-list .model-item"));

      const name = document.createElement("span");
      name.className = "mi-name";
      const modelName = m.name || m.id; // 公式表示名 ("GPT-5.6 Sol") 優先。無ければ生 ID
      name.textContent = modelName;
      if (m.id === currentId) currentModelName = modelName;

      const cost = document.createElement("span");
      cost.className = "mi-cost";
      if (m.price) {
        const track = document.createElement("span");
        track.className = "mi-track";
        const bar = document.createElement("span");
        bar.className = "mi-bar";
        bar.style.width = `${maxCost > 0 ? Math.max(8, Math.round((m.price.total / maxCost) * 100)) : 8}%`;
        track.appendChild(bar);
        const price = document.createElement("span");
        price.textContent = `$${m.price.input} / $${m.price.output}`;
        cost.append(price, track);
        // 表示名を出しているときは実 ID も tooltip に併記する (API に渡る ID を確認できるように)
        item.title = (m.name ? `${m.id}\n` : "") + `$${m.price.input} / $${m.price.output} ${msg("costPerMillionTitle", "per 1M tokens (in / out)")}`;
      } else {
        cost.textContent = msg("costUnknown", "—");
        item.title = (m.name ? `${m.id}\n` : "") + msg("costUnknownTitle", "Price unknown");
      }

      item.append(name, cost);
      item.addEventListener("click", () => {
        const models2 = { [providerId]: m.id };
        save({ models: models2 }, () => {
          if (shownProvider() === providerId) renderModelList(models, m.id);
        });
      });
      list.appendChild(item);
    });
    const items = [...list.querySelectorAll(".model-item")];
    if (items.length && !items.some((item) => item.tabIndex === 0)) items[0].tabIndex = 0;
    if (focusedId !== null) items.find((item) => item.dataset.id === focusedId)?.focus();
    renderReasoningEffort(providerId, currentId, currentModelName);
  }

  function loadModels(force) {
    const requested = shownProvider(); // 応答到着までにプロバイダが変わる可能性があるため捕捉
    const modelAtRequest = state.settings.models[requested];
    const keyAtRequest = state.settings.apiKeys && state.settings.apiKeys[requested];
    const p = Providers.get(requested);
    const row = $("model-row");
    if (!p || p.batch === false) { // MyMemory 等はモデル概念なし
      $("model-list").replaceChildren();
      $("model-price-legend").classList.add("hidden");
      hideReasoningEffort();
      row.dataset.provider = requested;
      row.classList.add("hidden");
      return;
    }
    // 別プロバイダへ切り替えた直後は、旧プロバイダのモデル一覧を表示したままの #model-row が
    // placeModelRow で新カードへ移り、fadeDown で「旧モデル + 旧ハイライト」が一瞬見える (stale flash)。
    // 表示中の provider が変わったら同期で消して隠す (応答到着時に callback が正しい一覧で開き直す)。
    // 同一 provider の再取得 (キー保存 / 更新ボタン) では消さない (正しい一覧がチラつくのを防ぐ)。
    if (row.dataset.provider !== requested) {
      $("model-list").replaceChildren();
      hideReasoningEffort();
      row.classList.add("hidden");
    }
    if (force || row.dataset.provider !== requested) $("model-refresh-state").textContent = "";
    // 取得 (API 通信) は force のときだけ走る = 「キー入力後」と「更新ボタン押下時」。
    const btn = $("refresh-models");
    if (force && btn) { btn.disabled = true; btn.classList.add("is-spinning"); }
    chrome.runtime.sendMessage(
      { action: Actions.GET_MODELS, provider: requested, force: Boolean(force) },
      (res) => {
        if (force && btn) { btn.disabled = false; btn.classList.remove("is-spinning"); }
        if (force) recordKeyCheck(requested, keyAtRequest, chrome.runtime.lastError ? null : res);
        if (requested !== shownProvider()) return; // 別プロバイダに切替済み → 古い応答は捨てる(誤モデル保存を防ぐ)
        if (force && (chrome.runtime.lastError || !res || !res.ok)) { // 応答なし: 表示中の一覧を残して失敗を出す
          row.classList.remove("hidden");
          $("model-refresh-state").textContent = msg("modelsRefreshFailed", "Could not refresh the model list.");
          return;
        }
        // force の stale / error は取得の失敗。キー未設定の fallback (error なし) は失敗にしない。
        if (force && (res.stale || res.error)) {
          $("model-refresh-state").textContent = res.stale
            ? msg("modelsRefreshStale", "Could not refresh the model list. Showing the previously fetched list.")
            : msg("modelsRefreshBundled", "Could not refresh the model list. Showing the built-in list.");
        }
        const models = (res && res.ok && res.models) ? res.models : [];
        ProviderApi.setReasoningModels(requested, models);
        // 更新で廃止モデルが移行した場合も、effortを実際の選択モデルへ保存する。
        if (res && typeof res.currentModel === "string" && state.settings.models[requested] === modelAtRequest) {
          state.settings.models = { ...state.settings.models, [requested]: res.currentModel };
        }
        row.dataset.provider = requested; // 表示中の provider を記録 (次回切替時の stale 判定に使う)
        row.classList.toggle("hidden", models.length === 0);
        if (models.length) renderModelList(models, state.settings.models[requested]);
        else hideReasoningEffort();
      }
    );
  }

  // 保存したキーで一覧を取得できたかを控える。通信失敗はキーの誤りと区別し、拒否は 401/403 だけ。
  function recordKeyCheck(providerId, key, res) {
    if (!key || key !== state.settings.apiKeys[providerId]) return; // 取得中にキーが変わった
    let verdict = "";
    if (!res || !res.ok || res.stale || res.error) verdict = res && (res.status === 401 || res.status === 403) ? "rejected" : "failed";
    else if (!res.fallback && !KEY_UNCHECKABLE.has(providerId)) verdict = "ok";
    if (!verdict) return;
    popupSession.verified[providerId] = verdict;
    rememberPopup();
    renderProviderList();
  }

  function updateKeyWarning() {
    const p = Providers.get(state.settings.provider);
    const requiresKey = !p || p.requiresKey !== false;
    const hasKey = !requiresKey || Boolean(state.settings.apiKeys && state.settings.apiKeys[state.settings.provider]);
    $("key-warning").classList.toggle("hidden", hasKey);
    $("translate").disabled = !hasKey;
    $("status-retry").disabled = !hasKey; // 再試行も翻訳ボタンと同じ条件
    const supportsPrompt = p && p.batch !== false;
    $("translation-style").disabled = !supportsPrompt;
    // 言い換えはLLMのプロンプトで実現するため NMT では ON にさせない。ただし別PCから同期された ON を
    // 戻せるよう、ON のときはチェックを外す操作だけ許可する。
    $("rewrite-mode").disabled = !supportsPrompt && state.settings.rewriteMode !== true;
    $("rewrite-style").disabled = !supportsPrompt;
    const custom = state.settings.translationStyle === "custom";
    $("custom-prompt-row").classList.toggle("hidden", !custom);
    $("custom-prompt").disabled = !supportsPrompt || !custom;
    renderActiveService();
  }

  // ---- 翻訳タブ: 使用中のサービス / モデル ----
  const modelNames = new Map(); // "provider:modelId" -> 公式表示名 (一覧を受け取るまではモデル ID を出す)
  function renderActiveService() {
    const id = state.settings.provider;
    const p = Providers.get(id);
    if (!p) return;
    const model = p.batch === false ? "" : state.settings.models[id];
    const service = $(`pname-${id}`).textContent || p.label; // API タブのカードと同じ名前
    const name = model ? `${service} / ${modelNames.get(`${id}:${model}`) || model}` : service;
    $("active-service-name").textContent = msg("activeService", "In use: {service}").replace("{service}", () => name);
    $("active-service").classList.remove("hidden");
    $("active-service-note").classList.toggle("hidden", p.batch !== false);
    // キー未設定の警告には API 設定への導線があるので、その間はこちらのボタンを出さない。
    const missingKey = p.requiresKey !== false && !(state.settings.apiKeys && state.settings.apiKeys[id]);
    $("active-service-change").classList.toggle("hidden", Boolean(missingKey));
  }

  function selectProvider(id) {
    if (id === state.settings.provider) {
      if (shownProvider() !== id) toggleProviderCard(id); // 別のカードを開いていたら使用中へ戻す
      return;
    }
    openProviderId = null;
    save({ provider: id }, () => {
      renderProviderList();
      updateKeyWarning();
      loadModels(false);
    });
  }

  // ---- キータブ ----
  // キー入力欄 (#key-<id>) と取得リンク (#link-<id>) は Providers.ids を走査して一括配線する。
  // provider 追加時に個別の id 列挙を増やさず済む。要素が無い provider (例: mymemory はリンク無し) はガードでスキップ。
  function setLinks() {
    Providers.ids.forEach((id) => {
      const a = $(`link-${id}`);
      const p = Providers.get(id);
      if (a && p && p.keyUrl) a.href = p.keyUrl;
    });
  }
  function reflectKeys() {
    const keys = (state.settings && state.settings.apiKeys) || {};
    Providers.ids.forEach((id) => {
      const inp = $(`key-${id}`);
      if (inp && !settingsDrafts.has(`key-${id}`)) inp.value = keys[id] || "";
    });
  }
  // API キー欄はフォーカスが外れたら(blur)自動保存する。保存できたらその欄に緑チェックを一瞬出す。
  function flashSaved(id) {
    announceSaved("api"); // 緑チェック (.saved-mark) は aria-hidden なので、支援技術へは live region で伝える
    const kf = $(id).closest(".provider-card");
    const mark = kf && kf.querySelector(".saved-mark");
    if (!mark) return;
    mark.classList.add("is-saved");                 // pop イン
    window.clearTimeout(mark._t);
    mark._t = window.setTimeout(() => mark.classList.remove("is-saved"), 1300); // 一瞬出して自動で消す
  }
  // popup は外側クリックで閉じ、blur を経ないことがあるので、入力が止まった時点でも保存する。
  const AUTOSAVE_DELAY_MS = 1000;
  const autosaveFlushers = []; // pagehide で未保存分を送る
  // saved: 保存済みの値 / toPatch: 保存する差分 / onSaved: 保存成功のたび /
  // onSettle: 欄を離れて保存値が確定したとき / onLeaveChanged: 値を変えて欄を離れたとき 1 回。
  function bindAutosave(id, { saved, toPatch, onSaved, onSettle, onLeaveChanged, onInput }) {
    const input = $(id);
    let timer = null, sending = null, changed = false;
    // 入力中の欄は draft のままにして、保存値 (trim 後) を書き戻させない。
    const settle = () => {
      settingsDrafts.delete(id);
      if (onSettle) onSettle(input);
    };
    const commit = (leaving) => {
      window.clearTimeout(timer);
      // 入力されていない欄は保存しない (反映前の空欄で保存済みの値を空文字に上書きしない)
      if (!settingsDrafts.has(id)) return sending ? sending.promise : Promise.resolve(true);
      const value = input.value, trimmed = value.trim();
      if (sending && sending.trimmed === trimmed) return sending.promise;
      if (trimmed === saved()) { // 変化なしは保存もチェック表示もしない
        if (leaving) settle();
        return Promise.resolve(true);
      }
      changed = true;
      const promise = save(toPatch(value), () => {
        if (input.value === value && document.activeElement !== input) settle();
        if (onSaved) onSaved();
      });
      sending = { trimmed, promise };
      promise.then(() => { if (sending && sending.promise === promise) sending = null; });
      return promise;
    };
    input.addEventListener("input", () => {
      if (onInput) onInput();
      settingsDrafts.add(id);
      window.clearTimeout(timer);
      timer = window.setTimeout(() => commit(false), AUTOSAVE_DELAY_MS);
    });
    input.addEventListener("blur", () => commit(true).then((ok) => {
      if (ok && changed) { changed = false; onLeaveChanged(); }
    }));
    autosaveFlushers.push(() => commit(false));
  }
  function bindKeyAutosave() {
    Providers.ids.forEach((provider) => {
      const elId = `key-${provider}`;
      if (!$(elId)) return;
      bindAutosave(elId, {
        saved: () => (state.settings.apiKeys && state.settings.apiKeys[provider]) || "",
        toPatch: (value) => ({ apiKeys: { [provider]: value.trim() } }),
        onSaved: () => {
          flashSaved(elId);
          renderProviderList();
          updateKeyWarning();
        },
        // 書き換えたキーは未確認 (保存の応答前に閉じても古い確認結果を残さない)
        onInput: () => forgetKeyCheck(provider),
        // 途中の文字列で取得しないよう、モデル一覧は欄を離れてから取得する (開いているサービスのキー変更時)。
        onLeaveChanged: () => { if (provider === shownProvider()) loadModels(true); },
      });
    });
  }

  // ---- 共通 ----
  function reflectStyleLanguage() {
    const japanese = state.settings.targetLang === "ja";
    // 方言・ギャル文字は日本語専用なので、翻訳先が日本語のときだけ選択肢に出す。
    // option の id (style-osaka 等) は popup.html の固定 id。一覧は SettingsSchema.JAPANESE_ONLY_STYLES を正本にする。
    // 言い換えスタイルの方言・ギャル文字 (rewrite-style-osaka 等) も同じ規則で出し分ける。
    for (const style of SettingsSchema.JAPANESE_ONLY_STYLES) {
      for (const id of [`style-${style}`, `rewrite-style-${style}`]) {
        $(id).hidden = !japanese;
        $(id).disabled = !japanese;
      }
    }
    // 保存値は保持し、表示だけ既定へ倒す (翻訳先を日本語へ戻すとそのまま有効になる。providers も同じく mild/natural 扱い)。
    const style = state.settings.translationStyle;
    $("translation-style").value = !japanese && SettingsSchema.JAPANESE_ONLY_STYLES.includes(style) ? "natural" : style;
    const rewriteStyle = state.settings.rewriteStyle;
    $("rewrite-style").value = !japanese && SettingsSchema.JAPANESE_ONLY_STYLES.includes(rewriteStyle) ? "mild" : rewriteStyle;
  }

  // 言い換えモードの表示。言い換えは翻訳への追加処理なので、翻訳元/翻訳先/翻訳スタイルの欄は ON/OFF で変えない。
  // 言い換えスタイル欄は ON のときだけ出す (OFF では使わない設定なので隠す。保存値は保持する)。
  function reflectRewriteMode() {
    const on = state.settings.rewriteMode === true;
    $("rewrite-mode").checked = on;
    $("rewrite-style-row").classList.toggle("hidden", !on);
  }

  function reflect() {
    $("source").value = state.settings.sourceLang;
    $("target").value = state.settings.targetLang;
    reflectStyleLanguage();
    reflectRewriteMode();
    if (!settingsDrafts.has("custom-prompt")) $("custom-prompt").value = state.settings.customPrompt;
    $("sync-settings").checked = state.settings.syncSettings === true;
    $("auto-translate").checked = Boolean(state.settings.autoTranslate);
    $("persistent-cache").checked = state.settings.persistentTranslationCache === true;
    const fabOn = state.settings.showFab === true; // 既定 OFF (normalize 済みでも向きを合わせて明示 ON のみ点灯)
    $("show-fab").checked = fabOn;
    // 不透明度スライダー: 乗数(0.2〜1.0)→パーセント表示。FAB 非表示のときは操作不可にして淡くする
    const opPct = Math.round((typeof state.settings.fabOpacity === "number" ? state.settings.fabOpacity : 1) * 100);
    if (!settingsDrafts.has("fab-opacity")) {
      $("fab-opacity").value = String(opPct);
      $("fab-opacity-val").textContent = opPct + "%";
    }
    $("fab-opacity").disabled = !fabOn;
    $("show-img-btn").checked = state.settings.showImageButton === true;
    $("sel-mode").value = state.settings.selectionMode === "inline" ? "inline" : "bubble";
    if (!settingsDrafts.has("auto-translate-blacklist")) {
      blacklistBaseline = AutoTranslateBlacklist.normalize(state.settings.autoTranslateBlacklist);
      $("auto-translate-blacklist").value = blacklistBaseline.join("\n");
      renderBlacklistIssues();
    }
    renderProviderList();
    $("qt-source").value = state.settings.quickSourceLang;
    $("qt-target").value = state.settings.quickTargetLang;
    updateKeyWarning();
    reflectKeys();
    updateQtDir();
    loadModels(false);
  }

  let pendingSave = Promise.resolve(); // 直近の save() の storage 確定を待つための promise
  let saveRevision = 0;
  let hasSavedSettings = false;
  const settingsDrafts = new Set(); // 再描画で未保存の入力を上書きしない
  let blacklistSaveTimer = null;
  let blacklistBaseline = [];

  // 保存結果の表示先は、操作したタブの中に置く (翻訳タブの #status だけでは、API・クイック翻訳タブの失敗が見えない)。
  // 除外リストは saveBlacklist が自分の #blacklist-save-state へ出す。それ以外 (翻訳タブの各設定) は従来どおり #status。
  const SAVE_AREAS = [
    { id: "api", keys: ["provider", "apiKeys", "models", "reasoningEfforts"] },
    { id: "quick", keys: ["quickSourceLang", "quickTargetLang"] },
    { id: "blacklist", keys: ["autoTranslateBlacklistChanges"] },
  ];
  const saveAreaOf = (patch) => (SAVE_AREAS.find((a) => a.keys.some((k) => Object.hasOwn(patch, k))) || { id: "translate" }).id;
  const saveFailedText = () => msg("settingsSaveFailed", "Could not save settings. Check browser sync and storage limits, then try again.");
  let savedAnnounceTimer = null;
  function setSaveState(area, text, isError) {
    const el = $(`${area}-save-state`);
    if (!el) return;
    el.classList.toggle("is-error", isError);
    el.textContent = text;
    if (isError && el.scrollIntoView) el.scrollIntoView({ block: "nearest" }); // キー欄が画面外でも失敗が見える位置へ
  }
  // キー保存成功の「保存済み」を支援技術へ伝える (視覚的には .saved-mark が担う)。失敗表示は上書きしない。
  function announceSaved(area) {
    setSaveState(area, msg("optSaved", "Saved"), false);
    window.clearTimeout(savedAnnounceTimer);
    savedAnnounceTimer = window.setTimeout(() => {
      if (!$(`${area}-save-state`).classList.contains("is-error")) setSaveState(area, "", false);
    }, 1300);
  }
  function reportSaveFailure(area) {
    if (area === "blacklist") return;
    if (area === "translate") setStatus(saveFailedText(), "failed");
    else setSaveState(area, saveFailedText(), true);
  }
  function clearSaveFailure(area) {
    if (area === "blacklist") return;
    if (area === "translate") {
      if ($("status").textContent === saveFailedText()) setStatus(""); // 翻訳の進捗・結果の文言は消さない
    } else setSaveState(area, "", false);
  }
  function save(patch, after) {
    saveRevision++;
    const area = saveAreaOf(patch);
    const previous = state.settings;
    state.settings = SettingsSchema.mergePatch(state.settings, patch); // 楽観更新 (UI 即応)
    // 全体ではなく patch (変更分) だけ送り、background が保管値にマージする (他経路の変更を巻き戻さない)
    pendingSave = new Promise((resolve) => {
      chrome.runtime.sendMessage({ action: Actions.APPLY_SETTINGS, patch }, (res) => {
        const failed = chrome.runtime.lastError || !res || !res.ok;
        if (res && res.settings) {
          state.settings = res.settings;
          hasSavedSettings = true;
          if (!failed) reflectKeys(); // 保存済みキーを、入力中でない欄へ反映する (失敗時は再試行用に入力を残す)
        }
        else if (failed) {
          for (const key of Object.keys(patch)) state.settings[key] = previous[key];
        }
        if (failed) {
          restoreSavedControls(patch);
          reportSaveFailure(area);
        } else {
          clearSaveFailure(area); // 後続の保存が成功したら、そのタブの古い失敗表示は消す
          if (after) after();
        }
        resolve(!failed);
      });
    });
    return pendingSave;
  }

  async function reflectAfterSaves(initialSettings) {
    // 待っている間に追加された保存も確定してから、現在値で再描画する。
    let saving;
    do {
      saving = pendingSave;
      await saving;
    } while (saving !== pendingSave);
    // 保存応答があればそちらを優先。未操作・保存通信失敗時だけ初期読込値を使う。
    if (initialSettings && !hasSavedSettings) state.settings = initialSettings;
    reflect();
  }

  // 失敗した操作子だけを保存値へ戻す。キーと除外リストの入力は再試行用に残す。
  function restoreSavedControls(patch) {
    const s = state.settings;
    for (const [key, id] of Object.entries({ syncSettings: "sync-settings", autoTranslate: "auto-translate",
      persistentTranslationCache: "persistent-cache", showFab: "show-fab", showImageButton: "show-img-btn" })) {
      if (Object.hasOwn(patch, key)) $(id).checked = s[key] === true;
    }
    // translationStyle はここで直接代入しない。翻訳先が日本語以外で保存値が方言・ギャル文字のとき、
    // 直接代入すると非表示・無効の option が選ばれた表示になるため、下の reflectStyleLanguage() で
    // 言語別の表示規則 (方言は natural で表示) を通して戻す。
    for (const [key, id] of Object.entries({ sourceLang: "source", targetLang: "target", selectionMode: "sel-mode",
      quickSourceLang: "qt-source", quickTargetLang: "qt-target" })) {
      if (Object.hasOwn(patch, key)) $(id).value = s[key];
    }
    if (Object.hasOwn(patch, "fabOpacity")) {
      const percent = Math.round(s.fabOpacity * 100);
      $("fab-opacity").value = String(percent);
      $("fab-opacity-val").textContent = percent + "%";
    }
    if (Object.hasOwn(patch, "showFab")) $("fab-opacity").disabled = !s.showFab;
    if (["provider", "models", "reasoningEfforts"].some(key => Object.hasOwn(patch, key))) {
      renderProviderList();
      updateKeyWarning();
      loadModels(false);
    }
    if (Object.hasOwn(patch, "translationStyle")) updateKeyWarning();
    if (["targetLang", "translationStyle", "rewriteStyle"].some(key => Object.hasOwn(patch, key))) reflectStyleLanguage();
    if (Object.hasOwn(patch, "rewriteMode")) {
      reflectRewriteMode();
      updateKeyWarning();
    }
    if (["quickSourceLang", "quickTargetLang"].some(key => Object.hasOwn(patch, key))) updateQtDir();
  }

  async function saveBlacklist() {
    if (blacklistSaveTimer) { window.clearTimeout(blacklistSaveTimer); blacklistSaveTimer = null; }
    const input = $("auto-translate-blacklist");
    const submittedText = input.value;
    // 保存されない行がある間は、入力を消さないよう正規化後の表示へ書き戻さない
    const dropped = renderBlacklistIssues();
    const submitted = AutoTranslateBlacklist.normalize(input.value);
    const before = new Set(blacklistBaseline), after = new Set(submitted);
    const autoTranslateBlacklistChanges = {
      add: submitted.filter(rule => !before.has(rule)), remove: blacklistBaseline.filter(rule => !after.has(rule)),
    };
    setBlacklistState(msg("blacklistSaving", "Saving…"), "pending");
    const saved = await save({ autoTranslateBlacklistChanges }, () => {
      // blur後だけ正規化済みの表示へ揃える。入力中はカーソル位置を動かさない。
      if (!dropped && document.activeElement !== input && input.value === submittedText) {
        settingsDrafts.delete("auto-translate-blacklist");
        blacklistBaseline = AutoTranslateBlacklist.normalize(state.settings.autoTranslateBlacklist);
        input.value = blacklistBaseline.join("\n");
        renderBlacklistIssues(); // 書き直しで行番号が詰まる
      } else {
        blacklistBaseline = submitted;
      }
      setBlacklistState(msg("blacklistSaved", "Saved"));
    });
    if (!saved) setBlacklistState(saveFailedText(), "error");
    return saved;
  }

  // 除外リストの行ごとの警告 (どの行にも一致しない・全サイトが止まる・保存されない)。保存されない行があれば true。
  const BLACKLIST_ISSUE_TEXT = {
    invalid: ["blacklistIssueInvalid", "Line {line} “{rule}”: matches no site. Check the spelling."],
    port: ["blacklistIssuePort", "Line {line} “{rule}”: matches no site. A port number (:) cannot be used."],
    all: ["blacklistIssueAll", "Line {line} “{rule}”: stops auto-translate on every site."],
    tooLong: ["blacklistIssueTooLong", "Line {line} “{rule}”: not saved. It is longer than 1,000 characters."],
    limit: ["blacklistIssueLimit", "Line {line} “{rule}”: not saved. Up to 500 rules can be saved."],
  };
  function renderBlacklistIssues() {
    const input = $("auto-translate-blacklist");
    const issues = AutoTranslateBlacklist.inspect(input.value);
    const list = $("blacklist-issues");
    list.replaceChildren();
    issues.slice(0, 5).forEach(({ line, rule, reason }) => {
      const item = document.createElement("li");
      const [key, fallback] = BLACKLIST_ISSUE_TEXT[reason];
      const shown = rule.length > 40 ? `${rule.slice(0, 40)}…` : rule;
      item.textContent = msg(key, fallback).replace("{line}", () => formatNumber(line)).replace("{rule}", () => shown);
      list.appendChild(item);
    });
    if (issues.length > 5) {
      const more = document.createElement("li");
      more.textContent = msg("blacklistIssueMore", "{count} more lines to check").replace("{count}", () => formatNumber(issues.length - 5));
      list.appendChild(more);
    }
    list.classList.toggle("hidden", issues.length === 0);
    input.setAttribute("aria-invalid", issues.some((issue) => issue.reason !== "all") ? "true" : "false");
    return issues.some((issue) => issue.dropped);
  }

  // 除外リストの状態表示。成功の文言は数秒で消し、失敗と保存中は残す。
  let blacklistStateTimer = 0;
  function setBlacklistState(text, tone) {
    const el = $("blacklist-save-state");
    window.clearTimeout(blacklistStateTimer);
    el.classList.toggle("is-error", tone === "error");
    el.textContent = text;
    if (!tone) blacklistStateTimer = window.setTimeout(() => { el.textContent = ""; }, 4000);
  }

  async function addCurrentSiteToBlacklist() {
    const button = $("blacklist-add-current");
    button.disabled = true;
    try {
      // textarea の blur/debounce 保存が先に始まっていたら、その確定後の入力へ追記する。
      if (blacklistSaveTimer) { window.clearTimeout(blacklistSaveTimer); blacklistSaveTimer = null; }
      await pendingSave;
      const tab = await getActiveTab();
      const site = AutoTranslateBlacklist.sitePattern(tab && tab.url);
      if (!site) {
        setBlacklistState(msg("blacklistCurrentSiteUnavailable", "Only http and https pages can be added"), "error");
        return false;
      }

      const input = $("auto-translate-blacklist");
      const current = AutoTranslateBlacklist.normalize(input.value);
      if (current.includes(site)) {
        setBlacklistState(msg("blacklistCurrentSiteAdded", "Current site added"));
        return true;
      }
      if (current.length >= AutoTranslateBlacklist.maxEntries) {
        setBlacklistState(msg("blacklistFull", "The list is full (500 rules). Delete a line first."), "error");
        return false;
      }
      // 入力中の行 (無効な行も) は残して末尾へ足す
      const kept = input.value.replace(/\s+$/, "");
      input.value = kept ? `${kept}\n${site}` : site;
      settingsDrafts.add("auto-translate-blacklist");
      const saved = await saveBlacklist();
      if (saved) setBlacklistState(msg("blacklistCurrentSiteAdded", "Current site added"));
      return saved;
    } finally {
      button.disabled = false;
    }
  }

  // 翻訳の開始・中止・復元のたびに進め、後から解けた古い開始が中止を上書きしないようにする
  let translateSeq = 0;
  // 自動翻訳トグルに合わせて現在のページを翻訳する / 原文へ戻す
  function applyAutoTranslate(on, tabId) {
    const seq = ++translateSeq;
    setStatus(on ? msg("statusStarting", "Starting…") : "", on ? "busy" : undefined);
    chrome.runtime.sendMessage({ action: on ? Actions.TRANSLATE_PAGE : Actions.RESTORE_PAGE, tabId }, (res) => {
      if (!on || seq !== translateSeq) return;
      if (!res || !res.ok) setStatus(injectErrorText(res), "error");
      else if (res.blacklisted || res.autoTranslateDisabled || res.superseded) setStatus(""); // 進捗は届かない
    });
  }

  // 永続キャッシュを OFF にした後、端末の保存分が消えたかを確かめて行の中で知らせる
  async function reportCacheRemoval(turnedOff) {
    const note = $("persistent-cache-status");
    note.textContent = "";
    if (!turnedOff) return;
    let removed = false;
    try {
      const data = await chrome.storage.local.get(StorageKeys.PERSISTENT_TRANSLATION_CACHE);
      removed = data[StorageKeys.PERSISTENT_TRANSLATION_CACHE] === undefined;
    } catch (_e) { /* 確かめられないときは消したと言わない */ }
    note.textContent = removed ? msg("cacheRemoved", "The saved translation cache was deleted.")
      : msg("cacheRemoveUnconfirmed", "Could not confirm that the saved cache was deleted. Turn this on and off again.");
  }

  async function getActiveTab() {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    return tab;
  }
  // tone: "error" = 翻訳の失敗 (再試行ボタン付き) / "failed" = その他の失敗 / "busy" = 翻訳中 (中止ボタン付き) / 省略 = 通常表示。
  // spoken = 読み上げる文言。件数の更新は件数なしを渡し、文言が変わらないので再読み上げしない。
  const setStatus = (t, tone, spoken = t) => {
    $("status").textContent = t || "";
    if ($("status-announce").textContent !== (spoken || "")) $("status-announce").textContent = spoken || "";
    $("status-box").classList.toggle("is-error", Boolean(t) && (tone === "error" || tone === "failed"));
    $("status-retry").classList.toggle("hidden", tone !== "error");
    $("status-cancel").classList.toggle("hidden", tone !== "busy");
  };
  // このタブが訳文か原文か。分からないとき ("") は出さない。同じ値では書き直さない (復元の案内を残す)。
  let pageState = "";
  let pageStateSeen = false; // 進捗が届いた後の問い合わせ応答は古いので使わない
  function showPageState(value) {
    pageStateSeen = true;
    if (value === pageState) return;
    pageState = value;
    const line = $("page-state");
    line.textContent = value === "translated" ? msg("pageStateTranslated", "This tab is showing the translation")
      : value === "original" ? msg("pageStateOriginal", "This tab is showing the original text") : "";
    line.classList.toggle("hidden", !value);
  }
  const translatingText = (count) => {
    const label = msg("statusTranslating", "Translating…");
    if (!count) return label;
    return `${label} ${msg("statusReplaced", "{count} replaced").replace("{count}", formatNumber(count))}`;
  };

  let activeTabId = null; // 翻訳中の表示はこのタブの通知だけを使う
  async function startPageTranslate() {
    const seq = ++translateSeq;
    const tab = await getActiveTab();
    if (!tab || seq !== translateSeq) return;
    activeTabId = tab.id;
    setStatus(msg("statusStarting", "Starting…"), "busy");
    await pendingSave; // 直前の言語/provider 変更が storage に確定してから翻訳する (古い設定での初回実行を防ぐ)
    if (seq !== translateSeq) return; // 保存待ちの間に中止・復元された
    chrome.runtime.sendMessage({ action: Actions.TRANSLATE_PAGE, tabId: tab.id, manual: true }, (res) => {
      if (seq !== translateSeq) return;
      if (!res || !res.ok) setStatus(injectErrorText(res), "error");
    });
  }

  // 中止と「原文に戻す」は fab の読み込み中クリックと同じ RESTORE_PAGE
  async function restoreActivePage() {
    translateSeq++;
    const tab = await getActiveTab();
    if (!tab) return;
    chrome.runtime.sendMessage({ action: Actions.RESTORE_PAGE, tabId: tab.id });
    setStatus("");
  }

  // SW が集約した進捗を状態欄へ出す。"翻訳中" は done / error / 復元が届くまで残す。
  function showProgress(m) {
    // 別タブ (自動翻訳など) の通知は出さない。再試行は操作中のタブを翻訳するので、失敗も混ぜない。
    if (m.tabId !== activeTabId) return;
    if (m.state === "progress") setStatus(translatingText(0), "busy");
    else if (m.state === "count") setStatus(translatingText(m.count), "busy", translatingText(0));
    else if (m.state === "done") setStatus(m.partial ? msg("statusPartial", "Some text could not be translated. Shorten it or wait and retry.") : msg("statusDone", "Done"));
    else if (m.state === "error") setStatus(errorText(m.detail), "error");
    else if (m.state === "restored") setStatus("");
    else if (m.state === "skipped") setStatus(msg("statusSameLang", "Page is already in the target language"));
    // 翻訳中と失敗後 (一部だけ訳文のことがある) は出さない
    if (m.state === "done") showPageState("translated");
    else if (m.state === "restored" || m.state === "skipped") showPageState("original");
    else showPageState("");
  }

  // 翻訳エラーの「理由」を可読な文言にする。translator から届く fatal detail
  // ({error, status, message}) を見て、キー未設定 / キー無効(401/403) / HTTP+本文 / 通信失敗 を出し分ける。
  // 原因 (どのサービスの何が起きたか) を一目で分かるようにし、ただの「エラー」表示で詰まないようにする。
  function errorText(detail) {
    const generic = msg("statusError", "Error");
    if (!detail || typeof detail !== "object") return generic;
    // 失敗元プロバイダは detail.provider を優先採用する (翻訳中にサービスを切り替えても、実際に失敗したプロバイダ名で表示する)。
    // detail.provider が無いとき (旧経路) は現在選択中のプロバイダで代替して従来挙動を保つ。
    const provId = (detail && detail.provider) || (state.settings && state.settings.provider);
    const prov = provId && Providers.get(provId);
    const pfx = prov ? `${prov.label}: ` : "";
    if (detail.error === "no_api_key") return pfx + msg("statusNoKey", "API key is not set");
    if (detail.error === "network") return pfx + msg("statusNetwork", "Network error");
    if (detail.error === "http") {
      if (detail.status === 401 || detail.status === 403) return pfx + msg("statusBadKey", "API key is invalid or unauthorized");
      if (detail.status === 429) {
        // 無料枠の 1 日上限 (RPD) / 残高切れは「待っても並列を下げても解けない」ので専用表示にする。
        // 判定語は content の quotaScope と共有する (TranslationBatch.isDailyQuotaMessage)。popup は従来どおり
        // per-minute を先に除外せず、この語を含めば専用表示にする (表示条件は変えない)。
        if (TranslationBatch.isDailyQuotaMessage(detail.message)) return pfx + msg("statusQuotaDaily", "API quota reached (free daily limit or out of credit). Wait, upgrade, or switch provider.");
      }
      let reason = "";
      if (detail.message) {
        // Gemini/各社のエラー本文は {"error":{"message":"..."}} 形式が多い。message だけ抜く (無ければ生文字列)。
        try { reason = (JSON.parse(detail.message).error || {}).message || ""; } catch (_e) { reason = String(detail.message); }
      }
      reason = reason ? ` — ${reason.slice(0, 160)}` : "";
      return pfx + (detail.status ? `HTTP ${detail.status}` : generic) + reason;
    }
    return pfx + generic;
  }

  // 注入失敗 (not_injectable) の理由を出す。ローカル HTML (file://) はブラウザ側の「ファイルの URL への
  // アクセスを許可する」が OFF だと content script を注入できず、chrome:// / ストア等も同じ経路で失敗する。
  // tab.url は file:// への権限が無いと隠されて判別できないため、両方を 1 文で案内する
  // (ただの「エラー」表示にすると拡張の不具合と誤解され、file アクセスの設定手順に辿り着けない)。
  function injectErrorText(res) {
    if (!res || res.error !== "not_injectable") return msg("statusError", "Error");
    return msg("statusNotInjectable", "This page cannot be translated. For a local file, allow file URL access for this extension in the browser's extension settings, then reload the page.");
  }

  // ---- クイック翻訳 (専用の翻訳元⇄翻訳先で TRANSLATE_BATCH に 1 件投げる) ----
  function updateQtDir() {
    // 翻訳先の選択肢に auto は無いので、翻訳元が auto の間は入れ替えボタンを無効にし、理由をツールチップで示す。
    const swapBtn = $("qt-swap");
    if (swapBtn && state.settings) {
      const isAuto = state.settings.quickSourceLang === "auto";
      swapBtn.disabled = isAuto;
      const label = isAuto
        ? msg("qtSwapAutoTitle", "Cannot swap while the source language is set to auto-detect")
        : msg("qtSwapTitle", "Swap source and target languages");
      swapBtn.title = label;
      swapBtn.setAttribute("aria-label", label);
    }
  }
  // 翻訳元/翻訳先の変更でクイック翻訳を訳し直すフック (実体は setupQuickTranslate が差す)。
  // 入力済みのまま言語を切り替えると、run() を呼ぶ経路が入力イベントしか無く旧言語の訳文が残るため。
  let rerunQuickTranslate = () => {};
  // ---- 開き直し用の一時状態 (storage.session。ブラウザ終了で消える。読み書きに失敗しても操作は続ける) ----
  // result = 表示できた訳文と、その入力・言語・サービス。verified = キーの確認結果 (キーそのものは持たない)。
  const popupSession = { tab: "translate", input: "", result: null, verified: {} };
  let sessionLoaded = Promise.resolve();
  let tabChosen = false; // 読み込みより先に利用者がタブを選んだら戻さない
  let showStoredResult = () => {};
  let refreshQuickControls = () => {}; // 文字数とボタンの有効・無効
  function rememberPopup() {
    try {
      chrome.storage?.session?.set({ [StorageKeys.POPUP_SESSION]: popupSession })?.catch(() => {});
    } catch (_e) { /* context 失効 */ }
  }
  async function readPopupSession() {
    try {
      const data = await chrome.storage.session.get(StorageKeys.POPUP_SESSION);
      return (data && data[StorageKeys.POPUP_SESSION]) || null;
    } catch (_e) { return null; }
  }
  function forgetKeyCheck(providerId) {
    if (!popupSession.verified[providerId]) return;
    delete popupSession.verified[providerId];
    rememberPopup();
    renderProviderList();
  }
  // ---- 発音 (Web Speech API speechSynthesis。Chrome/Firefox 両対応・権限追加不要) ----
  // クイック翻訳の入力欄・訳文欄の読み上げボタンを結線し、停止関数を返す (クリア時に呼ぶ)。
  // 再生状態はここで閉じ、ボタンの有効・無効は updateButtons が `.speaking` クラスを DOM から読んで決める。
  function setupQuickSpeech(inEl, outEl, updateButtons) {
    const speakInBtn = $("qt-speak-in"), speakOutBtn = $("qt-speak-out");
    let speakingBtn = null;   // 再生中ボタン (同じボタン再クリックで停止)
    let speakGeneration = 0;  // 停止/新規再生のたびに進める世代。auto 言語推定の await 中に停止された古い処理が発話を始めるのを防ぐ
    // speechSynthesis は BCP47 を期待する。設定の言語コードのうち地域が要る中国語だけ写像する
    const bcp47 = (code) => (code === "zh-Hans" ? "zh-CN" : code === "zh-Hant" ? "zh-TW" : code);
    function stopSpeak() {
      speakGeneration++;
      try { window.speechSynthesis.cancel(); } catch (_e) { /* noop */ }
      if (speakingBtn) speakingBtn.classList.remove("speaking");
      speakingBtn = null;
      updateButtons();
    }
    async function speak(btn, text, langCode) {
      if (!("speechSynthesis" in window) || !text) return;
      if (speakingBtn === btn) { stopSpeak(); return; }
      stopSpeak();
      const myGeneration = speakGeneration;
      // 言語推定の await 前に「再生中」を確定させる (推定中の再クリック/クリアでも停止対象になる)
      speakingBtn = btn;
      btn.classList.add("speaking");
      let lang = langCode;
      if (!lang || lang === "auto") {
        // 翻訳元 auto は実テキストから言語を推定 (translator.js の detectPageLang と同じ CLD)
        try {
          const d = await new Promise((resolve) => chrome.i18n.detectLanguage(text, resolve));
          const top = d && d.languages && d.languages[0];
          lang = top && top.language;
        } catch (_e) { /* 推定失敗はエンジン既定音声に任せる */ }
      }
      if (myGeneration !== speakGeneration || speakingBtn !== btn) return; // 推定待ちの間に停止/別再生が始まった → 発話しない
      const u = new SpeechSynthesisUtterance(text);
      if (lang && lang !== "auto") u.lang = bcp47(Lang.normalizeCode(lang) || lang);
      u.onend = u.onerror = () => {
        if (myGeneration === speakGeneration && speakingBtn === btn) { btn.classList.remove("speaking"); speakingBtn = null; updateButtons(); }
      };
      window.speechSynthesis.speak(u);
    }
    if (speakInBtn) speakInBtn.addEventListener("click", () => speak(speakInBtn, inEl.value.trim(), state.settings && state.settings.quickSourceLang));
    if (speakOutBtn) speakOutBtn.addEventListener("click", () => {
      if (outEl.classList.contains("err")) return; // エラーメッセージは読み上げない
      speak(speakOutBtn, (outEl.textContent || "").trim(), state.settings && state.settings.quickTargetLang);
    });
    return stopSpeak;
  }

  function setupQuickTranslate() {
    const qt = $("qt"), inEl = $("qt-in"), outEl = $("qt-out");
    const countEl = $("qt-count"), copyBtn = $("qt-copy"), clearBtn = $("qt-clear"), undoBtn = $("qt-undo");
    const MAX = 5000;
    const quickKey = () => JSON.stringify([state.settings.quickSourceLang, state.settings.quickTargetLang, state.settings.provider]);
    const outputText = () => (outEl.classList.contains("err") ? "" : outEl.textContent || "");
    // 対象が無いボタンは押せなくする (読み上げ中は停止のために押せるまま)
    function updateButtons() {
      const speaking = (id) => $(id).classList.contains("speaking");
      clearBtn.disabled = !inEl.value;
      copyBtn.disabled = !outputText();
      $("qt-speak-in").disabled = !inEl.value.trim() && !speaking("qt-speak-in");
      $("qt-speak-out").disabled = !outputText() && !speaking("qt-speak-out");
    }
    // 入力と、その入力に対する訳文があれば控える
    function rememberInput() {
      popupSession.input = inEl.value;
      rememberPopup();
    }
    // 控えた訳文は、入力・言語・サービスが同じときだけ描き直す (API は呼ばない)
    showStoredResult = () => {
      const result = popupSession.result;
      if (outEl.textContent || !result || result.input !== inEl.value.trim() || result.key !== quickKey()) return;
      render(result.text);
    };
    // 「クリア」の取り消し。次に入力するまで残す。
    let cleared = null;
    function dropUndo() {
      cleared = null;
      undoBtn.classList.add("hidden");
    }
    let timer = null, reqId = 0;
    // コピー完了表示の世代。クリックのたび・訳文の描き直しのたびに進め、古い writeText の完了や
    // 古い表示タイマーが新しい状態 (別の訳文・後続のコピー) を「✓ コピー」へ書き換えないようにする
    // (選択バブル selection-translator.js の onCopy と同じ方式)。
    let copySeq = 0;
    const copyLabel = () => msg("qtCopy", "Copy");
    // コピーボタンを通常表示へ戻し、進行中のコピー完了・表示タイマーを無効化する。
    function resetCopy() {
      copySeq++;
      window.clearTimeout(copyBtn._t);
      copyBtn._t = 0;
      copyBtn.classList.remove("done");
      copyBtn.textContent = copyLabel();
    }

    inEl.placeholder = msg("qtPlaceholder", "Type or paste here (does not translate the page)");
    outEl.setAttribute("data-ph", msg("qtOutPlaceholder", "Translation appears here"));

    function setCount() {
      const n = inEl.value.length;
      countEl.textContent = `${formatNumber(n)} / ${formatNumber(MAX)}`;
      countEl.classList.toggle("over", n > MAX);
      updateButtons();
    }
    const retryBtn = $("qt-retry");
    function render(text, isErr, canRetry) {
      resetCopy(); // 訳文が変わったら旧訳文のコピー完了を表示しない
      outEl.classList.toggle("err", Boolean(isErr));
      retryBtn.classList.toggle("hidden", !canRetry);
      outEl.replaceChildren();
      if (text) { const s = document.createElement("span"); s.className = "txt"; s.textContent = text; outEl.appendChild(s); }
      updateButtons();
    }
    function showTranslation(text, input, key) {
      render(text);
      popupSession.result = { input, key, text };
      rememberPopup();
    }
    async function run() {
      const myReq = ++reqId;
      const text = inEl.value.trim();
      if (!text) { qt.classList.remove("busy"); render(""); return; }
      if (text.length > MAX) { qt.classList.remove("busy"); render(msg("qtTooLong", "Over 5,000 characters"), true); return; }
      qt.classList.add("busy");
      retryBtn.classList.add("hidden"); // 再送中は押せないようにする
      // 直前のカード操作 (provider 切替 / 言語変更) の save が storage に確定してから送る。
      // background は保管値で翻訳するため、await せず Ctrl+Enter で debounce を飛ばすと古い設定で訳す恐れがある。
      await pendingSave;
      if (myReq !== reqId) return; // 待っている間に入力が進んで別リクエストになっていたら破棄
      const key = quickKey();
      // texts のみ送る。provider / 言語 / API キーは background が保管値を使う (キーは content/popup に出さない)。
      chrome.runtime.sendMessage({ action: Actions.TRANSLATE_BATCH, texts: [text], quick: true }, (res) => {
        if (myReq !== reqId) return; // 入力が進んで別リクエストになっていたら破棄
        qt.classList.remove("busy");
        if (chrome.runtime.lastError) { render(msg("qtError", "Could not translate"), true, true); return; }
        if (res && res.ok && Array.isArray(res.translations) && res.translations[0]) showTranslation(res.translations[0], text, key);
        else if (res && res.error === "too_long") render(msg("qtLimit", "Too long for this provider — shorten it or pick an LLM provider"), true);
        // 原因が分かる失敗はページ翻訳と同じ文言にする。
        else if (res && ["no_api_key", "network", "http"].includes(res.error)) render(errorText(res), true, true);
        else render(msg("qtError", "Could not translate"), true, true);
      });
    }
    function schedule() {
      dropUndo();
      rememberInput();
      setCount();
      window.clearTimeout(timer);
      reqId++; // debounce 中も、変更前の入力に対する応答を捨てる
      if (!inEl.value.trim()) { qt.classList.remove("busy"); render(""); return; }
      timer = window.setTimeout(run, 550); // debounce
    }

    // 言語切替は明示操作なので debounce せず即訳し直す (run 内の await pendingSave が保存確定を待つので
    // 新しい言語で翻訳される。古い応答は reqId 世代ガードで捨てられる)。
    rerunQuickTranslate = () => {
      if (!inEl.value.trim()) return; // 未入力なら何もしない (空欄で無駄な API 呼び出しをしない)
      window.clearTimeout(timer);
      run();
    };
    retryBtn.addEventListener("click", () => { inEl.focus(); rerunQuickTranslate(); });

    // 翻訳元⇄翻訳先の入れ替え。言語を入れ替えて保存し、表示中の訳文があれば入力欄へ移して逆方向に訳し直す
    // (一般的な翻訳サービスの入れ替えと同じ挙動)。
    $("qt-swap").addEventListener("click", async () => {
      const s = state.settings;
      if (!s || s.quickSourceLang === "auto") return; // 翻訳先に auto は置けない (ボタンも無効化済み)
      const from = s.quickSourceLang, to = s.quickTargetLang;
      // 翻訳中・エラー表示中の出力は現在の入力と対応していないので入力欄へは移さない。
      const translated = (qt.classList.contains("busy") || outEl.classList.contains("err"))
        ? "" : (outEl.textContent || "").trim();
      $("qt-source").value = to;
      $("qt-target").value = from;
      const saving = save({ quickSourceLang: to, quickTargetLang: from });
      updateQtDir();
      // 保存に失敗したら restoreSavedControls が言語欄を戻すので、入力欄も触らず訳し直さない。
      if (!await saving) return;
      if (translated) {
        inEl.value = translated;
        rememberInput();
        setCount();
        render(""); // 古い方向の訳文を残さない (直後の run が新しい訳文を描く)
      }
      rerunQuickTranslate();
    });

    inEl.addEventListener("input", schedule);
    inEl.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === "Enter") { e.preventDefault(); window.clearTimeout(timer); run(); }
    });
    const stopSpeak = setupQuickSpeech(inEl, outEl, updateButtons);

    clearBtn.addEventListener("click", () => {
      if (!inEl.value) return;
      cleared = { input: inEl.value, result: popupSession.result };
      inEl.value = ""; reqId++; window.clearTimeout(timer); qt.classList.remove("busy");
      popupSession.result = null;
      rememberInput();
      setCount(); render(""); stopSpeak(); inEl.focus();
      undoBtn.classList.remove("hidden");
    });
    undoBtn.addEventListener("click", () => {
      if (!cleared) return;
      inEl.value = cleared.input;
      popupSession.result = cleared.result;
      dropUndo();
      rememberInput();
      setCount();
      showStoredResult();
      if (!outEl.textContent) rerunQuickTranslate(); // 控えた訳文が無い (応答前に消した・失敗した) ときは訳し直す
      inEl.focus();
    });
    // writeText は Promise を返し、権限拒否・フォーカス喪失・clipboard 非対応で失敗し得る。完了を待ち、
    // 成功したときだけ「✓ コピー」を出す (旧実装は待たずに成功表示し、reject も未処理のまま残っていた)。
    copyBtn.addEventListener("click", async () => {
      const t = outEl.textContent || "";
      if (!t || outEl.classList.contains("err")) return;
      resetCopy(); // 直前のコピー表示を消し、この操作の世代を確定する
      const my = copySeq;
      try { await navigator.clipboard.writeText(t); } catch (_e) { return; } // 同期例外・reject・clipboard 不在とも失敗扱い
      if (my !== copySeq) return; // 待機中に訳文が変わった / 後続のコピーが始まった
      copyBtn.classList.add("done");
      copyBtn.textContent = msg("qtCopied", "✓ Copied");
      copyBtn._t = window.setTimeout(() => {
        if (my !== copySeq) return; // 前回のタイマーは新しいコピー表示を消さない
        copyBtn.classList.remove("done");
        copyBtn.textContent = copyLabel();
        copyBtn._t = 0;
      }, 1300);
    });
    setCount(); // 初期表示も上限 MAX と表示言語から作る (HTML に上限を直書きしない)
    refreshQuickControls = setCount;
  }

  // 開き直し: タブ・入力・確認結果を戻す。利用者が先に操作した分は上書きしない。
  async function restorePopupSession() {
    const saved = await readPopupSession();
    if (!saved) return;
    popupSession.verified = { ...saved.verified, ...popupSession.verified };
    const input = $("qt-in");
    if (!input.value && saved.input) {
      input.value = popupSession.input = saved.input;
      popupSession.result = saved.result;
      refreshQuickControls();
    }
    if (!tabChosen && saved.tab) switchTab(saved.tab);
    rememberPopup(); // 読み込み前の操作で既定値を書いていても、戻した内容を残す
  }
  async function restoreQuickResult() {
    await sessionLoaded;
    showStoredResult();
    renderProviderList();
  }

  // このタブが訳文か原文かを fab に問い合わせる (ページと寿命が同じ。応答が無ければ分からないので出さない)
  function queryPageState(tabId) {
    chrome.tabs.sendMessage(tabId, { action: Actions.GET_PAGE_STATE }, { frameId: 0 }, (res) => {
      if (chrome.runtime.lastError || !res || pageStateSeen) return;
      if (res.state === "loading") {
        activeTabId = tabId;
        if (!$("status").textContent) setStatus(translatingText(0), "busy");
        return;
      }
      showPageState(res.state === "on" ? "translated" : res.state === "off" ? "original" : "");
    });
  }

  function init() {
    applyI18n();
    setLinks();
    fillLangSelect($("source"), true);
    fillLangSelect($("target"), false);
    fillLangSelect($("qt-source"), true);
    fillLangSelect($("qt-target"), false);
    const showSyncStatus = (value) => {
      const messages = { pending: "settingsSyncPending", error: "settingsSyncError", synced: "settingsSyncSaved" };
      const key = Object.hasOwn(messages, value) ? messages[value] : null;
      $("sync-settings-status").textContent = key ? msg(key, "") : "";
    };
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === "local" && changes[StorageKeys.SETTINGS_SYNC_STATUS]) showSyncStatus(changes[StorageKeys.SETTINGS_SYNC_STATUS].newValue);
    });
    chrome.storage.local.get(StorageKeys.SETTINGS_SYNC_STATUS).then(data => showSyncStatus(data[StorageKeys.SETTINGS_SYNC_STATUS])).catch(() => {});
    getActiveTab().then((tab) => { if (tab) queryPageState(tab.id); });

    // 自タブの直近翻訳エラーも受け取りたいので tabId を添えて状態を取得する。
    // (自動翻訳/FAB でエラーが出た後にこの popup を開くと、揮発した error イベントは逃すが last-error で再表示できる。)
    // 失敗時は最大3回、1秒ずつ間隔を空けて再試行する (Service Worker 起動待ちの取りこぼし対策)。
    const loadState = (attempt) => {
      getActiveTab().then((tab) => {
        activeTabId = tab && tab.id;
        chrome.runtime.sendMessage({ action: Actions.GET_STATE, tabId: tab && tab.id }, async (res) => {
          // lastError を読まないと Chrome が "Unchecked runtime.lastError" を出す。読んだ上で失敗として扱い、再試行へ流す。
          const failed = Boolean(chrome.runtime.lastError) || !res || !res.ok;
          if (!failed) {
            // 操作後の初期応答は古い可能性がある。保存応答を正本にし、初期値を採用しない。
            await reflectAfterSaves(res.settings);
            restoreQuickResult();
            if (saveRevision === 0 && res.lastError) setStatus(errorText(res.lastError), "error"); // 保存エラー表示も巻き戻さない
            else if (res.progress && !$("status").textContent) setStatus(translatingText(res.progress.count), "busy", translatingText(0));
          } else if (attempt < 3) {
            window.setTimeout(() => loadState(attempt + 1), 1000);
          }
        });
      });
    };
    loadState(0);

    document.querySelectorAll(".tab").forEach((t) => {
      t.addEventListener("click", () => { tabChosen = true; switchTab(t.dataset.tab); });
      t.addEventListener("keydown", onTabKeydown);
    });
    moveInk(document.querySelector(".tab.is-active"));

    $("source").addEventListener("change", (e) => save({ sourceLang: e.target.value }));
    $("target").addEventListener("change", (e) => { save({ targetLang: e.target.value }); reflectStyleLanguage(); });
    $("qt-source").addEventListener("change", (e) => { save({ quickSourceLang: e.target.value }); updateQtDir(); rerunQuickTranslate(); });
    $("qt-target").addEventListener("change", (e) => { save({ quickTargetLang: e.target.value }); updateQtDir(); rerunQuickTranslate(); });

    $("translate").addEventListener("click", startPageTranslate);
    $("status-retry").addEventListener("click", () => {
      $("translate").focus(); // 押したボタンは隠れるので、焦点を翻訳ボタンへ移す
      startPageTranslate();
    });
    $("active-service-change").addEventListener("click", () => { tabChosen = true; switchTab("api"); $("tab-api").focus(); });
    $("restore").addEventListener("click", async () => {
      const nothingToRestore = pageState === "original" && !$("status").textContent;
      await restoreActivePage();
      // 戻す訳文が無いと分かっているときは理由を出す (画像などの訳を戻すため、ボタンは押せるまま)
      if (nothingToRestore) {
        const notice = msg("pageAlreadyOriginal", "The text of this page is already the original.");
        $("page-state").textContent = notice;
        $("status-announce").textContent = notice;
      }
    });
    $("status-cancel").addEventListener("click", () => {
      $("translate").focus(); // 押したボタンは隠れるので、焦点を翻訳ボタンへ移す
      restoreActivePage();
    });
    $("warn-keys").addEventListener("click", () => {
      tabChosen = true;
      switchTab("api");
      openProviderId = null;
      renderProviderList();
      loadModels(false);
      const input = $(`key-${state.settings.provider}`);
      input.focus();
      input.scrollIntoView({ block: "center" });
    });
    $("blacklist-open").addEventListener("click", () => {
      tabChosen = true;
      switchTab("blacklist");
      $("blacklist-add-current").focus();
    });
    // プロバイダカードのヘッダクリックで選択 (キー入力欄とは独立。入力は再生成しない)
    document.querySelectorAll(".pc-head").forEach((h) => {
      h.addEventListener("click", () => selectProvider(h.dataset.provider));
      h.addEventListener("keydown", (e) => onRadioKeydown(e, ".pc-head"));
    });
    document.querySelectorAll(".pc-expand").forEach((b) => {
      b.addEventListener("click", () => toggleProviderCard(b.dataset.provider));
    });

    // 全ページ自動翻訳トグル: 永続フラグ(autoTranslate)を保存してから現在ページを翻訳/復元する。
    // ワンショットの「翻訳」ボタン/FAB/右クリックとは独立 — このトグルだけが autoTranslate を変える。
    $("auto-translate").addEventListener("change", async (e) => {
      const on = e.target.checked;
      if (!await save({ autoTranslate: on })) {
        e.target.checked = Boolean(state.settings.autoTranslate);
        return;
      } // 保存の確定を待ってから翻訳/復元
      const tab = await getActiveTab();
      if (tab) applyAutoTranslate(on, tab.id);
    });

    // 翻訳タブに移動した各オプションは変更で即保存する (キー保存ボタンとは独立)
    $("sync-settings").addEventListener("change", async (e) => {
      const checkbox = e.target;
      checkbox.disabled = true;
      await save({ syncSettings: checkbox.checked });
      await reflectAfterSaves(); // 同期待ち中の後続保存も含め、未保存入力を保持して反映する
      checkbox.disabled = false;
    });
    $("translation-style").addEventListener("change", async (e) => {
      const saving = save({ translationStyle: e.target.value });
      updateKeyWarning();
      if (await saving) rerunQuickTranslate();
    });
    // 言い換えモード: rewriteMode だけを保存する。翻訳元/翻訳先/翻訳スタイルは言い換え中もそのまま翻訳に使う。
    $("rewrite-mode").addEventListener("change", (e) => {
      save({ rewriteMode: e.target.checked });
      reflectRewriteMode();
      updateKeyWarning();
    });
    // 言い換えスタイル: rewriteStyle だけを保存する (翻訳スタイルとは独立。翻訳先言語で書かれた文の言い換え方)。
    $("rewrite-style").addEventListener("change", (e) => { save({ rewriteStyle: e.target.value }); });
    // 自動保存では訳し直さない (入力のたびに LLM を呼ばない)。欄を離れたときに訳し直す。
    bindAutosave("custom-prompt", {
      saved: () => state.settings.customPrompt,
      toPatch: (value) => ({ customPrompt: value }),
      onSettle: (input) => { input.value = state.settings.customPrompt; },
      onLeaveChanged: () => rerunQuickTranslate(),
    });
    window.addEventListener("pagehide", () => autosaveFlushers.forEach((flush) => flush()));
    $("persistent-cache").addEventListener("change", async (e) => {
      const checkbox = e.target;
      checkbox.disabled = true; // local cache の load/remove が完了するまで連打で状態を反転させない
      const enabled = checkbox.checked;
      const saved = await save({ persistentTranslationCache: enabled });
      checkbox.checked = state.settings.persistentTranslationCache === true;
      checkbox.disabled = false;
      await reportCacheRemoval(saved && !enabled);
    });
    $("show-fab").addEventListener("change", (e) => { save({ showFab: e.target.checked }); $("fab-opacity").disabled = !e.target.checked; });
    // 不透明度スライダー: input でラベルを即時更新 (保存はせず軽量に), change (ドラッグ確定) で保存する
    $("fab-opacity").addEventListener("input", (e) => {
      settingsDrafts.add("fab-opacity");
      $("fab-opacity-val").textContent = e.target.value + "%";
    });
    $("fab-opacity").addEventListener("change", (e) => {
      const value = e.target.value;
      save({ fabOpacity: Number(value) / 100 }, () => {
        if (e.target.value === value) settingsDrafts.delete("fab-opacity");
      });
    });
    $("sel-mode").addEventListener("change", (e) => save({ selectionMode: e.target.value }));
    $("show-img-btn").addEventListener("change", (e) => save({ showImageButton: e.target.checked }));
    $("auto-translate-blacklist").addEventListener("input", () => {
      settingsDrafts.add("auto-translate-blacklist");
      setBlacklistState(msg("blacklistSaving", "Saving…"), "pending");
      if (blacklistSaveTimer) window.clearTimeout(blacklistSaveTimer);
      blacklistSaveTimer = window.setTimeout(saveBlacklist, 450);
    });
    $("auto-translate-blacklist").addEventListener("blur", saveBlacklist);
    $("blacklist-add-current").addEventListener("click", addCurrentSiteToBlacklist);
    // ショートカット変更: ブラウザのコマンド設定ページを開く。Firefox 137+ は commands.openShortcutSettings (privileged な
    // about:addons は tabs.create で開けない)。無い環境 (Chrome/Edge) は chrome://extensions/shortcuts を tabs.create で開く。
    $("sel-shortcut").addEventListener("click", () => {
      try {
        const opened = typeof chrome.commands?.openShortcutSettings === "function"
          ? chrome.commands.openShortcutSettings()
          : chrome.tabs.create({ url: "chrome://extensions/shortcuts" });
        if (opened && typeof opened.catch === "function") opened.catch(() => { /* noop */ });
      } catch (_e) { /* noop */ }
    });

    // モデル更新ボタン: 明示的にこのときだけ最新モデルを取得する
    $("refresh-models").addEventListener("click", () => loadModels(true));
    $("reasoning-effort").addEventListener("change", (e) => {
      const row = $("reasoning-effort-row");
      const providerId = row.dataset.provider;
      const modelId = row.dataset.model;
      if (!providerId || !modelId || shownProvider() !== providerId || state.settings.models[providerId] !== modelId) return;
      const all = { [providerId]: { [modelId]: e.target.value || null } };
      save({ reasoningEfforts: all }, () => renderReasoningEffort(providerId, modelId, row.dataset.modelName || modelId));
    });

    setupQuickTranslate();
    // 読み込みは書き込みより先に発行する (開いた直後の操作で控えが上書きされる前の値を読む)
    sessionLoaded = restorePopupSession();
    bindKeyAutosave();
    document.querySelectorAll(".toggle").forEach((btn) => {
      btn.addEventListener("click", () => {
        const inp = document.getElementById(btn.getAttribute("data-target"));
        const showing = inp.type === "text";
        inp.type = showing ? "password" : "text";
        btn.textContent = msg(showing ? "optShow" : "optHide", showing ? "Show" : "Hide");
      });
    });

    chrome.runtime.onMessage.addListener((m, sender) => {
      if (!m || m.action !== Actions.TRANSLATION_PROGRESS) return;
      if (sender && sender.tab) return; // content フレーム直送(生)は無視。background が集約した進捗のみ受ける
      // auto-translate トグルは永続 autoTranslate 設定を表す。ワンショット翻訳の進捗で勝手に切り替えない。
      showProgress(m);
    });
  }

  document.addEventListener("DOMContentLoaded", async () => {
    await Localizer.ready;         // 保存済みの UI 言語の読み込みと getMessage の差し替えを待つ
    await Localizer.ensureFresh(); // 拡張の更新後に辞書が古ければ作り直す
    init();
    Localizer.mountLanguageSelect($("uiLanguage")); // 言語切替 (storage.local に保存し、変更後は再読み込み)
  });
})();
