"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const g = require("./_load-actions.js");

const { StreamParse } = g;

// チャンク列を順に feed して、確定要素の連結と done 状態を返すヘルパー
const run = (chunks) => {
  const ex = StreamParse.createTranslationsExtractor();
  const out = [];
  for (const c of chunks) out.push(...ex.feed(c));
  return { out, done: ex.done() };
};
const body = (elements) => '{"translations":[' + elements + "]}";

// 対象は createTranslationsExtractor.feed（cccc max 37）と createSseDataReader.feed（max 6）。
// unescapeChar（max 1）と done（max 0）は単独のテストを書かず、feed 経由で確かめる。
describe("createTranslationsExtractor", () => {
  describe("a complete body in one chunk", () => {
    it("two elements", () => {
      assert.deepEqual(run([body('"こんにちは","世界"')]), { out: ["こんにちは", "世界"], done: true });
    });

    it("an empty array", () => {
      assert.deepEqual(run([body("")]), { out: [], done: true });
    });

    it("a body with whitespace between elements", () => {
      assert.deepEqual(run(['{"translations": [ "a" ,\n "b" ]}']), { out: ["a", "b"], done: true });
    });

    it("a code fence and preamble before the array", () => {
      assert.deepEqual(run(['```json\n' + body('"x","y"') + "\n```"]).out, ["x", "y"]);
    });

    it("brackets and commas inside a string", () => {
      assert.deepEqual(run([body('"a[1],b]","ok"')]), { out: ["a[1],b]", "ok"], done: true });
    });

    it("no array at all", () => {
      assert.deepEqual(run(['{"translations":null}']), { out: [], done: false });
    });
  });

  describe("input that is not a string", () => {
    it("null and undefined chunks", () => {
      const ex = StreamParse.createTranslationsExtractor();
      assert.deepEqual([ex.feed(null), ex.feed(undefined)], [[], []]);
    });

    it("a number chunk is read as its text", () => {
      const ex = StreamParse.createTranslationsExtractor();
      assert.deepEqual([ex.feed('["a"'), ex.feed(7)], [["a"], []]);
    });
  });

  describe("escapes", () => {
    it("quote, backslash, newline, tab and slash", () => {
      assert.deepEqual(run([body('"a\\"b","c\\\\d","e\\nf","f\\tg","g\\/h"')]).out,
        ['a"b', "c\\d", "e\nf", "f\tg", "g/h"]);
    });

    it("carriage return, backspace and form feed", () => {
      assert.deepEqual(run([body('"a\\rb","c\\bd","e\\ff"')]).out, ["a\rb", "c\bd", "e\ff"]);
    });

    it("an unknown escape keeps the character", () => {
      assert.deepEqual(run([body('"a\\qb"')]).out, ["aqb"]);
    });

    it("a backslash split from the escaped character", () => {
      assert.deepEqual(run(['["a\\', 'nb"]']).out, ["a\nb"]);
    });
  });

  describe("unicode escapes", () => {
    it("a four digit escape", () => {
      assert.deepEqual(run([body('"\\u3042"')]).out, ["あ"]);
    });

    it("an escape whose four digits are split across chunks", () => {
      assert.deepEqual(run(['{"translations":["\\u30', '42"]}']).out, ["あ"]);
    });

    it("an escape with non hex digits becomes NUL", () => {
      assert.deepEqual(run([body('"\\uzzzz"')]).out, ["\0"]);
    });

    it("an escape with a partial hex prefix keeps the parsed prefix", () => {
      assert.deepEqual(run([body('"\\u12zz"')]).out, ["\u0012"]);
    });
  });

  describe("streaming", () => {
    it("emits elements as they close and withholds the open one", () => {
      const ex = StreamParse.createTranslationsExtractor();
      assert.deepEqual([ex.feed('{"translations":["first"'), ex.feed(',"sec'), ex.feed('ond"]')],
        [["first"], [], ["second"]]);
    });

    it("done is false until the closing bracket arrives", () => {
      const ex = StreamParse.createTranslationsExtractor();
      ex.feed('{"translations":["a"');
      assert.equal(ex.done(), false);
    });

    it("done turns true at the closing bracket", () => {
      const ex = StreamParse.createTranslationsExtractor();
      ex.feed('{"translations":["a"]');
      assert.equal(ex.done(), true);
    });

    it("one character at a time", () => {
      const out = run([...body('"あいうえお","次","猫犬鳥"')]);
      assert.deepEqual(out, { out: ["あいうえお", "次", "猫犬鳥"], done: true });
    });

    it("extra chunks after the end are ignored", () => {
      const ex = StreamParse.createTranslationsExtractor();
      ex.feed(body('"a"'));
      assert.deepEqual(ex.feed('garbage"x"'), []);
    });
  });

  // 要素が文字列でない崩れた応答では、キー名や後続要素を訳文として返すと添字がずれる。
  // 崩れを検出したらそれ以降は何も返さない（それまでに確定した要素の添字は正しい）。
  describe("a body whose element is not a string", () => {
    it("objects from the first element", () => {
      assert.deepEqual(run([body('{"translation":"こんにちは"},{"translation":"世界"}')]), { out: [], done: false });
    });

    it("a number first", () => {
      assert.deepEqual(run([body('1,"b"')]).out, []);
    });

    it("an object after a good element", () => {
      assert.deepEqual(run([body('"a",{"x":"b"},"c"')]).out, ["a"]);
    });

    it("null after a good element, fed one character at a time", () => {
      assert.deepEqual(run([...body('"a",null,"c"')]).out, ["a"]);
    });

    it("later chunks stay silent after the break", () => {
      const ex = StreamParse.createTranslationsExtractor();
      ex.feed('["a", 1');
      assert.deepEqual([ex.feed(',"b"]'), ex.done()], [[], false]);
    });
  });
});

describe("createSseDataReader", () => {
  const sseRun = (chunks) => {
    const r = StreamParse.createSseDataReader();
    const out = [];
    for (const c of chunks) out.push(...r.feed(c));
    return out;
  };

  it("data payloads only, dropping other lines, empty payloads and [DONE]", () => {
    const out = sseRun(['event: x\ndata: {"a":1}\n\n: comment\ndata:{"b":2}\n\ndata: [DONE]\n\ndata:\n']);
    assert.deepEqual(out, ['{"a":1}', '{"b":2}']);
  });

  it("an empty chunk", () => {
    assert.deepEqual(sseRun([""]), []);
  });

  it("two data lines in one chunk", () => {
    assert.deepEqual(sseRun(["data: a\ndata: b\n"]), ["a", "b"]);
  });

  it("the same result wherever a line is split", () => {
    const full = 'data: {"a":"あ"}\n\ndata: {"b":2}\n\ndata: [DONE]\n\n';
    const splits = Array.from({ length: full.length + 1 }, (_, i) => sseRun([full.slice(0, i), full.slice(i)]));
    assert.deepEqual(splits, splits.map(() => ['{"a":"あ"}', '{"b":2}']));
  });

  it("CRLF line endings", () => {
    assert.deepEqual(sseRun(['data: {"a":1}\r\n\r\n']), ['{"a":1}']);
  });

  it("an unfinished line is carried over to the next chunk", () => {
    const r = StreamParse.createSseDataReader();
    assert.deepEqual([r.feed('data: {"b"'), r.feed(":2}\r\n")], [[], ['{"b":2}']]);
  });

  it("an unfinished trailing line is never flushed", () => {
    const r = StreamParse.createSseDataReader();
    assert.deepEqual(r.feed("data: tail"), []);
  });
});
