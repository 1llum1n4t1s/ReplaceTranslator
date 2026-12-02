"use strict";

/**
 * 設定同期のレコード処理（src/lib/settings-sync.js の公開関数）を、ブラウザーAPIも vm も使わずに直接確かめる。
 * 対象は cccc で max 6 以上の restore / recordChanges / join（merge・compare を含む）/ project / checkQuota。
 * fresh・equal・pack・isSyncKey・各定数は max 5 以下で正規表現も無いので単独のテストを書かない（pack は補助に使う）。
 * SW との結線と旧版との往復は settings-sync.test.js と settings-sync-compat.test.js が受け持つ。
 */

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { SettingsSchema, SettingsSync: S } = require("./_load-actions.js");

const BASE = SettingsSchema.normalize({});
const TARGET = '["targetLang"]';
const stamp = (time = 100, count = 0, device = "a") => [time, count, device];
const rec = (value, at = stamp()) => ({ value, stamp: at });

// 記録の集合を、V3 の正しいバケット配置の同期領域へ並べる（pack は state.records だけを読む）。
const remoteOf = (records) => S.pack({ records });
const stateWith = (records, device = "a") => ({ ...S.fresh(device), joined: true, records });
const joined = (records, remote) => {
  const state = stateWith(records);
  S.join(state, BASE, remote);
  return state;
};
const restoredKeys = (records) => Object.keys(S.restore({ version: 2, device: "a", records }, "b").records);

describe("restore", () => {
  describe("the saved state itself", () => {
    it("nothing saved", () => {
      assert.deepEqual(S.restore(undefined, "dev-1"), S.fresh("dev-1"));
    });

    it("a state of another version", () => {
      assert.deepEqual(S.restore({ version: 1, device: "old", joined: true }, "dev-1"), S.fresh("dev-1"));
    });

    it("a version 2 state keeps its own device id", () => {
      assert.equal(S.restore({ version: 2, device: "saved-id" }, "dev-1").device, "saved-id");
    });

    it("a version 2 state with a malformed device id takes the new one", () => {
      assert.equal(S.restore({ version: 2, device: "not valid!" }, "dev-1").device, "dev-1");
    });

    it("joined and pending only when exactly true", () => {
      const state = S.restore({ version: 2, device: "a", joined: "yes", pending: 1 }, "b");
      assert.deepEqual([state.joined, state.pending], [false, false]);
    });

    it("joined and pending when true", () => {
      const state = S.restore({ version: 2, device: "a", joined: true, pending: true }, "b");
      assert.deepEqual([state.joined, state.pending], [true, true]);
    });
  });

  describe("legacyCleanup", () => {
    it("keeps only known legacy keys", () => {
      const raw = { version: 2, device: "a", legacyCleanup: ["settingsSyncV1.targetLang", "settingsSyncV1.unknown", "other"] };
      assert.deepEqual(S.restore(raw, "b").legacyCleanup, ["settingsSyncV1.targetLang"]);
    });

    it("a value that is not an array", () => {
      assert.deepEqual(S.restore({ version: 2, device: "a", legacyCleanup: "settingsSyncV1.targetLang" }, "b").legacyCleanup, []);
    });
  });

  describe("clock", () => {
    it("a valid clock is kept as a copy", () => {
      const raw = { version: 2, device: "a", clock: [500, 3] };
      const state = S.restore(raw, "b");
      raw.clock[0] = 1;
      assert.deepEqual(state.clock, [500, 3]);
    });

    it("a negative time", () => {
      assert.deepEqual(S.restore({ version: 2, device: "a", clock: [-1, 0] }, "b").clock, [0, 0]);
    });

    it("a clock that is not an array", () => {
      assert.deepEqual(S.restore({ version: 2, device: "a", clock: "500" }, "b").clock, [0, 0]);
    });

    it("the clock moves to the newest record stamp", () => {
      const state = S.restore({ version: 2, device: "a", clock: [100, 0], records: {
        [TARGET]: rec("en", stamp(300, 2)), '["sourceLang"]': rec("en", stamp(300, 5)) } }, "b");
      assert.deepEqual(state.clock, [300, 5]);
    });

    it("a record older than the saved clock leaves it alone", () => {
      const state = S.restore({ version: 2, device: "a", clock: [900, 4], records: { [TARGET]: rec("en", stamp(300, 2)) } }, "b");
      assert.deepEqual(state.clock, [900, 4]);
    });
  });

  describe("records that are kept", () => {
    it("a known id", () => {
      assert.deepEqual(restoredKeys({ [TARGET]: rec("en") }), [TARGET]);
    });

    it("an id this version does not know", () => {
      assert.deepEqual(restoredKeys({ '["futureFeature"]': rec("x") }), ['["futureFeature"]']);
    });

    it("a deleted record without a value", () => {
      assert.deepEqual(restoredKeys({ [TARGET]: { deleted: true, stamp: stamp() } }), [TARGET]);
    });

    it("a null value", () => {
      assert.deepEqual(restoredKeys({ [TARGET]: rec(null) }), [TARGET]);
    });

    it("boolean and number values", () => {
      assert.deepEqual(restoredKeys({ '["showFab"]': rec(false), '["fabOpacity"]': rec(0.5) }), ['["showFab"]', '["fabOpacity"]']);
    });

    it("a string of exactly 2000 characters", () => {
      assert.deepEqual(restoredKeys({ '["customPrompt"]': rec("x".repeat(2000)) }), ['["customPrompt"]']);
    });

    it("an id of eight segments", () => {
      const id = JSON.stringify(["a", "b", "c", "d", "e", "f", "g", "h"]);
      assert.deepEqual(restoredKeys({ [id]: rec("x") }), [id]);
    });

    it("a stored record is a copy of the saved one", () => {
      const raw = { [TARGET]: rec("en") };
      const state = S.restore({ version: 2, device: "a", records: raw }, "b");
      raw[TARGET].value = "fr";
      assert.equal(state.records[TARGET].value, "en");
    });
  });

  describe("ids that are dropped", () => {
    it("an id that is not a string", () => {
      assert.deepEqual(restoredKeys({ 5: rec("x") }), []);
    });

    it("an id that is not JSON", () => {
      assert.deepEqual(restoredKeys({ targetLang: rec("x") }), []);
    });

    it("an id that is JSON but not an array", () => {
      assert.deepEqual(restoredKeys({ '"targetLang"': rec("x") }), []);
    });

    it("an empty array id", () => {
      assert.deepEqual(restoredKeys({ "[]": rec("x") }), []);
    });

    it("nine segments", () => {
      const id = JSON.stringify(["a", "b", "c", "d", "e", "f", "g", "h", "i"]);
      assert.deepEqual(restoredKeys({ [id]: rec("x") }), []);
    });

    it("a segment that is not a string", () => {
      assert.deepEqual(restoredKeys({ '["models",1]': rec("x") }), []);
    });

    it("an empty segment", () => {
      assert.deepEqual(restoredKeys({ '["models",""]': rec("x") }), []);
    });

    it("a segment longer than 1000 characters", () => {
      assert.deepEqual(restoredKeys({ [JSON.stringify(["a", "x".repeat(1001)])]: rec("x") }), []);
    });

    it("an id longer than 2048 characters", () => {
      const id = JSON.stringify(["a", "x".repeat(1000), "x".repeat(1000), "x".repeat(100)]);
      assert.deepEqual(restoredKeys({ [id]: rec("x") }), []);
    });

    it("an id that is not the canonical serialization", () => {
      assert.deepEqual(restoredKeys({ '[ "targetLang" ]': rec("x") }), []);
    });

    it("prototype pollution names", () => {
      assert.deepEqual(restoredKeys({ '["__proto__"]': rec("x"), '["a","constructor"]': rec("x"), '["a","prototype"]': rec("x") }), []);
    });

    it("device only keys such as api keys and the sync switch", () => {
      assert.deepEqual(restoredKeys({ '["apiKeys","openai"]': rec("secret"), '["syncSettings"]': rec(false),
        '["persistentTranslationCache"]': rec(true) }), []);
    });
  });

  describe("records that are dropped", () => {
    it("a record that is not an object", () => {
      assert.deepEqual(restoredKeys({ [TARGET]: "en" }), []);
    });

    it("a null record", () => {
      assert.deepEqual(restoredKeys({ [TARGET]: null }), []);
    });

    it("an array record", () => {
      assert.deepEqual(restoredKeys({ [TARGET]: ["en", stamp()] }), []);
    });

    it("a record without a stamp", () => {
      assert.deepEqual(restoredKeys({ [TARGET]: { value: "en" } }), []);
    });

    it("a record with neither a value nor a deletion mark", () => {
      assert.deepEqual(restoredKeys({ [TARGET]: { stamp: stamp() } }), []);
    });

    it("deleted set to a value other than true", () => {
      assert.deepEqual(restoredKeys({ [TARGET]: { deleted: 1, stamp: stamp() } }), []);
    });

    it("an object value", () => {
      assert.deepEqual(restoredKeys({ [TARGET]: rec({ a: 1 }) }), []);
    });

    it("an array value", () => {
      assert.deepEqual(restoredKeys({ [TARGET]: rec(["en"]) }), []);
    });

    it("an infinite number", () => {
      assert.deepEqual(restoredKeys({ '["fabOpacity"]': rec(Infinity) }), []);
    });

    it("a string of 2001 characters", () => {
      assert.deepEqual(restoredKeys({ '["customPrompt"]': rec("x".repeat(2001)) }), []);
    });

    it("a record whose JSON is over 4096 characters", () => {
      assert.deepEqual(restoredKeys({ [TARGET]: { value: "x", stamp: stamp(), note: "n".repeat(4096) } }), []);
    });
  });

  describe("stamps", () => {
    const stampKept = (value) => restoredKeys({ [TARGET]: rec("en", value) }).length === 1;

    it("zero time, zero count and a one character device", () => {
      assert.equal(stampKept([0, 0, "a"]), true);
    });

    it("a device id of 64 characters", () => {
      assert.equal(stampKept([1, 0, "a".repeat(64)]), true);
    });

    it("upper case, digits and hyphens in the device id", () => {
      assert.equal(stampKept([1, 0, "Dev-01"]), true);
    });

    it("the largest time below the date limit", () => {
      assert.equal(stampKept([8639999999999999, 0, "a"]), true);
    });

    it("a time at the date limit", () => {
      assert.equal(stampKept([8640000000000000, 0, "a"]), false);
    });

    it("a negative count", () => {
      assert.equal(stampKept([1, -1, "a"]), false);
    });

    it("a fractional time", () => {
      assert.equal(stampKept([1.5, 0, "a"]), false);
    });

    it("a time given as a string", () => {
      assert.equal(stampKept(["1", 0, "a"]), false);
    });

    it("a count at the safe integer limit", () => {
      assert.equal(stampKept([1, Number.MAX_SAFE_INTEGER, "a"]), false);
    });

    it("a device id of 65 characters", () => {
      assert.equal(stampKept([1, 0, "a".repeat(65)]), false);
    });

    it("an empty device id", () => {
      assert.equal(stampKept([1, 0, ""]), false);
    });

    it("a device id with a space", () => {
      assert.equal(stampKept([1, 0, "a b"]), false);
    });

    it("two elements only", () => {
      assert.equal(stampKept([1, 0]), false);
    });

    it("four elements", () => {
      assert.equal(stampKept([1, 0, "a", "b"]), false);
    });

    it("a stamp that is not an array", () => {
      assert.equal(stampKept("1,0,a"), false);
    });
  });
});

describe("recordChanges", () => {
  const changed = (state, patch, at) => S.recordChanges(state, BASE, { ...BASE, ...patch }, at);

  it("no difference between the two snapshots", () => {
    const state = S.fresh("a");
    assert.deepEqual([changed(state, {}, 100), state], [false, S.fresh("a")]);
  });

  it("a changed scalar returns true", () => {
    assert.equal(changed(S.fresh("a"), { targetLang: "en" }, 100), true);
  });

  it("a changed scalar is stored with a new stamp and marks the state pending", () => {
    const state = S.fresh("a");
    changed(state, { targetLang: "en" }, 100);
    assert.deepEqual(state, { ...S.fresh("a"), clock: [100, 0], pending: true, records: { [TARGET]: rec("en", stamp(100, 0, "a")) } });
  });

  it("the same time as the clock raises the counter", () => {
    const state = { ...S.fresh("a"), clock: [100, 4] };
    changed(state, { targetLang: "en" }, 100);
    assert.deepEqual(state.records[TARGET].stamp, [100, 5, "a"]);
  });

  it("a time behind the clock keeps the clock time and raises the counter", () => {
    const state = { ...S.fresh("a"), clock: [500, 1] };
    changed(state, { targetLang: "en" }, 10);
    assert.deepEqual([state.records[TARGET].stamp, state.clock], [[500, 2, "a"], [500, 2]]);
  });

  it("a time ahead of the clock restarts the counter", () => {
    const state = { ...S.fresh("a"), clock: [100, 9] };
    changed(state, { targetLang: "en" }, 200);
    assert.deepEqual(state.records[TARGET].stamp, [200, 0, "a"]);
  });

  it("several changed ids share one stamp", () => {
    const state = S.fresh("a");
    changed(state, { targetLang: "en", showFab: !BASE.showFab }, 100);
    assert.deepEqual([state.records[TARGET].stamp, state.records['["showFab"]'].stamp], [[100, 0, "a"], [100, 0, "a"]]);
  });

  it("an added reasoning effort is stored under provider and model", () => {
    const state = S.fresh("a");
    changed(state, { reasoningEfforts: { ...BASE.reasoningEfforts, openai: { "gpt-x": "low" } } }, 100);
    assert.deepEqual(state.records, { '["reasoningEfforts","openai","gpt-x"]': rec("low", stamp()) });
  });

  it("a removed reasoning effort becomes a deletion record", () => {
    const state = S.fresh("a");
    const before = { ...BASE, reasoningEfforts: { ...BASE.reasoningEfforts, openai: { "gpt-x": "low" } } };
    S.recordChanges(state, before, BASE, 100);
    assert.deepEqual(state.records, { '["reasoningEfforts","openai","gpt-x"]': { deleted: true, stamp: stamp() } });
  });

  it("an added and a removed blacklist rule", () => {
    const state = S.fresh("a");
    const before = { ...BASE, autoTranslateBlacklist: ["old.example"] };
    S.recordChanges(state, before, { ...BASE, autoTranslateBlacklist: ["new.example"] }, 100);
    assert.deepEqual(state.records, {
      '["autoTranslateBlacklist","new.example"]': rec(true, stamp()),
      '["autoTranslateBlacklist","old.example"]': { deleted: true, stamp: stamp() },
    });
  });

  it("a per provider model change", () => {
    const state = S.fresh("a");
    changed(state, { models: { ...BASE.models, gemini: "custom" } }, 100);
    assert.deepEqual(state.records, { '["models","gemini"]': rec("custom", stamp()) });
  });

  it("a time that cannot be a valid stamp throws and leaves the state alone", () => {
    const state = S.fresh("a");
    assert.throws(() => changed(state, { targetLang: "en" }, 8640000000000000), new Error("settings_sync_clock"));
    assert.deepEqual(state, S.fresh("a"));
  });
});

describe("join", () => {
  describe("an unjoined device", () => {
    const first = (remote, initial = BASE) => {
      const state = S.fresh("a");
      S.join(state, initial, remote);
      return state;
    };

    it("seeds a record for every synced id from the local settings", () => {
      assert.deepEqual(first({}).records[TARGET], rec("ja", stamp(0, 0, "a")));
    });

    it("becomes joined", () => {
      assert.equal(first({}).joined, true);
    });

    it("seeds records for models, reasoning efforts and blacklist rules", () => {
      const initial = { ...BASE, autoTranslateBlacklist: ["x.example"],
        reasoningEfforts: { ...BASE.reasoningEfforts, openai: { "gpt-x": "low" } } };
      const { records } = first({}, initial);
      const ids = ['["models","openai"]', '["reasoningEfforts","openai","gpt-x"]', '["autoTranslateBlacklist","x.example"]'];
      assert.deepEqual(ids.map((id) => records[id]),
        [rec(BASE.models.openai, stamp(0, 0, "a")), rec("low", stamp(0, 0, "a")), rec(true, stamp(0, 0, "a"))]);
    });

    it("never seeds device only settings", () => {
      assert.deepEqual(Object.keys(first({}).records).filter((id) => id.includes("apiKeys") || id.includes("syncSettings")), []);
    });

    it("takes version 1 values over the local ones", () => {
      assert.equal(first({ "settingsSyncV1.targetLang": "fr" }).records[TARGET].value, "fr");
    });

    it("ignores a version 1 value for a device only key", () => {
      assert.equal(Object.hasOwn(first({ "settingsSyncV1.apiKeys": { openai: "k" } }).records, '["apiKeys","openai"]'), false);
    });

    it("keeps a record that the remote already provided", () => {
      const remote = remoteOf({ [TARGET]: rec("de", stamp(50, 0, "z")) });
      assert.deepEqual(first(remote).records[TARGET], rec("de", stamp(50, 0, "z")));
    });
  });

  describe("an already joined device", () => {
    it("neither seeds nor reads version 1", () => {
      assert.deepEqual(joined({}, { "settingsSyncV1.targetLang": "fr" }).records, {});
    });
  });

  describe("conflicts between two records of one id", () => {
    const winner = (local, remote) => joined({ [TARGET]: local }, remoteOf({ [TARGET]: remote })).records[TARGET];

    it("a later time wins", () => {
      assert.deepEqual(winner(rec("en", stamp(100)), rec("fr", stamp(200))), rec("fr", stamp(200)));
    });

    it("an earlier time loses", () => {
      assert.deepEqual(winner(rec("en", stamp(200)), rec("fr", stamp(100))), rec("en", stamp(200)));
    });

    it("a higher counter wins at the same time", () => {
      assert.deepEqual(winner(rec("en", stamp(100, 1)), rec("fr", stamp(100, 2))), rec("fr", stamp(100, 2)));
    });

    it("a greater device id wins at the same time and counter", () => {
      assert.deepEqual(winner(rec("en", stamp(100, 0, "a")), rec("fr", stamp(100, 0, "b"))), rec("fr", stamp(100, 0, "b")));
    });

    it("a smaller device id loses at the same time and counter", () => {
      assert.deepEqual(winner(rec("en", stamp(100, 0, "b")), rec("fr", stamp(100, 0, "a"))), rec("en", stamp(100, 0, "b")));
    });

    it("a greater value wins when the whole stamp is equal", () => {
      assert.deepEqual(winner(rec("en"), rec("fr")), rec("fr"));
    });

    it("a smaller value loses when the whole stamp is equal", () => {
      assert.deepEqual(winner(rec("fr"), rec("en")), rec("fr"));
    });

    it("a deletion beats a value when the whole stamp is equal", () => {
      assert.deepEqual(winner(rec("en"), { deleted: true, stamp: stamp() }), { deleted: true, stamp: stamp() });
    });

    it("an identical record is left as it is", () => {
      assert.deepEqual(winner(rec("en"), rec("en")), rec("en"));
    });

    it("a record for an id the device does not hold yet", () => {
      assert.deepEqual(joined({}, remoteOf({ [TARGET]: rec("fr") })).records, { [TARGET]: rec("fr") });
    });
  });

  describe("what is read from the remote", () => {
    it("the stored record is a copy, not the remote object", () => {
      const remote = remoteOf({ [TARGET]: rec("fr") });
      const state = joined({}, remote);
      remote[Object.keys(remote)[0]].items[TARGET].value = "de";
      assert.equal(state.records[TARGET].value, "fr");
    });

    it("the clock follows a remote record even when it loses", () => {
      const state = joined({ [TARGET]: rec("en", stamp(900, 3)) }, remoteOf({ [TARGET]: rec("fr", stamp(100, 7)) }));
      assert.deepEqual(state.clock, [100, 7]);
    });

    it("the clock follows the larger counter at the same time", () => {
      const state = { ...stateWith({}), clock: [100, 2] };
      S.join(state, BASE, remoteOf({ [TARGET]: rec("fr", stamp(100, 7)) }));
      assert.deepEqual(state.clock, [100, 7]);
    });

    it("a record placed in the wrong bucket is ignored", () => {
      const right = S.KEYS.findIndex((key) => key in remoteOf({ [TARGET]: rec("fr") }));
      const remote = { [S.KEYS[(right + 1) % 64]]: { version: 2, items: { [TARGET]: rec("fr") } } };
      assert.deepEqual(joined({}, remote).records, {});
    });

    it("an invalid record in a bucket is ignored", () => {
      const key = Object.keys(remoteOf({ [TARGET]: rec("fr") }))[0];
      assert.deepEqual(joined({}, { [key]: { version: 2, items: { [TARGET]: { value: "fr" } } } }).records, {});
    });

    it("a bucket of another version is ignored", () => {
      const [key, bucket] = Object.entries(remoteOf({ [TARGET]: rec("fr") }))[0];
      assert.deepEqual(joined({}, { [key]: { ...bucket, version: 3 } }).records, {});
    });

    it("a bucket without items is ignored", () => {
      const key = Object.keys(remoteOf({ [TARGET]: rec("fr") }))[0];
      assert.deepEqual(joined({}, { [key]: { version: 2 } }).records, {});
    });

    it("a bucket whose items are not an object is ignored", () => {
      const key = Object.keys(remoteOf({ [TARGET]: rec("fr") }))[0];
      assert.deepEqual(joined({}, { [key]: { version: 2, items: "x" } }).records, {});
    });

    it("a missing bucket is skipped", () => {
      assert.deepEqual(joined({}, { [S.KEYS[0]]: undefined }).records, {});
    });
  });

  describe("the old version space (V2)", () => {
    const v2Of = (records) => Object.fromEntries(Object.entries(remoteOf(records)).map(([key, bucket]) => [S.V2_KEYS[S.KEYS.indexOf(key)], bucket]));

    it("a known id is taken in", () => {
      assert.deepEqual(joined({}, v2Of({ [TARGET]: rec("fr") })).records, { [TARGET]: rec("fr") });
    });

    it("an id this version does not know is left out", () => {
      assert.deepEqual(joined({}, v2Of({ '["futureFeature"]': rec("x") })).records, {});
    });

    it("an unknown provider is left out", () => {
      assert.deepEqual(joined({}, v2Of({ '["models","futureprovider"]': rec("m") })).records, {});
    });

    it("the same unknown id in the new space (V3) is kept", () => {
      assert.deepEqual(joined({}, remoteOf({ '["futureFeature"]': rec("x") })).records, { '["futureFeature"]': rec("x") });
    });

    it("a newer record from the old space beats an older one in the new space", () => {
      const remote = { ...remoteOf({ [TARGET]: rec("en", stamp(100)) }), ...v2Of({ [TARGET]: rec("fr", stamp(200)) }) };
      assert.deepEqual(joined({}, remote).records[TARGET], rec("fr", stamp(200)));
    });

    it("a newer record in the new space beats an older one from the old space", () => {
      const remote = { ...remoteOf({ [TARGET]: rec("en", stamp(300)) }), ...v2Of({ [TARGET]: rec("fr", stamp(200)) }) };
      assert.deepEqual(joined({}, remote).records[TARGET], rec("en", stamp(300)));
    });
  });
});

describe("project", () => {
  const projected = (records, base = BASE) => S.project(stateWith(records), base);

  describe("applying records", () => {
    it("a scalar", () => {
      assert.equal(projected({ [TARGET]: rec("en") }).targetLang, "en");
    });

    it("a boolean scalar", () => {
      assert.equal(projected({ '["showFab"]': rec(!BASE.showFab) }).showFab, !BASE.showFab);
    });

    it("a per provider model", () => {
      assert.equal(projected({ '["models","gemini"]': rec("custom-g") }).models.gemini, "custom-g");
    });

    it("a reasoning effort for a provider and model", () => {
      assert.deepEqual(projected({ '["reasoningEfforts","openai","gpt-x"]': rec("low") }).reasoningEfforts.openai, { "gpt-x": "low" });
    });

    it("blacklist rules in id order", () => {
      const records = { '["autoTranslateBlacklist","b.example"]': rec(true), '["autoTranslateBlacklist","a.example"]': rec(true) };
      assert.deepEqual(projected(records).autoTranslateBlacklist, ["a.example", "b.example"]);
    });

    it("a deprecated enum value is shown as its replacement while the record stays", () => {
      const state = stateWith({ '["translationStyle"]': rec("casual") });
      assert.deepEqual([S.project(state, BASE).translationStyle, state.records['["translationStyle"]'].value], ["natural", "casual"]);
    });
  });

  describe("settings that are reset when no record covers them", () => {
    it("the blacklist of the base settings", () => {
      assert.deepEqual(projected({}, { ...BASE, autoTranslateBlacklist: ["x.example"] }).autoTranslateBlacklist, []);
    });

    it("the reasoning efforts of the base settings", () => {
      const base = { ...BASE, reasoningEfforts: { ...BASE.reasoningEfforts, openai: { "gpt-x": "low" } } };
      assert.deepEqual(projected({}, base).reasoningEfforts.openai, {});
    });

    it("a scalar with no record keeps the base value", () => {
      assert.equal(projected({}, { ...BASE, targetLang: "fr" }).targetLang, "fr");
    });

    it("device only settings come from the base", () => {
      const base = { ...BASE, apiKeys: { ...BASE.apiKeys, openai: "local-key" } };
      assert.equal(projected({}, base).apiKeys.openai, "local-key");
    });
  });

  describe("records that are kept but not applied", () => {
    it("a deletion record", () => {
      assert.equal(projected({ [TARGET]: { deleted: true, stamp: stamp() } }, { ...BASE, targetLang: "fr" }).targetLang, "fr");
    });

    it("an unknown id", () => {
      assert.equal(Object.hasOwn(projected({ '["futureFeature"]': rec("x") }), "futureFeature"), false);
    });

    it("a model for an unknown provider", () => {
      assert.equal(Object.hasOwn(projected({ '["models","futureprovider"]': rec("m") }).models, "futureprovider"), false);
    });

    it("a reasoning effort for an unknown provider", () => {
      assert.equal(Object.hasOwn(projected({ '["reasoningEfforts","futureprovider","m"]': rec("low") }).reasoningEfforts, "futureprovider"), false);
    });

    it("a reasoning effort id with the wrong number of segments", () => {
      assert.deepEqual(projected({ '["reasoningEfforts","openai"]': rec("low") }).reasoningEfforts.openai, {});
    });

    it("a blacklist rule that is not in normalized form", () => {
      assert.deepEqual(projected({ '["autoTranslateBlacklist"," a.example"]': rec(true) }).autoTranslateBlacklist, []);
    });

    it("a blacklist rule whose value is not true", () => {
      assert.deepEqual(projected({ '["autoTranslateBlacklist","a.example"]': rec(false) }).autoTranslateBlacklist, []);
    });

    it("a scalar id with extra segments", () => {
      assert.equal(projected({ '["targetLang","x"]': rec("en") }).targetLang, BASE.targetLang);
    });

    it("a device only id", () => {
      assert.equal(projected({ '["apiKeys","openai"]': rec("remote-key") }).apiKeys.openai, "");
    });
  });

  describe("string length limits", () => {
    it("a custom prompt of 2000 characters is applied", () => {
      assert.equal(projected({ '["customPrompt"]': rec("x".repeat(2000)) }).customPrompt, "x".repeat(2000));
    });

    it("a custom prompt of 2001 characters is not applied", () => {
      assert.equal(projected({ '["customPrompt"]': rec("x".repeat(2001)) }).customPrompt, "");
    });

    it("a model name of 1000 characters is applied", () => {
      assert.equal(projected({ '["models","openai"]': rec("m".repeat(1000)) }).models.openai, "m".repeat(1000));
    });

    it("a model name of 1001 characters is not applied", () => {
      assert.equal(projected({ '["models","openai"]': rec("m".repeat(1001)) }).models.openai, BASE.models.openai);
    });
  });
});

describe("checkQuota", () => {
  // key + JSON の UTF-8 バイト数が size になる値（キーは ASCII）。
  const entry = (key, size) => ({ [key]: "x".repeat(size - key.length - 2) });

  it("nothing to send", () => {
    assert.doesNotThrow(() => S.checkQuota({}));
  });

  it("an item of exactly 8192 bytes", () => {
    assert.doesNotThrow(() => S.checkQuota(entry("k", 8192)));
  });

  it("an item of 8193 bytes", () => {
    assert.throws(() => S.checkQuota(entry("k", 8193)), new Error("settings_sync_quota"));
  });

  it("an item is measured in UTF-8 bytes, not characters", () => {
    assert.throws(() => S.checkQuota({ k: "あ".repeat(2730) }), new Error("settings_sync_quota"));
  });

  it("a multibyte item that still fits", () => {
    assert.doesNotThrow(() => S.checkQuota({ k: "あ".repeat(2729) }));
  });

  describe("the total across data and the remote", () => {
    const twelve = Object.assign({}, ...Array.from({ length: 12 }, (_, i) => entry("k" + String(i).padStart(2, "0"), 8192)));

    it("exactly 102400 bytes", () => {
      assert.doesNotThrow(() => S.checkQuota(twelve, entry("r", 4096)));
    });

    it("102401 bytes", () => {
      assert.throws(() => S.checkQuota(twelve, entry("r", 4097)), new Error("settings_sync_quota"));
    });

    it("a remote key that is also being sent is not counted twice", () => {
      assert.doesNotThrow(() => S.checkQuota(twelve, entry("k00", 8192)));
    });

    it("a remote key whose value is undefined is not counted", () => {
      assert.doesNotThrow(() => S.checkQuota(twelve, { r: undefined, ...entry("s", 4096) }));
    });

    it("a remote entry larger than one item still counts toward the total", () => {
      assert.throws(() => S.checkQuota({}, { ...entry("r1", 50000), ...entry("r2", 50000), ...entry("r3", 3000) }), new Error("settings_sync_quota"));
    });
  });
});
