const fs = require("node:fs");
const path = require("node:path");
const { performance } = require("node:perf_hooks");

const MODEL_ID = "intfloat/multilingual-e5-small";
const CATALOG_PATH = path.join(__dirname, "../data/mediaCatalog.json");
const CLIENT_PUBLIC_ROOT = path.resolve(__dirname, "../../client/public");
const DEFAULT_THRESHOLD = 0.78;
const DEFAULT_MIN_MARGIN = 0.01;
const CATALOG_BATCH_SIZE = 32;
const CATALOG_SNAPSHOT_TTL_MS = 1000;
const LOCAL_MEDIA_URL = /^\/media\/(?:animations|videos)\/(?!.*\.\.)[A-Za-z0-9._/-]+$/u;
const ALLOWED_REVIEW_STATUSES = new Set([
  "unreviewed_prototype",
  "reference_checked_not_clinically_approved",
  "not_medical_instruction",
]);
const FEATURE_WEIGHTS = {
  description: 0.35,
  action: 0.3,
  entities: 0.25,
  direction: 0.1,
};

let extractorPromise;
let initializationPromise;
let initializingSignature;
let catalogSignature;
let catalogInitialized = false;
let catalogSnapshotCache;
let initializationGeneration = 0;
let catalogVectors = [];
let metrics = {
  modelLoadMs: null,
  catalogEmbeddingMs: null,
  lastMatchMs: null,
  matchCount: 0,
  catalogUnavailableItemCount: 0,
  catalogInvalidItemCount: 0,
  catalogExcludedDemoOnlyItemCount: 0,
};

function getConfiguredNumber(value, environmentName, defaultValue) {
  const configuredValue = value ?? process.env[environmentName];
  const number =
    configuredValue === undefined || configuredValue === ""
      ? defaultValue
      : Number(configuredValue);

  if (!Number.isFinite(number) || number < 0 || number > 1) {
    throw new RangeError(`${environmentName} must be a number from 0 to 1.`);
  }

  return number;
}

function flattenText(value) {
  if (typeof value === "string") {
    return value.trim() ? [value.trim()] : [];
  }

  if (Array.isArray(value)) {
    return value.flatMap(flattenText);
  }

  if (value && typeof value === "object") {
    return Object.values(value).flatMap(flattenText);
  }

  return [];
}

function getUniqueText(values) {
  return [...new Set(flattenText(values))];
}

function getCatalogFeatures(item) {
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    return { description: "" };
  }

  const descriptions = getUniqueText([
    item.description,
    item.descriptionHe,
    item.catalogDescription,
    item.catalogDescriptionHe,
    item.title,
    item.titleHe,
    item.animationLabelHe,
  ]);
  const tags = getUniqueText([item.tags, item.catalogTags]);
  const semanticFeatures =
    item.semanticFeatures && typeof item.semanticFeatures === "object"
      ? item.semanticFeatures
      : {};
  const description = [
    ...descriptions,
    ...(tags.length > 0 ? [`Related terms: ${tags.join(", ")}.`] : []),
  ].join(" ");

  const features = { description };
  for (const featureName of ["action", "entities", "direction"]) {
    const catalogFeature = getUniqueText([
      semanticFeatures[featureName],
      item[featureName],
    ]);
    const fallbackFeature = featureName === "action"
      ? [
          item.title,
          item.titleHe,
          item.description,
          item.descriptionHe,
          item.catalogDescription,
          item.catalogDescriptionHe,
        ]
      : featureName === "entities"
        ? [item.tags, item.catalogTags, item.category]
        : [];
    const featureText = (
      catalogFeature.length > 0 ? catalogFeature : getUniqueText(fallbackFeature)
    ).join(" ");
    if (featureText) {
      features[featureName] = featureText;
    }
  }

  return features;
}

function getLocalMediaFilePath(mediaPath) {
  if (typeof mediaPath !== "string" || !LOCAL_MEDIA_URL.test(mediaPath)) {
    throw new TypeError("Catalog mediaPath must be a local media URL.");
  }

  const filePath = path.resolve(CLIENT_PUBLIC_ROOT, mediaPath.slice(1));
  const relativePath = path.relative(CLIENT_PUBLIC_ROOT, filePath);
  if (relativePath.startsWith("..") || path.isAbsolute(relativePath)) {
    throw new TypeError("Catalog mediaPath must resolve inside the client public directory.");
  }

  return filePath;
}

function isCatalogMediaAvailable(item) {
  if (item?.mediaType === "link") {
    return isValidHttpsUrl(item.mediaPath);
  }
  if (!["animation", "video"].includes(item?.mediaType)) {
    return false;
  }

  let filePath;
  try {
    filePath = getLocalMediaFilePath(item.mediaPath);
  } catch {
    return false;
  }
  try {
    return fs.statSync(filePath).isFile();
  } catch (error) {
    if (error.code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

function isPrototypeDemoEnabled() {
  return process.env.VISUAL_PROTOTYPE_DEMO_MODE === "true";
}

function getCatalogItemProblem(item) {
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    return "record-must-be-an-object";
  }
  if (typeof item.id !== "string" || item.id.trim() === "") {
    return "invalid-id";
  }
  if (!["animation", "video", "link"].includes(item.mediaType)) {
    return "unsupported-media-type";
  }
  if (
    typeof item.mediaPath !== "string" ||
    (item.mediaType === "link"
      ? !isValidHttpsUrl(item.mediaPath)
      : !LOCAL_MEDIA_URL.test(item.mediaPath))
  ) {
    return "invalid-media-path";
  }
  if (
    typeof item.requiresDispatcherApproval !== "boolean" ||
    typeof item.approved !== "boolean" ||
    !ALLOWED_REVIEW_STATUSES.has(item.medicalReviewStatus)
  ) {
    return "invalid-safety-metadata";
  }
  for (const fieldName of [
    "requiresMedicalReview",
    "demoOnly",
    "isDemo",
    "automaticClinicalSelectionAllowed",
    "clinicalDeploymentAllowed",
    "adultOnly",
    "reviewRequiredBeforeClinicalUse",
  ]) {
    if (
      item[fieldName] !== undefined &&
      typeof item[fieldName] !== "boolean"
    ) {
      return `invalid-${fieldName}`;
    }
  }
  if (
    item.doNotUseFor !== undefined &&
    (!Array.isArray(item.doNotUseFor) ||
      !item.doNotUseFor.every(
        (term) => typeof term === "string" && term.trim() !== "",
      ))
  ) {
    return "invalid-do-not-use-for-rules";
  }
  for (const fieldName of ["note", "displayNoteHe"]) {
    if (item[fieldName] !== undefined && typeof item[fieldName] !== "string") {
      return `invalid-${fieldName}`;
    }
  }
  if (
    item.doNotMatch !== undefined &&
    (!Array.isArray(item.doNotMatch) ||
      !item.doNotMatch.every(
        (term) => typeof term === "string" && term.trim() !== "",
      ))
  ) {
    return "invalid-do-not-match-rules";
  }
  if (
    item.mediaType === "link" &&
    item.requiresDispatcherApproval !== true
  ) {
    return "external-links-require-dispatcher-approval";
  }
  if (
    item.medicalReviewStatus !== "not_medical_instruction" &&
    (item.requiresDispatcherApproval !== true ||
      item.requiresMedicalReview !== true ||
      item.demoOnly !== true ||
      item.automaticClinicalSelectionAllowed !== false ||
      item.clinicalDeploymentAllowed !== false ||
      item.approved !== false)
  ) {
    return "unsafe-medical-metadata";
  }
  if (getCatalogFeatures(item).description.trim() === "") {
    return "missing-description";
  }
  return null;
}

function isValidCatalogItem(item) {
  return getCatalogItemProblem(item) === null;
}

function buildEmbeddingInput(text, role) {
  return `${role}: ${text}`;
}

async function getExtractor() {
  if (!extractorPromise) {
    const startedAt = performance.now();
    const { pipeline } = require("@huggingface/transformers");
    extractorPromise = pipeline("feature-extraction", MODEL_ID, {
      device: "cpu",
    })
      .then((loadedExtractor) => {
        metrics.modelLoadMs = performance.now() - startedAt;
        return loadedExtractor;
      })
      .catch((error) => {
        extractorPromise = undefined;
        throw error;
      });
  }

  return extractorPromise;
}

function getRows(output, expectedCount) {
  const rows = output.tolist();
  if (
    !Array.isArray(rows) ||
    rows.length !== expectedCount ||
    !rows.every((row) => Array.isArray(row) && row.length > 0)
  ) {
    throw new Error("The embedding model returned an unexpected output shape.");
  }

  return rows.map((row) => Float32Array.from(row));
}

async function readCatalogSnapshot() {
  const [catalogStats, contents] = await Promise.all([
    fs.promises.stat(CATALOG_PATH),
    fs.promises.readFile(CATALOG_PATH, "utf8"),
  ]);
  const catalog = JSON.parse(contents);
  if (!catalog || !Array.isArray(catalog.items)) {
    throw new TypeError("mediaCatalog.json must contain an items array.");
  }

  const idCounts = new Map();
  for (const item of catalog.items) {
    if (typeof item?.id === "string") {
      idCounts.set(item.id, (idCounts.get(item.id) || 0) + 1);
    }
  }

  const records = await Promise.all(
    catalog.items.map(async (item, index) => {
      const id = typeof item?.id === "string" ? item.id : `#${index}`;
      const itemProblem =
        getCatalogItemProblem(item) ||
        (idCounts.get(id) > 1 ? "duplicate-id" : null);
      if (itemProblem) {
        return {
          item,
          available: false,
          problem: itemProblem,
          signature: [index, id, "invalid", itemProblem],
        };
      }

      if (item.mediaType === "link") {
        return {
          item,
          available: true,
          problem: null,
          signature: [index, id, "link", item.mediaPath],
        };
      }

      let filePath;
      try {
        filePath = getLocalMediaFilePath(item.mediaPath);
      } catch {
        return {
          item,
          available: false,
          problem: "invalid-media-path",
          signature: [index, id, "invalid", "invalid-media-path"],
        };
      }

      try {
        const stats = await fs.promises.stat(filePath);
        const available = stats.isFile();
        return {
          item,
          available,
          problem: null,
          signature: [
            index,
            id,
            available ? "file" : "not-file",
            stats.mtimeMs,
            stats.size,
          ],
        };
      } catch (error) {
        if (error.code === "ENOENT") {
          return {
            item,
            available: false,
            problem: null,
            signature: [index, id, "missing"],
          };
        }
        return {
          item,
          available: false,
          problem: `media-stat-failed:${error.code || "unknown"}`,
          signature: [index, id, "unavailable", error.code || "unknown"],
        };
      }
    }),
  );
  const prototypeDemoEnabled = isPrototypeDemoEnabled();
  const signature = [
    catalogStats.mtimeMs,
    catalogStats.size,
    catalogStats.ctimeMs,
    prototypeDemoEnabled,
    ...records.map((record) => JSON.stringify(record.signature)),
  ].join(":");

  return { signature, records };
}

function getCatalogSnapshot(forceRefresh = false) {
  const now = performance.now();
  const prototypeDemoEnabled = isPrototypeDemoEnabled();
  if (
    !forceRefresh &&
    catalogSnapshotCache &&
    catalogSnapshotCache.prototypeDemoEnabled === prototypeDemoEnabled &&
    (catalogSnapshotCache.value === null ||
      now < catalogSnapshotCache.expiresAt)
  ) {
    return catalogSnapshotCache.promise;
  }

  const cacheEntry = {
    prototypeDemoEnabled,
    expiresAt: now + CATALOG_SNAPSHOT_TTL_MS,
    value: null,
    promise: null,
  };
  cacheEntry.promise = readCatalogSnapshot()
    .then((snapshot) => {
      cacheEntry.value = snapshot;
      return snapshot;
    })
    .catch((error) => {
      if (catalogSnapshotCache === cacheEntry) {
        catalogSnapshotCache = undefined;
      }
      throw error;
    });
  catalogSnapshotCache = cacheEntry;
  return cacheEntry.promise;
}

async function initialize(snapshot, generation) {
  const model = await getExtractor();
  const startedAt = performance.now();
  const unavailableIds = [];
  const invalidRecords = [];
  let excludedDemoOnlyItemCount = 0;
  const entries = snapshot.records.flatMap((record) => {
    const { item } = record;
    if (record.problem) {
      invalidRecords.push(`${item?.id || "unknown"} (${record.problem})`);
      return [];
    }
    if (!record.available) {
      unavailableIds.push(item.id);
      return [];
    }
    if (item.demoOnly === true && !isPrototypeDemoEnabled()) {
      excludedDemoOnlyItemCount += 1;
      return [];
    }
    return [{
      item,
      features: getCatalogFeatures(item),
      vectors: {},
    }];
  });
  metrics.catalogUnavailableItemCount = unavailableIds.length;
  metrics.catalogInvalidItemCount = invalidRecords.length;
  metrics.catalogExcludedDemoOnlyItemCount = excludedDemoOnlyItemCount;
  if (invalidRecords.length > 0) {
    console.warn(
      `Visual matching skipped invalid catalog records: ${invalidRecords.join(", ")}`,
    );
  }
  if (unavailableIds.length > 0) {
    console.warn(
      `Visual matching skipped catalog items with unavailable media: ${unavailableIds.join(", ")}`
    );
  }
  const embeddingJobs = entries.flatMap((entry, itemIndex) =>
    Object.entries(entry.features).map(([featureName, text]) => ({
      itemIndex,
      featureName,
      text: buildEmbeddingInput(text, "passage"),
    })),
  );

  for (let offset = 0; offset < embeddingJobs.length; offset += CATALOG_BATCH_SIZE) {
    const batch = embeddingJobs.slice(offset, offset + CATALOG_BATCH_SIZE);
    const output = await model(
      batch.map((job) => job.text),
      { pooling: "mean", normalize: true },
    );
    const vectors = getRows(output, batch.length);

    batch.forEach((job, index) => {
      entries[job.itemIndex].vectors[job.featureName] = vectors[index];
    });
  }

  const latestSnapshot = await getCatalogSnapshot(true);
  if (generation !== initializationGeneration) {
    return;
  }
  if (snapshot.signature !== latestSnapshot.signature) {
    return initializeVisualMatchingService();
  }

  catalogVectors = entries;
  catalogSignature = snapshot.signature;
  catalogInitialized = true;
  metrics.catalogEmbeddingMs = performance.now() - startedAt;
}

async function initializeVisualMatchingService() {
  const snapshot = await getCatalogSnapshot();
  if (catalogInitialized && snapshot.signature === catalogSignature) {
    if (initializationPromise) {
      initializationGeneration += 1;
      initializingSignature = undefined;
      initializationPromise = undefined;
    }
    return Promise.resolve();
  }
  if (
    initializationPromise &&
    snapshot.signature === initializingSignature
  ) {
    return initializationPromise;
  }

  const generation = ++initializationGeneration;
  initializingSignature = snapshot.signature;
  initializationPromise = initialize(snapshot, generation)
    .catch((error) => {
      if (generation === initializationGeneration) {
        initializingSignature = undefined;
        initializationPromise = undefined;
      }
      throw error;
    })
    .finally(() => {
      if (
        generation === initializationGeneration &&
        initializingSignature === snapshot.signature
      ) {
        initializingSignature = undefined;
        initializationPromise = undefined;
      }
    });
  return initializationPromise;
}

function cosineSimilarity(left, right) {
  if (left.length === 0 || left.length !== right.length) {
    throw new RangeError("Cosine similarity requires equal, non-empty vectors.");
  }

  let dotProduct = 0;
  let leftMagnitude = 0;
  let rightMagnitude = 0;

  for (let index = 0; index < left.length; index += 1) {
    dotProduct += left[index] * right[index];
    leftMagnitude += left[index] ** 2;
    rightMagnitude += right[index] ** 2;
  }

  const magnitudeProduct = Math.sqrt(leftMagnitude * rightMagnitude);
  return magnitudeProduct === 0 ? 0 : dotProduct / magnitudeProduct;
}

const NEGATION_PATTERNS = [
  /(?:^|[^\p{L}\p{N}])(?:לא|אין|ללא|בלי)(?=$|[^\p{L}\p{N}])/iu,
  /(?:^|[^\p{L}\p{N}])אל\s+ת[\p{L}\p{N}]+/iu,
  /(?:^|[^\p{L}\p{N}])(?:not|never|no|don't|doesn't|didn't|do\s+not|does\s+not|did\s+not|cannot|can't|won't|without)(?=$|[^\p{L}\p{N}])/iu,
  /(?:^|[^\p{L}\p{N}])(?:nunca|sin|ni)(?=$|[^\p{L}\p{N}])/iu,
  /(?:^|[^\p{L}\p{N}])(?:ne|pas|jamais|sans)(?=$|[^\p{L}\p{N}])/iu,
  /(?:^|[^\p{L}\p{N}])(?:nicht|kein(?:e|en|er|es)?|ohne)(?=$|[^\p{L}\p{N}])/iu,
  /(?:^|[^\p{L}\p{N}])(?:не|нет|ни|без|нельзя)(?=$|[^\p{L}\p{N}])/iu,
  /(?:^|[^\p{L}\p{N}])(?:لا|لم|لن|ليس|بدون|دون)(?=$|[^\p{L}\p{N}])/iu,
  /(?:不|别|没有|無|无|ない|ません|しない)/u,
];

function hasNegation(text) {
  return NEGATION_PATTERNS.some((pattern) => pattern.test(text));
}

function normalizeMatchText(text) {
  return text
    .normalize("NFKC")
    .toLocaleLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+/gu, " ");
}

function isExcludedByDoNotMatch(item, instruction) {
  const excludedTerms = Array.isArray(item?.doNotMatch)
    ? item.doNotMatch
    : [];
  const normalizedInstruction = ` ${normalizeMatchText(instruction)} `;
  return excludedTerms.some((term) => {
    if (typeof term !== "string" || term.trim() === "") {
      return false;
    }
    const normalizedTerm = normalizeMatchText(term);
    return normalizedTerm !== "" &&
      normalizedInstruction.includes(` ${normalizedTerm} `);
  });
}

function isValidHttpsUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password;
  } catch {
    return false;
  }
}

function scoreCatalogItem(queryVector, itemVectors) {
  let weightedScore = 0;
  let totalWeight = 0;
  const featureScores = {};

  for (const [featureName, weight] of Object.entries(FEATURE_WEIGHTS)) {
    const featureVector = itemVectors[featureName];
    if (!featureVector) {
      continue;
    }

    featureScores[featureName] = cosineSimilarity(queryVector, featureVector);
    weightedScore += weight * featureScores[featureName];
    totalWeight += weight;
  }

  return {
    similarity: totalWeight === 0 ? 0 : weightedScore / totalWeight,
    featureScores,
  };
}

async function rankCandidates(instruction) {
  await initializeVisualMatchingService();
  const model = await getExtractor();
  const output = await model(
    buildEmbeddingInput(instruction, "query"),
    { pooling: "mean", normalize: true },
  );
  const [queryVector] = getRows(output, 1);
  let best;
  let runnerUp;
  const excludedItemIds = [];

  for (const entry of catalogVectors) {
    if (isExcludedByDoNotMatch(entry.item, instruction)) {
      excludedItemIds.push(entry.item.id);
      continue;
    }
    const scores = scoreCatalogItem(queryVector, entry.vectors);
    const candidate = { item: entry.item, ...scores };

    if (!best || candidate.similarity > best.similarity) {
      runnerUp = best;
      best = candidate;
    } else if (!runnerUp || candidate.similarity > runnerUp.similarity) {
      runnerUp = candidate;
    }
  }

  return {
    rankedCandidates: [best, runnerUp].filter(Boolean),
    excludedItemIds,
  };
}

async function getVisualMatchDecision(instruction, options = {}) {
  if (typeof instruction !== "string" || instruction.trim() === "") {
    throw new TypeError("instruction must be a non-empty string.");
  }

  const threshold = getConfiguredNumber(
    options.threshold,
    "VISUAL_MATCH_THRESHOLD",
    DEFAULT_THRESHOLD,
  );
  const minMargin = getConfiguredNumber(
    options.minMargin,
    "VISUAL_MATCH_MIN_MARGIN",
    DEFAULT_MIN_MARGIN,
  );
  const normalizedInstruction = instruction.normalize("NFKC").trim().replace(/\s+/gu, " ");
  const startedAt = performance.now();
  metrics.matchCount += 1;

  if (hasNegation(normalizedInstruction)) {
    metrics.lastMatchMs = performance.now() - startedAt;
    return {
      match: null,
      candidates: [],
      rejectionReason: "negated-instruction",
    };
  }

  const { rankedCandidates, excludedItemIds } =
    await rankCandidates(normalizedInstruction);
  const [best, runnerUp] = rankedCandidates;
  const margin = runnerUp
    ? best.similarity - runnerUp.similarity
    : Number.POSITIVE_INFINITY;
  const candidates = rankedCandidates.map(({ item, similarity, featureScores }) => ({
    id: item.id,
    similarity,
    featureScores,
  }));
  let rejectionReason = null;
  let match = null;

  if (!best) {
    rejectionReason =
      excludedItemIds.length > 0 ? "do-not-match" : "empty-catalog";
  } else if (best.similarity < threshold) {
    rejectionReason = "below-threshold";
  } else if (margin < minMargin) {
    rejectionReason = "ambiguous";
  } else {
    match = {
      ...best.item,
      similarity: best.similarity,
      requiresOperatorApproval: true,
    };
  }

  metrics.lastMatchMs = performance.now() - startedAt;
  return { match, candidates, rejectionReason };
}

async function getBestVisualMatch(instruction, options = {}) {
  const decision = await getVisualMatchDecision(instruction, options);
  return decision.match;
}

async function matchVisualInstruction({ sessionId, instructionId, text }) {
  for (const [fieldName, value] of [
    ["sessionId", sessionId],
    ["instructionId", instructionId],
  ]) {
    if (
      typeof value !== "string" ||
      value.trim() === "" ||
      value.length > 128
    ) {
      throw new TypeError(`${fieldName} must be a non-empty string up to 128 characters.`);
    }
  }
  if (
    typeof text !== "string" ||
    text.trim() === "" ||
    text.length > 500
  ) {
    throw new TypeError("text must be a non-empty string up to 500 characters.");
  }

  const match = await getBestVisualMatch(text);
  if (!match) {
    return null;
  }

  return createVisualMatchPayload(match, sessionId, instructionId);
}

function createVisualMatchPayload(match, sessionId, instructionId) {
  const isSupportedMediaType =
    ["animation", "video"].includes(match?.mediaType) ||
    (match?.mediaType === "link" && isValidHttpsUrl(match.mediaPath));
  if (
    typeof match?.id !== "string" ||
    typeof match.mediaPath !== "string" ||
    !isSupportedMediaType ||
    (match.mediaType === "link" &&
      match.requiresDispatcherApproval !== true)
  ) {
    throw new TypeError("The matched catalog item has invalid media metadata.");
  }

  return {
    sessionId,
    instructionId,
    mediaId: match.id,
    mediaUrl: match.mediaPath,
    mediaType: match.mediaType,
    requiresDispatcherApproval: match.requiresDispatcherApproval,
    medicalReviewStatus: match.medicalReviewStatus,
    similarityScore: Number.isFinite(match.similarity)
      ? match.similarity
      : null,
    ...Object.fromEntries(
      [
        "requiresMedicalReview",
        "demoOnly",
        "isDemo",
        "approved",
        "automaticClinicalSelectionAllowed",
        "clinicalDeploymentAllowed",
        "doNotMatch",
        "doNotUseFor",
        "reviewRequiredBeforeClinicalUse",
        "adultOnly",
        "note",
        "displayNoteHe",
        "title",
        "titleHe",
        "animationLabelHe",
        "animationStyle",
        "visualCycles",
      ]
        .filter((fieldName) => match[fieldName] !== undefined)
        .map((fieldName) => [fieldName, match[fieldName]])
    ),
    ...(match.recommendedPlayMode
      ? { recommendedPlayMode: match.recommendedPlayMode }
      : {}),
    ...(match.linkDetails ? { linkDetails: match.linkDetails } : {}),
  };
}

function getPerformanceMetrics() {
  return {
    ...metrics,
    catalogItemCount: catalogVectors.length,
    catalogFeatureVectorCount: catalogVectors.reduce(
      (count, entry) => count + Object.keys(entry.vectors).length,
      0,
    ),
  };
}

module.exports = {
  CATALOG_PATH,
  hasNegation,
  isPrototypeDemoEnabled,
  cosineSimilarity,
  getBestVisualMatch,
  getCatalogFeatures,
  getCatalogItemProblem,
  getPerformanceMetrics,
  getVisualMatchDecision,
  initializeVisualMatchingService,
  createVisualMatchPayload,
  isExcludedByDoNotMatch,
  isCatalogMediaAvailable,
  isValidCatalogItem,
  matchVisualInstruction,
};
