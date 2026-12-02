"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { MessagePolicy } = require("./_load-actions.js");

const BASE = "chrome-extension://replace-translator/";
const popup = { id: "replace-translator", url: `${BASE}src/popup/popup.html` };
const content = { id: "replace-translator", url: "https://hostile.example/page", tab: { id: 7 } };
const extensionTab = { id: "replace-translator", url: `${BASE}options.html`, tab: { id: 8 } };

describe("MessagePolicy.canInvoke", () => {
  const can = (action, msg, sender) => MessagePolicy.canInvoke(action, msg, sender, BASE);

  it("APPLY_SETTINGS from an extension page", () => {
    assert.equal(can("APPLY_SETTINGS", {}, popup), true);
  });

  for (const action of ["APPLY_SETTINGS", "GET_MODELS", "GET_STATE"]) {
    it(`${action} from a content script`, () => {
      assert.equal(can(action, {}, content), false);
    });
  }

  for (const action of ["TRANSLATE_IMAGE", "LOAD_IMAGE_RENDERER"]) {
    it(`${action} from a content script`, () => {
      assert.equal(can(action, {}, content), true);
    });

    it(`${action} from an extension page`, () => {
      assert.equal(can(action, {}, popup), false);
    });
  }

  it("LOAD_IMAGE_RENDERER from an empty sender", () => {
    assert.equal(can("LOAD_IMAGE_RENDERER", {}, {}), false);
  });

  it("a quick TRANSLATE_BATCH from an extension page", () => {
    assert.equal(can("TRANSLATE_BATCH", { quick: true }, popup), true);
  });

  it("a page TRANSLATE_BATCH from an extension page", () => {
    assert.equal(can("TRANSLATE_BATCH", { quick: false }, popup), false);
  });

  it("TRANSLATE_PAGE from a content script", () => {
    assert.equal(can("TRANSLATE_PAGE", {}, content), true);
  });
});

describe("MessagePolicy.isExtensionPageSender", () => {
  it("an extension page opened in a tab", () => {
    assert.equal(MessagePolicy.isExtensionPageSender(extensionTab, BASE), true);
  });
});

describe("MessagePolicy.targetTabId", () => {
  const MOZ = "moz-extension://replace-translator/";
  const mozPopup = { url: `${MOZ}src/popup/popup.html` };
  const mozContent = { url: "https://example.com/", tab: { id: 12 } };

  it("a content script ignores the message tabId", () => {
    assert.equal(MessagePolicy.targetTabId({ tabId: 99 }, mozContent, MOZ), 12);
  });

  it("an extension page may name a tab", () => {
    assert.equal(MessagePolicy.targetTabId({ tabId: 99 }, mozPopup, MOZ), 99);
  });

  it("an extension page with a string tabId", () => {
    assert.equal(MessagePolicy.targetTabId({ tabId: "99" }, mozPopup, MOZ), null);
  });

  it("a page that is neither content nor extension", () => {
    assert.equal(MessagePolicy.targetTabId({ tabId: 99 }, { url: "https://example.com/" }, MOZ), null);
  });
});
