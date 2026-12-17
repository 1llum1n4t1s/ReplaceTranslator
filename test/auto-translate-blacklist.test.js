"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { AutoTranslateBlacklist } = require("./_load-actions.js");

describe("AutoTranslateBlacklist.normalize", () => {
  const normalize = (v) => AutoTranslateBlacklist.normalize(v);

  it("a multiline string", () => {
    assert.deepStrictEqual(normalize("a.com\nb.com"), ["a.com", "b.com"]);
  });

  it("CRLF line breaks", () => {
    assert.deepStrictEqual(normalize("a.com\r\nb.com"), ["a.com", "b.com"]);
  });

  it("padded and blank lines", () => {
    assert.deepStrictEqual(normalize(" a.com \n\n   \nb.com"), ["a.com", "b.com"]);
  });

  it("duplicate lines keep the first", () => {
    assert.deepStrictEqual(normalize("a.com\nb.com\na.com"), ["a.com", "b.com"]);
  });

  it("an array whose items hold several lines", () => {
    assert.deepStrictEqual(normalize(["a.com\nb.com", "c.com"]), ["a.com", "b.com", "c.com"]);
  });

  it("non-string array items are skipped", () => {
    assert.deepStrictEqual(normalize(["a.com", 5, null, "b.com"]), ["a.com", "b.com"]);
  });

  it("a number", () => {
    assert.deepStrictEqual(normalize(42), []);
  });

  it("an empty string", () => {
    assert.deepStrictEqual(normalize(""), []);
  });

  it("a 1000-char pattern is kept", () => {
    const pattern = "a".repeat(1000);
    assert.deepStrictEqual(normalize(pattern), [pattern]);
  });

  it("a 1001-char pattern is dropped", () => {
    assert.deepStrictEqual(normalize("a".repeat(1001)), []);
  });

  it("500 entries are kept", () => {
    const lines = Array.from({ length: 500 }, (_, i) => `h${i}.com`);
    assert.equal(normalize(lines.join("\n")).length, 500);
  });

  it("entries beyond 500 are dropped", () => {
    const lines = Array.from({ length: 501 }, (_, i) => `h${i}.com`);
    assert.deepStrictEqual(normalize(lines.join("\n")).at(-1), "h499.com");
  });
});

describe("AutoTranslateBlacklist.matches", () => {
  const matches = (url, rules) => AutoTranslateBlacklist.matches(url, rules);

  // 正規表現で照合していたときは数十秒以上止まった入力。時間切れで落とす。
  it("a rule with many wildcards finishes", { timeout: 1000 }, () => {
    const started = Date.now();
    assert.equal(matches(`https://example.com/${"a".repeat(200)}`, "*a*a*a*a*a*a*a*a*b"), false);
    assert.ok(Date.now() - started < 1000);
  });

  it("an exact host", () => {
    assert.equal(matches("https://x.com/home", ["x.com"]), true);
  });

  it("a subdomain of an exact host rule", () => {
    assert.equal(matches("https://sub.x.com/home", ["x.com"]), false);
  });

  it("a host that differs only in case", () => {
    assert.equal(matches("https://X.COM/home", ["x.com"]), true);
  });

  it("a trailing host glob", () => {
    assert.equal(matches("http://192.168.10.20/admin", ["192.168.*"]), true);
  });

  it("a leading host glob", () => {
    assert.equal(matches("https://news.example.com/", ["*.example.com"]), true);
  });

  it("a host glob does not match the bare domain", () => {
    assert.equal(matches("https://example.com/", ["*.example.com"]), false);
  });

  it("a regex metacharacter in a host rule is literal", () => {
    assert.equal(matches("https://axcom/", ["x.com"]), false);
  });

  it("a host rule with a path prefix inside the path", () => {
    assert.equal(matches("https://example.com/docs/intro", ["example.com/docs"]), true);
  });

  it("a host rule with a path prefix outside the path", () => {
    assert.equal(matches("https://example.com/blog", ["example.com/docs"]), false);
  });

  it("a host rule with a path glob inside the path", () => {
    assert.equal(matches("https://example.com/a/b", ["example.com/a/*"]), true);
  });

  it("a host rule with a path glob outside the path", () => {
    assert.equal(matches("https://example.com/a", ["example.com/a/*"]), false);
  });

  it("a URL rule prefix inside the path", () => {
    assert.equal(matches("https://photos.google.com/u/0/", ["https://photos.google.com/"]), true);
  });

  it("a URL rule on a lookalike origin", () => {
    assert.equal(matches("https://photos.google.com.evil.example/", ["https://photos.google.com/"]), false);
  });

  it("a URL rule with a different scheme", () => {
    assert.equal(matches("http://photos.google.com/", ["https://photos.google.com/"]), false);
  });

  it("a URL rule with a path the page does not start with", () => {
    assert.equal(matches("https://example.com/other", ["https://example.com/docs"]), false);
  });

  it("a URL rule with a wildcard", () => {
    assert.equal(matches("https://a.example.com/x/y", ["https://*.example.com/x/*"]), true);
  });

  it("an unparsable URL rule", () => {
    assert.equal(matches("https://example.com/", ["http://"]), false);
  });

  it("an unparsable page URL", () => {
    assert.equal(matches("not a url", ["x.com"]), false);
  });

  it("an empty rule list", () => {
    assert.equal(matches("https://x.com/", []), false);
  });
});

describe("AutoTranslateBlacklist の国際化ドメイン", () => {
  const matches = (url, rules) => AutoTranslateBlacklist.matches(url, rules);

  it("Unicode のルールは URL の Punycode ホストに一致し、保存値は変えない", () => {
    assert.strictEqual(matches("https://例え.jp/a", ["例え.jp"]), true);
    assert.strictEqual(matches("https://news.例え.jp/a", ["*.例え.jp"]), true);
    assert.strictEqual(matches("https://例え.jp/a", ["https://例え.jp/"]), true);
    assert.strictEqual(matches("https://example.jp/a", ["例え.jp"]), false);
    assert.deepStrictEqual(AutoTranslateBlacklist.normalize("例え.jp"), ["例え.jp"]);
  });

  it("国際化ドメインの URL ルールはホストの直後にポートや ?/# があっても一致し、無効にしない", () => {
    for (const [url, rule] of [["https://例え.日本:8080/a", "https://例え.日本:8080/"],
      ["https://例え/?x", "https://例え?x"], ["https://例え/#top", "https://例え#top"]]) {
      assert.strictEqual(matches(url, [rule]), true, rule);
      assert.deepStrictEqual(AutoTranslateBlacklist.inspect(rule), [], rule);
    }
  });

  it("非 ASCII と * が同じラベルに混ざるルールは一致せず、無効と知らせる", () => {
    assert.strictEqual(matches("https://例え.jp/a", ["例*.jp"]), false);
    assert.deepStrictEqual(AutoTranslateBlacklist.inspect("例*.jp").map(issue => issue.reason), ["invalid"]);
  });
});

describe("AutoTranslateBlacklist.inspect", () => {
  const inspect = (value) => AutoTranslateBlacklist.inspect(value).map(({ line, reason, dropped }) => [line, reason, dropped]);

  it("有効な行には何も出さず、問題の行は番号と理由を返す", () => {
    assert.deepStrictEqual(inspect("example.com\n\n*.example.org\nhttps://a.example/x*"), []);
    assert.deepStrictEqual(inspect("example.com\nfoo bar\n\nlocalhost:3000\n*"),
      [[2, "invalid", false], [4, "port", false], [5, "all", false]]);
  });

  it("保存されない行 (長すぎる・上限超え) は dropped にする", () => {
    assert.deepStrictEqual(inspect("a".repeat(1001)), [[1, "tooLong", true]]);
    const full = Array.from({ length: AutoTranslateBlacklist.maxEntries }, (_, i) => `s${i}.example`);
    assert.deepStrictEqual(inspect([...full, "over.example"].join("\n")), [[501, "limit", true]]);
    assert.deepStrictEqual(inspect([...full, "s0.example"].join("\n")), [], "重複は上限に数えない");
  });
});

describe("AutoTranslateBlacklist.toggleSite", () => {
  const toggle = (url, rules) => AutoTranslateBlacklist.toggleSite(url, rules);

  it("a site with no matching rule is added", () => {
    assert.deepStrictEqual(toggle("https://news.example.com/story", ["x.com"]), { patterns: ["x.com", "news.example.com"], excluded: true });
  });

  it("every matching rule is removed", () => {
    const rules = ["*.example.com", "https://news.example.com/", "x.com"];
    assert.deepStrictEqual(toggle("https://news.example.com/story", rules), { patterns: ["x.com"], excluded: false });
  });

  it("a page without a site pattern is left alone", () => {
    assert.deepStrictEqual(toggle("file:///C:/local.html", ["x.com"]), { patterns: ["x.com"], excluded: false });
  });
});
