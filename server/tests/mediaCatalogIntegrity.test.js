const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const {
  getCatalogFeatures,
  getCatalogItemProblem,
  isExcludedByDoNotMatch,
  isCatalogMediaAvailable,
  isValidCatalogItem,
} = require("../services/visualMatchingService");

const catalog = require("../data/mediaCatalog.json");
const deferredCatalog = require("../data/deferredMediaCatalog.json");
const sourceCatalog = require("../data/animationCatalog.source.json");
const legacySemanticMetadata = require("./fixtures/legacyAnimationSemanticMetadata.json");

const SERVER_ROOT = path.resolve(__dirname, "..");
const CLIENT_PUBLIC_ROOT = path.resolve(SERVER_ROOT, "../client/public");
const ANIMATIONS_ROOT = path.join(CLIENT_PUBLIC_ROOT, "media", "animations");
const ALLOWED_MEDIA_TYPES = ["animation", "video", "link"];
const ALLOWED_REVIEW_STATUSES = [
  "unreviewed_prototype",
  "reference_checked_not_clinically_approved",
  "not_medical_instruction",
];
const REQUIRED_NEW_SAFETY_FIELDS = [
  "requiresDispatcherApproval",
  "requiresMedicalReview",
  "medicalReviewStatus",
  "demoOnly",
  "automaticClinicalSelectionAllowed",
  "clinicalDeploymentAllowed",
  "adultOnly",
];
const ALLOWED_PLAY_MODES = ["once", "loop", "static"];
// Mirrors the media URL rule enforced by client/src/components/VisualGuide.jsx.
const LOCAL_MEDIA_URL = /^\/media\/(?:animations|videos)\/(?!.*\.\.)[A-Za-z0-9._/-]+$/u;

function isValidHttpsUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password;
  } catch {
    return false;
  }
}

function getItem(id) {
  return catalog.items.find((item) => item.id === id);
}

function resolveMediaFile(mediaPath) {
  return path.join(CLIENT_PUBLIC_ROOT, mediaPath.replace(/^\//u, ""));
}

test("catalog keeps its versioned items array and unique identifiers", () => {
  assert.equal(catalog.version, 1);
  assert.ok(Array.isArray(catalog.items));

  const ids = catalog.items.map((item) => item.id);
  assert.equal(ids.length, 28);
  assert.equal(new Set(ids).size, ids.length, "catalog item IDs must be unique");
  assert.ok(ids.every((id) => typeof id === "string" && id.trim() !== ""));
});

test("every catalog item carries the fields the matcher and the client require", () => {
  for (const item of catalog.items) {
    assert.equal(isValidCatalogItem(item), true, `${item.id}: matcher schema`);
    if (item.mimeType === "image/svg+xml") {
      const legacyMetadata = legacySemanticMetadata.find(({ id }) => id === item.id);
      if (legacyMetadata) {
        assert.equal(item.description.en, legacyMetadata.description.en, `${item.id}: legacy English description`);
        assert.deepEqual(item.semanticFeatures, legacyMetadata.semanticFeatures, `${item.id}: legacy features`);
        assert.equal(typeof item.catalogDescription, "string", `${item.id}: incoming description`);
        assert.ok(item.catalogDescription.trim() !== "", `${item.id}: incoming description must not be empty`);
        assert.ok(Array.isArray(item.catalogTags) && item.catalogTags.length > 0);
      } else {
        assert.equal(typeof item.description, "string", `${item.id}: English description`);
        assert.ok(item.description.trim() !== "", `${item.id}: description must not be empty`);
        assert.ok(Array.isArray(item.tags) && item.tags.length > 0, `${item.id}: English tags`);
        assert.ok(
          item.tags.every((tag) => typeof tag === "string" && tag.trim() !== ""),
          `${item.id}: tags must contain non-empty strings`,
        );
      }
      assert.equal(item.mimeType, "image/svg+xml", `${item.id}: original MIME type`);
      assert.equal(item.mediaPath, item.suggestedClientPath, `${item.id}: client path`);
      assert.ok(ALLOWED_PLAY_MODES.includes(item.recommendedPlayMode), `${item.id}: play mode`);
      for (const fieldName of REQUIRED_NEW_SAFETY_FIELDS) {
        assert.ok(Object.hasOwn(item, fieldName), `${item.id}: missing ${fieldName}`);
      }
      assert.equal(typeof item.requiresMedicalReview, "boolean", `${item.id}: requiresMedicalReview`);
      assert.equal(typeof item.demoOnly, "boolean", `${item.id}: demoOnly`);
      assert.equal(
        typeof item.automaticClinicalSelectionAllowed,
        "boolean",
        `${item.id}: automaticClinicalSelectionAllowed`,
      );
      assert.equal(typeof item.clinicalDeploymentAllowed, "boolean", `${item.id}: clinicalDeploymentAllowed`);
      assert.equal(typeof item.adultOnly, "boolean", `${item.id}: adultOnly`);
      if (item.doNotMatch !== undefined) {
        assert.ok(Array.isArray(item.doNotMatch), `${item.id}: doNotMatch must remain an array`);
      }
    } else {
      assert.equal(typeof item.description?.en, "string", `${item.id}: description.en`);
      assert.ok(item.description.en.trim() !== "", `${item.id}: description.en must not be empty`);

      for (const featureName of ["action", "entities"]) {
        const feature = item.semanticFeatures?.[featureName];
        assert.equal(typeof feature, "string", `${item.id}: semanticFeatures.${featureName}`);
        assert.ok(feature.trim() !== "", `${item.id}: semanticFeatures.${featureName} must not be empty`);
      }

      assert.ok(Array.isArray(item.tags?.en) && item.tags.en.length > 0, `${item.id}: tags.en`);
      assert.ok(
        item.tags.en.every((tag) => typeof tag === "string" && tag.trim() !== ""),
        `${item.id}: tags.en must contain non-empty strings`,
      );
    }

    assert.ok(ALLOWED_MEDIA_TYPES.includes(item.mediaType), `${item.id}: mediaType`);
    assert.equal(typeof item.mediaPath, "string", `${item.id}: mediaPath`);
    if (item.mediaType === "link") {
      assert.ok(isValidHttpsUrl(item.mediaPath), `${item.id}: link mediaPath must be HTTPS`);
    } else {
      assert.match(item.mediaPath, LOCAL_MEDIA_URL, `${item.id}: mediaPath must be a local media URL`);
    }
    assert.equal(typeof item.isDemo, "boolean", `${item.id}: isDemo`);
    assert.equal(typeof item.approved, "boolean", `${item.id}: approved`);
    assert.equal(
      typeof item.requiresDispatcherApproval,
      "boolean",
      `${item.id}: requiresDispatcherApproval`,
    );
    assert.ok(
      ALLOWED_REVIEW_STATUSES.includes(item.medicalReviewStatus),
      `${item.id}: medicalReviewStatus`,
    );
  }
});

test("catalog tags are English and contain no encoding artifacts", () => {
  const invalidTag = /[^\x00-\x7F]|\?{2,}|\uFFFD/u;
  for (const item of catalog.items) {
    const tagValues = Array.isArray(item.tags)
      ? item.tags
      : Object.values(item.tags || {}).flat();
    for (const tag of [...tagValues, ...(item.catalogTags || [])]) {
      assert.equal(typeof tag, "string", `${item.id}: tag must be text`);
      assert.doesNotMatch(tag, invalidTag, `${item.id}: tag must be English and uncorrupted`);
    }
  }
});

test("catalog descriptions and tags contain no Hebrew or encoding artifacts", () => {
  const invalidDescription = /[\u0590-\u05FF\uFFFD]|\?{2,}/u;
  for (const item of catalog.items) {
    assert.equal(item.descriptionHe, undefined, `${item.id}: descriptionHe removed`);
    assert.equal(item.catalogDescriptionHe, undefined, `${item.id}: catalogDescriptionHe removed`);
    const descriptions = [
      ...(typeof item.description === "string" ? [item.description] : Object.values(item.description || {})),
      item.catalogDescription,
    ].filter((value) => typeof value === "string");
    for (const description of descriptions) {
      assert.doesNotMatch(description, invalidDescription, `${item.id}: English description only`);
    }
  }
});

test("no catalog item is marked as approved", () => {
  const approvedIds = catalog.items
    .filter((item) => item.approved !== false)
    .map((item) => item.id);

  assert.deepEqual(approvedIds, [], "prototype media must never be marked approved");
});

test("the AED locator remains a secured, approval-gated Israel-only link", () => {
  const item = getItem("aed-locator");

  assert.ok(item);
  assert.equal(item.mediaType, "link");
  assert.equal(item.mediaPath, "https://defi.co.il/");
  assert.equal(item.isDemo, false);
  assert.equal(item.approved, false);
  assert.equal(item.requiresDispatcherApproval, true);
  assert.equal(item.medicalReviewStatus, "not_medical_instruction");
  assert.equal(item.linkDetails.coverageLabel, "Israel only");
  assert.match(item.description.en, /listed AED locations/i);
  assert.match(item.description.en, /availability is not verified/i);
  assert.match(item.linkDetails.description, /availability is not verified/i);
  assert.doesNotMatch(
    `${item.description.en} ${item.semanticFeatures.action} ${item.linkDetails.description}`,
    /\b(nearest|closest|guaranteed|currently available)\b/i
  );
});

test("every catalog media path resolves to an existing file", () => {
  const missingPaths = [];
  for (const item of catalog.items) {
    if (item.mediaType === "link") {
      assert.ok(isValidHttpsUrl(item.mediaPath), `${item.id}: external locator must use HTTPS`);
      continue;
    }
    const filePath = resolveMediaFile(item.mediaPath);
    if (!fs.existsSync(filePath)) {
      missingPaths.push(`${item.id}: ${item.mediaPath}`);
      continue;
    }
    assert.ok(fs.statSync(filePath).size > 0, `${item.id}: ${item.mediaPath} is empty`);
  }
  assert.deepEqual(missingPaths, [], "catalog media files must exist");
});

test("every referenced SVG is a self-contained, renderable document", () => {
  for (const item of catalog.items) {
    if (item.mediaType === "link") continue;
    const filePath = resolveMediaFile(item.mediaPath);
    if (!fs.existsSync(filePath)) continue;
    const contents = fs.readFileSync(filePath, "utf8");

    assert.match(contents, /^\s*(?:<\?xml[^>]*>\s*)?<svg\b/iu, `${item.id}: file must start with an svg root`);
    assert.match(contents, /viewBox\s*=/u, `${item.id}: svg must declare a viewBox`);
    assert.match(contents.trimEnd(), /<\/svg>$/u, `${item.id}: svg must be closed`);
    assert.doesNotMatch(contents, /<script\b/iu, `${item.id}: svg must not contain script`);
    assert.doesNotMatch(
      contents,
      /\bhref\s*=\s*["']https?:|url\(\s*["']?https?:|@font-face/iu,
      `${item.id}: svg must not depend on remote resources or embedded fonts`,
    );
  }
});

test("available SVG timing matches the catalog-recommended play mode", () => {
  for (const item of catalog.items) {
    if (!ALLOWED_PLAY_MODES.includes(item.recommendedPlayMode)) continue;
    const filePath = resolveMediaFile(item.mediaPath);
    if (!fs.existsSync(filePath)) continue;

    const contents = fs.readFileSync(filePath, "utf8");
    const animationTags = [...contents.matchAll(/<(animate(?:Transform|Motion)?)\b([^>]*)>/giu)];
    for (const [, tagName, attributes] of animationTags) {
      if (item.recommendedPlayMode === "static") {
        assert.match(
          attributes,
          /\bbegin\s*=\s*["']indefinite["']/u,
          `${item.id}: ${tagName} must not start in static mode`,
        );
      } else if (item.recommendedPlayMode === "once") {
        assert.doesNotMatch(
          attributes,
          /\brepeatCount\s*=\s*["']indefinite["']/u,
          `${item.id}: ${tagName} must not loop in once mode`,
        );
      } else {
        assert.match(
          attributes,
          /\brepeatCount\s*=\s*["']indefinite["']/u,
          `${item.id}: ${tagName} must loop in loop mode`,
        );
      }
    }
  }
});

test("every animation file in the client media folder has a catalog entry", () => {
  const animationFiles = fs
    .readdirSync(ANIMATIONS_ROOT)
    .filter((fileName) => fileName.toLowerCase().endsWith(".svg"))
    .sort();
  const catalogFiles = catalog.items
    .filter((item) => item.mediaType === "animation")
    .map((item) => path.basename(item.mediaPath))
    .sort();

  assert.deepEqual(
    catalogFiles.filter((fileName) => animationFiles.includes(fileName)),
    animationFiles,
    "every deployed SVG animation must appear in the catalog",
  );
});

test("demo animations are only retained when their local assets exist", () => {
  const demoItems = catalog.items.filter((item) => item.isDemo === true);

  for (const item of demoItems) {
    assert.equal(item.approved, false, `${item.id}: demo media stays unapproved`);
    assert.equal(item.requiresDispatcherApproval, false, `${item.id}: non-medical demo stays automatic`);
    assert.equal(item.medicalReviewStatus, "not_medical_instruction", `${item.id}: non-medical demo review status`);
    assert.equal(item.mediaType, "animation", `${item.id}: demo media stays an animation`);
    assert.equal(item.mediaPath, `/media/animations/${item.id}.svg`, `${item.id}: demo media path`);
    assert.ok(fs.existsSync(resolveMediaFile(item.mediaPath)), `${item.id}: demo asset must exist`);
  }
});

test("source animations are integrated only while their assets exist", () => {
  assert.equal(sourceCatalog.length, 13);
  for (const sourceItem of sourceCatalog) {
    const item = getItem(sourceItem.id);
    const sourceFileExists = fs.existsSync(resolveMediaFile(sourceItem.suggestedClientPath));
    if (!sourceFileExists) {
      assert.equal(item, undefined, `${sourceItem.id}: missing source asset must not remain cataloged`);
      continue;
    }
    assert.ok(item, `missing catalog item: ${sourceItem.id}`);

    assert.equal(item.mediaType, "animation", `${item.id}: MIME type must map to the catalog media type`);
    assert.equal(
      item.mediaPath,
      sourceItem.suggestedClientPath,
      `${item.id}: mediaPath must match the source client path`,
    );
    assert.equal(
      item.mediaPath,
      `/media/${sourceItem.file}`,
      `${item.id}: mediaPath must match the copied file`,
    );
    assert.equal(path.basename(item.mediaPath), `${sourceItem.id}.svg`, `${item.id}: file name`);
    assert.equal(item.isDemo, false, `${item.id}: medical prototypes are not demo media`);
    assert.equal(item.approved, false, `${item.id}: must stay unapproved`);
    assert.equal(
      item.requiresDispatcherApproval,
      sourceItem.requiresDispatcherApproval,
      `${item.id}: dispatcher approval requirement must be preserved`,
    );
    assert.equal(
      item.medicalReviewStatus,
      sourceItem.medicalReviewStatus,
      `${item.id}: medical review status must be preserved`,
    );
    assert.equal(typeof item.animationStyle, "string", `${item.id}: animation style`);
    assert.ok(item.animationStyle.trim() !== "", `${item.id}: animation style must not be empty`);
    assert.equal(item.mimeType, "image/svg+xml", `${item.id}: original MIME type`);
    assert.equal(item.title, sourceItem.title, `${item.id}: English title`);
    assert.equal(item.titleHe, undefined, `${item.id}: no Hebrew title`);
    assert.ok(Array.isArray(item.catalogTags) && item.catalogTags.length > 0, `${item.id}: incoming tags`);
    assert.equal(typeof item.catalogDescription, "string", `${item.id}: incoming description`);
    assert.ok(item.catalogDescription.trim() !== "", `${item.id}: incoming description must not be empty`);
    assert.ok(ALLOWED_REVIEW_STATUSES.includes(item.medicalReviewStatus), `${item.id}: review status`);
  }
});

test("legacy English descriptions and action features remain intact", () => {
  assert.equal(legacySemanticMetadata.length, 13);
  for (const expected of legacySemanticMetadata) {
    const item = getItem(expected.id);
    if (!fs.existsSync(resolveMediaFile(`/media/animations/${expected.id}.svg`))) {
      assert.equal(item, undefined, `${expected.id}: missing asset must not remain cataloged`);
      continue;
    }
    assert.ok(item, `missing legacy animation: ${expected.id}`);
    assert.equal(item.description.en, expected.description.en, `${item.id}: English description`);
    assert.deepEqual(item.semanticFeatures, expected.semanticFeatures, `${item.id}: action, entities, and direction`);
  }
});

test("items that require dispatcher approval are never demo or approved", () => {
  for (const item of catalog.items.filter((entry) => entry.requiresDispatcherApproval === true)) {
    assert.equal(item.isDemo, false, `${item.id}: approval-gated media is not demo media`);
    assert.equal(item.approved, false, `${item.id}: approval-gated media stays unapproved`);
  }
});

test("missing-media entries retain their metadata only in the deferred catalog", () => {
  const expectedDeferredIds = [
    "choking-back-blows",
    "encourage-cough",
    "aed-pads",
    "aed-clear",
    "monitor-after-fainting",
    "protect-head",
    "move-to-shade",
    "support-arm",
    "cover-with-blanket",
    "rinse-minor-wound",
    "reassure-person",
    "speakerphone",
    "call-bystander",
    "turn-on-lights",
    "clear-path",
  ];
  const activeIds = new Set(catalog.items.map((item) => item.id));
  const deferredIds = deferredCatalog.items.map((item) => item.id);

  assert.equal(deferredCatalog.version, catalog.version);
  assert.deepEqual(deferredIds, expectedDeferredIds);
  assert.equal(deferredIds.length, new Set(deferredIds).size);
  assert.equal(deferredIds.some((id) => activeIds.has(id)), false);
  assert.equal(catalog.items.length + deferredCatalog.items.length, 43);

  for (const item of deferredCatalog.items) {
    assert.equal(activeIds.has(item.id), false, `${item.id}: must not be matchable`);
    assert.equal(item.mediaType, "animation", `${item.id}: animation type`);
    assert.equal(item.mimeType, "image/svg+xml", `${item.id}: original MIME type`);
    assert.equal(fs.existsSync(resolveMediaFile(item.mediaPath)), false, `${item.id}: remains unavailable`);
    assert.equal(item.requiresDispatcherApproval, true, `${item.id}: approval remains required`);
    assert.equal(item.approved, false, `${item.id}: remains unapproved`);
    assert.equal(item.demoOnly, true, `${item.id}: demo-only restriction remains`);
    assert.equal(item.automaticClinicalSelectionAllowed, false, `${item.id}: no automatic clinical selection`);
    assert.equal(item.clinicalDeploymentAllowed, false, `${item.id}: no clinical deployment`);
    assert.ok(ALLOWED_REVIEW_STATUSES.includes(item.medicalReviewStatus), `${item.id}: review status`);
    assert.equal(typeof item.requiresMedicalReview, "boolean", `${item.id}: review requirement`);
    assert.equal(typeof item.adultOnly, "boolean", `${item.id}: adult-only restriction`);
    assert.equal(typeof item.title, "string", `${item.id}: title`);
    assert.equal(typeof item.titleHe, "string", `${item.id}: Hebrew title`);
    assert.equal(typeof item.description, "string", `${item.id}: description`);
    assert.equal(typeof item.descriptionHe, "string", `${item.id}: Hebrew description`);
    assert.ok(Array.isArray(item.tags), `${item.id}: tags`);
    assert.equal(typeof item.file, "string", `${item.id}: source file`);
    assert.equal(typeof item.suggestedClientPath, "string", `${item.id}: suggested path`);
    assert.equal(typeof item.mediaPath, "string", `${item.id}: active media path metadata`);
    assert.equal(typeof item.mimeType, "string", `${item.id}: MIME type`);
    assert.equal(typeof item.animationStyle, "string", `${item.id}: animation style`);
  }
});

test("medical prototypes retain their review and deployment safeguards", () => {
  for (const item of catalog.items.filter(
    (entry) => entry.medicalReviewStatus !== "not_medical_instruction",
  )) {
    assert.equal(item.requiresDispatcherApproval, true, `${item.id}: dispatcher approval`);
    assert.equal(item.requiresMedicalReview, true, `${item.id}: medical review`);
    assert.equal(item.demoOnly, true, `${item.id}: prototype-only restriction`);
    assert.equal(item.approved, false, `${item.id}: remains unapproved`);
    assert.equal(item.automaticClinicalSelectionAllowed, false, `${item.id}: automatic clinical selection`);
    assert.equal(item.clinicalDeploymentAllowed, false, `${item.id}: clinical deployment`);
    assert.equal(item.reviewRequiredBeforeClinicalUse, true, `${item.id}: professional review required`);
  }
});

test("catalog contains each existing animation and preserves the AED locator link", () => {
  const animationFiles = fs.readdirSync(ANIMATIONS_ROOT)
    .filter((fileName) => fileName.toLowerCase().endsWith(".svg"))
    .sort();
  const catalogAnimations = catalog.items.filter((item) => item.mediaType === "animation");
  assert.equal(catalogAnimations.length, 27);
  assert.equal(catalogAnimations.length, animationFiles.length);
  for (const item of catalog.items) {
    assert.equal(item.requiresDispatcherApproval, true, item.id);
    if (item.mediaType === "animation") assert.equal(item.demoOnly, true, item.id);
  }
  assert.deepEqual(
    catalogAnimations.map((item) => path.basename(item.mediaPath)).sort(),
    animationFiles,
  );
  const locator = getItem("aed-locator");
  assert.ok(locator);
  assert.equal(locator.mediaType, "link");
  assert.equal(locator.mediaPath, "https://defi.co.il/");
  assert.equal(locator.requiresDispatcherApproval, true);
});

test("AED locator and physical AED media have distinct selection semantics", () => {
  const locator = getItem("aed-locator");
  const device = getItem("aed");
  const locationFeatures = getCatalogFeatures(locator);
  const deviceFeatures = getCatalogFeatures(device);

  assert.match(locationFeatures.action, /registry to search for AED locations listed in Israel/u);
  assert.match(locationFeatures.entities, /web service, not an AED device/u);
  assert.match(deviceFeatures.action, /Recognize a yellow AED defibrillator/u);
  assert.equal(isExcludedByDoNotMatch(locator, "Bring an AED to the person."), true);
  assert.equal(isExcludedByDoNotMatch(locator, "Search listed AED locations in Israel."), false);
});

test("refined semantic descriptions and tags are consumed by matcher features", () => {
  for (const id of [
    "aed-locator",
    "open-door",
    "move-to-safety",
    "share-location",
    "wait-for-instruction",
    "put-on-gloves",
    "guide-ambulance",
    "prepare-medical-info",
    "make-space",
    "wash-hands",
  ]) {
    const item = getItem(id);
    const features = getCatalogFeatures(item);
    const catalogDescription = item.catalogDescription || item.description.en;
    assert.ok(features.description.includes(catalogDescription), `${id}: catalog description`);
    assert.ok(features.action, `${id}: matcher action`);
    assert.ok(features.entities, `${id}: matcher entities`);
    for (const tag of item.catalogTags || item.tags?.en || []) {
      assert.ok(features.description.includes(tag), `${id}: matcher tag ${tag}`);
    }
  }
});

test("open-door metadata excludes closing, pointing, and already-open intents", () => {
  const door = getItem("open-door");
  assert.equal(isExcludedByDoNotMatch(door, "Please close the door."), true);
  assert.equal(isExcludedByDoNotMatch(door, "Point to the door."), true);
  assert.equal(isExcludedByDoNotMatch(door, "The door is already open."), true);
  assert.equal(isExcludedByDoNotMatch(door, "Open the door for the team."), false);
});

test("matcher input retains English descriptions and English titles", () => {
  const cpr = getItem("cpr");
  const features = getCatalogFeatures(cpr);

  assert.match(features.description, /Two gloved hands/u);
  assert.match(features.description, /Chest compressions/u);
  assert.doesNotMatch(features.description, /[\u0590-\u05FF]/u);
  assert.match(features.action, /Press straight down/u);
  assert.match(features.entities, /training mannequin/u);
  assert.match(features.direction, /move downward/u);
  assert.match(features.description, /Related terms:/u);
});

test("matcher falls back when semanticFeatures are missing or empty", () => {
  const features = getCatalogFeatures({
    description: { en: "A person is waiting." },
    title: "Wait for help",
    tags: { en: ["dispatcher"], he: ["מוקדנית"] },
    semanticFeatures: {
      action: "",
      entities: [],
      direction: null,
    },
  });

  assert.match(features.action, /Wait for help/u);
  assert.match(features.entities, /dispatcher/u);
  assert.match(features.entities, /מוקדנית/u);
  assert.equal(Object.hasOwn(features, "direction"), false);
});

test("malformed catalog records are rejected individually", () => {
  const cpr = getItem("cpr");
  assert.equal(isValidCatalogItem(cpr), true);
  assert.equal(isValidCatalogItem(null), false);
  assert.equal(
    getCatalogItemProblem({ ...cpr, mediaPath: "/media/../../outside.svg" }),
    "invalid-media-path",
  );
  assert.equal(
    isValidCatalogItem({ ...cpr, doNotMatch: "choking" }),
    false,
  );
  assert.equal(
    isValidCatalogItem({ ...cpr, doNotUseFor: "live emergencies" }),
    false,
  );
  assert.equal(isCatalogMediaAvailable({ mediaType: "animation", mediaPath: "../secret.svg" }), false);
  assert.deepEqual(getCatalogFeatures(null), { description: "" });
});

test("doNotMatch terms exclude broad or ambiguous choking instructions", () => {
  const backBlows = deferredCatalog.items.find((item) => item.id === "choking-back-blows");
  const abdominalThrusts = getItem("choking");

  assert.equal(isExcludedByDoNotMatch(backBlows, "Should we use back blows for choking?"), true);
  assert.equal(isExcludedByDoNotMatch(backBlows, "האם לבצע טפיחות במקרה של חנק?"), true);
  assert.equal(isExcludedByDoNotMatch(abdominalThrusts, "A coughing person needs help."), true);
  assert.equal(isExcludedByDoNotMatch(abdominalThrusts, "Use abdominal thrusts."), false);
});

test("matcher media availability follows the local file state", () => {
  for (const item of catalog.items) {
    if (item.mediaType === "link") {
      assert.equal(isCatalogMediaAvailable(item), true, `${item.id}: valid external link`);
      continue;
    }
    assert.equal(
      isCatalogMediaAvailable(item),
      fs.existsSync(resolveMediaFile(item.mediaPath)),
      `${item.id}: matcher availability must match file presence`,
    );
  }
});
