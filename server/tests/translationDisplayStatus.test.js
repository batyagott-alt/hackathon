"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");

test("transcript UI distinguishes pending, unavailable, and unnecessary translation", async () => {
  const { getTranslationDisplayStatus } = await import(
    "../../client/src/services/translationDisplayStatus.js"
  );
  const route = {
    status: "translation_required",
    translationRequired: true
  };

  assert.equal(getTranslationDisplayStatus(route, null, null).label, "Translation pending");
  assert.equal(
    getTranslationDisplayStatus(route, null, { code: "TRANSLATION_FAILED" }).label,
    "Translation unavailable"
  );
  assert.equal(
    getTranslationDisplayStatus({
      status: "original_supported",
      translationRequired: false
    }, null, null).label,
    "Translation unnecessary"
  );
  assert.equal(
    getTranslationDisplayStatus({
      status: "pending",
      translationRequired: null
    }, null, null).label,
    "Language identification pending"
  );
});
