const assert = require("node:assert/strict");
const { after, before, test } = require("node:test");
const benchmarkCatalog = require("./fixtures/semanticBenchmarkCatalog.json");
const benchmarkCases = require("./fixtures/semanticBenchmarkCases.json");
const { validateFixtures } = require("./runSemanticMatchingExperiment");
const {
  isSelectableMedia,
  loadMediaCatalog
} = require("../services/mediaCatalogService");
const {
  getBestVisualMatch,
  getPerformanceMetrics,
  initializeVisualMatchingService,
  matchVisualInstruction,
} = require("../services/visualMatchingService");
const mediaCatalog = loadMediaCatalog();

before(async () => {
  await initializeVisualMatchingService();
});

after(() => {
  console.log("Visual matching timings:", getPerformanceMetrics());
});

test("matches paraphrased Hebrew instructions", async () => {
  const result = await getBestVisualMatch(
    "אפשר לפתוח את הקישור דרך הדפדפן בטלפון?",
  );

  assert.equal(result?.id, "demo-phone-link");
  assert.equal(result?.requiresOperatorApproval, true);
});

test("matches paraphrased English instructions", async () => {
  const result = await getBestVisualMatch("Please lift one of your hands.");

  assert.equal(result?.id, "demo-raise-hand");
});

test("matches paraphrased Hebrew instructions for sitting", async () => {
  const result = await getBestVisualMatch("בבקשה התיישב על כיסא.");

  assert.equal(result?.id, "demo-sit-on-chair");
});

test("matches across Hebrew and English catalog descriptions", async () => {
  const result = await getBestVisualMatch("Sit down on the chair.");

  assert.equal(result?.id, "demo-sit-on-chair");
});

test("returns null for unrelated text", async () => {
  const weatherResult = await getBestVisualMatch(
    "What is the weather forecast for tomorrow?",
  );
  const unrelatedResult = await getBestVisualMatch(
    "My favorite color is blue.",
  );

  assert.equal(weatherResult, null);
  assert.equal(unrelatedResult, null);
});

test("returns the shared integration shape with the instruction identifiers", async () => {
  const result = await matchVisualInstruction({
    sessionId: "123",
    instructionId: "inst-001",
    text: "Open the link on your phone.",
  });

  assert.deepEqual(Object.keys(result), [
    "sessionId",
    "instructionId",
    "mediaId",
    "mediaUrl",
    "mediaType",
    "similarityScore",
  ]);
  assert.equal(result.sessionId, "123");
  assert.equal(result.instructionId, "inst-001");
  assert.equal(result.mediaId, "demo-phone-link");
  assert.equal(result.mediaUrl, "/media/animations/demo-phone-link.svg");
  assert.equal(result.mediaType, "animation");
  assert.ok(Number.isFinite(result.similarityScore));
});

test("returns null through the shared interface when no catalog item matches", async () => {
  const result = await matchVisualInstruction({
    sessionId: "123",
    instructionId: "inst-002",
    text: "What is the weather tomorrow?",
  });

  assert.equal(result, null);
});

test("validates integration identifiers and text", async () => {
  await assert.rejects(
    matchVisualInstruction({
      sessionId: "",
      instructionId: "inst-003",
      text: "Raise your hand.",
    }),
    TypeError,
  );
  await assert.rejects(
    matchVisualInstruction({
      sessionId: "123",
      instructionId: "inst-003",
      text: " ",
    }),
    TypeError,
  );
});

test("benchmark fixtures cover all 20 catalog items and contain 40 cases", () => {
  validateFixtures();
  assert.equal(benchmarkCatalog.items.length, 20);
  assert.equal(benchmarkCases.length, 40);

  const newItems = benchmarkCatalog.items.slice(5);
  assert.equal(newItems.length, 15);
  assert.ok(
    newItems.every(
      (item) =>
        Object.keys(item).length === 2 &&
        typeof item.id === "string" &&
        typeof item.description.en === "string",
    ),
  );
  const positiveIds = new Set(
    benchmarkCases
      .filter((testCase) => testCase.category === "positive")
      .map((testCase) => testCase.expectedMediaId),
  );
  assert.ok(newItems.every((item) => positiveIds.has(item.id)));
});

test("supports a per-call threshold override and rejects invalid values", async () => {
  const noMatchAtMaximumThreshold = await getBestVisualMatch(
    "Open the link on your phone.",
    { threshold: 1 },
  );

  assert.equal(noMatchAtMaximumThreshold, null);
  await assert.rejects(
    getBestVisualMatch("Open the link on your phone.", { threshold: 1.1 }),
    RangeError,
  );
});

test("rejects negated instructions in supported languages", async () => {
  const results = await Promise.all([
    getBestVisualMatch("אל תרים את היד."),
    getBestVisualMatch("Do not raise your hand."),
    getBestVisualMatch("Ne t'assieds pas sur la chaise."),
    getBestVisualMatch("Не указывайте на дверь."),
    getBestVisualMatch("لا تفتح الرابط."),
  ]);
  const positivePrepositionResult = await getBestVisualMatch(
    "תצביע אל הדלת.",
  );

  assert.deepEqual(results, [null, null, null, null, null]);
  assert.equal(positivePrepositionResult?.id, "demo-point-to-door");
});

test("rejects low-margin candidates instead of guessing", async () => {
  const result = await getBestVisualMatch("Walk to the left.");

  assert.equal(result, null);
});

test("loads the model and catalog embeddings once and records timings", async () => {
  await getBestVisualMatch("Open the link on your phone.", { threshold: 0 });
  const metrics = getPerformanceMetrics();

  assert.ok(metrics.modelLoadMs > 0);
  assert.ok(metrics.catalogEmbeddingMs > 0);
  assert.ok(metrics.lastMatchMs > 0);
  assert.ok(metrics.matchCount >= 10);
  const availableItemCount = mediaCatalog.items.filter(
    (item) => item.isDemo === true && isSelectableMedia(item)
  ).length;
  assert.equal(metrics.catalogItemCount, availableItemCount);
  assert.ok(metrics.catalogFeatureVectorCount >= availableItemCount);
});
