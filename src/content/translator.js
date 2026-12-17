"use strict";

/**
 * translator.js — ページ「インプレース置換翻訳」エンジン (content script)
 *
 * scripting.executeScript で actions.js / translation-core.js / lang.js と共にオンデマンド注入される。
 * runtime/version-aware な __rtTranslatorLoaded ガードで同一 context の重複初期化だけを防ぐ。
 *
 * Immersive Translate の拾い方を参考にしたビューポート優先翻訳:
 *   テキストノードを「ブロック要素」単位にまとめ、IntersectionObserver で
 *   ビューポート(+先読みマージン PREFETCH_MARGIN)に入ったブロックから順に翻訳する。
 *   → 画面外もスクロールに追従して確実に翻訳され、初期表示も速い。
 *   MutationObserver で動的追加 (無限スクロール / SPA) も取り込む。
 *
 * 失敗の局所化:
 *   1 バッチが 429/通信エラーでもページ全体を止めない。そのバッチだけ指数バックオフで
 *   リトライし、ダメなら飛ばして残りを続ける (以前は 1 バッチ失敗で全停止し、
 *   ページ下部が未翻訳のまま残っていた)。
 *
 * 要件 A(混在翻訳) は providers.js の system プロンプト側で担保。
 * クライアント側では数値/記号/URL/空白のみのノードを事前除外してトークンを節約する。
 */

(function () {
  const SCRIPT_MARKER = "__rtTranslatorLoaded";
  if (!globalThis.ExtUtil || !ExtUtil.claimScript(SCRIPT_MARKER)) return;
  const scriptOwner = globalThis[SCRIPT_MARKER];

  const A = globalThis.Actions;

  // 診断ログ (既定無音)。ページ console で localStorage.setItem("__rt_debug","1") を立てたときだけ出す。
  // content script は同一オリジンの localStorage を page と共有するので、page 側で立てれば次回注入時から出る。
  const RT_BUILD = "2026-06-19-diag";
  // フラグは起動時に 1 回だけ読み、以後は in-memory 参照(高頻度 ingest で毎回 localStorage を叩かない)。
  // 別タブでの変更は storage イベントで追従(同一タブは再注入/リロード時に読み直す)。
  let rtDebug = false;
  try { rtDebug = localStorage.getItem("__rt_debug") === "1"; } catch (_e) { /* noop */ }
  try { window.addEventListener("storage", (e) => { if (e && e.key === "__rt_debug") rtDebug = e.newValue === "1"; }); } catch (_e) { /* noop */ }
  function dbg() {
    if (!rtDebug) return;
    try { console.debug.apply(console, ["[rt]"].concat(Array.prototype.slice.call(arguments))); } catch (_e) { /* noop */ }
  }

  // ---- 状態 ----
  const originalMap = new WeakMap();    // Node → 原文 (復元用)
  const writtenValue = new WeakMap();   // Node → 我々が書き込んだ訳文 (ページ側の書き換えと区別するため)
  let originalReapplyAt = new WeakMap(); // Node → 原文書き戻しへ最後に訳文を再適用した時刻 (ページとの書き換え競合を止める)
  let recentScopeWrites = new WeakMap(); // 安定した親コンポーネント → 直近に訳文を書いた原文と時刻 (Text ノード再生成競合の検知)
  let scopeConflictRetries = new WeakMap(); // 親コンポーネント → 原文 → 競合後に再適用を予約した回数
  let pendingScopeRetries = [];          // 競合でページ側を優先したノードの再適用予約 {node, text, context, run, due}
  let scopeRetryTimer = null;            // pendingScopeRetries を処理するタイマー
  const translatedNodes = new Set();    // 翻訳/処理済みノード (再翻訳防止 + 復元走査用)
  let budgetSkippedNodes = new WeakSet(); // 原文を保持しない上限超過ノードの重複処理を防ぐ
  let budgetCharged = new WeakMap();    // Node → 入力予算に数えた原文 (requeue・再送待ちからの再投入で数え直さないため)
  let retryWaiting = new Map();         // Node → 一時エラーで時間を置いて再送待ちの item (未訳だが恒久未訳ではない)
  let retryTimer = null;                // retryWaiting の最も早い期限に張る 1 本のタイマー
  let retryTimerDue = 0;                // retryTimer の期限 (これより早い期限のノードが入ったら張り直す)
  // 原文テキスト → 訳文のセッション内メモ。SPA 再レンダで Text ノード実体が差し替わると WeakMap キーから
  // 外れて同一原文を再翻訳してしまう (= autoTranslate で「翻訳済みを何度も再翻訳」)。同じ原文を既に訳して
  // いれば API を呼ばずキャッシュ適用する。provider/targetLang が変わると訳が変わるので revert で clear する。
  const translationMemo = new Map();
  // メモに登録済みの「原文」だけの集合。メモのキーは原文+文脈なので、引くには文脈 (前後 block の走査) が要る。
  // 原文がこの集合に無ければどの文脈でもメモに当たらないことが確定するため、ingest は文脈計算を
  // enqueue する分岐まで遅らせられる (画面外の監視中ブロックで文脈を計算して捨てる無駄を省く)。
  // 書き込みは rememberTranslations の translationMemo.set 直後だけ、破棄は revertTranslations の clear と同時。
  const memoTexts = new Set();
  // メモの上限 (巨大ページでの無制限増加を防ぐ。超過後は新規登録のみ停止＝先勝ちで hot text を保持)。
  // 訳文=原文 (固有名詞等) もキャッシュする分エントリが増えるため、無限スクロール (YouTube コメント等) で
  // 一度訳した原文が evict されて再送信されないよう、容量を厚めに取る (原文+訳文の文字列ペアで ~数百KB/千件)。
  const MEMO_MAX = 8000;
  let observedBlocks = new WeakSet();   // io.observe 済みのブロック要素
  let flushedBlocks = new WeakSet();    // 可視化して翻訳に回し終えたブロック (内部への動的追加は即取り込む)
  let observedShadowRoots = new WeakSet(); // MutationObserver で監視済みの shadow root (内部の動的更新も拾う)
  let lastHref = "";                    // SPA ナビゲーション検知用 (location.href の変化を見る)
  let translating = false;              // 翻訳 ON 状態
  let runId = 0;                        // 翻訳セッション ID (復元/再開で中断判定)
  let sessionId = null;                 // background が固定した page-run の設定スナップショット ID
  let settings = null;
  let requestedSettings = null;         // sourceLang:auto の検出結果で上書きする前の page-run 設定 (SPA 新runで再検出する)
  let manualRun = false;                // 自動翻訳OFF時の SPA 遷移でも、明示翻訳なら新runとして継続する
  let io = null;                        // IntersectionObserver (ビューポート優先)
  let mo = null;                        // MutationObserver (動的追加)
  let ro = null;                        // ResizeObserver (初回 0×0 で observe した block の高さ確定を能動検知)
  // 初回 ingest 時 0×0(near=false)で io.observe した block。高さ確定後に near 再評価する対象 (ResizeObserver + reingest で promote)。
  // Set にして (a) 監視数の上限ガード(size), (b) DOM から外れた block の掃除(列挙→ro.unobserve) を可能にする
  // (WeakSet では列挙不可。RO は元々ターゲットを強参照するため、Set 化で増える保持は無く掃除経路だけ得られる)。
  let zeroSizedBlocks = new Set();
  let flushTimer = null;
  let pendingAttrRoots = new Set();     // 可視性に効く属性変化があった要素 (デバウンスして再 ingest する対象)
  let attrTimer = null;                 // 属性駆動の再 ingest デバウンスタイマー
  let lastAttrFullScan = 0;
  let reingestTimers = [];              // scheduleReingest の遅延再走査タイマー群 (多重起動を畳む/停止時に解除)
  let rescanSeq = 0;                    // 分割中の定期再走査の番号 (新しい再走査が始まったら古いものを打ち切る)
  let flushing = false;                 // flush 走行中フラグ (同時多発を直列化して 429 を抑える)
  let firstFlush = true;                // 初回 flush は即時(最初の訳を早く出す)、以降デバウンス
  let announced = false;                // 初回 done 通知済みか (以降のスクロール翻訳では戻さない)
  let announcedPartial = false;         // 直近の done に付けた partial の有無 (done 後の未訳の発生・解消を遷移時だけ再通知する)
  let fatal = null;                     // 致命的エラー (no_api_key) で全体中断
  let replacedCount = 0;                // この run で訳文へ置き換えた Text ノード数 (popup の進捗表示用)
  let countTimer = null;                // 件数通知の間引きタイマー
  const COUNT_REPORT_MS = 500;
  let droppedTransient = 0;             // 一時エラー(429/503/通信)でリトライ枯渇し未訳のまま諦めたノード数 (run 単位)。done 時に partial 通知に使う
  let currentBatchSize = 0;
  let warmupLeft = 0;                   // 残り warm-up バッチ数 (>0 の間は小サイズで投げ TTF を縮める)
  // 非ストリーム LLM のタイムアウト用サーキットブレーカー (run 単位。startTranslate / stopObservers で初期化)。
  let consecutiveTimeouts = 0;          // 連続したタイムアウト応答の数 (タイムアウト以外でプロバイダが応答したら 0)
  let stallUntil = 0;                   // プロバイダ停止とみなす間、この時刻まで新規送信を止める (flushTimer の遅延にしか使わない)
  let stallProbe = false;               // 停止明けの試し送信待ち (成功で解除、タイムアウトなら打ち切り)
  let answerSeq = 0;                    // プロバイダが応答して計数を戻すたびに増やす世代 (送信時の batch.answerSeq と比べ、送信後に応答があったら疑わしい扱いを外す)
  let batchSeq = 0;                     // TRANSLATE_BATCH 連番 (streaming の partial を batchId で紐付ける)
  const pendingBatches = new Map();     // batchId → exact text group[]。TRANSLATE_PARTIAL の逐次 fan-out に使う
  const queue = [];                     // 翻訳待ち {node, text}
  let queuedNodes = new WeakSet();      // 同じノードをin-flight前に重複キューへ積まない
  let pageTextCount = 0;
  let pageCharCount = 0;
  const INCOMPLETE_REQUEUE_MAX = 2;     // incomplete/oversize を小バッチへ分割して再キューする上限 (無限ループ防止)
  const TIMEOUT_REQUEUE_MAX = 1;        // 非ストリーム LLM のタイムアウトを半分のサイズで送り直す上限 (超えたら再送待ちへ)
  const STALL_MS = 30000;               // 連続タイムアウトでプロバイダ停止とみなし、新規送信を止める時間
  // 一時エラー (429 分/不明・5xx・通信) で諦めたノードを時間を置いて再送する間隔。回数上限 = 配列長。固定値 (Retry-After は使わない)。
  const TRANSIENT_RETRY_DELAYS_MS = [30000, 90000];
  const ORIGINAL_REAPPLY_COOLDOWN_MS = 1000; // ページが直後に原文へ戻したノードではページ側を優先し、MO の相互書き換えを止める
  const SCOPE_WRITE_MAX_TEXTS = 128;    // 1 コンポーネントで保持する競合検知用原文数 (巨大 Web Component での増加を上限化)
  // 競合検知でページ側を優先したノードを、クールダウン後に訳文へ戻し直す回数の上限 (scope+原文単位)。
  // GitHub の PR 画面のように React が本文 subtree を一度だけ作り直すページは再適用で訳文に揃え、
  // 訳文を書くたびに原文ノードを作り直し続けるコンポーネントは上限到達後に従来どおりページ側で確定する。
  const SCOPE_CONFLICT_MAX_RETRIES = 3;
  const SCOPE_RETRY_PENDING_MAX = 2000; // 再適用待ちノード数の上限 (巨大ページでの保持量を抑える)

  // 初回翻訳 / SPA 遷移のあと、コンテンツが段階的に描画されるのを待って全体を取り込み直す遅延(ms)。
  // qiankun 等の micro-frontend や非同期チャートは初回 ingest 時に 0-height で、可視内で高さが付いても IO は
  // 発火しない (スクロールしないと訳されない)。描画完了後に再走査して「高さの付いたブロック」を near として拾う。
  // 旧 [350,1200] は遅いダッシュボードの描画(2〜4s+)に間に合わず "翻訳済みなのに英語のまま" になっていた。
  const REINGEST_DELAYS = [350, 1200, 2500, 4500, 7500, 12000];
  // 1 page run の入力予算。スクロール追従は維持しつつ、悪意ある大量DOMで無制限に課金しない。
  const PAGE_MAX_TEXTS = 5000;
  const PAGE_MAX_CHARS = 500000;
  const PAGE_MAX_SINGLE_CHARS = 20000;
  // ResizeObserver で同時追跡する 0×0 block の上限。仮想化リスト等で 0×0 placeholder が大量生成されても
  // RO 監視(と強参照)が無制限に増えないようにする保険。超過分は io.observe + スクロールの IO 発火に委ねる。
  const ZEROSIZE_CAP = 400;
  // ページ言語=翻訳先のとき、非翻訳先の言語がこの割合(%)以上混在していれば skip せず訳す閾値。
  // 日本語UIに囲まれた英語本文記事のような「単一トピックページに異言語コンテンツが1つ埋まる」ケースを想定した
  // 閾値だが、X(Twitter)等の投稿ごとに言語がバラバラな SNS フィードでは、UI 自体は完全に日本語でも
  // タイムライン中の少数の外国語投稿だけで平均 20〜30% 程度に達してしまい、意図せず毎回「混在ページ」判定
  // されて発動していた。50 に引き上げ、フィードの過半数が非翻訳先言語のときだけ混在ページ扱いにする。
  const MIXED_LANG_THRESHOLD = 50;
  // ビューポートの先読みマージン(px)。見えている所＋上下これだけ先まで翻訳しておく。
  const PREFETCH_PX = 1200;
  const PREFETCH_MARGIN = `${PREFETCH_PX}px`;
  // 同時に投げるバッチ数 (高速化の主因。Immersive 同様に複数リクエストを並列処理)。
  // 実測 (gpt-5.4-nano): 1 リクエストの生成速度は ~139tok/s で頭打ちだが、並列度を上げても各バッチの
  // wall はほぼ一定でスループットが並列数にほぼ比例 (c=10→43, c=20→90, c=30→138 texts/s・30並列でも429ゼロ)。
  // 旧10は OpenAI 側の並列余力(3倍以上)を取りこぼしていたため24へ (出力トークン総量は不変=コスト増なし)。
  const CONCURRENCY = 24;
  // 翻訳開始直後の最初の数バッチは小さく投げる (TTF=最初の訳が出るまでを短縮)。
  // 大きい初回バッチ(BatchTuner DEFAULT 50)だと 1 リクエストの生成が重く、かつ共有カーソルで先頭ワーカーが
  // 食い尽くして残りワーカーが遊ぶ(実効並列1〜2)。小さく刻めば全ワーカーに行き渡り並列も効く。以降は自動学習サイズ。
  const WARMUP_BATCHES = CONCURRENCY;   // 最初のこの本数だけ小サイズで投げる
  const WARMUP_BATCH_SIZE = 12;         // warm-up 中の 1 バッチのテキスト数
  // 1 バッチの一時エラー時の最大リトライ回数 (指数バックオフ)
  const MAX_RETRY = 2;
  // 同じ短文でも会話・見出し等の周辺文脈が違えば別の訳になり得る。LLM へ添える文脈はトークン増を
  // 抑えるため前後合わせてこの長さへ制限し、background 側でも同じ上限を再検証する。
  const CONTEXT_MAX_CHARS = (globalThis.TranslationBatch && TranslationBatch.CONTEXT_MAX_CHARS) || 240;
  const CONTEXT_SIDE_CHARS = 96;
  const CONTEXT_SCAN_NODES = 200;

  // バッチ非対応プロバイダ (MyMemory 等の NMT) か。並列度・401/403 恒久エラー判定の単一ソース。
  function isNmtProvider() {
    const p = (globalThis.Providers && settings) ? globalThis.Providers.get(settings.provider) : null;
    return Boolean(p && p.batch === false);
  }
  // 同時に投げるバッチ数。NMT (MyMemory) は translator 側を直列(1)にし、実効同時数は background の
  // translateEach 側 (8 並列) で決める。LLM 系は CONCURRENCY が既定だが、provider が maxConcurrency を
  // 宣言していればそちらで上限を絞る (例: 無料枠 RPM の低い Gemini は 3。429/503 多発を防ぐ)。
  function concurrencyFor() {
    if (isNmtProvider()) return 1;
    const p = (globalThis.Providers && settings) ? globalThis.Providers.get(settings.provider) : null;
    const cap = p && Number(p.maxConcurrency);
    return (cap && cap > 0) ? Math.min(cap, CONCURRENCY) : CONCURRENCY;
  }

  // インライン要素。テキストノードからブロック祖先を求めるとき、これらは透過して上に辿る。
  const INLINE_TAGS = new Set([
    "A", "ABBR", "B", "BDI", "BDO", "CITE", "CODE", "DATA", "DFN", "EM", "I",
    "KBD", "LABEL", "MARK", "Q", "RP", "RT", "RUBY", "S", "SAMP", "SMALL",
    "SPAN", "STRONG", "SUB", "SUP", "TIME", "U", "VAR", "WBR", "FONT", "INS", "DEL",
  ]);

  // ---- 対象判定 ----
  // 親要素がこれらなら翻訳しない (Immersive Translate の excludeTags / stayOriginalTags を参考)。
  const SKIP_PARENT_TAGS = new Set([
    "SCRIPT", "STYLE", "NOSCRIPT", "TEXTAREA", "CODE", "PRE", "KBD", "SAMP", "VAR", "TT",
  ]);
  // 祖先のどこかにこれらがあれば subtree ごと翻訳しない (コード/数式/編集中/明示的な翻訳除外)。
  // 末尾は拡張自身の UI (FAB / 画像ホバーボタン / 画像オーバーレイ層 / 選択翻訳バブル)。これらは fab.js /
  // image-translator.js / selection-translator.js が描画・管理するので、collectNodes が訳文や「翻訳中…」を
  // 訳し直したり、復元時に stale な訳語へ戻すのを防ぐ。特に自動翻訳 ON で選択翻訳バブルが拾われると、
  // 「翻訳中…」自体が翻訳バッチに乗り、その応答が選択翻訳の TRANSLATE_BATCH と競合して
  // parse/incomplete エラーに化けることがある (= ユーザーから見た「解析エラー」の主因)。
  // ProseMirror は閲覧専用でも translate=no を残す（Elgato Marketplace の概要・更新情報など）。
  // 明示的に編集不可の表示領域だけを例外にし、外側/内側の翻訳禁止指定と編集欄は引き続き除外する。
  const SKIP_CLOSEST = "pre, code, kbd, samp, svg, math, [translate=no]:not(.ProseMirror[contenteditable=false]), .notranslate, #__rt_fab, #__rt_sel_bubble, .__rt-sel-inline, .__rt-img-btn, .__rt-img-layer";

  // 可視性に影響する属性。これらが変わったら display:none→表示になったドロップダウン/モーダル/タブ/
  // アコーディオン等の中身を取り込み直す (IO は display 切替を取りこぼすことがあるため属性駆動で補う)。
  // data-state は Radix/shadcn 等が open/closed の表示制御に使う。
  const ATTR_FILTER = ["class", "style", "hidden", "open", "aria-hidden", "aria-expanded", "data-state", "contenteditable", "translate"];
  // MutationObserver の監視設定 (本体 / shadow root で共通)。childList+characterData で動的追加・文言差し替えを、
  // attributes(ATTR_FILTER) で表示トグルを拾う。我々は属性を書き換えないので自己再発火は起きない。
  const MO_OPTS = { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ATTR_FILTER, attributeOldValue: true };

  function shouldTranslateText(s) {
    if (!s) return false;
    const t = s.trim();
    if (t.length <= 1) return false;              // 空 / 1 文字 (箇条点・単独記号・単独文字) はスキップ
    if (!/[\p{L}]/u.test(t)) return false;        // 文字(Letter)を含まない = 数値/記号のみ
    if (/^https?:\/\/\S+$/i.test(t)) return false; // URL 単体
    return true;
  }

  // 翻訳先が日本語のとき、すでに日本語の文言は送らない (言い換えは日本語の文が入力なので除く)。
  // accept() には入れない: ページ言語の検出 (samplePageText) は日本語の文も数える必要がある。
  function alreadyInTarget(text) {
    return Boolean(settings) && settings.targetLang === "ja" &&
      !(settings.rewriteMode === true && !isNmtProvider()) && Lang.isJapanese(text, settings.sourceLang);
  }

  // SKIP_CLOSEST を shadow 境界を越えて判定する。closest() は自分の root (shadowRoot) までしか遡らず host を見ないため、
  // <my-widget translate="no"> のようにホスト側に付いた除外マーカーを取りこぼす。getRootNode().host を辿って上位 tree も確認する。
  function skippedByMarker(el) {
    let cur = el;
    while (cur) {
      if (typeof cur.closest === "function" && cur.closest(SKIP_CLOSEST)) return true;
      const root = cur.getRootNode && cur.getRootNode();
      const host = root && root.host; // ShadowRoot なら host 要素。通常 document なら undefined で打ち切り
      if (!host) return false;
      cur = host; // ホストを起点にさらに上位 (ネストした shadow / light DOM) を辿る
    }
    return false;
  }

  // markerChecked: 呼び出し側 (collectNodes) が親と各祖先の除外マーカーを確認済み。
  function accept(node, markerChecked) {
    if (translatedNodes.has(node) || budgetSkippedNodes.has(node) || retryWaiting.has(node)) return false;
    const p = node.parentNode;
    if (!p || p.nodeType !== 1) return false;
    if (SKIP_PARENT_TAGS.has(p.nodeName)) return false;
    if (p.isContentEditable) return false;
    if (!shouldTranslateText(node.nodeValue)) return false;
    // 残った候補だけ除外マーカーを確認する (走査全体のコストを抑える)。shadow 内のテキストは host チェーンも遡る。
    if (!markerChecked && skippedByMarker(p)) return false;
    return true;
  }

  // Text ノードやその直近ラッパーを作り直す Web Component でも同じ単位を引けるよう、最寄りの custom element
  // (shadow host を含む) を競合検知スコープにする。custom element が無い通常 DOM は直親を使う。
  function rewriteScope(node) {
    let el = node && node.parentElement;
    const directParent = el;
    while (el) {
      if (String(el.localName || "").includes("-")) return el;
      const parent = el.parentElement;
      if (parent) { el = parent; continue; }
      const root = el.getRootNode && el.getRootNode();
      el = root && root.host && root.host !== el ? root.host : null;
    }
    return directParent;
  }

  function noteScopeWrite(node, text) {
    const scope = rewriteScope(node);
    if (!scope || !text) return;
    let writes = recentScopeWrites.get(scope);
    if (!writes) { writes = new Map(); recentScopeWrites.set(scope, writes); }
    if (writes.size >= SCOPE_WRITE_MAX_TEXTS && !writes.has(text)) writes.delete(writes.keys().next().value);
    writes.delete(text); // Map の末尾へ動かし、上限到達時に古い原文から外せるようにする
    writes.set(text, Date.now());
  }

  function scopeWriteIsRecent(node, text) {
    return scopeTextIsRecent(rewriteScope(node), text);
  }

  // scope を確定済みの呼び出し元向け (再適用予約は DOM から外れたノードでも予約時の scope で判定する)。
  function scopeTextIsRecent(scope, text) {
    const writes = scope && recentScopeWrites.get(scope);
    if (!writes) return false;
    const last = writes.get(text);
    const now = Date.now();
    if (last == null || now - last >= ORIGINAL_REAPPLY_COOLDOWN_MS) return false;
    // ページが再生成を続ける間は時刻を延長し、静止してクールダウンした後だけ再適用できるようにする。
    writes.delete(text);
    writes.set(text, now);
    return true;
  }

  // 競合検知でページ側を優先したノードを、クールダウン後に 1 回だけ再適用する予約。
  // rewriteScope は最寄りの custom element なので、GitHub の <react-app> のようにページ全体を包む要素が
  // scope になると「訳文を書いた直後に React が本文 subtree を一度作り直した」だけでも競合と判定される。
  // 予約せずに translatedNodes へ入れたままだと、作り直された原文ノードは二度と翻訳されず中途半端な訳になる。
  // 予約の予算は scope+原文の「再描画ラウンド」単位で数える。相互書き換えするコンポーネントはノード自体を
  // 作り直すためノード単位では数えられず、逆にノード単位で数えると、同じ原文のノードが一度の再描画で複数
  // 作り直されたとき (GitHub の同一文言が並ぶ箇所) に予算を使い切って一部だけ取り残す。
  function scopeRetryState(scope, text) {
    let states = scopeConflictRetries.get(scope);
    if (!states) { states = new Map(); scopeConflictRetries.set(scope, states); }
    let st = states.get(text);
    if (!st) {
      if (states.size >= SCOPE_WRITE_MAX_TEXTS) states.delete(states.keys().next().value);
      st = { count: 0, due: 0, appliedAt: 0 }; // due>0 の間は再適用ラウンドを予約中
      states.set(text, st);
    }
    return st;
  }

  function scheduleScopeRetry(node, text, context) {
    const scope = rewriteScope(node);
    if (!scope || pendingScopeRetries.length >= SCOPE_RETRY_PENDING_MAX) return;
    const st = scopeRetryState(scope, text);
    const now = Date.now();
    if (!st.due) {
      // 前回の再適用からクールダウン以上たって起きた競合は、相互書き換えではなく別の再描画とみなして予算を戻す
      // (長く開いた SPA で無関係な再描画が積み重なり、いずれ再適用されなくなるのを防ぐ)。
      if (st.appliedAt && now - st.appliedAt >= ORIGINAL_REAPPLY_COOLDOWN_MS) st.count = 0;
      if (st.count >= SCOPE_CONFLICT_MAX_RETRIES) return; // 争い続けるページ → 従来どおりページ側の原文で確定する
      st.count += 1;
      // scopeWriteIsRecent は直前に時刻を延長しているので、そこからクールダウンを過ぎた時点で再判定する。
      st.due = now + ORIGINAL_REAPPLY_COOLDOWN_MS + 50;
    }
    pendingScopeRetries.push({ node, text, context, scope, state: st, run: runId });
    armScopeRetryTimer();
  }

  function armScopeRetryTimer() {
    if (scopeRetryTimer || pendingScopeRetries.length === 0) return;
    let due = Infinity;
    for (const it of pendingScopeRetries) if (it.state.due < due) due = it.state.due;
    scopeRetryTimer = window.setTimeout(flushScopeRetries, Math.max(0, due - Date.now()));
  }

  function clearScopeRetries() {
    if (scopeRetryTimer) window.clearTimeout(scopeRetryTimer);
    scopeRetryTimer = null;
    pendingScopeRetries = [];
  }

  function flushScopeRetries() {
    scopeRetryTimer = null;
    if (!contextAlive()) { pendingScopeRetries = []; return; }
    const now = Date.now();
    const ready = [], rest = [];
    for (const it of pendingScopeRetries) (it.state.due && it.state.due <= now ? ready : rest).push(it);
    pendingScopeRetries = rest;
    // ラウンドごとに競合判定を 1 回だけ、適用より先に済ませる。適用しながら判定すると、この flush で書いた
    // 自分の訳文を「直近の書き込み」と誤認し、同じ原文の 2 つ目以降のノードを争い中として取りこぼす。
    const fighting = new Map(); // ラウンド状態 → まだページと争っているか
    for (const it of ready) {
      if (!fighting.has(it.state)) fighting.set(it.state, scopeTextIsRecent(it.scope, it.text));
    }
    for (const st of fighting.keys()) st.due = 0; // ラウンド終了 (争い中なら下の再予約が新ラウンドを開く)
    if (translating) {
      for (const it of ready) {
        const node = it.node;
        // 旧 run の予約・DOM から外れたノード・ページが別文言へ変えたノード・既に訳文を書いたノードは対象外。
        if (it.run !== runId || !node.isConnected || node.nodeValue !== it.text || originalMap.has(node)) continue;
        if (!translatedNodes.has(node)) continue; // 復元や characterData 経路で状態が変わったものは通常経路に任せる
        if (fighting.get(it.state)) { scheduleScopeRetry(node, it.text, it.context); continue; } // まだ争い中
        const memo = translationMemo.get(memoKey(it.text, it.context));
        if (memo !== undefined) {
          applyOne({ node, text: it.text, context: it.context }, memo);
          it.state.appliedAt = now;
          continue;
        }
        // メモが消えていれば (provider 変更等) 通常の取り込みからやり直す。
        translatedNodes.delete(node);
        ingest(node.parentNode || node);
      }
    }
    armScopeRetryTimer();
  }

  // テキストノードを監視すべきブロック要素 (インライン親は透過して上へ辿る)
  function blockAncestor(node) {
    let el = node.parentElement;
    while (el && el.parentElement && el !== document.body && INLINE_TAGS.has(el.nodeName)) {
      el = el.parentElement;
    }
    return el || document.body;
  }

  function sourceValue(node) {
    const original = originalMap.get(node);
    return typeof original === "string" ? original : String((node && node.nodeValue) || "");
  }

  function compactContextText(value, fromEnd) {
    const text = String(value || "").replace(/\s+/gu, " ").trim();
    if (text.length <= CONTEXT_SIDE_CHARS) return text;
    return fromEnd ? text.slice(-CONTEXT_SIDE_CHARS) : text.slice(0, CONTEXT_SIDE_CHARS);
  }

  // 既に翻訳した隣接ノードは originalMap の原文へ戻して読む。動的再描画後も、訳文を文脈キーへ
  // 混ぜて不要な cache miss を起こさないため。走査数と文字数は固定上限で抑える。
  function elementContextPreview(root, fromEnd) {
    if (!root) return "";
    let walker;
    try { walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT); } catch (_e) { return ""; }
    let combined = "";
    let scanned = 0;
    for (let node = walker.nextNode(); node && scanned++ < CONTEXT_SCAN_NODES; node = walker.nextNode()) {
      if (node.parentElement && node.parentElement.closest(SKIP_CLOSEST)) continue;
      const text = compactContextText(sourceValue(node), false);
      if (!text) continue;
      combined = fromEnd ? `${combined} ${text}`.slice(-CONTEXT_SIDE_CHARS) : `${combined} ${text}`;
      if (!fromEnd && combined.length >= CONTEXT_SIDE_CHARS) break;
    }
    return compactContextText(combined, fromEnd);
  }

  function adjacentContextPreview(node, block, direction) {
    let walker;
    try {
      walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
      walker.currentNode = node;
    } catch (_e) { return ""; }
    for (let scanned = 0; scanned < CONTEXT_SCAN_NODES; scanned++) {
      const candidate = direction < 0 ? walker.previousNode() : walker.nextNode();
      if (!candidate) break;
      if (candidate.parentElement && candidate.parentElement.closest(SKIP_CLOSEST)) continue;
      const text = compactContextText(sourceValue(candidate), direction < 0);
      if (text) return text;
    }
    return "";
  }

  function blockContextSnapshot(block) {
    return {
      before: elementContextPreview(block && block.previousElementSibling, true),
      after: elementContextPreview(block && block.nextElementSibling, false),
    };
  }

  function translationContext(node, block, snapshot) {
    if (isNmtProvider()) return ""; // MyMemory 等は文脈入力を受け取れないため従来の exact-text 経路を維持
    const target = String((node && node.nodeValue) || "").replace(/\s+/gu, " ").trim();
    const nearby = snapshot || blockContextSnapshot(block);
    const inlineBefore = adjacentContextPreview(node, block, -1);
    const inlineAfter = adjacentContextPreview(node, block, 1);
    const before = inlineBefore || nearby.before;
    const after = inlineAfter || nearby.after;
    const parts = [];
    if (before && before !== target) parts.push(`Before: ${before}`);
    if (after && after !== target) parts.push(`After: ${after}`);
    if (parts.length === 0) {
      // 孤立したラベル等にも最低限のページ文脈を与える。query/hash は個人識別子や一時値を含みやすいので送らない。
      let path = "";
      try { path = location.pathname || ""; } catch (_e) { /* noop */ }
      const page = compactContextText([path, document.title || ""].filter(Boolean).join(" — "), false);
      if (page && page !== target) parts.push(`Page: ${page}`);
    }
    return parts.join("\n").slice(0, CONTEXT_MAX_CHARS);
  }

  function memoKey(text, context) {
    return TranslationBatch.contextKey(text, isNmtProvider() ? "" : context);
  }

  // root 配下の翻訳対象テキストノードを document 順に遅延列挙する。
  // TreeWalker は Shadow DOM を貫通しないので、開いた shadowRoot を辿る DFS で実装する
  // (Immersive 同様に Web コンポーネント内のテキストも翻訳対象にする)。子は document 順で積む。
  // collectNodes の病的ガード: 通常ページでは到達しない大きさに置く (受理テキスト 5 万 / 走査 30 万ノード)。
  // 旧 PAGE_MAX_TEXTS(5000) での打ち切りは超過分が io.observe に載らず「完了なのに下半分が原文」の無言欠落
  // になるため撤去したが、無制限だと仮想化なしの超巨大 DOM で DFS + ingest(ブロック毎の rect 読み=reflow) が
  // メインスレッドを分単位で塞ぎ、REINGEST/属性再走査の繰り返しでページが応答停止に見える。上限到達は
  // droppedTransient に数えて done(partial) で正直に報告する (通常の件数・文字数予算 PAGE_MAX_TEXTS/CHARS は API へ送る一意要素単位で flush の chargePageBudget が数える)。
  const COLLECT_MAX_TEXTS = 50000;
  const COLLECT_MAX_VISITS = 300000;
  // pausable=true (分割する再走査) では PAUSE_EVERY 訪問ごとに null を返し、受理ノードが続かない区間でも
  // 呼び出し側が譲れるようにする。譲っている間に祖先へ除外マーカーが付いたりノードが除外内へ移ったりするので、
  // そのときは候補ごとに accept がマーカーを確かめ直す。
  const PAUSE_EVERY = 64;
  function* collectNodes(root, pausable) {
    if (!root) return;
    // 除外マーカーは起点より上 (祖先と shadow host 鎖) をここで 1 回だけ判定し、起点から下は走査中の
    // matches(SKIP_CLOSEST) 枝刈りが受け持つ (SKIP_CLOSEST は結合子を持たないので closest と同じ結果)。
    // 起点が除外内でも走査は続け、受理だけを止める (shadow root の監視登録と訪問数を変えない)。
    const rootIsText = root.nodeType === 3; // 起点が text のときは枝刈りを通らないので accept が全部確かめる
    const rootMarked = !rootIsText && skippedByMarker(root);
    const stack = [root];
    let visited = 0;
    let accepted = 0;
    while (stack.length) {
      if (accepted >= COLLECT_MAX_TEXTS || ++visited > COLLECT_MAX_VISITS) { droppedTransient++; return; }
      if (pausable && visited % PAUSE_EVERY === 0) yield null;
      const node = stack.pop();
      const t = node.nodeType;
      if (t === 3) {                                                   // テキスト
        if (!rootMarked && accept(node, !rootIsText && !pausable)) { accepted++; yield node; }
        continue;
      }
      if (t !== 1 && t !== 11) continue;                                  // 要素 or DocumentFragment(shadowRoot)
      // accept() で全テキストを個別に落とす前に、翻訳対象外 subtree を入口で枝刈りする。
      if (t === 1 && node.matches(SKIP_CLOSEST)) continue;
      if (t === 1 && node.shadowRoot) {                                   // 開いた shadow DOM を辿る
        stack.push(node.shadowRoot);
        // shadow root 内部の動的更新も拾えるよう MutationObserver に登録する (翻訳中のみ)
        if (mo && !observedShadowRoots.has(node.shadowRoot)) {
          observedShadowRoots.add(node.shadowRoot);
          mo.observe(node.shadowRoot, MO_OPTS);
        }
      }
      const kids = node.childNodes;
      for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);     // 逆順 push で pop 時に document 順
    }
  }

  // ブロックの rect を 1 回だけ読み、(a) ビューポート(+先読みマージン)内か near と、
  // (b) ページ絶対 Y (= top + scrollY、スクロール不変) を返す。near は rootMargin "1200px 0px" 相当(縦に先読み)で、
  // IntersectionObserver の初期通知に頼らず初期表示分を即翻訳するための判定。絶対 Y を enqueue 時に確定させることで、
  // flush の sortTopDown が node 毎に getBoundingClientRect を読み直さずに済む (reflow を block 数ぶんに削減)。
  function blockMeta(el) {
    try {
      const r = el.getBoundingClientRect();
      const sy = window.scrollY || window.pageYOffset || 0;
      const vh = window.innerHeight || document.documentElement.clientHeight || 0;
      const vw = window.innerWidth || document.documentElement.clientWidth || 0;
      const visible = !(r.width <= 0 && r.height <= 0); // 非表示/0サイズは IO に委ねる
      const near = visible && r.top <= vh + PREFETCH_PX && r.bottom >= -PREFETCH_PX && r.left < vw && r.right > 0;
      // zeroSized = 幅も高さも 0(チャート未描画でパネルが潰れた等)。後から高さが付くと near 化しうるので
      // ResizeObserver + reingest で再評価する対象に印を付ける(0-height だが幅のある block は visible=true で near 判定に乗る)。
      return { near, y: r.top + sy, zeroSized: !visible };
    } catch (_e) { return { near: false, y: 0, zeroSized: false }; }
  }

  // root 配下を翻訳対象に取り込む:
  //   可視(+先読み)ブロック → IO の初期通知を待たず即キュー (初期表示を確実に翻訳)
  //   画面外ブロック       → IntersectionObserver に登録 (スクロールで可視化されたら翻訳)
  //   可視化済みブロック内への追加 → 即キュー (動的追加の追従)
  function ingest(root, fullRecheck) {
    if (!io) return;
    const pass = createIngestPass(fullRecheck);
    for (const node of collectNodes(root)) ingestNode(pass, node);
    commitIngestPass(pass);
  }

  // 1 回の取り込み (分割時は 1 区切り) の作業状態。rect・文脈のキャッシュは await をまたいで使い回さない。
  function createIngestPass(fullRecheck) {
    const metaCache = new Map(); // block→{near,y}: 同一ブロックの getBoundingClientRect 重複読みを避ける
    return {
      fullRecheck,
      toObserve: new Set(),
      contextCache: new Map(), // block→前後 block の原文 preview。同一 pass 内の重複走査を避ける
      metaOf(block) {
        let m = metaCache.get(block);
        if (m === undefined) { m = blockMeta(block); metaCache.set(block, m); }
        return m;
      },
      immediate: false,
      dc: { collected: 0, memo: 0, flushedHit: 0, promoted: 0, near: 0, observe: 0, zero: 0 }, // 診断カウンタ
    };
  }

  function ingestNode(pass, node) {
    const { dc, contextCache } = pass;
    dc.collected++;
    // 既訳原文の再出現はブロック可視判定(getBoundingClientRect=reflow)/IO 登録/flush を経ずメモから訳文を同期適用する。
    // 自己更新する時刻カスタム要素 (GitHub/Catalyst の <relative-time> 等) は open shadow DOM 内の span を
    // ティッカーで毎回 replaceChildren(新 span) し直す = 我々が登録した shadow root の MutationObserver に childList で
    // 届く。同一テキスト ("11 minutes ago" 等) を毎ティック ingest し直すと reflow/flush/progress が回り続け
    // 「無限に翻訳を繰り返す」ように見える (= GitHub issue ページの「4 days ago / 11 minutes ago」)。同一原文は
    // メモ適用なら API も reflow も無く、MO コールバック内の同期書き換えなのでペイント前に訳文へ戻りちらつかない。
    // 原文が実際に変化したとき (時刻が進んで "12 minutes ago" 等) はメモミス → 下の通常経路で訳す (翻訳を維持する)。
    const block = blockAncestor(node);
    // 文脈 (前後 block / 隣接テキストの走査) は重いので必要になった分岐でだけ計算する。
    // memoTexts に原文が無ければメモには当たらないことが確定する → ここでは計算せず、enqueue する分岐で
    // contextOf() を呼ぶ (画面外の監視中ブロックは IO 発火時に onIntersect 側で計算されるので、ここでは捨てていた)。
    // contextOf は pass の contextCache (block ごとの snapshot) を使う。enqueue の内蔵フォールバックに
    // 任せるとノードごとに snapshot を取り直して重くなるため、enqueue へは必ず文字列を渡す。
    const contextOf = () => {
      if (isNmtProvider()) return ""; // NMT は文脈を送らない (exact-text 経路)
      let snapshot = contextCache.get(block);
      if (!snapshot) { snapshot = blockContextSnapshot(block); contextCache.set(block, snapshot); }
      return translationContext(node, block, snapshot);
    };
    let context = null; // null = 未計算
    let memo;
    if (memoTexts.has(node.nodeValue)) {
      // メモに当たり得る原文だけ、従来どおり文脈を計算してメモを引く。
      context = contextOf();
      memo = translationMemo.get(memoKey(node.nodeValue, context));
    }
    if (memo !== undefined) {
      // ページが訳文への反応として同じ custom element 内の Text ノードを原文で作り直した場合は、ページ側を優先する。
      // translatedNodes に残すため同じノードを再キューせず、別テキストやクールダウン後の更新は通常どおり翻訳できる。
      if (scopeWriteIsRecent(node, node.nodeValue)) {
        translatedNodes.add(node);
        scheduleScopeRetry(node, node.nodeValue, context); // 一度きりの再描画ならクールダウン後に訳文へ戻す
      } else applyOne({ node, text: node.nodeValue, context }, memo);
      dc.memo++;
      return;
    }
    // ここから先で文脈が要るのは enqueue する 2 分岐だけ (メモ照会で計算済みならそれを再利用する)。
    // キュー中・送信中のノードは enqueue 冒頭ガードで必ず捨てられる (accept が translatedNodes / budgetSkippedNodes を除外済み)。
    // rect・文脈の計算を省き、scheduleFlush の呼び出しだけ従来どおり残す。
    if (flushedBlocks.has(block) && queuedNodes.has(node)) { pass.immediate = true; dc.flushedHit++; return; }
    if (flushedBlocks.has(block)) { enqueue(node, pass.metaOf(block).y, context !== null ? context : contextOf()); pass.immediate = true; dc.flushedHit++; return; }
    if (observedBlocks.has(block)) {
      // 監視中ブロックは原則 IO 発火待ちで rect を読まない(性能)。例外1: 初回 0×0 で observe した block は
      // 高さが付いて near 化したか毎回再評価する(0×0→サイズ付与の in-viewport 遷移は IO が発火しないことが
      // あるため)。例外2: fullRecheck (scheduleReingest の定期再走査・350〜12000ms に最大6回) 時は、
      // 0×0 でなかった block も含め near 化したか再評価する。初回計測時に非 0×0 でも「近傍の要素がまだ描画/
      // 確定していない一時的なレイアウト」のせいで最終位置より下に見え near=false と判定されることがあり
      // (例: 上にあるローディングプレースホルダが後で縮む)、この class の block は zeroSizedBlocks に入らず
      // ResizeObserver の恩恵を受けないため、IO の自然な再発火 (実質スクロール待ち) に取り残されてしまう
      // (「DOM は読み込み済みなのにスクロールしないと翻訳が始まらない」の主因)。定期再走査に限定して
      // 再評価することで、高頻度な MutationObserver 起因の ingest は従来どおり rect を読まず性能を維持しつつ
      // この取りこぼしを解消する。promoteSizedBlock がその block の全ノードを enqueue する。
      if ((zeroSizedBlocks.has(block) || pass.fullRecheck) && promoteSizedBlock(block, pass.metaOf(block))) { pass.immediate = true; dc.promoted++; }
      return;
    }
    const meta = pass.metaOf(block);
    if (meta.near) {
      // 既に可視(+先読み)圏内 → IO の初期通知に頼らず即翻訳に回す(スクロールしないと訳されない問題の解消)
      flushedBlocks.add(block);
      observedBlocks.add(block);
      enqueue(node, meta.y, context !== null ? context : contextOf());
      pass.immediate = true;
      dc.near++;
    } else {
      pass.toObserve.add(block);
      if (meta.zeroSized) dc.zero++;
    }
  }

  // pass で集めた画面外 block を監視に登録し、積んだものがあれば flush を予約する。
  function commitIngestPass(pass) {
    const { toObserve, dc } = pass;
    dc.observe = toObserve.size;
    for (const block of toObserve) {
      observedBlocks.add(block);
      io.observe(block);
      // 初回 0×0 の block は遅延描画で後から高さが付く可能性 → ResizeObserver で能動監視し、
      // サイズ確定した瞬間に onResize→promoteSizedBlock で即取り込む(IO 再発火に依存しない)。
      // ZEROSIZE_CAP で監視数を上限化(仮想化リストの 0×0 大量生成で RO が無制限に増えるのを防ぐ)。
      if (pass.metaOf(block).zeroSized && !zeroSizedBlocks.has(block) && zeroSizedBlocks.size < ZEROSIZE_CAP) {
        zeroSizedBlocks.add(block);
        if (ro) { try { ro.observe(block); } catch (_e) { /* noop */ } }
      }
    }
    if (rtDebug) dbg("ingest", JSON.stringify(dc), "queue=", queue.length); // JSON.stringify を無効時に評価しない
    if (pass.immediate) scheduleFlush();
  }

  // 入力と描画に譲る。scheduler.yield が無い版 (Chrome 129 未満) は setTimeout(0)。
  function yieldToMain() {
    const scheduler = globalThis.scheduler;
    if (scheduler && typeof scheduler.yield === "function") return scheduler.yield();
    return new Promise((resolve) => window.setTimeout(resolve, 0));
  }

  // 定期再走査は大きいページで数百 ms の塊になるため、RESCAN_SLICE_MS ごとに区切りを確定して譲る。
  // ペイント前の同期適用が要る MutationObserver 経路は分割しない。非表示タブはタイマーが 1 秒に 1 回へ
  // 絞られて終わらなくなり、譲る相手の描画も無いので、まとめて走る。
  const RESCAN_SLICE_MS = 8;
  async function rescan() {
    if (!io) return;
    const body = document.body || document.documentElement;
    const seq = ++rescanSeq;
    if (document.visibilityState === "hidden") { ingest(body, true); return; }
    const run = runId;
    let pass = createIngestPass(true);
    let resumed = false;
    let sliceStart = performance.now();
    for (const node of collectNodes(body, true)) {
      // 譲った後は、その間に DOM から外れたノードを飛ばす。
      if (node && (!resumed || node.isConnected)) ingestNode(pass, node);
      if (performance.now() - sliceStart < RESCAN_SLICE_MS) continue;
      commitIngestPass(pass);
      await yieldToMain();
      if (seq !== rescanSeq || run !== runId || !translating || !io || !contextAlive()) return;
      pass = createIngestPass(true);
      resumed = true;
      sliceStart = performance.now();
    }
    commitIngestPass(pass);
  }

  // collectNodes() が accept() 済みノードだけを返すため、ここでは再検証しない (二重 accept=closest 走査の回避)。
  // 全呼び出し元 (ingest / onIntersect) が collectNodes 経由なのが前提。
  function enqueue(node, y, context) {
    if (!node || queuedNodes.has(node) || translatedNodes.has(node) || budgetSkippedNodes.has(node) || retryWaiting.has(node)) return;
    const text = String(node.nodeValue || "");
    if (alreadyInTarget(text)) return; // 訳しても変わらないので送らない (未訳にも数えない)
    if (text.length > PAGE_MAX_SINGLE_CHARS) {
      // 1 件の長さ上限を超える分は原文のまま残し、done(partial)で正直に通知する。件数・文字数の予算は
      // API へ送る一意要素だけを数えるため、flush の chargePageBudget で判定する (メモ命中・重複は数えない)。
      budgetSkippedNodes.add(node);
      droppedTransient++;
      return;
    }
    queuedNodes.add(node);
    const block = blockAncestor(node);
    const resolvedContext = isNmtProvider()
      ? ""
      : typeof context === "string"
      ? context
      : translationContext(node, block, blockContextSnapshot(block));
    queue.push({ node, text, context: resolvedContext, _y: y || 0 }); // _y = 所属ブロックのページ絶対Y (sortTopDown 用)
  }

  // 拡張 context が生きているか (リロード/更新後に置き去りになった古いスクリプトかの判定)。
  // 失効すると chrome.runtime.id が undefined になり、chrome API 呼び出しは例外を投げる。
  const contextAlive = () => ExtUtil.contextAlive(SCRIPT_MARKER, scriptOwner);
  // context 失効時などに翻訳を止め、observer/timer を後始末してこれ以上 chrome API を叩かないようにする。
  function shutdown() {
    translating = false;
    runId += 1; // 進行中ループを中断
    try { stopObservers(); } catch (_e) { /* noop */ }
  }

  // ---- background への翻訳依頼 ----
  // batch ({node,text}[]) を渡す。batchId を採番して登録し、streaming の TRANSLATE_PARTIAL が
  // batchId→node を引いて逐次適用できるようにする。
  function sendBatch(batch) {
    const batchId = ++batchSeq;
    pendingBatches.set(batchId, batch);
    const texts = batch.map((b) => b.text);
    const contexts = batch.map((b) => b.context || "");
    // 形式崩れで送り直したノードを含むバッチ。再び崩れたら SW は学習サイズを縮める。
    const resent = batch.some((g) => (g.members || []).some((m) => m.formatResent));
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage({ action: A.TRANSLATE_BATCH, texts, contexts, settings, batchId, sessionId, resent }, (res) => {
          pendingBatches.delete(batchId);
          if (chrome.runtime.lastError) {
            resolve({ ok: false, error: "runtime", message: chrome.runtime.lastError.message });
            return;
          }
          resolve(res || { ok: false, error: "empty" });
        });
      } catch (_e) {
        // 拡張のリロード/更新で context が失効 (Extension context invalidated)。静かに停止する。
        pendingBatches.delete(batchId);
        shutdown();
        resolve({ ok: false, error: "context" });
      }
    });
  }

  function sleep(ms) { return new Promise((r) => window.setTimeout(r, ms)); }

  // 429 の理由を API 本文(res.message)から判定する。無料枠の「1日上限(RPD)」や残高切れ(insufficient_quota)は
  // その日ずっと 429 を返すので、リトライや並列削減では解けない。解ける「分あたり上限(RPM)」と区別する。
  function quotaScope(res) {
    if (!res || res.error !== "http" || res.status !== 429) return null;
    const m = String(res.message || "").toLowerCase();
    // per-minute を先に判定する (「per minute ... daily」の両方を含む本文は RPM 扱い = リトライ可能に倒す)。
    if (m.includes("perminute") || m.includes("per minute") || m.includes("per-minute")) return "minute";
    // 1 日上限 / 残高切れの判定語は popup の表示と共有する (TranslationBatch.isDailyQuotaMessage が単一ソース)。
    if (TranslationBatch.isDailyQuotaMessage(m)) return "day";
    return null;
  }

  // 入力サイズ起因の 400 (context-length / request-too-large) と設定起因の 400 の切り分けは
  // TranslationBatch.isOversize が担い、flush worker は classifyBatchResult 経由で使う
  // (旧 isOversizeRequest ラッパーは分類器へ集約したため撤去した)。

  // 一時エラー (429 / 通信 / 5xx) は指数バックオフでリトライ。致命的/恒久エラーはそのまま返す。
  async function sendBatchWithRetry(batch, myRun) {
    for (let attempt = 0; ; attempt++) {
      if (myRun !== runId) return { ok: false, error: "aborted" };
      const res = await sendBatch(batch);
      if (res && res.ok) return res;
      // MyMemory 等の NMT は無料枠で 429 を即返す。429 を数百ms 後にリトライしても解けず、
      // 指数バックオフ分(約2秒/バッチ)を丸ごと無駄にするだけなので、NMT の 429 は即諦める。
      const isNmt = isNmtProvider();
      // incomplete はここでは retry しない。flush が扱う: 形式崩れは 1 回だけ直ちに送り直し
      // (件数ずれは半分に分ける)、それ以外は未訳分をより小さい batch へ分割して再キューする。
      const transient = TranslationBatch.shouldRetry(res, { isNmt, quotaScope: quotaScope(res) });
      if (transient && attempt < MAX_RETRY) {
        // HTTP ステータス付きの失敗 (429・5xx) もプロバイダの応答。送り直しがタイムアウトしても停止・打ち切りに数えない。
        if (res && res.error === "http" && myRun === runId) noteProviderAnswered();
        // 429 時のバッチ縮小は background(BatchTuner) を単一ソースにし、res.nextBatchSize で反映する
        // (クライアント側の自前半減は廃止 = 二重管理の解消)。ジッタで 10 並列ワーカーの同時リトライを分散。
        await sleep(700 * (attempt + 1) + Math.floor(Math.random() * 300));
        continue;
      }
      return res || { ok: false, error: "empty" };
    }
  }

  // 1 ノードに訳文を適用 (原文を保持しつつ in-place 置換)。streaming の早出しと最終確定で共用。
  function applyOne(item, t) {
    if (!item) return;
    const nv = item.node.nodeValue;
    // 適用してよいのは「原文のまま」or「我々が前に書いた値(streaming の早出し partial 含む)」のときだけ。
    // それ以外 (in-flight 中にページが書き換えた) は触らず retryable に残す (MutationObserver が新値を再キュー)。
    // → 最終確定 (完全 JSON) は、早出し partial と異なれば上書きして訂正できる。
    if (nv !== item.text && nv !== writtenValue.get(item.node)) return;
    translatedNodes.add(item.node);
    if (typeof t === "string" && t.length > 0 && t !== item.text && t !== nv) {
      if (!originalMap.has(item.node)) { originalMap.set(item.node, item.text); noteReplaced(); }
      item.node.nodeValue = t;
      writtenValue.set(item.node, t); // 我々が書いた値を記録 (ページの後続書き換えと判別する)
      noteScopeWrite(item.node, item.text);
    }
  }
  // popup の「翻訳中」表示へ、置き換えた累積件数を知らせる。送信は COUNT_REPORT_MS に 1 回まで。
  // done 後 (スクロール翻訳) と fatal 後は送らない。done 直前の未送信分は notifyProgress が先に流す。
  function noteReplaced() {
    replacedCount++;
    if (announced || fatal || countTimer) return;
    countTimer = window.setTimeout(() => {
      countTimer = null;
      if (translating && !announced && !fatal) notifyProgress("count", { count: replacedCount });
    }, COUNT_REPORT_MS);
  }
  function batchMembers(item) {
    return item && Array.isArray(item.members) ? item.members : (item ? [item] : []);
  }
  function applyBatchItem(item, t) {
    for (const member of batchMembers(item)) applyOne(member, t);
  }
  function groupBatchItems(items) {
    return TranslationBatch.groupContextualTexts(
      items.map((item) => item.text),
      items.map((item) => isNmtProvider() ? "" : item.context || "")
    ).map((group) => ({
      text: group.text,
      context: group.context,
      members: group.indices.map((index) => items[index]),
    }));
  }
  // in-flight 中にページ側が文字を直した場合、MutationObserver 時点では queuedNodes に阻まれていた新値を
  // 応答解放時に再キューする。applyOne の exact current-value guard と組み合わせ、古い訳文は適用しない。
  function releaseBatchItem(item) {
    for (const member of batchMembers(item)) {
      queuedNodes.delete(member.node);
      if (isRewritten(member)) enqueue(member.node, member._y);
    }
  }
  // バッチ全体に適用 (最終確定)。streaming で既に適用済みのノードは nodeValue 不一致で applyOne がスキップする。
  function applyTranslations(batch, translations) {
    for (let i = 0; i < batch.length; i++) applyBatchItem(batch[i], translations[i]);
  }
  // NMT の部分失敗は訳文として原文を返すため、文字列比較では正当な無変更応答と区別できない。
  // background が明示した失敗 index だけを数え、done を partial にする。
  function markFailedTranslations(batch, failedIndices) {
    if (!Array.isArray(failedIndices)) return 0;
    let dropped = 0;
    for (const index of new Set(failedIndices)) {
      const group = Number.isInteger(index) ? batch[index] : null;
      if (!group) continue;
      for (const member of batchMembers(group)) {
        if (!translatedNodes.has(member.node) || member.node.nodeValue !== member.text) continue;
        dropped++;
      }
    }
    droppedTransient += dropped;
    return dropped;
  }
  // 原文→訳文をメモに登録 (同一原文の再翻訳を API なしでキャッシュ適用するため)。上限超過後は新規登録のみ止める。
  // バッチ応答を原文→訳文メモに登録する。SPA 再レンダで Text ノード実体が差し替わっても、同一原文を
  // API に再送せずキャッシュ適用するためのもの。full=true は「完全な正常応答 (res.ok)」を表す。
  // full のとき訳文=原文 (LLM が『既に target 言語』等で原文を返した・固有名詞/記号で変化なし) でも登録する。
  // これをしないと「訳しても変わらないテキスト」がメモに残らず、ノード差し替えのたびに毎回再送信され
  // (= 静止ページでも自動翻訳 ON でトークンを食い続ける)。一方 full=false (部分失敗で原文のまま返った可能性が
  // ある) のときは訳文=原文を登録しない (失敗を『訳不要』と誤キャッシュして永久に未訳化するのを防ぐ)。
  function rememberTranslations(batch, translations, full) {
    for (let i = 0; i < batch.length; i++) {
      const src = batch[i] && batch[i].text;
      const key = batch[i] && memoKey(src, batch[i].context || "");
      const t = translations[i];
      if (typeof src !== "string" || !src || typeof t !== "string" || !t) continue;
      if (t === src && !full) continue; // 部分失敗の原文返しはキャッシュしない (後で訳し直せるよう残す)
      if (translationMemo.size >= MEMO_MAX && !translationMemo.has(key)) continue;
      translationMemo.set(key, t);
      memoTexts.add(src); // MEMO_MAX で弾いた行は登録しない (memoTexts は「メモに当たり得る原文」だけを持つ)
    }
  }

  // 翻訳の優先順位を「ページ上から下」にする: enqueue 時に確定した各アイテムの所属ブロック絶対Y(_y)で昇順ソート。
  // 絶対Y(top+scrollY)はスクロール不変なので、flush 時に node 毎の getBoundingClientRect を読み直す必要はない
  // (旧実装は pending 全件で rect を読んでいた → block 単位で enqueue 時に 1 回読む方式に変更し reflow を削減)。
  function sortTopDown(items) {
    items.sort((a, b) => a._y - b._y);
  }

  // 形式だけ崩れた応答 (res.resend) の未訳分を、直ちに 1 回だけ送り直すバッチの配列にする。件数ずれ (res.got > 0) は
  // 同じ内容だと繰り返しやすいので半分に分け、JSON 崩れはそのまま送る。分割の回数 (incompleteRetry) は消費しない。
  // 返り値が空なら (2 回目以降) 通常の requeueIncompleteBatch で分割する。
  function claimImmediateResend(batch, res) {
    const pending = batch.flatMap(batchMembers).filter(isPendingOriginal);
    if (pending.some((b) => b.formatResent || b.incompleteRetry)) return [];
    for (const b of pending) { b.formatResent = true; queuedNodes.add(b.node); }
    const groups = batch.filter((group) => batchMembers(group).some(isPendingOriginal));
    if (!groups.length) return [];
    if (!(res.got > 0) || groups.length === 1) return [groups];
    const half = Math.ceil(groups.length / 2);
    return [groups.slice(0, half), groups.slice(half)];
  }

  // LLM 出力が途中で切れた/入力上限を超えたバッチの、まだ原文のままのノードを queue へ戻す。
  // attemptedCount が 1 (これ以上分割できない) か再キュー上限超過のノードは諦め、未訳として数える。
  function requeueIncompleteBatch(batch, res) {
    const attemptedCount = TranslationBatch.attemptedTextCount(res, batch.length);
    if (attemptedCount > 1) {
      currentBatchSize = Math.max(1, Math.min(currentBatchSize, Math.floor(attemptedCount / 2)));
      warmupLeft = 0; // warm-up の固定サイズでは縮めた分割が効かないので終える
    }
    for (const group of batch) {
      for (const b of batchMembers(group)) {
        if (!isPendingOriginal(b)) continue;
        // 再キュー上限を超えて諦めたノードは未訳のまま残る。transient drop と同様に数え、
        // done を partial で正直に通知する (「完了なのに一部未訳」の無言化を防ぐ)。
        if (attemptedCount === 1 || (b.incompleteRetry || 0) >= INCOMPLETE_REQUEUE_MAX) {
          translatedNodes.add(b.node); droppedTransient++; continue;
        }
        b.incompleteRetry = (b.incompleteRetry || 0) + 1;
        queuedNodes.add(b.node);
        queue.push(b);
      }
    }
  }

  // 非ストリーム LLM のタイムアウト (サーキットブレーカー)。戻り値は呼び出し側 (worker) が未送信分をどうするかの指示:
  //  - "giveup": 疑わしい (直前もタイムアウトだった / 停止明けの試し送信) バッチが続けて止まった。worker が当該バッチ・
  //    未送信・queue を giveUpPending で恒久未訳にする。停止は解除するが連続回数は戻さない (以後の送信も疑わしいまま)。
  //  - "stall": 連続 2 回目以降。30 秒は新規送信を止め (stallUntil)、当該バッチは queue へ戻す。worker が未送信も戻す。
  //  - false: 連続 1 回目。初回で件数が BatchTuner.MIN より多いバッチだけ半分で 1 回 (TIMEOUT_REQUEUE_MAX) 送り直し、
  //    それ以外 (再送待ちから戻したノードを含む・半分で送り直し済み・MIN 以下) は再送待ちへ回す。
  // 共有の currentBatchSize は MIN 未満へ下げない (止まったプロバイダで後続バッチが 1 件まで縮むのを防ぐ)。
  function requeueTimedOutBatch(batch, res) {
    const min = (globalThis.BatchTuner && BatchTuner.MIN) || 1;
    const attemptedCount = TranslationBatch.attemptedTextCount(res, batch.length);
    consecutiveTimeouts++;
    warmupLeft = 0; // warm-up の固定サイズ (12) のままではタイムアウトした大きさを繰り返す
    currentBatchSize = Math.max(min, Math.min(currentBatchSize, Math.floor(attemptedCount / 2)));
    // 送信後に別のバッチで応答があれば (answerSeq が進み、上で数えた consecutiveTimeouts は 0 から数え直し) 連続 1 回目として扱う。
    if (batch.suspect && batch.answerSeq === answerSeq) { stallUntil = 0; stallProbe = false; return "giveup"; }
    if (consecutiveTimeouts >= 2) {
      stallUntil = Date.now() + STALL_MS;
      stallProbe = true;
      returnUnsent(batch);
      return "stall";
    }
    const members = batch.flatMap(batchMembers).filter(isPendingOriginal);
    const retryable = attemptedCount > min && members.every((b) => (b.timeoutRetry || 0) < TIMEOUT_REQUEUE_MAX && !b.transientRetry);
    for (const b of members) {
      if (!retryable) { holdForRetry(b); continue; }
      b.timeoutRetry = (b.timeoutRetry || 0) + 1;
      queuedNodes.add(b.node);
      queue.push(b);
    }
    return false;
  }

  // 送らなかった (または停止で送り直す) グループを queue へ戻す。待機回数・timeoutRetry は変えず、queuedNodes は維持する。
  // 陳腐化したノードは次の flushQueued の濾過が捨てる / 新しい文言で積み直す。
  function returnUnsent(groups) {
    for (const it of groups.flatMap(batchMembers)) {
      queuedNodes.add(it.node);
      queue.push(it);
    }
  }

  // 打ち切り: グループと queue の全ノードを恒久未訳 (translatedNodes + droppedTransient) にする。
  // 文言が変わったノードは新しい文言で積み直す。応答解放 (releaseBatchItem) が既に積んだ同じ node の新しいエントリも
  // 恒久にせず、ここで 1 本に積み直す。
  function giveUpPending(groups) {
    const items = groups.flatMap(batchMembers).concat(queue.splice(0, queue.length));
    const renewed = new Map();
    for (const it of items) if (isRewritten(it)) renewed.set(it.node, it._y);
    for (const it of items) {
      if (renewed.has(it.node)) continue;
      queuedNodes.delete(it.node);
      if (!it.node.isConnected || translatedNodes.has(it.node)) continue;
      translatedNodes.add(it.node);
      droppedTransient++;
    }
    for (const [node, y] of renewed) { queuedNodes.delete(node); enqueue(node, y); }
  }

  // 切断されておらず訳済みでもないのに、キューに積んだ時から文言が変わったノード。
  // 原文のまま未訳で、まだ送る対象か。
  function isPendingOriginal(it) {
    return it.node.isConnected && it.node.nodeValue === it.text && !translatedNodes.has(it.node);
  }
  function isRewritten(it) {
    return it.node.isConnected && it.node.nodeValue !== it.text && !translatedNodes.has(it.node);
  }

  // 訳文を伴わない失敗で諦めたバッチを処理する。retryLater なら時間を置いて再送する待機へ (translatedNodes にも
  // 未訳数にも入れない)。それ以外は処理済み扱いにし、transient のときだけ未訳数へ加算する。
  function dropBatch(batch, transient, retryLater) {
    for (const group of batch) {
      for (const b of batchMembers(group)) {
        if (retryLater) { holdForRetry(b); continue; }
        translatedNodes.add(b.node);
        if (transient) droppedTransient++;
      }
    }
  }

  // 一時エラーで諦めた item を再送待ちに入れる。回数上限 (TRANSIENT_RETRY_DELAYS_MS の長さ) を超えたら恒久未訳。
  function holdForRetry(item) {
    // 切断済み・文言が変わった・訳済みのノードは待機に入れない (文言が変わったものは通常経路が取り込む)。
    if (!isPendingOriginal(item)) return;
    const n = item.transientRetry || 0;
    if (n >= TRANSIENT_RETRY_DELAYS_MS.length) {
      translatedNodes.add(item.node);
      droppedTransient++;
      return;
    }
    item.retryDue = Date.now() + TRANSIENT_RETRY_DELAYS_MS[n];
    retryWaiting.set(item.node, item);
    armRetryTimer();
  }

  function armRetryTimer() {
    if (retryWaiting.size === 0) return;
    let due = Infinity;
    for (const it of retryWaiting.values()) if (it.retryDue < due) due = it.retryDue;
    if (retryTimer) {
      if (due >= retryTimerDue) return; // 既存のタイマーのほうが早い
      window.clearTimeout(retryTimer);   // 期限の早いノードが入った → 張り直す
    }
    retryTimerDue = due;
    const run = runId;
    retryTimer = window.setTimeout(() => fireRetryWaiting(run), Math.max(0, due - Date.now()));
  }

  // 待機を全て捨てタイマーを止める (stopObservers・fatal・startTranslate の状態リセットで共用)。
  function clearRetryWaiting() {
    if (retryTimer) window.clearTimeout(retryTimer);
    retryTimer = null;
    retryWaiting = new Map();
  }

  // 期限のノードを再投入する。切断済み・文言が変わった・既に訳済みのノードは捨てる (通常経路が拾う)。
  function fireRetryWaiting(run) {
    retryTimer = null;
    if (run !== runId) return; // 旧 run のタイマーは新 run の待機に触れない
    if (!translating || fatal || !contextAlive()) { retryWaiting = new Map(); return; }
    const now = Date.now();
    let requeued = 0;
    for (const [node, it] of retryWaiting) {
      if (it.retryDue > now) continue;
      retryWaiting.delete(node);
      if (!isPendingOriginal(it)) continue;
      it.transientRetry = (it.transientRetry || 0) + 1;
      queuedNodes.add(node);
      queue.push(it);
      requeued++;
    }
    armRetryTimer();
    if (requeued > 0) scheduleFlush();
    else maybeAnnounceDone(run);
  }

  // flush の予算判定 (上から下の順)。API へ送る一意要素 (グループ) 単位で数え、同じ原文を既に数えたノード
  // (requeue・再送待ちからの再投入) は数え直さない。上限超過のグループは全メンバーを原文のまま残して未訳に数える。
  function chargePageBudget(groups) {
    const kept = [];
    for (const group of groups) {
      const members = batchMembers(group);
      if (members.some((m) => budgetCharged.get(m.node) !== m.text)) {
        if (pageTextCount >= PAGE_MAX_TEXTS || pageCharCount + group.text.length > PAGE_MAX_CHARS) {
          for (const m of members) { budgetSkippedNodes.add(m.node); queuedNodes.delete(m.node); droppedTransient++; }
          continue;
        }
        pageTextCount++;
        pageCharCount += group.text.length;
        for (const m of members) budgetCharged.set(m.node, m.text);
        group.charged = true;
      }
      kept.push(group);
    }
    return kept;
  }

  // SW のキャッシュ (L2/L3) に当たったグループは API を使っていないので、今回数えていた分だけ予算を戻す。
  function refundCacheHits(batch, res) {
    if (!res || !Array.isArray(res.cacheHitIndices)) return;
    for (const index of new Set(res.cacheHitIndices)) {
      const group = Number.isInteger(index) ? batch[index] : null;
      if (!group || !group.charged) continue;
      group.charged = false;
      pageTextCount--;
      pageCharCount -= group.text.length;
      for (const m of batchMembers(group)) budgetCharged.delete(m.node);
    }
  }

  // ---- バッチ翻訳 (キューを上→下順にワーカープールで捌く。同時 flush は1本に直列化) ----
  async function flush() {
    flushTimer = null;
    // 走行中の多重 flush を抑止。これで瞬間的な同時リクエストが concurrencyFor() に収まり、
    // 429 が激減 → BatchTuner が小さい値に張り付かず育つ (体感速度の核心)。
    if (flushing || !translating || fatal) return;
    if (!contextAlive()) { shutdown(); return; }
    if (stallUntil > Date.now()) { scheduleFlush(); return; } // プロバイダ停止中は期限まで送らない (queue はそのまま)
    flushing = true;
    const myRun = runId;
    try {
      await flushQueued(myRun);
    } catch (e) {
      // content 側の想定外の例外 (バッチ単位の例外は worker が数える)。件数が分からないので 1 件以上の未訳として数え、
      // done を partial にする (無言で完了にしない)。flushing は必ず下ろし、以後の flush を止めない。
      dbg("flush error", e);
      if (myRun === runId) droppedTransient++;
    } finally {
      // 自分の run のときだけ flushing を下ろす。await 中に再翻訳 (startTranslate) が始まると、新 run は
      // flushing=false にリセットして自分の flush を走らせる。古い flush がここで無条件に下ろすと、走行中の
      // 新 flush を「走っていない」と見なし、新 run の 1.5 秒保険タイマー (maybeAnnounceDone) が訳し終える前に
      // done を通知してしまう (T-D1)。他 run の flushing はその run の flush / startTranslate が管理する。
      if (myRun === runId) flushing = false;
    }
    if (myRun !== runId) return;
    if (fatal) { clearRetryWaiting(); notifyProgress("error", { detail: fatal }); return; }
    // 走行中に新規追加された分があれば次サイクルで処理 (停止中なら scheduleFlush が停止明けまで遅らせる)
    if (translating && queue.length > 0) { scheduleFlush(); return; }
    maybeAnnounceDone(myRun);
  }

  // タイムアウト以外でプロバイダが応答した (訳・部分訳・縮小要求・HTTP ステータス付きの失敗)。network・runtime・empty 等は
  // 応答とみなさない。応答したら連続タイムアウトの計数と停止を解く。fatal は run を止めるので対象外。
  function providerAnswered(outcome, res) {
    if (outcome.kind === "apply" || outcome.kind === "partial" || outcome.kind === "requeue") return true;
    return outcome.kind === "drop" && Boolean(res) && res.error === "http";
  }

  // プロバイダの応答を受けたときの解除。連続タイムアウトの計数・停止・試し送信待ちを戻し、世代を進める
  // (送信済みで疑わしいバッチは世代が違えば連続 1 回目として扱う)。
  function noteProviderAnswered() {
    consecutiveTimeouts = 0; stallUntil = 0; stallProbe = false; answerSeq++;
  }

  // 応答 1 件の分類結果ごとの副作用。worker を止める場合だけ理由 ("fatal" / "stall" / "giveup") を返す。
  // 応答の分類 (判定の順序と条件) は TranslationBatch.classifyBatchResult が単一ソース。ここは副作用だけを持つ。
  function handleBatchResult(batch, res) {
    const outcome = TranslationBatch.classifyBatchResult(res, { isNmt: isNmtProvider(), quotaScope: quotaScope(res) });
    if (providerAnswered(outcome, res)) noteProviderAnswered();
    else if (batch.probe && outcome.kind !== "timeout") stallProbe = false; // タイムアウト以外で終わった試し送信は、以後の送信を試しサイズに固定しない (疑わしいままは変えない)
    if (outcome.kind === "apply") {
      applyTranslations(batch, res.translations);
      rememberTranslations(batch, res.translations, true); // 正常応答 → 訳文=原文 (変化なし) もキャッシュし再送信を断つ
    } else if (outcome.kind === "fatal") {
      // 全体中断して popup/FAB に理由を通知する。分類器が fatal にするのは次のとき:
      //  - no_api_key: キーが無いなら何も訳せない
      //  - LLM の恒久エラー 401/403 (キー無効/失効)・400 (リクエスト不正)・404 (モデル無し): 全バッチ同型に失敗する。
      //    skip して done にすると「未翻訳なのにエラーも出ない (理由不明で詰む)」ため、無言 skip せず原因を見せる。
      //    入力サイズ起因の 400/413 (TranslationBatch.isOversize) はバッチ固有なので fatal にせず requeue へ流す。
      //  - 無料枠の 1 日上限 (RPD) / 残高切れの 429: リトライも並列削減も無駄。errorText が statusQuotaDaily へ展開する
      //  - allFailed: バッチ全件失敗 (MyMemory クォータ枯渇等)。無言で done にせずエラー通知する
      fatal = res;
      return "fatal";
    } else if (outcome.kind === "partial") {
      // 一時エラーでも部分的に成功した訳文は適用する (MyMemory は 1 件の 429/通信失敗で
      // バッチ全体が ok:false になるが成功分は translations に入る)。失敗分は原文のままなので
      // applyTranslations が書き換えをスキップし、全ノードは処理済み化されて再翻訳ループも防ぐ。
      applyTranslations(batch, res.translations);
      markFailedTranslations(batch, res.failedIndices);
      rememberTranslations(batch, res.translations, false); // 部分成功 → 原文返しは失敗かもしれずキャッシュしない
    } else if (outcome.kind === "requeue") {
      // LLM 出力が途中で切れた/入力上限を超えた。確定済みの partial (nodeValue が訳文へ
      // 書き換わったノード) はそのまま残し、まだ原文のままのノードだけ能動的に queue へ戻す。
      // queue に積めば flush 末尾の queue.length>0 判定で再 flush され、BatchTuner が縮めたサイズで
      // 訳し直される。「将来の ingest/スクロール頼み」で done を誤announceし、手動再実行まで未訳放置に
      // なるのを防ぐ。無限ループ防止に再キュー回数を INCOMPLETE_REQUEUE_MAX で打ち切り、超えたら諦める。
      // nextBatchSize が BatchTuner.MIN で下げ止まる場合も、失敗した実 batch の半分以下へ必ず縮める。
      // 1 要素はこれ以上分割できないため同じ入力を再送せず、partial として正直に終了する。
      requeueIncompleteBatch(batch, res);
    } else if (outcome.kind === "timeout") {
      // 非ストリームの 60 秒タイムアウト。連続 1 回目は半分で 1 回だけ送り直す (1 要素・上限到達は再送待ち)。
      // 連続 2 回目以降は停止 ("stall": 未送信も queue へ戻す)、疑わしいバッチの再タイムアウトは打ち切り ("giveup")。
      return requeueTimedOutBatch(batch, res);
    } else {
      // 訳文を伴わない失敗。retryLater (LLM の通信/runtime/429 分・不明/5xx) は再送待ちへ、それ以外は再翻訳ループを
      // 防ぐため処理済み扱いで飛ばし、残りは続ける。transient (レート制限・混雑・通信・stale_session・empty/parse/build/
      // exception・配列なし) は未訳ノード数に数え、done 時に「一部未翻訳」を正直に通知する (無言 skip で
      // 「完了なのに訳されてない」を防ぐ)。null 応答・aborted・context 等は数えない。判定は classifyBatchResult が返す。
      dropBatch(batch, outcome.transient, outcome.retryLater);
    }
    return false;
  }

  // flush 1 回分: queue のスナップショットを重複・陳腐化・メモ命中・予算で絞り、残りをワーカープールで送る。
  async function flushQueued(myRun) {
    if (!currentBatchSize) currentBatchSize = (globalThis.BatchTuner && BatchTuner.DEFAULT) || 25;

    // この時点の queue をスナップショット: 重複と陳腐化 (切断/書換済/翻訳済) を除き、上→下にソート
    const seen = new Set();
    const pending = [];
    const rewritten = new Map();
    for (const x of queue.splice(0, queue.length)) {
      if (seen.has(x.node)) continue;
      if (isPendingOriginal(x)) {
        seen.add(x.node); pending.push(x);
      } else {
        // 陳腐化 (切断/書換済/翻訳済) で捨てるノードは queuedNodes からも外す。残したままだと
        // 以後テキストが変わって再度対象になっても enqueue 冒頭のガードで永久にスキップされる。
        queuedNodes.delete(x.node);
        if (isRewritten(x)) rewritten.set(x.node, x._y);
      }
    }
    // 積んだ後に文言が変わっただけのノード (デバウンス中・停止中の書き換え) は捨てず、新しい文言で積み直す。
    // 同じ node の新しいエントリが既にこの snapshot にあれば (応答解放の積み直し) 二重に積まない。
    for (const [node, y] of rewritten) {
      if (seen.has(node)) queuedNodes.add(node); // 古いエントリの除去で外した印を、新しいエントリのために戻す
      else enqueue(node, y);
    }
    if (pending.length === 0) return;
    // 同一原文を既に訳済みなら API を呼ばずキャッシュ適用する (SPA 再レンダで Text 実体が変わった同文・
    // 繰り返し文言・原文書き戻しの「再翻訳」= 無駄な TRANSLATE_BATCH を防ぐ)。残りだけ API へ送る。
    const toSend = [];
    for (const x of pending) {
      const cached = translationMemo.get(memoKey(x.text, x.context || ""));
      if (cached !== undefined) { queuedNodes.delete(x.node); applyOne(x, cached); }
      else toSend.push(x);
    }
    if (toSend.length === 0) return;
    sortTopDown(toSend);
    // 同一 flush 内の「完全一致原文 + 同一文脈」は 1 要素だけ API へ送り、結果を全 Text node へ fan-out する。
    // 原文または文脈が 1 文字でも違えば統合しないため、会話上の意味が違う同じ短文へ別の訳を保持できる。
    // 入力予算は、その一意要素を上から下の順に数えて判定する (陳腐化・メモ命中・重複 fan-out は数えない)。
    const groupedToSend = chargePageBudget(groupBatchItems(toSend));
    if (groupedToSend.length === 0) return;
    if (!announced) notifyProgress("progress");

    // 共有カーソルから「その時点の currentBatchSize」個ずつ取り出す。
    // → BatchTuner が育てたサイズが同一 flush 内のあとのバッチにも即反映される (旧: flush 開始時のサイズで固定)。
    let cursor = 0;
    // 未送信グループを取り出し (カーソルを末尾へ進め)、他の worker も次のバッチを切り出さないようにする。
    const redo = []; // 形式崩れの送り直し。区切りを保ったまま、未送信より先に送る (worker 間で共有)
    const takeUnsent = () => {
      const rest = redo.splice(0).flat().concat(groupedToSend.slice(cursor));
      cursor = groupedToSend.length;
      return rest;
    };
    // 停止明けの最初の flush は試し送信: worker 1 本・MIN 件以下だけ送り、残りは queue へ戻す。
    const probe = stallProbe;
    const minSize = (globalThis.BatchTuner && BatchTuner.MIN) || 1;
    async function worker() {
      while (redo.length || cursor < groupedToSend.length) {
        if (myRun !== runId || fatal || !translating) return;
        if (stallUntil > Date.now()) { returnUnsent(takeUnsent()); return; } // 別の worker が停止を始めた
        // 開始直後の数バッチは小サイズ (TTF 短縮 + 全ワーカーに分散)。以降は自動学習サイズ。
        let batch = redo.shift();
        if (!batch) {
          let size;
          if (probe) size = Math.max(1, Math.min(minSize, currentBatchSize));
          else if (warmupLeft > 0) { warmupLeft--; size = WARMUP_BATCH_SIZE; }
          else size = Math.max(1, currentBatchSize);
          batch = groupedToSend.slice(cursor, cursor + size);
          cursor += batch.length;
        }
        batch.suspect = consecutiveTimeouts > 0 || stallProbe; // 直前もタイムアウトだった送信が再び止まったら打ち切る
        batch.answerSeq = answerSeq; // 戻るまでに別のバッチで応答があったら打ち切らない
        batch.probe = probe;
        if (probe) returnUnsent(takeUnsent());
        try {
          const res = await sendBatchWithRetry(batch, myRun);
          if (myRun !== runId) return;
          for (const b of batch) releaseBatchItem(b);
          // バッチサイズ自動学習は background(tuningMem) を単一ソースとし、ok/エラー問わず nextBatchSize を採用する。
          if (res && res.nextBatchSize) currentBatchSize = res.nextBatchSize;
          refundCacheHits(batch, res);
          // 形式崩れは flush 全体の終了を待たずに送り直す。
          const resend = res && res.resend ? claimImmediateResend(batch, res) : [];
          if (resend.length) {
            noteProviderAnswered();
            redo.push(...resend);
            continue;
          }
          const stop = handleBatchResult(batch, res);
          // 止まったプロバイダへ残りを送り続けない: 停止は未送信を queue へ戻し、打ち切りは当該・未送信・queue を恒久未訳にする。
          if (stop === "stall") returnUnsent(takeUnsent());
          else if (stop === "giveup") giveUpPending(batch.concat(takeUnsent()));
          if (stop) return;
        } catch (e) {
          // content 側の例外: このバッチは数える恒久未訳にし、他のバッチと flushing の解除は続ける。
          // releaseBatchItem より前の例外でも queuedNodes を外す (残すと文言が変わっても二度と訳されない)。
          dbg("batch error", e);
          if (myRun !== runId) return;
          if (probe) stallProbe = false; // 試し送信が応答なしで終わった (タイムアウトではない)
          for (const g of batch) for (const m of batchMembers(g)) queuedNodes.delete(m.node);
          dropBatch(batch, true);
        }
      }
    }
    await Promise.all(Array.from({ length: probe ? 1 : concurrencyFor() }, worker));
  }

  function scheduleFlush() {
    if (flushTimer || flushing || !translating) return;
    let delay = firstFlush ? 0 : 200; // 初回は即時(最初の訳を早く出す)、以降は 200ms デバウンス
    firstFlush = false;
    if (stallUntil > Date.now()) delay = stallUntil - Date.now(); // プロバイダ停止中は停止明けまで待つ
    flushTimer = window.setTimeout(flush, delay);
  }

  // 処理中バッチが無くキューも空 (静か) なら done を通知する。初回は常に通知し、以降 (スクロール翻訳は ON のまま) は
  // 未訳の有無 (partial) が変わった遷移のときだけ done を再通知する。done の後に progress を送ってはいけない
  // (SW が新 run とみなし FAB が loading へ戻る)。
  function maybeAnnounceDone(myRun) {
    if (myRun !== runId || !translating || fatal) return;
    if (flushing || queue.length > 0 || flushTimer) return;
    // 恒久未訳 (リトライ枯渇・入力予算超過など) と再送待ちが 1 つでも残る間は「一部未翻訳」として正直に通知する。
    const partial = droppedTransient > 0 || retryWaiting.size > 0;
    const first = !announced;
    if (!first && partial === announcedPartial) return;
    dbg("DONE announced (queue 空) droppedTransient=", droppedTransient, "waiting=", retryWaiting.size);
    announced = true;
    announcedPartial = partial;
    // 解消 (true→false) は SW が partial を解除できるよう partialResolved で通知する。
    notifyProgress("done", partial ? { partial: true } : first ? undefined : { partialResolved: true });
  }

  function notifyProgress(state, extra) {
    if (state === "done" && countTimer) {
      window.clearTimeout(countTimer);
      countTimer = null;
      notifyProgress("count", { count: replacedCount });
    }
    try {
      // callback 省略の sendMessage は Promise を返す。受信側不在 (SW 起動の隙間等) の reject は
      // 同期 catch では拾えず unhandled rejection になるので、戻り Promise にも .catch を付けて無視する。
      const p = chrome.runtime.sendMessage(Object.assign({ action: A.TRANSLATION_PROGRESS, state }, extra || {}));
      if (p && typeof p.catch === "function") p.catch(() => {});
    } catch (_e) { /* context 失効 (同期例外) は無視 */ }
  }

  // ---- IntersectionObserver: ビューポート(+先読み)に入ったブロックを翻訳 ----
  function onIntersect(entries) {
    if (!translating) return;
    let added = false;
    const sy = window.scrollY || window.pageYOffset || 0;
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      const block = entry.target;
      io.unobserve(block);        // 一度可視になったら監視解除 (翻訳は一度きり)
      flushedBlocks.add(block);
      // entry.boundingClientRect は IO 仕様上常に存在し追加読みなし。万一欠落時のみ block を実測フォールバック
      // (0 固定だと画面下部の block が y=sy で上位に誤ソートされるのを防ぐ)。
      const y = (entry.boundingClientRect ? entry.boundingClientRect.top : block.getBoundingClientRect().top) + sy;
      if (enqueueBlockNodes(block, y)) added = true;
    }
    if (added) scheduleFlush();
  }

  // 0×0 で observe した block の再評価/RO 監視を打ち切る。
  function detachZeroSized(block) {
    zeroSizedBlocks.delete(block);
    if (ro) { try { ro.unobserve(block); } catch (_e) { /* noop */ } }
  }
  // DOM から外れた 0×0 block を掃除して RO の強参照を解放する。0×0 のまま resize せず除去された block は
  // onResize も ingest 再収集も来ず detach されないため、再走査タイミングで列挙して回収する(リーク上限)。
  function sweepZeroSized() {
    if (zeroSizedBlocks.size === 0) return;
    for (const b of zeroSizedBlocks) { if (!b.isConnected) detachZeroSized(b); } // Set は反復中の delete 安全
  }

  // 初回 0×0 で io.observe した block が、後から高さを得て near 化したら即翻訳へ promote する単一ソース。
  // ingest(reingest/MO 由来) と onResize(ResizeObserver 由来) の双方から呼ぶ。promote した block の全ノードを enqueue する。
  // 戻り値: enqueue したか(呼び出し側が scheduleFlush するため)。
  function promoteSizedBlock(block, meta) {
    if (!translating || !block) return false;
    if (flushedBlocks.has(block)) { detachZeroSized(block); return false; } // 既に取り込み済み
    if (!block.isConnected) { detachZeroSized(block); return false; }        // DOM から外れた
    // meta を渡されたら共有(ingest の metaCache 経由=同一 block を複数ノードで再評価しても rect は 1 回読み)。
    // onResize はサイズ変化イベントなので最新 rect が要る → 渡さず blockMeta で読み直す。
    const m = meta || blockMeta(block);
    if (m.zeroSized) return false;        // まだ 0×0 → 監視継続(次の resize/tick で再評価)
    detachZeroSized(block);                // サイズ確定 → 再評価/RO 監視を終了
    if (!m.near) return false;             // サイズは付いたが画面外 → IO(スクロール発火)に委ねる(io.observe 済み)
    if (io) { try { io.unobserve(block); } catch (_e) { /* noop */ } } // IO 後発火による二重取り込みを止める
    flushedBlocks.add(block);              // 以後この block 内の動的追加も即取り込み(冪等)
    return enqueueBlockNodes(block, m.y);
  }

  // block 内の未訳ノードを文脈付きで積む (collectNodes は既訳ノードを accept で弾く)。戻り値: 1 件でも積んだか。
  function enqueueBlockNodes(block, y) {
    let added = false;
    const snapshot = isNmtProvider() ? null : blockContextSnapshot(block);
    for (const node of collectNodes(block)) {
      enqueue(node, y, snapshot ? translationContext(node, block, snapshot) : "");
      added = true;
    }
    return added;
  }

  // ---- ResizeObserver: 初回 0×0 だった block の高さ確定を能動検知 ----
  // チャート(canvas/svg)のピクセル描画は DOM mutation を伴わずレイアウトサイズだけ変える=MO/IO では拾えないため、
  // サイズ変化そのものを購読する ResizeObserver で「描画完了でパネルに高さが付いた瞬間」を捉えて即翻訳する。
  function onResize(entries) {
    if (!translating) return;
    let added = false;
    for (const entry of entries) { if (promoteSizedBlock(entry.target)) added = true; }
    dbg("onResize entries=", entries.length, "promoted→queue=", added, "queue=", queue.length);
    if (added) scheduleFlush();
  }

  // ---- MutationObserver: 動的追加 (無限スクロール / SPA) を取り込む ----
  // style 属性文字列を DOM(CSSOM) に解釈させ "display" 宣言の実値 (無ければ null) だけを取り出す使い捨て要素。
  // 正規表現での文字列走査だと content:"display: grid" や background:url(...display:none...)、
  // カスタムプロパティ (--x: display:none) 等、他プロパティの値中に現れる "display:" を誤検知しうるため、
  // ブラウザ標準の CSSStyleDeclaration パーサに解釈させて実際の宣言だけを安全に得る。document に接続しない
  // ため layout/paint は発生しない (cssText 代入は純粋な CSSOM 文字列パース)。
  const displayProbe = document.createElement("div");
  function extractDisplayValue(styleStr) {
    displayProbe.style.cssText = styleStr || "";
    const v = displayProbe.style.display;
    return v ? v.trim().toLowerCase() : null;
  }
  // style 属性の変化が display プロパティに触れているときだけ true。動画のシークバー/プログレスバー等は
  // 再生中ずっと width/left/transform 等の style を高頻度に書き換え続けるが、それらは可視性とは無関係。
  // ATTR_FILTER に style を含めた本来の意図 (表示トグルの検知) に絞り込み、可視性と無関係な style 連打で
  // scheduleAttrReingest/ingest が回り続けてメインスレッドを食う (= 動画プレイヤー側の描画が乱れる一因) のを防ぐ。
  // display:none との単純な往復だけでなく、CSSクラス/スタイルシートで隠されていた要素にインラインで
  // display が新規追加/変更/削除される (= オーバーライドで可視化/非表示化しうる) ケースも値の変化として拾う。
  function styleVisibilityChanged(oldVal, newVal) {
    return extractDisplayValue(oldVal) !== extractDisplayValue(newVal);
  }

  function handleLocationChange() {
    if (location.href === lastHref) return false;
    lastHref = location.href;
    const automatic = Boolean(settings && settings.autoTranslate);
    if (automatic && window.top === window.self) {
      // 自動翻訳は常駐 FAB → SW が最新設定/blacklist を再評価して新しい page session を開始する。
      // 旧runはここで止め、遷移先が除外対象だった場合に本文を先行送信しない。
      translating = false;
      runId += 1;
      stopObservers();
      return true;
    }
    if (manualRun || automatic) {
      // 手動翻訳中の SPA も従来どおり追従するが、単なる reingest ではなく新runへ入り直して
      // ページ予算・announced・旧DOM参照・sourceLang:auto の検出結果を完全にリセットする。自動翻訳の
      // サブフレーム内SPAはトップフレームFABからURLが見えないため、同じsession内でここから再開始する。
      void startTranslate(requestedSettings || settings, sessionId, manualRun).catch(() => shutdown());
    } else {
      // グローバル自動翻訳をOFFにした別タブで旧auto runが残っていた場合は、新ルートへ持ち越さない。
      restore();
    }
    return true;
  }

  function onMutate(mutations) {
    if (!translating) return;
    if (handleLocationChange()) return;
    for (const m of mutations) {
      if (m.type === "characterData") {
        // サイトが既存テキストノードを書き換えたケース (SPA/チャット等の文言差し替え)。
        const tn = m.target;
        budgetSkippedNodes.delete(tn); // 書き換えられたテキストは上限を再評価する
        retryWaiting.delete(tn); // 再送待ちだったノードは新しい文言として取り込み直す (古い item を再送しない)
        if (translatedNodes.has(tn)) {
          // (a) 我々が書いた訳文のままなら無視 (自己書き換えでの再発火/ループ防止)。必ず最初に判定する。
          if (tn.nodeValue === writtenValue.get(tn)) continue;
          // (b) ページが「我々が訳した原文」へ書き戻しただけ (SPA 仮想 DOM の同値再適用) → 通常はキャッシュ済みの
          //     訳文を同期で即書き戻す。ページ側も MutationObserver 等で直後に原文へ戻す Web Component では、双方が
          //     マイクロタスク内で書き換え続けると入力イベントまで停止する。短時間の再衝突時はページ側を優先して連鎖を
          //     止める。translatedNodes は維持するため、原文になったノードを再キュー/API 送信するループにも入らない。
          const wv = writtenValue.get(tn);
          if (wv != null && tn.nodeValue === originalMap.get(tn)) {
            const now = Date.now();
            const last = originalReapplyAt.get(tn);
            originalReapplyAt.set(tn, now);
            if (last == null || now - last >= ORIGINAL_REAPPLY_COOLDOWN_MS) tn.nodeValue = wv;
            continue;
          }
          // (c) 別テキストへの実差し替え (チャット編集/SPA 本文入替) → 翻訳済みマーク/原文記録を捨てて訳し直す
          //     (古い訳の残留や復元時の誤上書きを防ぐ)。
          translatedNodes.delete(tn);
          originalMap.delete(tn);
          writtenValue.delete(tn);
          originalReapplyAt.delete(tn);
        }
        ingest(tn.parentNode || tn);
        continue;
      }
      if (m.type === "attributes") {
        const newAttrVal = m.target.getAttribute(m.attributeName);
        // 値が実質変化していない書き戻し (同値の再設定) は無視。class 連打 (動画プレイヤーの自動非表示制御等) で
        // 多いパターンを安価に弾く (文字列1回比較のみ・reflow なし)。
        if (m.oldValue === newAttrVal) continue;
        // style 連打 (動画シークバー等) は可視性遷移があったときだけ通す (詳細は styleVisibilityChanged 参照)。
        if (m.attributeName === "style" && !styleVisibilityChanged(m.oldValue, newAttrVal)) continue;
        // class/style/hidden/aria 等の変化で display:none→表示になったドロップダウン/モーダル/タブ/
        // アコーディオンの中身を取り込む。属性は高頻度で変わる(ホバー/アニメ)ので個別 ingest せず、
        // 対象をためてデバウンス再 ingest する (collectNodes は既訳/監視中ブロックを skip するので冪等)。
        scheduleAttrReingest(m.target);
        continue;
      }
      for (const node of m.addedNodes) ingest(node);
    }
  }

  // 属性駆動の再 ingest。高頻度な属性変化を 250ms に集約し、ためた要素の配下だけを取り込み直す。
  function scheduleAttrReingest(el) {
    if (el) pendingAttrRoots.add(el);
    if (!attrTimer) attrTimer = window.setTimeout(runAttrReingest, 250);
  }

  // 走査の起点を絞る: DOM から外れた要素と、祖先 (shadow root は host へ辿る) も対象にある要素を除く。
  function outermostConnected(els) {
    const roots = new Set();
    for (const el of els) {
      if (!el || !el.isConnected) continue;
      let up = el.parentNode;
      while (up && !els.has(up)) up = up.nodeType === 11 ? up.host : up.parentNode;
      if (!up) roots.add(el);
    }
    return roots;
  }

  function runAttrReingest() {
    attrTimer = null;
    // 置き去りのスクリプトは MutationObserver が生きたままなので、対象を溜め続けないよう捨てて戻る。
    if (!translating || !contextAlive()) { pendingAttrRoots = new Set(); return; }
    const bulk = pendingAttrRoots.size > 30; // 絞り込み前の件数で決める (大量変化は下の軽い補完も要る)
    const roots = outermostConnected(pendingAttrRoots);
    const body = document.body || document.documentElement;
    const whole = roots.has(body) || roots.has(document.documentElement);
    // 属性変化が多発するページ (アニメ/ホバーで class が頻繁に変わる) でも、大量変化と body 全走査は毎秒1回まで。
    if (bulk || whole) {
      const wait = 1000 - (Date.now() - lastAttrFullScan);
      if (wait > 0) {
        // 集合は残して残り時間後に予約する (待機中に溜まった分も畳まれる。捨てると表示切替を取りこぼす)。
        attrTimer = window.setTimeout(runAttrReingest, Math.max(50, wait));
        return;
      }
      lastAttrFullScan = Date.now();
    }
    pendingAttrRoots = new Set();
    if (whole) { ingest(body); return; }
    for (const r of roots) ingest(r);
    if (!bulk) return;
    // 変化した要素の外で起きる 2 つ (0×0 block のサイズ確定と後付けの shadow root) だけは全体を軽く確かめる。
    let added = false;
    for (const block of zeroSizedBlocks) { if (promoteSizedBlock(block)) added = true; } // 外れた block の掃除も兼ねる
    if (added) scheduleFlush();
    ingestUnwatchedShadowHosts(body);
  }

  // scope 配下で未監視の shadow root を持つ host だけを取り込む (テキストは走査せず shadowRoot の有無だけを見る)。
  // 監視済みの root は中の host を続けて調べる。未監視の host の中は ingest が歩く。
  function ingestUnwatchedShadowHosts(scope) {
    ingestUnwatchedShadowHost(scope);
    for (const el of scope.querySelectorAll("*")) ingestUnwatchedShadowHost(el);
  }

  function ingestUnwatchedShadowHost(el) {
    const shadow = el.shadowRoot;
    if (!shadow) return;
    if (observedShadowRoots.has(shadow)) ingestUnwatchedShadowHosts(shadow);
    // 除外マーカーが付いた host は collectNodes が枝刈りして監視登録しないため、毎回 ingest しないよう先に除く。
    else if (!el.matches(SKIP_CLOSEST)) ingest(el);
  }

  // 初回翻訳 / SPA 遷移後はコンテンツが段階的に描画されるので、REINGEST_DELAYS の各時点で全体を取り込み直す。
  // 描画完了後の再走査で「初回 ingest 時 0-height → 後から高さが付いた」ブロックを near として拾い、IO 非依存で訳す。
  // 前のスケジュールは貼り直し前に解除する (SPA 連続遷移で多重起動しないように)。
  function scheduleReingest() {
    for (const id of reingestTimers) window.clearTimeout(id);
    reingestTimers = REINGEST_DELAYS.map((delay) =>
      window.setTimeout(() => {
        if (!translating || !contextAlive()) return;
        sweepZeroSized(); // DOM から外れた 0×0 block の RO 監視を回収(リーク上限)
        void rescan(); // body 全体を fullRecheck で取り込み直す (非 0×0 だが near 化した block も拾う)
      }, delay)
    );
  }
  function onPopState() {
    if (translating) handleLocationChange();
  }

  function startObservers() {
    if (!io) {
      io = new IntersectionObserver(onIntersect, { root: null, rootMargin: `${PREFETCH_MARGIN} 0px`, threshold: 0 });
    }
    if (!mo) {
      mo = new MutationObserver(onMutate);
      mo.observe(document.body || document.documentElement, MO_OPTS);
    }
    // ResizeObserver は遅延描画(0×0→高さ付与)の能動検知に使う。未対応環境では ro=null のまま
    // zeroSizedBlocks の reingest 再評価がフォールバックする(機能低下のみ・例外なし)。
    if (!ro && typeof ResizeObserver === "function") ro = new ResizeObserver(onResize);
    lastHref = location.href;
    window.removeEventListener("popstate", onPopState);
    window.addEventListener("popstate", onPopState); // 戻る/進む等の SPA 遷移も検知
  }

  function stopObservers() {
    window.removeEventListener("popstate", onPopState);
    if (io) { io.disconnect(); io = null; }
    if (mo) { mo.disconnect(); mo = null; }
    if (ro) { ro.disconnect(); ro = null; }
    zeroSizedBlocks = new Set();
    if (flushTimer) { window.clearTimeout(flushTimer); flushTimer = null; }
    if (attrTimer) { window.clearTimeout(attrTimer); attrTimer = null; }
    if (countTimer) { window.clearTimeout(countTimer); countTimer = null; }
    lastAttrFullScan = 0;
    pendingAttrRoots = new Set();
    for (const id of reingestTimers) window.clearTimeout(id);
    reingestTimers = [];
    clearRetryWaiting(); // 再送待ちとそのタイマーも破棄 (restore・shutdown・SPA 遷移・run 切替・skip はここを通る)
    consecutiveTimeouts = 0; stallUntil = 0; stallProbe = false; answerSeq++; // 停止は flushTimer の遅延でしかないので一緒に破棄する
    queue.length = 0;
    pendingBatches.clear(); // 復元時に in-flight の streaming partial 紐付けを破棄 (stale 適用防止)
    observedShadowRoots = new WeakSet();
  }

  // ---- 翻訳開始 / 復元 ----
  // サブフレーム(iframe)で翻訳対象文字が少ない枠(広告/ユーティリティ)を訳さないためのしきい値判定。
  // Immersive の mainFrameMinTextCount=50 相当。メインフレームは常に翻訳する。
  function frameHasEnoughText() {
    if (window.top === window.self) return true;
    let chars = 0;
    for (const n of collectNodes(document.body || document.documentElement)) {
      chars += (n.nodeValue || "").trim().length;
      if (chars >= 50) return true;
    }
    return false;
  }

  // ---- ページ言語検出 (sourceLang=auto の解決) ----
  // 「翻訳先と異なる言語を全部訳す」だと日本語ページに散在する英語メニュー等まで訳してしまう。
  // ページの主要言語を翻訳元として解決し、ページ言語=翻訳先のページは翻訳しない。
  // 翻訳対象と同じ基準 (collectNodes) の実テキストから先頭をサンプルする。
  function samplePageText(limit) {
    let s = "";
    for (const n of collectNodes(document.body || document.documentElement)) {
      const t = (n.nodeValue || "").trim();
      if (t) s += (s ? " " : "") + t;
      if (s.length >= limit) break;
    }
    return s.slice(0, limit);
  }

  // chrome.i18n.detectLanguage (CLD) の言語内訳をそのまま返す ([{language, percentage}] / 不確実時 null)。
  // 主要言語だけでなく割合も使う = 「target 主体でも非 target 本文が一定量混在するページ」を skip しないため。
  function detectLanguagesOf(text) {
    return new Promise((resolve) => {
      try {
        chrome.i18n.detectLanguage(text, (res) => {
          const ok = !chrome.runtime.lastError && res && res.isReliable &&
            Array.isArray(res.languages) && res.languages.length > 0;
          resolve(ok ? res.languages : null);
        });
      } catch (_e) { resolve(null); }
    });
  }

  // 実テキストの CLD 判定を優先し、html lang 属性は補助に使う (テンプレ由来で実内容と違う lang が多いため)。
  // 返り値: { lang, langs }。lang = 主要言語 (正規化・null 可)、langs = [{code, pct}] (skip 判定で非 target の混在量を見る)。
  async function detectPageLang() {
    // 2000 字: ページ先頭に英語ナビ等の異言語が固まっていても、本文まで含めれば CLD は多数派言語を返す
    const text = samplePageText(2000);
    if (text.length >= 40) { // 短文すぎる判定は誤りやすいので CLD には最低量を要求
      const raw = await detectLanguagesOf(text);
      if (raw && raw.length) {
        const langs = raw
          .map((l) => ({ code: (globalThis.Lang && Lang.normalizeCode(l.language)) || null, pct: Number(l.percentage) || 0 }))
          .filter((l) => l.code);
        if (langs.length) return { lang: langs[0].code, langs };
      }
    }
    const attr = (document.documentElement && document.documentElement.lang) || "";
    const norm = (globalThis.Lang && Lang.normalizeCode(attr)) || null;
    return { lang: norm, langs: norm ? [{ code: norm, pct: 100 }] : [] };
  }

  // 適用済みの訳文を原文へ戻し、翻訳済みマークをクリアする (再翻訳前のリセット / 復元で共用)
  function revertTranslations() {
    for (const node of translatedNodes) {
      const orig = originalMap.get(node);
      if (orig != null) node.nodeValue = orig; // 切断中ノードも戻す (仮想化 DOM の再アタッチで旧訳が復活しないように)
      originalMap.delete(node);  // 次回翻訳で最新の原文を取り直せるようメタを破棄 (古い原文での誤上書き防止)
      writtenValue.delete(node);
    }
    translatedNodes.clear();
    budgetSkippedNodes = new WeakSet();
    originalReapplyAt = new WeakMap();
    recentScopeWrites = new WeakMap();
    scopeConflictRetries = new WeakMap();
    clearScopeRetries();
    translationMemo.clear(); // provider/targetLang 変更での再翻訳時に古い訳をキャッシュ適用しないよう破棄
    memoTexts.clear(); // メモと必ず同時に破棄する (残すと ingest がメモに当たらない原文で文脈を無駄に計算する)
  }

  async function startTranslate(newSettings, newSessionId, manual) {
    requestedSettings = newSettings;
    settings = newSettings;
    sessionId = (newSessionId != null) ? newSessionId : null;
    manualRun = manual === true;
    dbg("startTranslate BUILD", RT_BUILD, "top=", window.top === window.self, "src=", newSettings && newSettings.sourceLang, "tgt=", newSettings && newSettings.targetLang, "provider=", newSettings && newSettings.provider, "url=", location.href.slice(0, 80));
    // 再翻訳では前runのobserverが保持する旧DOMターゲットを先に切断する。
    // WeakSet/zeroSizedBlocksだけを作り直すと、削除済み要素がIO/RO側に残り続ける。
    if (io || mo || ro || reingestTimers.length) stopObservers();
    // 2 回目以降の翻訳 (言語/provider 変更で再実行) は先に原文へ戻す。前回の訳が残ると accept() が既訳ノードを
    // 全弾きし、iframe では frameHasEnoughText() が 0 字と誤判定して再翻訳されないため、閾値判定より前に revert する。
    revertTranslations();
    // 広告等の小さな iframe は翻訳しない (メインフレームは常に対象)。
    // 以前このフレームが翻訳中だった場合、ゲート不通過になった今は旧セッションを確実に止める。
    // (translating/observers/queue/runId を残すと、旧 run の遅延バッチが現 runId で適用されたり、
    //  MutationObserver が新 settings で訳し続ける。runId++ で進行中ループ/遅延応答を無効化し observers を破棄。)
    if (!frameHasEnoughText()) {
      dbg("SKIP frameHasEnoughText=false (iframe テキスト不足)");
      translating = false;
      runId += 1;
      stopObservers(); // io/mo 切断 + queue/pendingBatches クリア (未起動なら no-op)
      return;
    }
    // sourceLang=auto はページの主要言語を検出して翻訳元に解決する。
    // 自動翻訳では、ページ言語=翻訳先のページを翻訳しない
    // (日本語ページの英語メニュー等の断片を巻き込まない + API 呼び出しゼロ)。
    // popup/FAB/右クリックからの手動翻訳は、少数の異言語テキストを明示的に訳したい意図なのでこの判定を通さない。
    // 言い換えモード (SW が LLM のときだけ rewriteMode を残して送る) は、翻訳先言語の文も「まろやか」に
    // 言い換える対象なので、翻訳先言語が主体のページでも同一言語スキップしない。翻訳元/翻訳先は通常どおり使う。
    // SW 側で確定済みだが、NMT で ON が届いても無駄な同一言語の呼び出しを出さないよう content でも重ねて確かめる。
    const softenRun = settings.rewriteMode === true && !isNmtProvider();
    if (settings.sourceLang === "auto") {
      translating = false; // 検出の await 中は旧 observers/ループを止めておく
      runId += 1;
      const myDetect = runId;
      const detected = await detectPageLang();
      if (runId !== myDetect) return; // 検出中に restore / 別の翻訳開始が走った
      const pageLang = detected.lang;
      // ページ主要言語が翻訳先でも、非翻訳先の言語が一定量混在していれば訳す
      // (日本語UI に囲まれた英語本文記事のような混在ページで、本文を skip で取り残さないため)。
      const otherPct = detected.langs.filter((l) => l.code !== settings.targetLang).reduce((a, l) => a + l.pct, 0);
      const mixedOther = otherPct >= MIXED_LANG_THRESHOLD; // 非 target がこの割合以上 = 混在ページとみなし skip しない (散在する数語の異言語は閾値未満で従来どおり skip)
      const skipSameLanguage = !softenRun && Lang.shouldSkipSameLanguage(pageLang, settings.targetLang, otherPct, MIXED_LANG_THRESHOLD, manual);
      dbg("detectPageLang lang=", pageLang, "langs=", JSON.stringify(detected.langs), "otherPct=", otherPct, "mixedOther=", mixedOther, "manual=", manual, "soften=", softenRun);
      if (skipSameLanguage) {
        // 実質ページ全体が翻訳先言語 → 訳すものが無い
        dbg("SKIP same-language (pageLang===targetLang)");
        stopObservers();
        // skip の通知はメインフレームのみ (iframe の skip は frameHasEnoughText 不通過と同様に静かに終わる)
        if (window.top === window.self) notifyProgress("skipped");
        return;
      }
      // 主要言語が翻訳先でないときだけ翻訳元として確定する。混在ページ (target 主体 + 非 target 本文) は
      // sourceLang を "auto" のまま残し、buildSystemPrompt の「target 以外を翻訳」で非 target 本文を拾う。
      if (pageLang && pageLang !== settings.targetLang) settings = Object.assign({}, settings, { sourceLang: pageLang });
    }
    translating = true;
    runId += 1;
    const myRun = runId;
    announced = false;
    announcedPartial = false;
    replacedCount = 0;
    fatal = null;
    droppedTransient = 0;
    clearRetryWaiting();
    budgetCharged = new WeakMap();
    flushing = false;
    firstFlush = true;
    currentBatchSize = 0;
    warmupLeft = WARMUP_BATCHES; // 開始直後の数バッチは小さく投げて最初の訳を早く出す
    consecutiveTimeouts = 0; stallUntil = 0; stallProbe = false; answerSeq++;
    queue.length = 0;
    queuedNodes = new WeakSet();
    pageTextCount = 0;
    pageCharCount = 0;
    pendingBatches.clear(); // 前セッションの streaming partial 紐付けを破棄
    observedBlocks = new WeakSet(); // 再翻訳 (復元→再 ON) で取りこぼさないよう作り直す
    flushedBlocks = new WeakSet();
    observedShadowRoots = new WeakSet();
    zeroSizedBlocks = new Set();
    startObservers();
    notifyProgress("progress");
    dbg("translating=true runId=", myRun, "ResizeObserver=", typeof ResizeObserver === "function");
    ingest(document.body || document.documentElement);
    // 初回 scan 後にアップグレードで open shadow root を遅延 attach する web component を取りこぼさないよう、
    // bounded に再 ingest する (scheduleReingest=350〜12000ms)。新規 shadow root とその MutationObserver を拾う。
    // (content script は isolated world で page の attachShadow をフック不可のため、bounded な再走査で対処。)
    scheduleReingest();
    // 翻訳対象が無いページでも状態が固まるよう、保険で done 判定を 1 度入れる
    window.setTimeout(() => maybeAnnounceDone(myRun), 1500);
  }

  function restore() {
    translating = false;
    sessionId = null;
    requestedSettings = null;
    manualRun = false;
    runId += 1; // 進行中ループを中断
    stopObservers();
    revertTranslations();
    notifyProgress("restored");
  }

  // autoTranslate は popup から全タブへ CONTENT_FLAGS として同期される。page session の翻訳設定は固定したまま、
  // SPA 遷移時に「自動としてSWへ再評価するか / 手動runを継続するか」だけを最新フラグへ追従させる。
  const contentFlagsKey = (globalThis.StorageKeys && globalThis.StorageKeys.CONTENT_FLAGS) || "contentFlags";
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || !changes[contentFlagsKey]) return;
    const flags = changes[contentFlagsKey].newValue;
    const autoTranslate = Boolean(flags && flags.autoTranslate);
    if (settings) settings = Object.assign({}, settings, { autoTranslate });
    if (requestedSettings) requestedSettings = Object.assign({}, requestedSettings, { autoTranslate });
  });

  // ---- メッセージ受信 ----
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!contextAlive()) { shutdown(); return undefined; }
    if (!msg || typeof msg.action !== "string") return undefined;
    if (msg.action === A.TRANSLATE_PARTIAL) {
      // streaming の早出し: 確定した訳文要素を該当ノードへ即適用 (最終 sendResponse でも整合確認される)。
      // 復元/再翻訳後は pendingBatches がクリアされ batchId が引けないので適用されない (stale 防止)。
      const batch = pendingBatches.get(msg.batchId);
      if (translating && batch && batch[msg.index]) applyBatchItem(batch[msg.index], msg.text);
      return undefined;
    }
    if (msg.action === A.APPLY_TRANSLATE_CS) {
      startTranslate(msg.settings, msg.sessionId, msg.manual === true).then(() => sendResponse({ ok: true })).catch((e) =>
        sendResponse({ ok: false, message: String((e && e.message) || e) })
      );
      return true;
    }
    if (msg.action === A.APPLY_RESTORE_CS) {
      restore();
      sendResponse({ ok: true });
      return undefined;
    }
    return undefined;
  });
})();
