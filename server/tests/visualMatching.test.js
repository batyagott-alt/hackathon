const assert = require("node:assert/strict");
const fs = require("node:fs");
const { after, before, test } = require("node:test");
const mediaCatalog = require("../data/mediaCatalog.json");
const benchmarkCatalog = require("./fixtures/semanticBenchmarkCatalog.json");
const benchmarkCases = require("./fixtures/semanticBenchmarkCases.json");
const { validateFixtures } = require("./semanticBenchmarkFixtures");
const {
  getBestVisualMatch,
  getCatalogFeatures,
  getPerformanceMetrics,
  initializeVisualMatchingService,
  createVisualMatchPayload,
  isCatalogMediaAvailable,
  matchVisualInstruction,
} = require("../services/visualMatchingService");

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

test("new catalog embeddings include Hebrew and English titles, descriptions, and tags", () => {
  const cpr = mediaCatalog.items.find((item) => item.id === "cpr");
  const features = getCatalogFeatures(cpr);

  assert.match(features.description, /Two gloved hands/u);
  assert.match(features.description, /Chest compressions/u);
  assert.match(features.description, /עיסויי חזה/u);
  assert.match(features.action, /Press straight down/u);
  assert.match(features.entities, /training mannequin/u);
  assert.match(features.direction, /move downward/u);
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
    "requiresDispatcherApproval",
    "medicalReviewStatus",
    "similarityScore",
    "isDemo",
    "approved",
  ]);
  assert.equal(result.sessionId, "123");
  assert.equal(result.instructionId, "inst-001");
  assert.equal(result.mediaId, "demo-phone-link");
  assert.equal(result.mediaUrl, "/media/animations/demo-phone-link.svg");
  assert.equal(result.mediaType, "animation");
  assert.equal(result.requiresDispatcherApproval, false);
  assert.equal(result.medicalReviewStatus, "not_medical_instruction");
  assert.equal(result.isDemo, true);
  assert.equal(result.approved, false);
  assert.ok(Number.isFinite(result.similarityScore));
});

test("the AED locator keeps link metadata and dispatcher approval through matching", async () => {
  const result = await matchVisualInstruction({
    sessionId: "123",
    instructionId: "inst-aed",
    text: "Search the Defi registry for listed AED locations in Israel.",
  });

  assert.equal(result?.mediaId, "aed-locator");
  assert.equal(result?.mediaType, "link");
  assert.equal(result?.mediaUrl, "https://defi.co.il/");
  assert.equal(result?.requiresDispatcherApproval, true);
  assert.equal(result?.linkDetails.providerName, "Defi");
});

test("medical safety and display metadata are preserved in match payloads", () => {
  const cpr = mediaCatalog.items.find((item) => item.id === "cpr");
  const result = createVisualMatchPayload(
    { ...cpr, displayNoteHe: "המחשה בלבד", similarity: 0.9 },
    "123",
    "inst-cpr",
  );

  assert.equal(result.mediaId, "cpr");
  assert.equal(result.requiresDispatcherApproval, true);
  assert.equal(result.requiresMedicalReview, true);
  assert.equal(result.medicalReviewStatus, "unreviewed_prototype");
  assert.equal(result.demoOnly, true);
  assert.equal(result.automaticClinicalSelectionAllowed, false);
  assert.equal(result.clinicalDeploymentAllowed, false);
  assert.equal(result.approved, false);
  assert.equal(result.adultOnly, true);
  assert.equal(result.reviewRequiredBeforeClinicalUse, true);
  assert.ok(result.doNotUseFor.includes("live emergencies"));
  assert.equal(result.recommendedPlayMode, "loop");
  assert.equal(typeof result.note, "string");
  assert.equal(result.displayNoteHe, "המחשה בלבד");
});

test("doNotMatch restrictions are preserved in visual payloads", () => {
  const choking = mediaCatalog.items.find((item) => item.id === "choking");
  const result = createVisualMatchPayload(
    { ...choking, similarity: 0.9 },
    "123",
    "inst-choking",
  );

  assert.equal(result.mediaId, "choking");
  assert.deepEqual(result.doNotMatch, ["choking", "חנק", "coughing", "שיעול"]);
  assert.equal(result.requiresDispatcherApproval, true);
  assert.equal(result.demoOnly, true);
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

test("importing the semantic experiment does not load dotenv", () => {
  const dotenvPath = require.resolve("dotenv");
  assert.equal(require.cache[dotenvPath], undefined);

  require("./runSemanticMatchingExperiment");

  assert.equal(require.cache[dotenvPath], undefined);
});

test("a newer catalog generation wins over an in-flight initialization", async () => {
  const previousPrototypeMode = process.env.VISUAL_PROTOTYPE_DEMO_MODE;
  try {
    process.env.VISUAL_PROTOTYPE_DEMO_MODE = "false";
    await initializeVisualMatchingService();
    assert.equal(
      getPerformanceMetrics().catalogExcludedDemoOnlyItemCount,
      30,
    );

    process.env.VISUAL_PROTOTYPE_DEMO_MODE = "true";
    const earlierInitialization = initializeVisualMatchingService();

    const deadline = Date.now() + 10000;
    while (
      getPerformanceMetrics().catalogExcludedDemoOnlyItemCount !== 0 &&
      Date.now() < deadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(
      getPerformanceMetrics().catalogExcludedDemoOnlyItemCount,
      0,
      "prototype catalog initialization should start before the newer generation",
    );
    let earlierInitializationSettled = false;
    earlierInitialization.then(() => {
      earlierInitializationSettled = true;
    });

    process.env.VISUAL_PROTOTYPE_DEMO_MODE = "false";
    const currentInitialization = initializeVisualMatchingService();
    await currentInitialization;
    process.env.VISUAL_PROTOTYPE_DEMO_MODE = "true";
    const restartedInitialization = initializeVisualMatchingService();

    assert.equal(earlierInitializationSettled, false);
    assert.notEqual(
      restartedInitialization,
      earlierInitialization,
      "a stale generation must not be reused after returning to the initialized snapshot",
    );
    await Promise.all([
      earlierInitialization,
      currentInitialization,
      restartedInitialization,
    ]);
    assert.equal(
      getPerformanceMetrics().catalogExcludedDemoOnlyItemCount,
      0,
    );
  } finally {
    if (previousPrototypeMode === undefined) {
      delete process.env.VISUAL_PROTOTYPE_DEMO_MODE;
    } else {
      process.env.VISUAL_PROTOTYPE_DEMO_MODE = previousPrototypeMode;
    }
    await initializeVisualMatchingService();
  }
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
  const originalStatSync = fs.statSync;
  let syncStatCalls = 0;
  fs.statSync = function (...args) {
    syncStatCalls += 1;
    return originalStatSync.apply(this, args);
  };
  try {
    await getBestVisualMatch("Open the link on your phone.", { threshold: 0 });
    await getBestVisualMatch("Please lift one of your hands.");
  } finally {
    fs.statSync = originalStatSync;
  }
  assert.equal(syncStatCalls, 0, "matching must not synchronously stat catalog media files");
  const metrics = getPerformanceMetrics();

  assert.ok(metrics.modelLoadMs > 0);
  assert.ok(metrics.catalogEmbeddingMs > 0);
  assert.ok(metrics.lastMatchMs > 0);
  assert.ok(metrics.matchCount >= 10);
  const availableItems = mediaCatalog.items.filter(isCatalogMediaAvailable);
  const prototypeDemoEnabled = process.env.VISUAL_PROTOTYPE_DEMO_MODE === "true";
  const matchableItems = availableItems.filter(
    (item) => item.demoOnly !== true || prototypeDemoEnabled,
  );
  assert.equal(metrics.catalogItemCount, matchableItems.length);
  assert.equal(
    metrics.catalogUnavailableItemCount,
    mediaCatalog.items.length - availableItems.length,
  );
  assert.equal(
    metrics.catalogExcludedDemoOnlyItemCount,
    availableItems.length - matchableItems.length,
  );
  assert.ok(metrics.catalogFeatureVectorCount >= matchableItems.length);
});
