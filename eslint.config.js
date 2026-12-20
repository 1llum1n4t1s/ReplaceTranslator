/**
 * ESLint Flat Config (v9+ 形式)
 *
 * 設計方針:
 * - `src/` の IIFE + globalThis 公開定数を明示列挙 (no-implicit-globals 違反を防ぎつつ、
 *   actions.js / translation-core.js / lang.js / providers.js 等が公開する定数を読み取り専用 global として承認する)
 * - ブラウザ / WebExtensions / Chrome 内蔵 AI のグローバル (chrome / browser / Translator / LanguageDetector /
 *   LanguageModel 等) は globals パッケージの browser・webextensions に readonly で定義済みのため、個別に重複宣言しない
 *   (Service Worker 専用の importScripts だけは globals.browser に無いので明示する)
 * - `test/` は Node 標準 test runner 環境
 */

const globals = require("globals");

const ACTIONS_GLOBALS = {
  createImageRenderer: "readonly", // src/content/image-renderer.js — 遅延描画factory
  // src/lib/*.js が globalThis に公開する定数。
  // 新規 globalThis 公開を追加したら本リストにも追加すること。
  Actions: "readonly",          // src/lib/actions.js — メッセージアクション定数
  Localizer: "readonly",        // src/shared/ui-localizer.js — 共通 i18n モジュール (Localizer.t / localizeDocument 等)
  ExtUtil: "readonly",          // src/lib/actions.js — 共有小物 (tr / contextAlive / claimScript)
  ImageRequestPolicy: "readonly", // src/lib/translation-core.js — 画像URLのSSRF境界
  MessagePolicy: "readonly",    // src/lib/translation-core.js — runtime message送信元/対象tab境界
  RuntimeLimits: "readonly",    // src/lib/actions.js — decoder前の入力上限
  SettingsSchema: "readonly",   // src/lib/translation-core.js — 設定スキーマ + normalize
  SettingsSync: "readonly",     // src/lib/settings-sync.js — 項目単位の同期レコード
  AutoTranslateBlacklist: "readonly", // src/lib/translation-core.js — 自動翻訳除外URL/host globの正規化・照合
  StorageKeys: "readonly",      // src/lib/actions.js — storage キー
  Providers: "readonly",        // src/lib/translation-core.js — プロバイダ定義 (id/label/endpoint/model)
  TokenUsage: "readonly",       // src/lib/translation-core.js — usage 集計ヘルパー (currentMonthKey/pruneUsage)
  Lang: "readonly",             // src/lib/lang.js — 言語コード ⇔ 表示名テーブル
  ProviderApi: "readonly",      // src/lib/providers.js — buildRequest/parseResponse/parseUsage/parseModels
  BatchTuner: "readonly",       // src/lib/translation-core.js — バッチサイズ自動学習
  TranslationBatch: "readonly", // src/lib/translation-core.js — exact dedupe/retry/session cache key
  ModelPricing: "readonly",     // src/lib/model-pricing.js — モデル別概算価格
  StreamParse: "readonly",      // src/lib/stream.js — ストリーミング JSON から translations を逐次抽出
};

const COMMON_RULES = {
  // src の JS は IIFE 化済みで top-level 宣言は無い。no-implicit-globals は新規の漏れを知らせるため warn にしている。
  "no-implicit-globals": "warn",
  "no-undef": "error",
  "no-unused-vars": [
    "warn",
    { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" },
  ],
};

module.exports = [
  {
    ignores: [
      "node_modules/**",
      "firefox-build/**",
      "web-ext-artifacts/**",
      "temp-build*/**",
      "**/*.min.js",
      "test/fixtures/**", // 旧版コードの逐語コピー (互換テスト用)。lint 対象外
    ],
  },
  {
    // 拡張機能本体 (src/): ブラウザ (内蔵 AI 含む) + WebExtensions + SW の importScripts + globalThis 公開定数
    files: ["src/**/*.js"],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "script",
      globals: {
        ...globals.browser,
        ...globals.webextensions,
        importScripts: "readonly", // globals.browser に無い Service Worker 専用 API
        ...ACTIONS_GLOBALS,
      },
    },
    rules: COMMON_RULES,
  },
  {
    // テスト: Node 標準 test runner + 共有ライブラリのグローバル参照経路を許可
    files: ["test/**/*.js"],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "script",
      globals: {
        ...globals.node,
        ...ACTIONS_GLOBALS,
      },
    },
    rules: COMMON_RULES,
  },
];
