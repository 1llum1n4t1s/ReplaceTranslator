"use strict";

const { describe, it, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { ModelPricing } = require("./_load-actions.js");

describe("ModelPricing.lookup", () => {
  it("a known model", () => {
    const { input, output } = ModelPricing.lookup("gpt-4o-mini");
    assert.deepStrictEqual({ input, output }, { input: 0.15, output: 0.60 });
  });

  it("a dated snapshot matches the longest prefix, not the shorter model", () => {
    assert.equal(ModelPricing.lookup("gpt-4o-mini-2024-07-18").input, 0.15);
  });

  it("a dated snapshot of the base model", () => {
    assert.equal(ModelPricing.lookup("gpt-4o-2024-08-06").input, 2.50);
  });

  it("total is input plus output", () => {
    const p = ModelPricing.lookup("claude-3-5-haiku-latest");
    assert.equal(p.total, p.input + p.output);
  });

  it("an unknown model", () => {
    assert.equal(ModelPricing.lookup("totally-unknown"), null);
  });

  it("an empty id", () => {
    assert.equal(ModelPricing.lookup(""), null);
  });

  it("an id in capitals", () => {
    const { input, output } = ModelPricing.lookup("GPT-4O-MINI");
    assert.deepStrictEqual({ input, output }, { input: 0.15, output: 0.60 });
  });

  it("the longest matching key wins over a shorter one", () => {
    assert.deepStrictEqual(ModelPricing.lookup("gpt-4.1-mini"), { input: 0.40, output: 1.60, total: 2 });
  });

  it("a key embedded inside a vendor-prefixed id", () => {
    assert.equal(ModelPricing.lookup("openai/gpt-4o-mini").input, 0.15);
  });

  it("a next-generation id whose key is followed by a digit is unknown", () => {
    assert.equal(ModelPricing.lookup("gpt-5.6-nano"), null);
  });

  it("a next-generation id whose key is followed by a dot is unknown", () => {
    assert.equal(ModelPricing.lookup("grok-4.5"), null);
  });

  it("a dash after the key still matches", () => {
    assert.equal(ModelPricing.lookup("gpt-4o-2024-08-06").total, 12.5);
  });

  it("a number is read as its text and is unknown", () => {
    assert.equal(ModelPricing.lookup(4), null);
  });

  it("null and undefined", () => {
    assert.deepStrictEqual([ModelPricing.lookup(null), ModelPricing.lookup(undefined)], [null, null]);
  });
});

describe("ModelPricing.setDynamic", () => {
  afterEach(() => ModelPricing.setDynamic(null)); // 他テストへ漏らさない

  it("a dynamic price for a model absent from the bundled table", () => {
    ModelPricing.setDynamic({ "gpt-99.6": { input: 5, output: 30 } });
    assert.equal(ModelPricing.lookup("gpt-99.6").total, 35);
  });

  it("a vendor-prefixed id matches by suffix", () => {
    ModelPricing.setDynamic({ "gpt-99.6": { input: 5, output: 30 } });
    assert.equal(ModelPricing.lookup("some-vendor/gpt-99.6").input, 5);
  });

  it("an exact dynamic price beats the bundled table", () => {
    ModelPricing.setDynamic({ "gpt-4o-mini": { input: 9, output: 9 } });
    assert.equal(ModelPricing.lookup("gpt-4o-mini").input, 9);
  });

  it("a model missing from the dynamic prices falls back to the bundled table", () => {
    ModelPricing.setDynamic({ "gpt-99.6": { input: 5, output: 30 } });
    assert.equal(ModelPricing.lookup("gpt-4o-2024-08-06").input, 2.50);
  });

  it("a non-numeric price is ignored", () => {
    ModelPricing.setDynamic({ "gpt-4o-mini": { input: "x", output: null } });
    assert.equal(ModelPricing.lookup("gpt-4o-mini").input, 0.15);
  });

  it("a null side is not read as zero", () => {
    ModelPricing.setDynamic({ "gpt-4o-mini": { input: 1, output: null } });
    assert.equal(ModelPricing.lookup("gpt-4o-mini").input, 0.15);
  });

  it("a negative price is ignored", () => {
    ModelPricing.setDynamic({ "gpt-4o-mini": { input: -1, output: 2 } });
    assert.equal(ModelPricing.lookup("gpt-4o-mini").input, 0.15);
  });

  it("a free model priced at zero is accepted", () => {
    ModelPricing.setDynamic({ "gpt-4o-mini": { input: 0, output: 0 } });
    assert.deepStrictEqual(ModelPricing.lookup("gpt-4o-mini"), { input: 0, output: 0, total: 0 });
  });

  it("a non-finite price is ignored", () => {
    ModelPricing.setDynamic({ "gpt-4o-mini": { input: Infinity, output: 1 }, "gpt-4o": { input: 1, output: NaN } });
    assert.deepStrictEqual([ModelPricing.lookup("gpt-4o-mini").input, ModelPricing.lookup("gpt-4o").input], [0.15, 2.5]);
  });

  it("a negative output price is ignored", () => {
    ModelPricing.setDynamic({ "gpt-4o-mini": { input: 1, output: -1 } });
    assert.equal(ModelPricing.lookup("gpt-4o-mini").input, 0.15);
  });

  it("an id in capitals matches a lowercase dynamic key", () => {
    ModelPricing.setDynamic({ "gpt-99.6": { input: 5, output: 30 } });
    assert.equal(ModelPricing.lookup("GPT-99.6").input, 5);
  });

  it("only the last segment of a multi-slash id is matched", () => {
    ModelPricing.setDynamic({ "gpt-99.6": { input: 5, output: 30 } });
    assert.equal(ModelPricing.lookup("a/b/gpt-99.6").input, 5);
  });

  it("a non-object argument clears the dynamic prices", () => {
    ModelPricing.setDynamic({ "gpt-99.6": { input: 5, output: 30 } });
    ModelPricing.setDynamic("x");
    assert.equal(ModelPricing.lookup("gpt-99.6"), null);
  });

  it("a dynamic entry without prices at all falls back to the bundled table", () => {
    ModelPricing.setDynamic({ "gpt-4o-mini": { name: "GPT-4o mini" } });
    assert.equal(ModelPricing.lookup("gpt-4o-mini").input, 0.15);
  });

  it("clearing the dynamic prices restores the generation guard", () => {
    ModelPricing.setDynamic({ "gpt-99.6": { input: 5, output: 30 } });
    ModelPricing.setDynamic(null);
    assert.equal(ModelPricing.lookup("gpt-99.6"), null);
  });
});
