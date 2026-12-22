const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const catalog = require("../data/mediaCatalog.json");
const sourceCatalog = require("../data/animationCatalog.source.json");

const SERVER_ROOT = path.resolve(__dirname, "..");
const CLIENT_PUBLIC_ROOT = path.resolve(SERVER_ROOT, "../client/public");
const DEMO_MEDIA_IDS = [
  "demo-phone-link",
  "demo-raise-hand",
  "demo-point-to-door",
  "demo-sit-on-chair",
  "demo-arrow-right",
];
const ALLOWED_MEDIA_TYPES = ["animation", "video", "link"];
const ALLOWED_REVIEW_STATUSES = [
  "unreviewed_prototype",
  "not_medical_instruction",
];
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
  assert.equal(new Set(ids).size, ids.length, "catalog item IDs must be unique");
  assert.ok(ids.every((id) => typeof id === "string" && id.trim() !== ""));
});

test("every catalog item carries the fields the matcher and the client require", () => {
  for (const item of catalog.items) {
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
  for (const item of catalog.items) {
    if (item.mediaType === "link") {
      assert.ok(isValidHttpsUrl(item.mediaPath), `${item.id}: external locator must use HTTPS`);
      continue;
    }
    const filePath = resolveMediaFile(item.mediaPath);
    assert.ok(fs.existsSync(filePath), `${item.id}: missing file ${item.mediaPath}`);
    assert.ok(fs.statSync(filePath).size > 0, `${item.id}: ${item.mediaPath} is empty`);
  }
});

test("every referenced SVG is a self-contained, renderable document", () => {
  for (const item of catalog.items) {
    if (item.mediaType === "link") continue;
    const filePath = resolveMediaFile(item.mediaPath);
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

test("the five demo animations are preserved unchanged", () => {
  const demoItems = catalog.items.filter((item) => item.isDemo === true);

  assert.deepEqual(
    demoItems.map((item) => item.id),
    DEMO_MEDIA_IDS,
  );
  for (const item of demoItems) {
    assert.equal(item.approved, false, `${item.id}: demo media stays unapproved`);
    assert.equal(item.requiresDispatcherApproval, false, `${item.id}: non-medical demo stays automatic`);
    assert.equal(item.medicalReviewStatus, "not_medical_instruction", `${item.id}: non-medical demo review status`);
    assert.equal(item.mediaType, "animation", `${item.id}: demo media stays an animation`);
    assert.equal(item.mediaPath, `/media/animations/${item.id}.svg`, `${item.id}: demo media path`);
  }
});

test("all 13 source animations are integrated with their medical review metadata", () => {
  assert.equal(sourceCatalog.length, 13);

  for (const sourceItem of sourceCatalog) {
    const item = getItem(sourceItem.id);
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
    assert.equal(item.animationStyle, sourceItem.animationStyle, `${item.id}: animation style`);
    assert.equal(item.titleHe, sourceItem.titleHe, `${item.id}: Hebrew title`);

    assert.ok(Array.isArray(item.tags.he) && item.tags.he.length > 0, `${item.id}: Hebrew tags`);
    assert.ok(
      item.tags.he.every((tag) => typeof tag === "string" && tag.trim() !== ""),
      `${item.id}: Hebrew tags must contain non-empty strings`,
    );
    assert.equal(typeof item.description.he, "string", `${item.id}: Hebrew description`);
    assert.ok(item.description.he.trim() !== "", `${item.id}: Hebrew description must not be empty`);
    assert.ok(ALLOWED_REVIEW_STATUSES.includes(item.medicalReviewStatus), `${item.id}: review status`);
  }
});

test("items that require dispatcher approval are never demo or approved", () => {
  for (const item of catalog.items.filter((entry) => entry.requiresDispatcherApproval === true)) {
    assert.equal(item.isDemo, false, `${item.id}: approval-gated media is not demo media`);
    assert.equal(item.approved, false, `${item.id}: approval-gated media stays unapproved`);
  }
});

test("catalog contains the AED locator, five demo items, and 13 source animations", () => {
  assert.equal(catalog.items.length, DEMO_MEDIA_IDS.length + sourceCatalog.length + 1);

  const catalogIds = new Set(catalog.items.map((item) => item.id));
  for (const sourceItem of sourceCatalog) {
    assert.ok(catalogIds.has(sourceItem.id), `source item not integrated: ${sourceItem.id}`);
  }
});
