"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { TranslationBatch } = require("./_load-actions.js");

const LLM = { isNmt: false, quotaScope: null };
const NMT = { isNmt: true, quotaScope: null };
const http = (status, extra) => ({ ok: false, error: "http", status, ...extra });
const drop = (transient, retryLater = false) => ({ kind: "drop", transient, retryLater });
const classify = (res, options) => ({ ...TranslationBatch.classifyBatchResult(res, options) });

describe("TranslationBatch.classifyBatchResult", () => {
  describe("apply", () => {
    it("a complete ok response", () => {
      assert.deepStrictEqual(classify({ ok: true, translations: ["a"] }, LLM), { kind: "apply" });
    });

    it("an ok response without translations", () => {
      assert.deepStrictEqual(classify({ ok: true }, LLM), drop(true));
    });

    it("an ok response whose translations is not an array", () => {
      assert.deepStrictEqual(classify({ ok: true, translations: "a" }, LLM), drop(true));
    });

    it("a null response", () => {
      assert.deepStrictEqual(classify(null, LLM), drop(true));
    });

    it("an undefined response without options", () => {
      assert.deepStrictEqual(classify(undefined), drop(true));
    });
  });

  describe("fatal", () => {
    it("no_api_key on LLM beats translations", () => {
      assert.deepStrictEqual(classify({ ok: false, error: "no_api_key", translations: ["a"] }, LLM), { kind: "fatal" });
    });

    it("no_api_key on NMT without translations", () => {
      assert.deepStrictEqual(classify({ ok: false, error: "no_api_key" }, NMT), { kind: "fatal" });
    });

    for (const status of [400, 401, 403, 404]) {
      it(`a permanent ${status} on LLM`, () => {
        assert.deepStrictEqual(classify(http(status), LLM), { kind: "fatal" });
      });

      it(`a permanent ${status} on LLM beats translations`, () => {
        assert.deepStrictEqual(classify(http(status, { translations: ["a"] }), LLM), { kind: "fatal" });
      });

      it(`a ${status} on NMT is a non-transient drop`, () => {
        assert.deepStrictEqual(classify(http(status), NMT), drop(false));
      });
    }

    it("a string status 401 is not permanent", () => {
      assert.deepStrictEqual(classify(http("401"), LLM), drop(false));
    });

    it("a daily-quota 429 on LLM", () => {
      assert.deepStrictEqual(classify(http(429), { isNmt: false, quotaScope: "day" }), { kind: "fatal" });
    });

    it("a daily-quota 429 on NMT", () => {
      assert.deepStrictEqual(classify(http(429), { isNmt: true, quotaScope: "day" }), drop(true));
    });

    it("a per-minute 429 on LLM retries later", () => {
      assert.deepStrictEqual(classify(http(429), { isNmt: false, quotaScope: "minute" }), drop(true, true));
    });

    it("a 503 ignores the daily quota scope", () => {
      assert.deepStrictEqual(classify(http(503), { isNmt: false, quotaScope: "day" }), drop(true, true));
    });

    it("a network error ignores the daily quota scope", () => {
      assert.deepStrictEqual(classify({ ok: false, error: "network" }, { isNmt: false, quotaScope: "day" }), drop(true, true));
    });

    it("allFailed beats translations on NMT", () => {
      assert.deepStrictEqual(classify({ ...http(429), allFailed: true, translations: ["a"] }, NMT), { kind: "fatal" });
    });

    it("allFailed alone on LLM", () => {
      assert.deepStrictEqual(classify({ ok: false, allFailed: true }, LLM), { kind: "fatal" });
    });
  });

  describe("partial", () => {
    it("incomplete with translations", () => {
      assert.deepStrictEqual(classify({ ok: false, error: "incomplete", translations: ["a"] }, LLM), { kind: "partial" });
    });

    it("an oversize 413 with translations", () => {
      assert.deepStrictEqual(classify({ ...http(413), translations: ["a"] }, LLM), { kind: "partial" });
    });

    it("a 429 with translations on NMT", () => {
      assert.deepStrictEqual(classify({ ...http(429), translations: ["a"] }, NMT), { kind: "partial" });
    });
  });

  describe("timeout", () => {
    const timeout = { ok: false, error: "network", timeout: true, nextBatchSize: 10 };

    it("a timeout on LLM", () => {
      assert.deepStrictEqual(classify(timeout, LLM), { kind: "timeout" });
    });

    it("a timeout that is also incomplete on LLM", () => {
      assert.deepStrictEqual(classify({ ...timeout, error: "incomplete" }, { isNmt: false }), { kind: "timeout" });
    });

    it("a timeout on NMT is a drop", () => {
      assert.deepStrictEqual(classify(timeout, { isNmt: true }), drop(true));
    });
  });

  describe("requeue", () => {
    it("incomplete without translations", () => {
      assert.deepStrictEqual(classify({ ok: false, error: "incomplete" }, LLM), { kind: "requeue" });
    });

    it("an oversize 400 message", () => {
      assert.deepStrictEqual(classify(http(400, { message: "maximum context length exceeded" }), LLM), { kind: "requeue" });
    });

    it("a string 400 with an oversize message", () => {
      assert.deepStrictEqual(classify(http("400", { message: "too long" }), LLM), { kind: "requeue" });
    });

    it("a 413 on LLM", () => {
      assert.deepStrictEqual(classify(http(413), LLM), { kind: "requeue" });
    });

    it("a 413 on NMT", () => {
      assert.deepStrictEqual(classify(http(413), NMT), { kind: "requeue" });
    });
  });

  describe("drop", () => {
    const transientLater = [{ ok: false, error: "network" }, { ok: false, error: "runtime" },
      http(429), http(500), http(502), http(503), http(599)];

    for (const res of transientLater) {
      const name = res.error === "http" ? `http ${res.status}` : res.error;

      it(`${name} on LLM retries later`, () => {
        assert.deepStrictEqual(classify(res, LLM), drop(true, true));
      });

      it(`${name} on NMT counts without retry`, () => {
        assert.deepStrictEqual(classify(res, NMT), drop(true));
      });

      it(`${name} marked ambiguous counts without retry`, () => {
        assert.deepStrictEqual(classify({ ...res, ambiguous: true }, LLM), drop(true));
      });
    }

    for (const error of ["stale_session", "empty", "parse", "build", "exception"]) {
      it(`${error} counts without retry`, () => {
        assert.deepStrictEqual(classify({ ok: false, error }, LLM), drop(true));
      });
    }

    for (const res of [{ ok: false, error: "aborted" }, { ok: false, error: "context" }, http(402), http(409), http(422)]) {
      it(`${res.error === "http" ? `http ${res.status}` : res.error} is not counted`, () => {
        assert.deepStrictEqual(classify(res, LLM), drop(false));
      });
    }
  });
});

describe("TranslationBatch.shouldRetry", () => {
  const retry = (res, options) => TranslationBatch.shouldRetry(res, options);

  it("a network error", () => {
    assert.equal(retry({ error: "network" }), true);
  });

  it("a runtime error", () => {
    assert.equal(retry({ error: "runtime" }), true);
  });

  it("a 503", () => {
    assert.equal(retry(http(503)), true);
  });

  it("exactly 500", () => {
    assert.equal(retry(http(500)), true);
  });

  it("just below 500", () => {
    assert.equal(retry(http(499)), false);
  });

  it("a 413", () => {
    assert.equal(retry(http(413)), false);
  });

  it("incomplete", () => {
    assert.equal(retry({ error: "incomplete" }), false);
  });

  it("an ambiguous network error", () => {
    assert.equal(retry({ error: "network", ambiguous: true }), false);
  });

  it("a timeout", () => {
    assert.equal(retry({ error: "network", timeout: true }), false);
  });

  it("a successful response", () => {
    assert.equal(retry({ ok: true, error: "network" }), false);
  });

  it("a null response", () => {
    assert.equal(retry(null), false);
  });

  it("a 429 on NMT", () => {
    assert.equal(retry(http(429), { isNmt: true }), false);
  });

  it("a daily-quota 429", () => {
    assert.equal(retry(http(429), { quotaScope: "day" }), false);
  });

  it("a per-minute 429", () => {
    assert.equal(retry(http(429), { quotaScope: "minute" }), true);
  });

  it("a 429 without options", () => {
    assert.equal(retry(http(429)), true);
  });
});

describe("TranslationBatch.isOversize", () => {
  const oversize = (res) => TranslationBatch.isOversize(res);
  const bad = (message) => oversize(http(400, { message }));

  it("a 413", () => {
    assert.equal(oversize(http(413, { message: "" })), true);
  });

  it("a 400 with context_length", () => {
    assert.equal(bad("context_length_exceeded"), true);
  });

  it("a 400 with context length", () => {
    assert.equal(bad("Context Length too big"), true);
  });

  it("a 400 with maximum context", () => {
    assert.equal(bad("maximum context window"), true);
  });

  it("a 400 with too large", () => {
    assert.equal(bad("payload too large"), true);
  });

  it("a 400 with too long", () => {
    assert.equal(bad("input too long"), true);
  });

  it("a 400 with request entity too large", () => {
    assert.equal(bad("Request Entity Too Large"), true);
  });

  it("a 400 with reduce the length", () => {
    assert.equal(bad("please reduce the length of the messages"), true);
  });

  it("a 400 with string too long", () => {
    assert.equal(bad("string too long"), true);
  });

  it("a 400 about request shape", () => {
    assert.equal(bad("unsupported parameter"), false);
  });

  it("a 400 without a message", () => {
    assert.equal(oversize(http(400)), false);
  });

  it("a 500 with an oversize message", () => {
    assert.equal(oversize(http(500, { message: "too long" })), false);
  });

  it("a non-http error", () => {
    assert.equal(oversize({ error: "network", status: 413 }), false);
  });

  it("a null response", () => {
    assert.equal(oversize(null), false);
  });
});

describe("TranslationBatch.cacheKey", () => {
  const base = () => ({
    provider: "openai", sourceLang: "en", targetLang: "ja",
    models: { openai: "gpt-x" }, apiKeys: { openai: "secret-a" },
  });
  const key = (settings = base(), { scope = "https://example.com", version = 1, text = "Hello", context } = {}) =>
    TranslationBatch.cacheKey(scope, settings, version, text, context);
  const settings = (patch) => ({ ...base(), ...patch });

  it("an identical request", () => {
    assert.equal(key(), key());
  });

  it("a different apiKey", () => {
    assert.equal(key(), key(settings({ apiKeys: { openai: "secret-b" } })));
  });

  it("the key never contains the apiKey", () => {
    assert.equal(key().includes("secret-a"), false);
  });

  it("a different scope", () => {
    assert.notEqual(key(), key(base(), { scope: "https://example.net" }));
  });

  it("a different prompt version", () => {
    assert.notEqual(key(), key(base(), { version: 2 }));
  });

  it("a non-numeric prompt version reads as 0", () => {
    assert.equal(key(base(), { version: "x" }), key(base(), { version: 0 }));
  });

  it("a different text", () => {
    assert.notEqual(key(), key(base(), { text: "Hello!" }));
  });

  it("a different context", () => {
    assert.notEqual(key(), key(base(), { context: "Before: greeting" }));
  });

  it("a non-string context reads as empty", () => {
    assert.equal(key(base(), { context: 5 }), key(base(), { context: "" }));
  });

  it("a different target language", () => {
    assert.notEqual(key(), key(settings({ targetLang: "fr" })));
  });

  it("a different source language", () => {
    assert.notEqual(key(), key(settings({ sourceLang: "de" })));
  });

  it("a different model", () => {
    assert.notEqual(key(), key(settings({ models: { openai: "gpt-y" } })));
  });

  it("a different provider", () => {
    assert.notEqual(key(), key(settings({ provider: "gemini" })));
  });

  it("a reasoning effort for the current model", () => {
    assert.notEqual(key(), key(settings({ reasoningEfforts: { openai: { "gpt-x": "high" } } })));
  });

  it("a reasoning effort for another model", () => {
    assert.equal(key(), key(settings({ reasoningEfforts: { openai: { "gpt-y": "high" } } })));
  });

  it("a different translation style", () => {
    assert.notEqual(key(), key(settings({ translationStyle: "formal" })));
  });

  it("rewrite mode without a style reads as mild", () => {
    assert.equal(key(settings({ rewriteMode: true })), key(settings({ rewriteMode: true, rewriteStyle: "mild" })));
  });

  it("rewrite mode with another style", () => {
    assert.notEqual(key(settings({ rewriteMode: true })), key(settings({ rewriteMode: true, rewriteStyle: "formal" })));
  });

  it("rewrite mode versus plain translation", () => {
    assert.notEqual(key(), key(settings({ rewriteMode: true })));
  });

  it("a customPrompt without the custom style", () => {
    assert.equal(key(), key(settings({ customPrompt: "short" })));
  });

  it("a customPrompt with the custom style", () => {
    assert.notEqual(key(settings({ translationStyle: "custom" })), key(settings({ translationStyle: "custom", customPrompt: "short" })));
  });

  it("a non-string text", () => {
    assert.equal(key(base(), { text: 5 }), null);
  });

  it("missing settings", () => {
    assert.equal(key(null), key({}));
  });
});

describe("TranslationBatch.normalizeCacheRecords", () => {
  const NOW = 1000;
  const MAX_CHARS = 12;
  const MAX_TTL = 2000; // 有効期限の上限は NOW + 2000 = 3000
  const normalize = (stored, args = {}) =>
    TranslationBatch.normalizeCacheRecords(stored, args.now ?? NOW, args.chars ?? MAX_CHARS, args.ttl ?? MAX_TTL);

  it("a valid record", () => {
    assert.deepStrictEqual(normalize([["a", "訳", 2000]]), { records: [["a", "訳", 2000]], needsRewrite: false });
  });

  it("an empty list", () => {
    assert.deepStrictEqual(normalize([]), { records: [], needsRewrite: false });
  });

  it("a missing store", () => {
    assert.deepStrictEqual(normalize(null), { records: [], needsRewrite: false });
  });

  it("a non-array store", () => {
    assert.deepStrictEqual(normalize("x"), { records: [], needsRewrite: true });
  });

  it("a record that expires exactly now", () => {
    assert.deepStrictEqual(normalize([["a", "訳", NOW]]), { records: [], needsRewrite: true });
  });

  it("a record that expires just after now", () => {
    assert.deepStrictEqual(normalize([["a", "訳", NOW + 1]]).records, [["a", "訳", NOW + 1]]);
  });

  it("a record that expires exactly at the TTL cap", () => {
    assert.deepStrictEqual(normalize([["a", "訳", 3000]]).records, [["a", "訳", 3000]]);
  });

  it("a record that expires just past the TTL cap", () => {
    assert.deepStrictEqual(normalize([["a", "訳", 3001]]), { records: [], needsRewrite: true });
  });

  it("a record with key and translation exactly at the size cap", () => {
    assert.equal(normalize([["12345", "1234567", 2000]]).records.length, 1);
  });

  it("a record one char past the size cap", () => {
    assert.deepStrictEqual(normalize([["12345", "12345678", 2000]]), { records: [], needsRewrite: true });
  });

  it("an empty key", () => {
    assert.deepStrictEqual(normalize([["", "訳", 2000]]), { records: [], needsRewrite: true });
  });

  it("an empty translation", () => {
    assert.deepStrictEqual(normalize([["a", "", 2000]]), { records: [], needsRewrite: true });
  });

  it("a non-string translation", () => {
    assert.deepStrictEqual(normalize([["a", 5, 2000]]), { records: [], needsRewrite: true });
  });

  it("a non-numeric expiry", () => {
    assert.deepStrictEqual(normalize([["a", "訳", "soon"]]), { records: [], needsRewrite: true });
  });

  it("a numeric-string expiry is stored as a number", () => {
    assert.deepStrictEqual(normalize([["a", "訳", "2000"]]).records, [["a", "訳", 2000]]);
  });

  it("a record that is not an array", () => {
    assert.deepStrictEqual(normalize(["a"]), { records: [], needsRewrite: true });
  });

  it("a record with the wrong length", () => {
    assert.deepStrictEqual(normalize([["bad"]]), { records: [], needsRewrite: true });
  });

  it("a duplicate key keeps the later record", () => {
    assert.deepStrictEqual(normalize([["a", "old", 2000], ["a", "new", 3000]]), { records: [["a", "new", 3000]], needsRewrite: true });
  });

  it("a later duplicate moves to the newest position", () => {
    const { records } = normalize([["a", "1", 2000], ["b", "2", 2000], ["a", "3", 2000]]);
    assert.deepStrictEqual(records.map(([key]) => key), ["b", "a"]);
  });

  it("an invalid size cap means no size limit", () => {
    assert.equal(normalize([["a", "x".repeat(500), 2000]], { chars: 0 }).records.length, 1);
  });

  it("an invalid TTL cap means no expiry limit", () => {
    assert.equal(normalize([["a", "訳", 9000]], { ttl: 0 }).records.length, 1);
  });
});

describe("TranslationBatch.normalizeContexts", () => {
  const normalize = (...args) => TranslationBatch.normalizeContexts(...args);

  it("contexts are aligned to the count, non-strings blanked and long ones capped", () => {
    assert.deepStrictEqual(normalize(["river", 123, "abcdef"], 4, 5), ["river", "", "abcde", ""]);
  });

  it("the cap never exceeds CONTEXT_MAX_CHARS", () => {
    assert.equal(normalize(["x".repeat(500)], 1, 999)[0].length, TranslationBatch.CONTEXT_MAX_CHARS);
  });

  it("a non-array input becomes blanks", () => {
    assert.deepStrictEqual(normalize("not-an-array", 2), ["", ""]);
  });

  it("an invalid count yields an empty list", () => {
    assert.deepStrictEqual(normalize(["a"], -1), []);
  });

  it("an invalid cap falls back to CONTEXT_MAX_CHARS", () => {
    assert.equal(normalize(["x".repeat(500)], 1, 0)[0].length, TranslationBatch.CONTEXT_MAX_CHARS);
  });
});
