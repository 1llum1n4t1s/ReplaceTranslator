"use strict";

/**
 * lang.js — 言語コード ⇔ 表示名テーブル
 *
 * source(翻訳元)/target(翻訳先) の言語選択 UI と、LLM プロンプトに渡す英語名解決に使う。
 * source は "auto"(自動判定) を含む。target は auto を除いたもの (Lang.targets())。
 */

(function () {
  if (!globalThis.ExtUtil || !ExtUtil.claimScript("__rtLangLoaded")) return;

  const LANGUAGES = [
    { code: "auto", en: "Detect language", native: "自動判定" },
    { code: "en", en: "English", native: "English" },
    { code: "ja", en: "Japanese", native: "日本語" },
    { code: "zh-Hans", en: "Chinese (Simplified)", native: "简体中文" },
    { code: "zh-Hant", en: "Chinese (Traditional)", native: "繁體中文" },
    { code: "ko", en: "Korean", native: "한국어" },
    { code: "es", en: "Spanish", native: "Español" },
    { code: "fr", en: "French", native: "Français" },
    { code: "de", en: "German", native: "Deutsch" },
    { code: "pt", en: "Portuguese", native: "Português" },
    { code: "ru", en: "Russian", native: "Русский" },
    { code: "it", en: "Italian", native: "Italiano" },
    { code: "nl", en: "Dutch", native: "Nederlands" },
    { code: "pl", en: "Polish", native: "Polski" },
    { code: "tr", en: "Turkish", native: "Türkçe" },
    { code: "ar", en: "Arabic", native: "العربية" },
    { code: "hi", en: "Hindi", native: "हिन्दी" },
    { code: "th", en: "Thai", native: "ไทย" },
    { code: "vi", en: "Vietnamese", native: "Tiếng Việt" },
    { code: "id", en: "Indonesian", native: "Bahasa Indonesia" },
    { code: "uk", en: "Ukrainian", native: "Українська" },
  ];

  const byCode = Object.create(null);
  for (const l of LANGUAGES) byCode[l.code] = l;

  function get(code) {
    return byCode[code] || null;
  }

  // LLM プロンプトに渡す言語名 (英語名)。auto / 未知コードは null (= "原文の言語" 扱い)。
  function promptName(code) {
    const l = byCode[code];
    if (!l || code === "auto") return null;
    return l.en;
  }

  // target で選べる言語 (auto を除外)
  function targets() {
    return LANGUAGES.filter((l) => l.code !== "auto");
  }

  // ページ/ブラウザが返す言語コード (BCP 47 の html lang 属性 / chrome.i18n.detectLanguage の CLD コード) を
  // この拡張の言語コードへ正規化する。例: "ja-JP"→"ja" / "zh-CN"・"zh"→"zh-Hans" / "zh-TW"→"zh-Hant" / "pt-BR"→"pt"。
  // 表に無い言語・空文字は null (= 判定不能としてフォールバック側に委ねる)。
  function normalizeCode(raw) {
    if (typeof raw !== "string" || !raw) return null;
    const lower = raw.toLowerCase().replace(/_/g, "-");
    if (lower === "zh" || lower.startsWith("zh-")) {
      const variant = lower.slice(3);
      // 繁体: zh-TW / zh-HK / zh-MO / zh-Hant*。それ以外 (zh / zh-CN / zh-SG / zh-Hans*) は簡体。
      return (variant === "tw" || variant === "hk" || variant === "mo" || variant.startsWith("hant"))
        ? "zh-Hant" : "zh-Hans";
    }
    const base = lower.split("-")[0];
    return (byCode[base] && base !== "auto") ? base : null;
  }

  // 1 つの文言が日本語で書かれていて訳す必要がないか。迷うものは false (= 送って LLM に任せる)。
  // かなが必須 (漢字だけでは中国語と区別できない)。中国語は装飾に「の」を混ぜるので、翻訳元が中国語 (source) なら「の」だけでは日本語とみなさない。
  // かな・漢字以外の 2 文字以上の語がある文言 (英語混じり等) と、かなが かな+漢字の 1/8 に満たないものも送る。
  function isJapanese(text, source) {
    const s = String(text || "");
    const kana = s.match(/[\p{sc=Hiragana}\p{sc=Katakana}]/gu) || [];
    if (!kana.length || (String(source).startsWith("zh") && kana.every((k) => k === "の"))) return false;
    if (/\p{sc=Latin}{2}|(?![\p{sc=Latin}\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}ー々ｰ])\p{L}/u.test(s)) return false;
    const han = (s.match(/\p{sc=Han}/gu) || []).length;
    return kana.length * 8 >= kana.length + han;
  }

  // 自動翻訳時に、翻訳先言語が主体のページをスキップするか判定する。
  // 手動翻訳は少数の異言語テキストを訳したい明示操作なので、混在率にかかわらずスキップしない。
  function shouldSkipSameLanguage(pageLang, targetLang, otherPct, threshold, manual) {
    return manual !== true
      && Boolean(pageLang)
      && pageLang === targetLang
      && !(Number(otherPct) >= Number(threshold));
  }

  const Lang = Object.freeze({
    LANGUAGES: Object.freeze(LANGUAGES.map((l) => Object.freeze(l))),
    get,
    promptName,
    targets,
    normalizeCode,
    shouldSkipSameLanguage,
    isJapanese,
  });

  globalThis.Lang = Lang;
})();
