"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const g = require("./_load-actions.js");

const { Lang } = g;

// 対象は normalizeCode（cccc max 9・正規表現あり）。get / promptName / targets / shouldSkipSameLanguage は
// max 5 以下で正規表現が無いため単独のテストを書かないが、辞書のプロトタイプ名の既存検証だけは残す。
describe("normalizeCode", () => {
  const normalize = (inputs) => inputs.map((input) => Lang.normalizeCode(input));

  describe("input that is not a usable string", () => {
    it("an empty string", () => {
      assert.equal(Lang.normalizeCode(""), null);
    });

    it("null, undefined and a number", () => {
      assert.deepEqual(normalize([null, undefined, 42]), [null, null, null]);
    });
  });

  describe("a plain language code", () => {
    it("a bare code in the table", () => {
      assert.equal(Lang.normalizeCode("ja"), "ja");
    });

    it("a code with a region subtag", () => {
      assert.deepEqual(normalize(["ja-JP", "en-US", "pt-BR"]), ["ja", "en", "pt"]);
    });

    it("an underscore separator", () => {
      assert.equal(Lang.normalizeCode("ko_KR"), "ko");
    });

    it("upper and mixed case", () => {
      assert.deepEqual(normalize(["JA", "EN-us"]), ["ja", "en"]);
    });
  });

  describe("Chinese", () => {
    it("bare zh and the simplified regions", () => {
      assert.deepEqual(normalize(["zh", "zh-CN", "zh-SG", "zh-Hans", "zh-Hans-CN"]),
        ["zh-Hans", "zh-Hans", "zh-Hans", "zh-Hans", "zh-Hans"]);
    });

    it("the traditional regions and script", () => {
      assert.deepEqual(normalize(["zh-TW", "zh-HK", "zh-MO", "zh-Hant", "zh-Hant-TW"]),
        ["zh-Hant", "zh-Hant", "zh-Hant", "zh-Hant", "zh-Hant"]);
    });

    it("an underscore separator and upper case", () => {
      assert.deepEqual(normalize(["zh_TW", "ZH-tw", "ZH_cn"]), ["zh-Hant", "zh-Hant", "zh-Hans"]);
    });

    it("a trailing hyphen with no variant", () => {
      assert.equal(Lang.normalizeCode("zh-"), "zh-Hans");
    });

    it("a code that only starts with zh", () => {
      assert.equal(Lang.normalizeCode("zhx"), null);
    });
  });

  describe("a code outside the table", () => {
    it("a language the extension does not offer", () => {
      assert.equal(Lang.normalizeCode("sv"), null);
    });

    it("auto, even with a subtag", () => {
      assert.deepEqual(normalize(["auto", "auto-x"]), [null, null]);
    });

    it("names on the object prototype", () => {
      assert.deepEqual(normalize(["constructor", "__proto__", "toString", "hasOwnProperty"]), [null, null, null, null]);
    });
  });

  describe("every selectable target language", () => {
    it("maps to itself", () => {
      const codes = Lang.targets().map((l) => l.code);
      assert.deepEqual(normalize(codes), codes);
    });
  });
});

// 辞書のプロトタイプ名を言語コードとして受理しない既存の検証（get / promptName 側）。
describe("dictionary lookups with prototype names", () => {
  const names = ["constructor", "__proto__", "toString", "hasOwnProperty"];

  it("get returns null", () => {
    assert.deepEqual(names.map((n) => Lang.get(n)), [null, null, null, null]);
  });

  it("promptName returns null", () => {
    assert.deepEqual(names.map((n) => Lang.promptName(n)), [null, null, null, null]);
  });
});
