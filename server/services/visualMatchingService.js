const fs = require("node:fs");
const path = require("node:path");
const { performance } = require("node:perf_hooks");
const { pipeline } = require("@huggingface/transformers");

const MODEL_ID = "intfloat/multilingual-e5-small";
const CATALOG_PATH = path.join(__dirname, "../data/mediaCatalog.json");
const DEFAULT_THRESHOLD = 0.78;
const DEFAULT_MIN_MARGIN = 0.01;
const CATALOG_BATCH_SIZE = 32;
const FEATURE_WEIGHTS = {
  description: 0.35,
  action: 0.3,
  entities: 0.25,
  direction: 0.1,
};

let extractorPromise;
let initializationPromise;
let catalogSignature;
let initializationGeneration = 0;
let catalogVectors = [];
let metrics = {
  modelLoadMs: null,
  catalogEmbeddingMs: null,
  lastMatchMs: null,
  matchCount: 0,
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

function getCatalogFeatures(item) {
  const descriptions = flattenText(item.description);
  const tags = flattenText(item.tags);
  const semanticFeatures = item.semanticFeatures ?? {};
  const description = [
    ...descriptions,
    ...(tags.length > 0 ? [`Related terms: ${tags.join(", ")}.`] : []),
  ].join(" ");

  const features = { description };
  for (const featureName of ["action", "entities", "direction"]) {
    const featureText = flattenText(semanticFeatures[featureName]).join(" ");
    if (featureText) {
      features[featureName] = featureText;
    }
  }

  return features;
}

function buildEmbeddingInput(text, role) {
  return `${role}: ${text}`;
}

async function getExtractor() {
  if (!extractorPromise) {
    const startedAt = performance.now();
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

function getCatalogSignature() {
  const { mtimeMs, size } = fs.statSync(CATALOG_PATH);
  return `${mtimeMs}:${size}`;
}

async function initialize(signature, generation) {
  const model = await getExtractor();
  const startedAt = performance.now();
  const catalog = JSON.parse(await fs.promises.readFile(CATALOG_PATH, "utf8"));
  if (!catalog || !Array.isArray(catalog.items)) {
    throw new TypeError("mediaCatalog.json must contain an items array.");
  }

  const entries = catalog.items.map((item) => ({
    item,
    features: getCatalogFeatures(item),
    vectors: {},
  }));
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

  if (generation !== initializationGeneration || signature !== getCatalogSignature()) {
    return initializeVisualMatchingService();
  }

  catalogVectors = entries;
  catalogSignature = signature;
  metrics.catalogEmbeddingMs = performance.now() - startedAt;
}

function initializeVisualMatchingService() {
  const signature = getCatalogSignature();
  if (signature === catalogSignature && initializationPromise) {
    return initializationPromise;
  }
  if (signature === catalogSignature && catalogVectors.length > 0) {
    return Promise.resolve();
  }

  const generation = ++initializationGeneration;
  initializationPromise = initialize(signature, generation).catch((error) => {
    if (generation === initializationGeneration) {
      initializationPromise = undefined;
    }
    throw error;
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

  for (const entry of catalogVectors) {
    const scores = scoreCatalogItem(queryVector, entry.vectors);
    const candidate = { item: entry.item, ...scores };

    if (!best || candidate.similarity > best.similarity) {
      runnerUp = best;
      best = candidate;
    } else if (!runnerUp || candidate.similarity > runnerUp.similarity) {
      runnerUp = candidate;
    }
  }

  return [best, runnerUp].filter(Boolean);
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

  const rankedCandidates = await rankCandidates(normalizedInstruction);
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
    rejectionReason = "empty-catalog";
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
  const isSupportedMediaType =
    ["animation", "video"].includes(match.mediaType) ||
    (match.mediaType === "link" && isValidHttpsUrl(match.mediaPath));
  if (
    typeof match.id !== "string" ||
    typeof match.mediaPath !== "string" ||
    !isSupportedMediaType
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
  cosineSimilarity,
  getBestVisualMatch,
  getPerformanceMetrics,
  getVisualMatchDecision,
  initializeVisualMatchingService,
  matchVisualInstruction,
};
