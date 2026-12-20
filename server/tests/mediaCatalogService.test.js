const assert = require("node:assert/strict");
const { test } = require("node:test");

const {
  getPromptCatalog,
  loadMediaCatalog
} = require("../services/mediaCatalogService");

test("loads the current catalog format and only offers available reviewed media", () => {
  const catalog = loadMediaCatalog();
  const promptCatalog = getPromptCatalog(catalog);
  const promptIds = new Set(promptCatalog.map((item) => item.id));

  assert.equal(catalog.items.length, 18);
  assert.ok(catalog.items.find((item) => item.id === "open-door").isAvailable);
  assert.ok(catalog.items.find((item) => item.id === "share-location").isAvailable);
  assert.ok(promptIds.has("demo-raise-hand"));
  assert.ok(promptIds.has("open-door"));
  assert.ok(promptIds.has("share-location"));
  assert.ok(!promptIds.has("cpr"));
  assert.ok(
    promptCatalog.every((item) => typeof item.description === "string")
  );
});
