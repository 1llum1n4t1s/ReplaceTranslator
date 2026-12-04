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
  const ICON_ARROW_RIGHT = "M2.5 8h11M9.5 4l4 4-4 4";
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
    switchTab(tabs[next].dataset.tab);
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
    return [id, { card, head: card?.querySelector(".pc-head"), badge: card?.querySelector("[data-badge]"),
      body: card?.querySelector(".pc-body") }];
  }));
  function renderProviderList() {
    const cur = state.settings.provider;
    Providers.ids.forEach((id) => {
      const { card, head, badge } = providerCards.get(id);
      if (!card) return;
      const p = Providers.get(id);
      const requiresKey = p.requiresKey !== false;
      const hasKey = Boolean(state.settings.apiKeys && state.settings.apiKeys[id]);
      const selected = id === cur;
      card.classList.toggle("selected", selected);
      if (head) head.setAttribute("aria-checked", selected ? "true" : "false");

      if (badge) {
        badge.removeAttribute("role");
        badge.removeAttribute("aria-label");
        if (!requiresKey) { badge.className = "pi-badge free"; badge.textContent = msg("badgeFree", "No key"); }
        else if (hasKey) { badge.className = "pi-badge ok"; badge.replaceChildren(svgIcon(ICON_CHECK)); badge.setAttribute("role", "img"); badge.setAttribute("aria-label", msg("badgeKeySet", "API key saved")); }
        else { badge.className = "pi-badge warn"; badge.textContent = msg("badgeKeyRequired", "Key"); }
      }
    });
    placeModelRow();
  }

  // モデル一覧 (#model-row) を選択中プロバイダのカード内 (アコーディオンの中) に移動する。
  // 「そのサービスのキー + モデル」を 1 枚のカードにまとめて見やすくするため。
  // 単一要素を appendChild で移すだけ (id 重複を避け、loadModels の参照 #model-list/#refresh-models も追従する)。
  function placeModelRow() {
    const body = providerCards.get(state.settings.provider)?.body;
    const row = $("model-row");
    if (body && row && row.parentElement !== body) body.appendChild(row);
  }

  // ---- API設定タブ: 動的モデル一覧 (新しい順10件 + コスト相対バー) ----
  function reasoningEffortLabel(value) {
    if (/^budget:\d+$/.test(value)) {
      return `${formatNumber(Number(value.slice("budget:".length)))} ${msg("effortTokenUnit", "tokens")}`;
    }
    const labels = {
      none: ["effortNone", "None"], minimal: ["effortMinimal", "Minimal"], low: ["effortLow", "Low"],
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
    const selectableEfforts = profile.options.filter((effort) => effort !== profile.automatic);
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
    const providerId = state.settings.provider;
    const list = $("model-list");
    list.replaceChildren();
    let maxCost = 0;
    let currentModelName = currentId;
    models.forEach((m) => { if (m.price && m.price.total > maxCost) maxCost = m.price.total; });
    models.forEach((m) => {
      const item = document.createElement("button");
      item.type = "button";
      item.className = "model-item" + (m.id === currentId ? " selected" : "");
      // 単一選択の一覧なので、プロバイダカードと同じ radio (button + role="radio" + aria-checked) で選択状態を伝える。
      // 選択のたびに renderModelList が一覧を作り直すため、aria-checked もここで毎回確定する。
      item.setAttribute("role", "radio");
      item.setAttribute("aria-checked", m.id === currentId ? "true" : "false");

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
        cost.appendChild(track);
        // 表示名を出しているときは実 ID も tooltip に併記する (API に渡る ID を確認できるように)
        item.title = (m.name ? `${m.id}\n` : "") + `$${m.price.input} / $${m.price.output} per 1M tokens (in / out)`;
      } else {
        cost.textContent = msg("costUnknown", "—");
        item.title = (m.name ? `${m.id}\n` : "") + msg("costUnknownTitle", "Price unknown");
      }

      item.append(name, cost);
      item.addEventListener("click", () => {
        const models2 = { [providerId]: m.id };
        save({ models: models2 }, () => {
          if (state.settings.provider === providerId) renderModelList(models, m.id);
        });
      });
      list.appendChild(item);
    });
    renderReasoningEffort(providerId, currentId, currentModelName);
  }

  function loadModels(force) {
    const requested = state.settings.provider; // 応答到着までにプロバイダが変わる可能性があるため捕捉
    const modelAtRequest = state.settings.models[requested];
    const p = Providers.get(requested);
    const row = $("model-row");
    if (!p || p.batch === false) { // MyMemory 等はモデル概念なし
      $("model-list").replaceChildren();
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
    // 取得 (API 通信) は force のときだけ走る = 「キー入力後」と「更新ボタン押下時」。
    const btn = $("refresh-models");
    if (force && btn) { btn.disabled = true; btn.classList.add("is-spinning"); }
    chrome.runtime.sendMessage(
      { action: Actions.GET_MODELS, provider: requested, force: Boolean(force) },
      (res) => {
        if (force && btn) { btn.disabled = false; btn.classList.remove("is-spinning"); }
        if (requested !== state.settings.provider) return; // 別プロバイダに切替済み → 古い応答は捨てる(誤モデル保存を防ぐ)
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

  function updateKeyWarning() {
    const p = Providers.get(state.settings.provider);
    const requiresKey = !p || p.requiresKey !== false;
    const hasKey = !requiresKey || Boolean(state.settings.apiKeys && state.settings.apiKeys[state.settings.provider]);
    $("key-warning").classList.toggle("hidden", hasKey);
    $("translate").disabled = !hasKey;
    const supportsPrompt = p && p.batch !== false;
    $("translation-style").disabled = !supportsPrompt;
    // 言い換えはLLMのプロンプトで実現するため NMT では ON にさせない。ただし別PCから同期された ON を
    // 戻せるよう、ON のときはチェックを外す操作だけ許可する。
    $("rewrite-mode").disabled = !supportsPrompt && state.settings.rewriteMode !== true;
    $("rewrite-style").disabled = !supportsPrompt;
    const custom = state.settings.translationStyle === "custom";
    $("custom-prompt-row").classList.toggle("hidden", !custom);
    $("custom-prompt").disabled = !supportsPrompt || !custom;
  }

  function selectProvider(id) {
    if (id === state.settings.provider) return;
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
  function bindKeyAutosave() {
    Providers.ids.forEach((provider) => {
      const elId = `key-${provider}`;
      const inp = $(elId);
      if (!inp) return;
      inp.addEventListener("input", () => settingsDrafts.add(elId));
      inp.addEventListener("blur", () => {
        // 入力されていない欄は保存しない (反映前の空欄で保存済みキーを空文字に上書きしない)
        if (!settingsDrafts.has(elId)) return;
        const val = inp.value.trim();
        const cur = (state.settings.apiKeys && state.settings.apiKeys[provider]) || "";
        if (val === cur) { settingsDrafts.delete(elId); return; } // 変化なしは保存もチェック表示もしない
        save({ apiKeys: { [provider]: val } }, () => {
          if (inp.value.trim() === val) settingsDrafts.delete(elId);
          flashSaved(elId);
          renderProviderList();
          updateKeyWarning();
          if (provider === state.settings.provider) loadModels(true); // 選択中サービスのキー変更時は最新モデルを取得
        });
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
    if (area === "translate") setStatus(saveFailedText());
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
    const submitted = AutoTranslateBlacklist.normalize(input.value);
    const before = new Set(blacklistBaseline), after = new Set(submitted);
    const autoTranslateBlacklistChanges = {
      add: submitted.filter(rule => !before.has(rule)), remove: blacklistBaseline.filter(rule => !after.has(rule)),
    };
    $("blacklist-save-state").textContent = msg("blacklistSaving", "Saving…");
    const saved = await save({ autoTranslateBlacklistChanges }, () => {
      // blur後だけ正規化済みの表示へ揃える。入力中はカーソル位置を動かさない。
      if (document.activeElement !== input && input.value === submittedText) {
        settingsDrafts.delete("auto-translate-blacklist");
        blacklistBaseline = AutoTranslateBlacklist.normalize(state.settings.autoTranslateBlacklist);
        input.value = blacklistBaseline.join("\n");
      } else {
        blacklistBaseline = submitted;
      }
      $("blacklist-save-state").textContent = msg("blacklistSaved", "Saved");
    });
    if (!saved) $("blacklist-save-state").textContent = saveFailedText();
    return saved;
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
        $("blacklist-save-state").textContent = msg("blacklistCurrentSiteUnavailable", "This page cannot be added");
        return false;
      }

      const input = $("auto-translate-blacklist");
      const current = AutoTranslateBlacklist.normalize(input.value);
      if (current.includes(site)) {
        $("blacklist-save-state").textContent = msg("blacklistCurrentSiteAdded", "Current site added");
        return true;
      }
      input.value = AutoTranslateBlacklist.normalize([...current, site]).join("\n");
      settingsDrafts.add("auto-translate-blacklist");
      const saved = await saveBlacklist();
      if (saved) $("blacklist-save-state").textContent = msg("blacklistCurrentSiteAdded", "Current site added");
      return saved;
    } finally {
      button.disabled = false;
    }
  }

  async function getActiveTab() {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    return tab;
  }
  const setStatus = (t) => { $("status").textContent = t || ""; };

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
  function langShort(coderef) {
    if (coderef === "auto") return msg("qtAuto", "Auto");
    const l = Lang.get(coderef);
    return l ? l.native : coderef;
  }
  function updateQtDir() {
    const d = $("qt-dir");
    if (d && state.settings) {
      d.replaceChildren(langShort(state.settings.quickSourceLang), svgIcon(ICON_ARROW_RIGHT), langShort(state.settings.quickTargetLang));
    }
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
  function setupQuickTranslate() {
    const qt = $("qt"), inEl = $("qt-in"), outEl = $("qt-out");
    const countEl = $("qt-count"), copyBtn = $("qt-copy"), clearBtn = $("qt-clear");
    const MAX = 5000;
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
    }
    setCount(); // 初期表示も上限 MAX と表示言語から作る (HTML に上限を直書きしない)
    function render(text, isErr) {
      resetCopy(); // 訳文が変わったら旧訳文のコピー完了を表示しない
      outEl.classList.toggle("err", Boolean(isErr));
      outEl.replaceChildren();
      if (text) { const s = document.createElement("span"); s.className = "txt"; s.textContent = text; outEl.appendChild(s); }
    }
    async function run() {
      const myReq = ++reqId;
      const text = inEl.value.trim();
      if (!text) { qt.classList.remove("busy"); render(""); return; }
      if (text.length > MAX) { qt.classList.remove("busy"); render(msg("qtTooLong", "Over 5,000 characters"), true); return; }
      qt.classList.add("busy");
      // 直前のカード操作 (provider 切替 / 言語変更) の save が storage に確定してから送る。
      // background は保管値で翻訳するため、await せず Ctrl+Enter で debounce を飛ばすと古い設定で訳す恐れがある。
      await pendingSave;
      if (myReq !== reqId) return; // 待っている間に入力が進んで別リクエストになっていたら破棄
      // texts のみ送る。provider / 言語 / API キーは background が保管値を使う (キーは content/popup に出さない)。
      chrome.runtime.sendMessage({ action: Actions.TRANSLATE_BATCH, texts: [text], quick: true }, (res) => {
        if (myReq !== reqId) return; // 入力が進んで別リクエストになっていたら破棄
        qt.classList.remove("busy");
        if (chrome.runtime.lastError) { render(msg("qtError", "Could not translate"), true); return; }
        if (res && res.ok && Array.isArray(res.translations) && res.translations[0]) render(res.translations[0]);
        else if (res && res.error === "no_api_key") render(msg("qtNoKey", "No API key set for this provider"), true);
        else if (res && res.error === "too_long") render(msg("qtLimit", "Too long for this provider — shorten it or pick an LLM provider"), true);
        else render(msg("qtError", "Could not translate"), true);
      });
    }
    function schedule() {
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
        setCount();
        render(""); // 古い方向の訳文を残さない (直後の run が新しい訳文を描く)
      }
      rerunQuickTranslate();
    });

    inEl.addEventListener("input", schedule);
    inEl.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === "Enter") { e.preventDefault(); window.clearTimeout(timer); run(); }
    });
    // ---- 発音 (Web Speech API speechSynthesis。Chrome/Firefox 両対応・権限追加不要) ----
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
        if (myGeneration === speakGeneration && speakingBtn === btn) { btn.classList.remove("speaking"); speakingBtn = null; }
      };
      window.speechSynthesis.speak(u);
    }
    if (speakInBtn) speakInBtn.addEventListener("click", () => speak(speakInBtn, inEl.value.trim(), state.settings && state.settings.quickSourceLang));
    if (speakOutBtn) speakOutBtn.addEventListener("click", () => {
      if (outEl.classList.contains("err")) return; // エラーメッセージは読み上げない
      speak(speakOutBtn, (outEl.textContent || "").trim(), state.settings && state.settings.quickTargetLang);
    });

    clearBtn.addEventListener("click", () => { inEl.value = ""; reqId++; window.clearTimeout(timer); qt.classList.remove("busy"); setCount(); render(""); stopSpeak(); inEl.focus(); });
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
    setCount();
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

    // 自タブの直近翻訳エラーも受け取りたいので tabId を添えて状態を取得する。
    // (自動翻訳/FAB でエラーが出た後にこの popup を開くと、揮発した error イベントは逃すが last-error で再表示できる。)
    // 失敗時は最大3回、1秒ずつ間隔を空けて再試行する (Service Worker 起動待ちの取りこぼし対策)。
    const loadState = (attempt) => {
      getActiveTab().then((tab) => {
        chrome.runtime.sendMessage({ action: Actions.GET_STATE, tabId: tab && tab.id }, async (res) => {
          // lastError を読まないと Chrome が "Unchecked runtime.lastError" を出す。読んだ上で失敗として扱い、再試行へ流す。
          const failed = Boolean(chrome.runtime.lastError) || !res || !res.ok;
          if (!failed) {
            // 操作後の初期応答は古い可能性がある。保存応答を正本にし、初期値を採用しない。
            await reflectAfterSaves(res.settings);
            if (saveRevision === 0 && res.lastError) setStatus(errorText(res.lastError)); // 保存エラー表示も巻き戻さない
          } else if (attempt < 3) {
            window.setTimeout(() => loadState(attempt + 1), 1000);
          }
        });
      });
    };
    loadState(0);

    document.querySelectorAll(".tab").forEach((t) => {
      t.addEventListener("click", () => switchTab(t.dataset.tab));
      t.addEventListener("keydown", onTabKeydown);
    });
    moveInk(document.querySelector(".tab.is-active"));

    $("source").addEventListener("change", (e) => save({ sourceLang: e.target.value }));
    $("target").addEventListener("change", (e) => { save({ targetLang: e.target.value }); reflectStyleLanguage(); });
    $("qt-source").addEventListener("change", (e) => { save({ quickSourceLang: e.target.value }); updateQtDir(); rerunQuickTranslate(); });
    $("qt-target").addEventListener("change", (e) => { save({ quickTargetLang: e.target.value }); updateQtDir(); rerunQuickTranslate(); });

    $("translate").addEventListener("click", async () => {
      const tab = await getActiveTab();
      if (!tab) return;
      await pendingSave; // 直前の言語/provider 変更が storage に確定してから翻訳する (古い設定での初回実行を防ぐ)
      setStatus(msg("statusStarting", "Starting…"));
      chrome.runtime.sendMessage({ action: Actions.TRANSLATE_PAGE, tabId: tab.id, manual: true }, (res) => {
        if (!res || !res.ok) setStatus(injectErrorText(res));
      });
    });
    $("restore").addEventListener("click", async () => {
      const tab = await getActiveTab();
      if (!tab) return;
      chrome.runtime.sendMessage({ action: Actions.RESTORE_PAGE, tabId: tab.id });
      setStatus("");
    });
    $("warn-keys").addEventListener("click", () => switchTab("api"));
    // プロバイダカードのヘッダクリックで選択 (キー入力欄とは独立。入力は再生成しない)
    document.querySelectorAll(".pc-head").forEach((h) => {
      h.addEventListener("click", () => selectProvider(h.dataset.provider));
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
      if (!tab) return;
      setStatus(on ? msg("statusStarting", "Starting…") : "");
      chrome.runtime.sendMessage({ action: on ? Actions.TRANSLATE_PAGE : Actions.RESTORE_PAGE, tabId: tab.id });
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
    $("custom-prompt").addEventListener("input", () => settingsDrafts.add("custom-prompt"));
    $("custom-prompt").addEventListener("blur", async (e) => {
      const input = e.target;
      const submitted = input.value;
      if (submitted.trim() === state.settings.customPrompt) {
        settingsDrafts.delete("custom-prompt");
        input.value = state.settings.customPrompt;
        return;
      }
      if (await save({ customPrompt: submitted }, () => {
        if (input.value === submitted) {
          settingsDrafts.delete("custom-prompt");
          input.value = state.settings.customPrompt;
        }
      })) rerunQuickTranslate();
    });
    $("persistent-cache").addEventListener("change", async (e) => {
      const checkbox = e.target;
      checkbox.disabled = true; // local cache の load/remove が完了するまで連打で状態を反転させない
      await save({ persistentTranslationCache: checkbox.checked });
      checkbox.checked = state.settings.persistentTranslationCache === true;
      checkbox.disabled = false;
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
      $("blacklist-save-state").textContent = msg("blacklistSaving", "Saving…");
      if (blacklistSaveTimer) window.clearTimeout(blacklistSaveTimer);
      blacklistSaveTimer = window.setTimeout(saveBlacklist, 450);
    });
    $("auto-translate-blacklist").addEventListener("blur", saveBlacklist);
    $("blacklist-add-current").addEventListener("click", addCurrentSiteToBlacklist);
    // ショートカット変更: ブラウザのコマンド設定ページを開く (Chrome=extensions/shortcuts / Firefox=about:addons)
    $("sel-shortcut").addEventListener("click", () => {
      const ff = typeof navigator !== "undefined" && /firefox/i.test(navigator.userAgent || "");
      const url = ff ? "about:addons" : "chrome://extensions/shortcuts";
      try { chrome.tabs.create({ url }); } catch (_e) { /* noop */ }
    });

    // モデル更新ボタン: 明示的にこのときだけ最新モデルを取得する
    $("refresh-models").addEventListener("click", () => loadModels(true));
    $("reasoning-effort").addEventListener("change", (e) => {
      const row = $("reasoning-effort-row");
      const providerId = row.dataset.provider;
      const modelId = row.dataset.model;
      if (!providerId || !modelId || state.settings.provider !== providerId || state.settings.models[providerId] !== modelId) return;
      const all = { [providerId]: { [modelId]: e.target.value || null } };
      save({ reasoningEfforts: all }, () => renderReasoningEffort(providerId, modelId, row.dataset.modelName || modelId));
    });

    setupQuickTranslate();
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
      if (m.state === "progress") setStatus("");          // 進捗は FAB のシマーで示すので popup は無表示
      else if (m.state === "done") setStatus(m.partial ? msg("statusPartial", "Some text could not be translated. Shorten it or wait and retry.") : msg("statusDone", "Done"));
      else if (m.state === "error") setStatus(errorText(m.detail));
      else if (m.state === "restored") setStatus("");
      else if (m.state === "skipped") setStatus(msg("statusSameLang", "Page is already in the target language"));
    });
  }

  document.addEventListener("DOMContentLoaded", async () => {
    await Localizer.ready;         // 保存済みの UI 言語の読み込みと getMessage の差し替えを待つ
    await Localizer.ensureFresh(); // 拡張の更新後に辞書が古ければ作り直す
    init();
    Localizer.mountLanguageSelect($("uiLanguage")); // 言語切替 (storage.local に保存し、変更後は再読み込み)
  });
})();
