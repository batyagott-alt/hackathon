const path = require("node:path");
const { performance } = require("node:perf_hooks");
require("dotenv").config({ path: path.resolve(__dirname, "../.env") });
const { env, pipeline } = require("@huggingface/transformers");

const MODEL_ID = "intfloat/multilingual-e5-small";
const ADAPTION_ENDPOINT =
  "https://api.prod.adaptionlabs.ai/api/v1/chat/completions";
const CATALOG = require("./fixtures/semanticBenchmarkCatalog.json");
const CASES = require("./fixtures/semanticBenchmarkCases.json");
const FEATURE_WEIGHTS = {
  description: 0.35,
  action: 0.3,
  entities: 0.25,
  direction: 0.1,
};
const THRESHOLD = 0.78;
const MIN_MARGIN = 0.01;
const CATALOG_BATCH_SIZE = 32;
const TOP_K = 5;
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
const SYSTEM_PROMPT = [
  "Choose the single catalog item that best represents the requested visible action.",
  "Use only the supplied catalog IDs. Return null if no item clearly matches, if the request is negated, or if it asks for mutually incompatible actions at the same time.",
  'Return exactly one JSON object with the shape {"mediaId":"catalog-id"} or {"mediaId":null}.',
  "Do not add explanations, markdown, or IDs not present in the catalog.",
].join(" ");

function validateFixtures() {
  if (CATALOG.items.length !== 20) {
    throw new Error(`Expected 20 catalog items; received ${CATALOG.items.length}.`);
  }
  if (CASES.length !== 40) {
    throw new Error(`Expected 40 test cases; received ${CASES.length}.`);
  }

  const itemIds = new Set(CATALOG.items.map((item) => item.id));
  const testIds = new Set(CASES.map((testCase) => testCase.id));
  if (itemIds.size !== CATALOG.items.length || testIds.size !== CASES.length) {
    throw new Error("Benchmark catalog and case IDs must be unique.");
  }
  if (CASES.some((testCase) => !testCase.language || !testCase.text)) {
    throw new Error("Every benchmark case needs a language and input text.");
  }
  if (
    CASES.some(
      (testCase) =>
        testCase.expectedMediaId !== null &&
        !itemIds.has(testCase.expectedMediaId),
    )
  ) {
    throw new Error("A benchmark case refers to an unknown expected media ID.");
  }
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

function getCatalogText(item) {
  return Object.entries(getCatalogFeatures(item))
    .map(([name, text]) => `${name}: ${text}`)
    .join(" ");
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

function hasNegation(text) {
  return NEGATION_PATTERNS.some((pattern) => pattern.test(text));
}

function scoreCatalogItem(queryVector, itemVectors) {
  let weightedScore = 0;
  let totalWeight = 0;
  for (const [featureName, weight] of Object.entries(FEATURE_WEIGHTS)) {
    const featureVector = itemVectors[featureName];
    if (!featureVector) {
      continue;
    }
    weightedScore += weight * cosineSimilarity(queryVector, featureVector);
    totalWeight += weight;
  }
  return totalWeight === 0 ? 0 : weightedScore / totalWeight;
}

async function initializeE5() {
  env.allowRemoteModels = false;
  const modelStartedAt = performance.now();
  const model = await pipeline("feature-extraction", MODEL_ID, {
    device: "cpu",
  });
  const modelLoadMs = performance.now() - modelStartedAt;

  const entries = CATALOG.items.map((item) => ({
    item,
    features: getCatalogFeatures(item),
    vectors: {},
  }));
  const jobs = entries.flatMap((entry, itemIndex) =>
    Object.entries(entry.features).map(([featureName, text]) => ({
      itemIndex,
      featureName,
      text: `passage: ${text}`,
    })),
  );
  const catalogStartedAt = performance.now();

  for (let offset = 0; offset < jobs.length; offset += CATALOG_BATCH_SIZE) {
    const batch = jobs.slice(offset, offset + CATALOG_BATCH_SIZE);
    const output = await model(
      batch.map((job) => job.text),
      { pooling: "mean", normalize: true },
    );
    const vectors = getRows(output, batch.length);
    batch.forEach((job, index) => {
      entries[job.itemIndex].vectors[job.featureName] = vectors[index];
    });
  }

  return {
    entries,
    model,
    initialization: {
      modelLoadMs,
      catalogEmbeddingMs: performance.now() - catalogStartedAt,
      catalogFeatureVectorCount: jobs.length,
    },
  };
}

async function retrieveCandidates(modelState, text) {
  const normalizedText = text.normalize("NFKC").trim().replace(/\s+/gu, " ");
  const startedAt = performance.now();
  const output = await modelState.model(
    `query: ${normalizedText}`,
    { pooling: "mean", normalize: true },
  );
  const [queryVector] = getRows(output, 1);
  const ranked = modelState.entries
    .map((entry) => ({
      id: entry.item.id,
      similarity: scoreCatalogItem(queryVector, entry.vectors),
      description: getCatalogText(entry.item),
    }))
    .sort((left, right) => right.similarity - left.similarity);

  return {
    ranked,
    latencyMs: performance.now() - startedAt,
  };
}

async function evaluateE5(modelState) {
  const rows = [];
  for (const testCase of CASES) {
    const normalizedText = testCase.text
      .normalize("NFKC")
      .trim()
      .replace(/\s+/gu, " ");
    const gateStartedAt = performance.now();
    const negated = hasNegation(normalizedText);
    const negationGateMs = performance.now() - gateStartedAt;
    const retrieval = await retrieveCandidates(modelState, normalizedText);
    const best = retrieval.ranked[0];
    const runnerUp = retrieval.ranked[1];
    const margin = runnerUp
      ? best.similarity - runnerUp.similarity
      : Number.POSITIVE_INFINITY;
    const predictedMediaId =
      !negated &&
      best &&
      best.similarity >= THRESHOLD &&
      margin >= MIN_MARGIN
        ? best.id
        : null;

    rows.push({
      ...testCase,
      predictedMediaId,
      latencyMs: negated ? negationGateMs : negationGateMs + retrieval.latencyMs,
      retrievalLatencyMs: retrieval.latencyMs,
      ranked: retrieval.ranked,
      rejectionReason: negated
        ? "negated-instruction"
        : !best || best.similarity < THRESHOLD
          ? "below-threshold"
          : margin < MIN_MARGIN
            ? "ambiguous"
            : null,
    });
  }
  return rows;
}

function percentile(values, fraction) {
  if (values.length === 0) {
    return null;
  }
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.ceil(sorted.length * fraction) - 1];
}

function percentage(numerator, denominator) {
  return denominator === 0
    ? null
    : Number(((numerator / denominator) * 100).toFixed(1));
}

function summarizeApproach(name, rows, initialization, apiUsage = null) {
  const correctRows = rows.filter(
    (row) => row.predictedMediaId === row.expectedMediaId,
  );
  const positiveRows = rows.filter((row) => row.expectedMediaId !== null);
  const nullExpectedRows = rows.filter((row) => row.expectedMediaId === null);
  const newItemIds = new Set(CATALOG.items.slice(5).map((item) => item.id));
  const newItemRows = positiveRows.filter((row) =>
    newItemIds.has(row.expectedMediaId),
  );
  const latencies = rows.map((row) => row.latencyMs);
  const groupedByLanguage = {};

  for (const row of rows) {
    groupedByLanguage[row.language] ??= [];
    groupedByLanguage[row.language].push(row);
  }

  const falseAccepts = nullExpectedRows.filter(
    (row) => row.predictedMediaId !== null,
  );
  const falseRejects = positiveRows.filter(
    (row) => row.predictedMediaId === null,
  );
  const wrongMatches = rows.filter(
    (row) =>
      row.expectedMediaId !== null &&
      row.predictedMediaId !== null &&
      row.predictedMediaId !== row.expectedMediaId,
  );
  const negationRows = rows.filter((row) => row.category === "negation");
  const contradictionRows = rows.filter(
    (row) => row.category === "contradiction",
  );
  const positiveRecallAt5 = positiveRows.filter((row) =>
    row.ranked?.slice(0, TOP_K).some((candidate) =>
      candidate.id === row.expectedMediaId,
    ),
  ).length;

  return {
    approach: name,
    completedCases: rows.length,
    accuracyPercent: percentage(correctRows.length, rows.length),
    newCatalogItemAccuracyPercent: percentage(
      newItemRows.filter(
        (row) => row.predictedMediaId === row.expectedMediaId,
      ).length,
      newItemRows.length,
    ),
    newCatalogItemCases: newItemRows.length,
    falseAcceptRatePercent: percentage(
      falseAccepts.length,
      nullExpectedRows.length,
    ),
    falseRejectRatePercent: percentage(falseRejects.length, positiveRows.length),
    wrongMatchCount: wrongMatches.length,
    negationRejectionPercent: percentage(
      negationRows.filter((row) => row.predictedMediaId === null).length,
      negationRows.length,
    ),
    contradictionRejectionPercent: percentage(
      contradictionRows.filter((row) => row.predictedMediaId === null).length,
      contradictionRows.length,
    ),
    recallAt5Percent: percentage(positiveRecallAt5, positiveRows.length),
    latencyMs: {
      mean: latencies.length
        ? Number(
            (latencies.reduce((total, latency) => total + latency, 0) /
              latencies.length).toFixed(2),
          )
        : null,
      median:
        percentile(latencies, 0.5) === null
          ? null
          : Number(percentile(latencies, 0.5).toFixed(2)),
      p95:
        percentile(latencies, 0.95) === null
          ? null
          : Number(percentile(latencies, 0.95).toFixed(2)),
    },
    initializationMs: initialization,
    apiUsage,
    accuracyByLanguage: Object.fromEntries(
      Object.entries(groupedByLanguage).map(([language, languageRows]) => [
        language,
        {
          cases: languageRows.length,
          accuracyPercent: percentage(
            languageRows.filter(
              (row) => row.predictedMediaId === row.expectedMediaId,
            ).length,
            languageRows.length,
          ),
        },
      ]),
    ),
    failures: rows
      .filter((row) => row.predictedMediaId !== row.expectedMediaId)
      .map((row) => ({
        id: row.id,
        language: row.language,
        category: row.category,
        text: row.text,
        expectedMediaId: row.expectedMediaId,
        predictedMediaId: row.predictedMediaId,
        topCandidates: row.ranked?.slice(0, TOP_K).map((candidate) => ({
          id: candidate.id,
          similarity: Number(candidate.similarity.toFixed(4)),
        })),
      })),
  };
}

function parseModelAnswer(content, validIds) {
  const trimmed = content
    .trim()
    .replace(/^```(?:json)?\s*/iu, "")
    .replace(/\s*```$/u, "");
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new Error("Adaption response content was not valid JSON.");
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    !Object.prototype.hasOwnProperty.call(parsed, "mediaId") ||
    (parsed.mediaId !== null && typeof parsed.mediaId !== "string")
  ) {
    throw new Error("Adaption response did not contain a valid mediaId.");
  }
  if (parsed.mediaId !== null && !validIds.has(parsed.mediaId)) {
    return `__invalid_model_id__:${parsed.mediaId}`;
  }
  return parsed.mediaId;
}

function createUsageTotals() {
  return {
    calls: 0,
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    reportedCost: 0,
    hasTokenUsage: false,
    hasReportedCost: false,
  };
}

function addUsage(totals, usage) {
  if (!usage || typeof usage !== "object") {
    return;
  }
  const promptTokens = usage.prompt_tokens ?? usage.input_tokens;
  const completionTokens = usage.completion_tokens ?? usage.output_tokens;
  const totalTokens = usage.total_tokens;
  if (
    Number.isFinite(promptTokens) ||
    Number.isFinite(completionTokens) ||
    Number.isFinite(totalTokens)
  ) {
    totals.hasTokenUsage = true;
    totals.promptTokens += Number.isFinite(promptTokens) ? promptTokens : 0;
    totals.completionTokens += Number.isFinite(completionTokens)
      ? completionTokens
      : 0;
    totals.totalTokens += Number.isFinite(totalTokens)
      ? totalTokens
      : (Number.isFinite(promptTokens) ? promptTokens : 0) +
        (Number.isFinite(completionTokens) ? completionTokens : 0);
  }
  if (Number.isFinite(usage.cost)) {
    totals.hasReportedCost = true;
    totals.reportedCost += usage.cost;
  }
}

async function callAdaption(text, candidates, usageTotals) {
  const apiKey = process.env.ADAPTION_API_KEY?.trim();
  if (!apiKey) {
    throw new Error("ADAPTION_API_KEY is required for Gemma approaches.");
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30000);
  const startedAt = performance.now();
  let response;
  let responseText;

  usageTotals.calls += 1;
  try {
    response = await fetch(ADAPTION_ENDPOINT, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: process.env.ADAPTION_MODEL || "gemma-4-31b-it",
        messages: [
          { role: "system", content: SYSTEM_PROMPT },
          {
            role: "user",
            content: JSON.stringify({
              instruction: text,
              catalog: candidates.map(({ id, description }) => ({
                id,
                description,
              })),
            }),
          },
        ],
      }),
      signal: controller.signal,
    });
    responseText = await response.text();
  } finally {
    clearTimeout(timeout);
  }

  const latencyMs = performance.now() - startedAt;
  if (!response.ok) {
    const error = new Error(`Adaption API failed: HTTP ${response.status}`);
    error.status = response.status;
    throw error;
  }

  let data;
  try {
    data = JSON.parse(responseText);
  } catch {
    throw new Error("Adaption API returned a non-JSON response.");
  }
  const content = data.choices?.[0]?.message?.content;
  if (typeof content !== "string") {
    throw new Error("Adaption API response did not include message content.");
  }

  addUsage(usageTotals, data.usage);
  const validIds = new Set(candidates.map((candidate) => candidate.id));
  return {
    mediaId: parseModelAnswer(content, validIds),
    latencyMs,
  };
}

function getPublicUsage(usage) {
  return {
    calls: usage.calls,
    promptTokens: usage.hasTokenUsage ? usage.promptTokens : null,
    completionTokens: usage.hasTokenUsage ? usage.completionTokens : null,
    totalTokens: usage.hasTokenUsage ? usage.totalTokens : null,
    reportedCost: usage.hasReportedCost ? usage.reportedCost : null,
  };
}

async function evaluateGemma(name, candidateSelector, e5Rows, usageTotals) {
  const rows = [];
  let stoppedOnRateLimit = false;

  for (let index = 0; index < CASES.length; index += 1) {
    const testCase = CASES[index];
    const e5Row = e5Rows[index];
    const candidates = candidateSelector(e5Row);
    const retrievalLatencyMs =
      name === "E5 top-5 + Gemma" ? e5Row.retrievalLatencyMs : 0;

    try {
      const result = await callAdaption(
        testCase.text,
        candidates,
        usageTotals,
      );
      rows.push({
        ...testCase,
        predictedMediaId: result.mediaId,
        latencyMs: retrievalLatencyMs + result.latencyMs,
        ranked: e5Row.ranked,
      });
    } catch (error) {
      if (error.status === 429) {
        stoppedOnRateLimit = true;
        break;
      }
      throw error;
    }
  }

  return {
    name,
    rows,
    stoppedOnRateLimit,
    apiUsage: getPublicUsage(usageTotals),
  };
}

function buildE5CatalogCandidates() {
  return CATALOG.items.map((item) => ({
    id: item.id,
    description: getCatalogText(item),
  }));
}

async function runExperiment(mode) {
  validateFixtures();
  const modelState = await initializeE5();
  const e5Rows = await evaluateE5(modelState);
  const results = {
    model: MODEL_ID,
    thresholds: { similarity: THRESHOLD, minMargin: MIN_MARGIN },
    catalog: {
      existingItems: 5,
      newZeroShotItems: CATALOG.items.length - 5,
      totalItems: CATALOG.items.length,
    },
    caseCount: CASES.length,
    e5InitializationMs: modelState.initialization,
    approaches: [
      summarizeApproach("E5 only", e5Rows, modelState.initialization),
    ],
  };

  if (mode === "--e5-only") {
    console.log(JSON.stringify(results, null, 2));
    return;
  }
  if (mode !== "--all") {
    throw new Error("Use --e5-only or --all.");
  }
  if (!process.env.ADAPTION_API_KEY?.trim()) {
    results.apiExperimentStatus =
      "Skipped: ADAPTION_API_KEY is not configured. No API calls were made.";
    console.log(JSON.stringify(results, null, 2));
    return;
  }

  const fullCatalog = buildE5CatalogCandidates();
  const gemmaUsage = createUsageTotals();
  const gemmaResult = await evaluateGemma(
    "Gemma with full catalog",
    () => fullCatalog,
    e5Rows,
    gemmaUsage,
  );
  results.approaches.push(
    summarizeApproach(
      gemmaResult.name,
      gemmaResult.rows,
      null,
      gemmaResult.apiUsage,
    ),
  );

  if (gemmaResult.stoppedOnRateLimit) {
    results.apiExperimentStatus =
      "Stopped on HTTP 429; no further API requests were made.";
  } else {
    const hybridUsage = createUsageTotals();
    const hybridResult = await evaluateGemma(
      "E5 top-5 + Gemma",
      (e5Row) => e5Row.ranked.slice(0, TOP_K),
      e5Rows,
      hybridUsage,
    );
    results.approaches.push(
      summarizeApproach(
        hybridResult.name,
        hybridResult.rows,
        {
          e5ModelLoadMs: modelState.initialization.modelLoadMs,
          e5CatalogEmbeddingMs: modelState.initialization.catalogEmbeddingMs,
        },
        hybridResult.apiUsage,
      ),
    );
    if (hybridResult.stoppedOnRateLimit) {
      results.apiExperimentStatus =
        "Stopped on HTTP 429; no further API requests were made.";
    }
  }

  console.log(JSON.stringify(results, null, 2));
}

if (require.main === module) {
  const mode = process.argv[2] || "--e5-only";
  runExperiment(mode).catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = {
  CASES,
  CATALOG,
  validateFixtures,
};
