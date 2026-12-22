"use strict";

/**
 * model-pricing.js — モデル別の概算価格表 (相対比較用)
 *
 * 各社の models API は価格を返さないため、既知モデルの $/1M トークン (input/output) を同梱する。
 * 正確な課金額ではなく「どのモデルが相対的に高い/安いか」を示す用途。新モデルが出たら追記する。
 * lookup は部分一致 (最長マッチ優先) で、バージョン付きモデル ID にも当たるようにする。
 */

(function () {
  if (globalThis.__rtPricingLoaded) return;
  globalThis.__rtPricingLoaded = true;

  // [match(部分一致キー), input $/1M, output $/1M]
  const TABLE = [
    // OpenAI (新しい順: GPT-6 → 5.x → 4.x。標準処理の入出力価格)
    ["gpt-6-luna", 0.10, 0.50],
    ["gpt-6-sol", 2.00, 10.00],
    ["gpt-6-astra", 10.00, 50.00],
    ["gpt-5.5", 1.25, 10.00],
    ["gpt-5.4-nano", 0.05, 0.40],
    ["gpt-5.4-mini", 0.25, 2.00],
    ["gpt-5.4", 1.25, 10.00],
    ["gpt-5.2", 1.25, 10.00],
    ["gpt-5-mini", 0.25, 2.00],
    ["gpt-5", 1.25, 10.00],
    ["gpt-4o-mini", 0.15, 0.60],
    ["gpt-4.1-mini", 0.40, 1.60],
    ["gpt-4.1-nano", 0.10, 0.40],
    ["gpt-4.1", 2.00, 8.00],
    ["gpt-4o", 2.50, 10.00],
    ["o3-mini", 1.10, 4.40],
    ["o1-mini", 1.10, 4.40],
    ["o1", 15.00, 60.00],
    // Anthropic (最長一致で世代の行が当たる。OpenRouter の ID は版がドット区切り)
    ["claude-sonnet-5-6", 2.00, 10.00],
    ["claude-sonnet-5.6", 2.00, 10.00],
    ["claude-opus-5-6", 4.00, 20.00],
    ["claude-opus-5.6", 4.00, 20.00],
    ["claude-haiku-4", 1.00, 5.00],
    ["claude-sonnet-4", 3.00, 15.00],
    ["claude-opus-4", 15.00, 75.00],
    ["claude-3-5-haiku", 0.80, 4.00],
    ["claude-3-haiku", 0.25, 1.25],
    ["claude-haiku", 0.80, 4.00],
    ["claude-3-5-sonnet", 3.00, 15.00],
    ["claude-3-7-sonnet", 3.00, 15.00],
    ["claude-sonnet", 3.00, 15.00],
    ["claude-opus", 15.00, 75.00],
    // Google Gemini
    ["gemini-1.5-flash-8b", 0.0375, 0.15],
    ["gemini-1.5-flash", 0.075, 0.30],
    ["gemini-2.5-flash-lite", 0.10, 0.40],
    ["gemini-2.5-flash", 0.30, 2.50],
    ["gemini-2.5-pro", 1.25, 10.00],
    ["gemini-3.5-flash", 1.50, 9.00],
    ["gemini-1.5-pro", 1.25, 5.00],
    // xAI Grok (grok-4-1-fast / grok-4-fast は 2026-05-15 廃止 → grok-4.3 へリダイレクトされ 1.25/2.50 課金。
    // 旧 0.20/0.50 は実コストを約6倍過小表示するため行ごと削除した。RETIRED_MODELS 入りで一覧にも出ない)
    ["grok-4.7", 2.00, 6.00],
    ["grok-4.3", 1.25, 2.50],
    ["grok-4.20", 1.25, 2.50],
    ["grok-4", 3.00, 15.00],
    ["grok-3-mini", 0.30, 0.50],
    ["grok-3", 3.00, 15.00],
    // DeepSeek (OpenRouter の deepseek/* もこの部分一致に当たる)
    ["deepseek-flash", 0.30, 1.20],
    ["deepseek-v4-flash", 0.30, 1.20],
    ["deepseek-v4-pro", 1.32, 3.96],
    ["deepseek-reasoner", 0.55, 2.19],
    ["deepseek-chat", 0.27, 1.10],
    // Groq 提供モデル (openai/gpt-oss・moonshotai/kimi も部分一致)
    ["llama-3.3-70b", 0.59, 0.79],
    ["gpt-oss-120b", 0.15, 0.75],
    ["gpt-oss-20b", 0.075, 0.30],
    ["qwen3.8-27b", 0.80, 4.00],
    ["kimi-k2", 1.00, 3.00],
    // Sakana Fugu は変動ルーティング価格なので、固定価格の推測値は載せない。
  ];

  // ---- 動的価格 (models.dev) ----
  // SW が models.dev の api.json から取得した実勢価格 (モデル ID 完全一致)。新モデルが出るたびに
  // 同梱 TABLE を手更新しなくても、force 取得時に最新価格が流れ込む。同梱 TABLE は取得失敗/未収録
  // モデルのフォールバックとして残す (完全一致 > 部分一致の優先順)。
  let dynamic = null; // { [lowercased model id]: {input, output, name?} }
  function setDynamic(map) {
    dynamic = (map && typeof map === "object") ? map : null;
  }
  function hitFor(id) {
    if (!dynamic) return null;
    let hit = dynamic[id];
    if (!hit) {
      const slash = id.lastIndexOf("/");
      if (slash >= 0) hit = dynamic[id.slice(slash + 1)]; // OpenRouter 等のベンダ接頭辞付き ID は末尾で照合
    }
    return hit || null;
  }
  function fromDynamic(id) {
    const hit = hitFor(id);
    if (!hit) return null;
    // Number(null)/Number("") は 0 になり欠損価格が「無料」として通ってしまうため、
    // 数値型かつ有限・非負のものだけを受理する (それ以外は同梱表フォールバックへ)
    const input = hit.input, output = hit.output;
    if (typeof input !== "number" || typeof output !== "number" ||
        !Number.isFinite(input) || !Number.isFinite(output) || input < 0 || output < 0) return null;
    return { input, output, total: input + output };
  }
  // 公式表示名 ("gpt-5.6-sol" → "GPT-5.6 Sol")。動的データに無ければ null (呼び出し側は ID 表示に倒す)
  function displayName(modelId) {
    if (!modelId) return null;
    const hit = hitFor(String(modelId).toLowerCase());
    return (hit && typeof hit.name === "string" && hit.name) || null;
  }

  function lookup(modelId) {
    if (!modelId) return null;
    const id = String(modelId).toLowerCase();
    const dyn = fromDynamic(id);
    if (dyn) return dyn;
    let best = null;
    for (const row of TABLE) {
      const key = row[0];
      const idx = id.indexOf(key);
      if (idx < 0) continue;
      // 世代境界ガード: 一致キーの直後が数字/ドットなら別世代 (例: 将来の grok-4.5 が grok-4 に、
      // gpt-5.6-nano が gpt-5 に当たる) なので不一致扱いにする。表の更新漏れで誤った高価格をサイレントに
      // 表示するより、価格不明 ("—") に倒す方が安全 (fail-loud)。"-" 区切り (gpt-4o-mini 等) は従来通り一致。
      const after = id.charAt(idx + key.length);
      if (after === "." || (after >= "0" && after <= "9")) continue;
      if (!best || key.length > best[0].length) best = row;
    }
    if (!best) return null;
    return { input: best[1], output: best[2], total: best[1] + best[2] };
  }

  globalThis.ModelPricing = Object.freeze({ lookup, setDynamic, displayName });
})();
