const assert = require("node:assert/strict");
const { after, before, test } = require("node:test");
const {
  getPerformanceMetrics,
  getVisualMatchDecision,
  initializeVisualMatchingService,
  isCatalogMediaAvailable,
  matchVisualInstruction,
} = require("../services/visualMatchingService");
const catalog = require("../data/mediaCatalog.json");

// The catalog matching tests load the local embedding model, so they are opt-in
// like visualMatching.test.js. Set RUN_VISUAL_MATCH_TESTS=1 to run them.
const RUN_TESTS = process.env.RUN_VISUAL_MATCH_TESTS === "1";

const EXPECTED_MATCHES = [
  { id: "cpr", he: "תעשה עיסויי חזה", en: "Start chest compressions" },
  { id: "check-breathing", he: "תבדוק אם הוא נושם", en: "Check if he is breathing" },
  { id: "check-response", he: "תראה אם הוא מגיב, תנער את הכתפיים", en: "Check responsiveness and tap his shoulders" },
  { id: "recovery-position", he: "תהפוך אותו לתנוחת התאוששות", en: "Put him in the recovery position" },
  { id: "aed", he: "תביא דפיברילטור", en: "Bring the defibrillator" },
  { id: "bleeding", he: "תלחץ על הפצע עם גזה", en: "Apply pressure to the wound with gauze" },
  { id: "choking", he: "תעשה דחיקות בטן", en: "Do abdominal thrusts" },
  { id: "burn-cooling", he: "תקרר את הכוויה במים", en: "Cool the burn under running water" },
  { id: "open-door", he: "תפתח את הדלת לצוות", en: "Open the door for the team" },
  { id: "first-aid-kit", he: "תביא ערכת עזרה ראשונה", en: "Bring the first aid kit" },
  { id: "move-to-safety", he: "תתרחק מהאזור המסוכן", en: "Move to a safe place, get away" },
  { id: "share-location", he: "תשתף את המיקום שלך", en: "Share your location" },
  { id: "wait-for-instruction", he: "תמתין להנחיה", en: "Wait for the next instruction" },
].filter(({ id }) => {
  const item = catalog.items.find((entry) => entry.id === id);
  return item && isCatalogMediaAvailable(item);
});

// Instructions that must keep their pre-existing behaviour after the catalog grew.
const REGRESSION_GUARDS = [
  { text: "Open the link on your phone.", expectedId: "demo-phone-link" },
  { text: "Please lift one of your hands.", expectedId: "demo-raise-hand" },
  { text: "בבקשה התיישב על כיסא.", expectedId: "demo-sit-on-chair" },
  { text: "Sit down on the chair.", expectedId: "demo-sit-on-chair" },
  { text: "תצביע אל הדלת.", expectedId: "demo-point-to-door" },
  { text: "Walk to the left.", expectedId: null },
  { text: "Maybe move a little to the right if that seems best.", expectedId: null },
  { text: "What is the weather forecast for tomorrow?", expectedId: null },
  { text: "My favorite color is blue.", expectedId: null },
].filter(({ expectedId }) => {
  if (expectedId === null) return true;
  const item = catalog.items.find((entry) => entry.id === expectedId);
  return item && isCatalogMediaAvailable(item);
});

function describeCandidates(candidates) {
  return candidates
    .slice(0, 3)
    .map((candidate) => `${candidate.id}=${candidate.similarity.toFixed(4)}`)
    .join(", ");
}

async function assertDecision(text, expectedId) {
  const decision = await getVisualMatchDecision(text);
  const actualId = decision.match ? decision.match.id : null;
  const context = `"${text}" -> ${actualId ?? `null (${decision.rejectionReason})`} | top: ${describeCandidates(decision.candidates)}`;

  assert.equal(actualId, expectedId, context);
  return decision;
}

before(async () => {
  if (RUN_TESTS) {
    await initializeVisualMatchingService();
  }
});

after(() => {
  if (RUN_TESTS) {
    console.log("Visual catalog matching timings:", getPerformanceMetrics());
  }
});

test("available catalog animations match their Hebrew instruction", { skip: !RUN_TESTS }, async () => {
  for (const entry of EXPECTED_MATCHES) {
    await assertDecision(entry.he, entry.id);
  }
});

test("available catalog animations match their English instruction", { skip: !RUN_TESTS }, async () => {
  for (const entry of EXPECTED_MATCHES) {
    await assertDecision(entry.en, entry.id);
  }
});

test("available demo behaviour and unrelated instructions are checked", { skip: !RUN_TESTS }, async () => {
  for (const entry of REGRESSION_GUARDS) {
    await assertDecision(entry.text, entry.expectedId);
  }
});

test("integrated animations stay approval-gated through the shared interface", { skip: !RUN_TESTS }, async () => {
  for (const entry of EXPECTED_MATCHES) {
    const result = await matchVisualInstruction({
      sessionId: "catalog-test",
      instructionId: `instruction-${entry.id}`,
      text: entry.he,
    });

    assert.ok(result, `${entry.id}: expected a match for "${entry.he}"`);
    assert.equal(result.mediaId, entry.id);
    assert.equal(result.mediaType, "animation");
    assert.equal(result.mediaUrl, `/media/animations/${entry.id}.svg`);
    assert.equal(result.requiresDispatcherApproval, true);
    assert.equal(
      result.medicalReviewStatus,
      catalog.items.find((item) => item.id === entry.id).medicalReviewStatus,
    );
    assert.ok(Number.isFinite(result.similarityScore));
  }
});

test("doNotMatch rules exclude prototype candidates before ranking", { skip: !RUN_TESTS }, async () => {
  const decision = await getVisualMatchDecision(
    "Apply abdominal thrusts to help someone who is choking.",
  );

  assert.equal(
    decision.candidates.some(({ id }) => id === "choking"),
    false,
  );
  assert.notEqual(decision.match?.id, "choking");
});

test("unrelated and negated instructions never return media", { skip: !RUN_TESTS }, async () => {
  const negated = await getVisualMatchDecision("אל תתחיל עיסויי חזה");
  const unrelated = await getVisualMatchDecision("Please order two pizzas for dinner.");

  assert.equal(negated.match, null);
  assert.equal(negated.rejectionReason, "negated-instruction");
  assert.equal(unrelated.match, null);
});
