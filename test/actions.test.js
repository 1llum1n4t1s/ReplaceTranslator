"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { StorageKeys } = require("./_load-actions.js");

describe("StorageKeys", () => {
  it("the session translation cache key", () => {
    assert.equal(StorageKeys.TRANSLATION_CACHE, "translationCacheV1");
  });

  it("the opt-in persistent translation cache key", () => {
    assert.equal(StorageKeys.PERSISTENT_TRANSLATION_CACHE, "persistentTranslationCacheV1");
  });
});
