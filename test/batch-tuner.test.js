"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { BatchTuner, TokenUsage } = require("./_load-actions.js");

const sample = (textCount, durationMs) => ({ textCount, durationMs, rateLimited: false });

describe("BatchTuner.next", () => {
  it("throughput improves while climbing", () => {
    // tp = 30 / 1s = 30 > prev 10 → 方向維持で +STEP
    assert.deepStrictEqual(BatchTuner.next({ size: 25, throughput: 10, dir: 1 }, sample(30, 1000)),
      { size: 25 + BatchTuner.STEP, throughput: 30, dir: 1 });
  });

  it("throughput worsens", () => {
    assert.deepStrictEqual(BatchTuner.next({ size: 50, throughput: 30, dir: 1 }, sample(10, 1000)),
      { size: 50 - BatchTuner.STEP, throughput: 10, dir: -1 });
  });

  it("throughput improves while descending", () => {
    assert.deepStrictEqual(BatchTuner.next({ size: 50, throughput: 10, dir: -1 }, sample(30, 1000)),
      { size: 50 - BatchTuner.STEP, throughput: 30, dir: -1 });
  });

  it("throughput dips within the 10% jitter margin", () => {
    // tp 28 は prev 30 の 0.9 倍より上なので反転しない
    assert.equal(BatchTuner.next({ size: 50, throughput: 30, dir: 1 }, sample(28, 1000)).dir, 1);
  });

  it("throughput falls just below the 10% jitter margin", () => {
    assert.equal(BatchTuner.next({ size: 50, throughput: 30, dir: 1 }, sample(26, 1000)).dir, -1);
  });

  it("no previous throughput never reverses", () => {
    assert.equal(BatchTuner.next({ size: 50, throughput: 0, dir: 1 }, sample(1, 10000)).dir, 1);
  });

  it("a zero duration reads as zero throughput", () => {
    assert.deepStrictEqual(BatchTuner.next({ size: 50, throughput: 0, dir: 1 }, sample(10, 0)),
      { size: 50 + BatchTuner.STEP, throughput: 0, dir: 1 });
  });

  it("a rate limit halves the size", () => {
    assert.deepStrictEqual(BatchTuner.next({ size: 60, throughput: 20, dir: -1 }, { rateLimited: true }),
      { size: 30, throughput: 0, dir: 1 });
  });

  it("a rate limit at the smallest sizes stops at MIN", () => {
    assert.equal(BatchTuner.next({ size: 6, throughput: 20, dir: 1 }, { rateLimited: true }).size, BatchTuner.MIN);
  });

  it("growth past MAX stops at MAX", () => {
    assert.equal(BatchTuner.next({ size: 95, throughput: 5, dir: 1 }, sample(100, 100)).size, BatchTuner.MAX);
  });

  it("shrinking past MIN stops at MIN", () => {
    assert.equal(BatchTuner.next({ size: 8, throughput: 1, dir: -1 }, sample(1, 1000)).size, BatchTuner.MIN);
  });

  it("a missing state starts from the initial size", () => {
    assert.equal(BatchTuner.next(null, sample(10, 1000)).size, BatchTuner.DEFAULT + BatchTuner.STEP);
  });

  it("a missing sample keeps climbing", () => {
    assert.deepStrictEqual(BatchTuner.next({ size: 50, throughput: 0, dir: 1 }, undefined),
      { size: 50 + BatchTuner.STEP, throughput: 0, dir: 1 });
  });
});

describe("TokenUsage", () => {
  it("currentMonthKey zero-pads the month", () => {
    const keys = [new Date(2026, 8, 3), new Date(2026, 9, 1), new Date(2026, 10, 30)].map((d) => TokenUsage.currentMonthKey(d));
    assert.deepStrictEqual(keys, ["2026-09", "2026-10", "2026-11"]);
  });

  it("pruneUsage keeps the newest months", () => {
    const store = { "2026-09": {}, "2026-10": {}, "2026-11": {} };
    assert.deepStrictEqual(Object.keys(TokenUsage.pruneUsage(store, 2)).sort(), ["2026-10", "2026-11"]);
  });
});
