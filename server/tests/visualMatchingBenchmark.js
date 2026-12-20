const { performance } = require("node:perf_hooks");
const {
  getVisualMatchDecision,
  getPerformanceMetrics,
  initializeVisualMatchingService,
} = require("../services/visualMatchingService");

const calibrationCases = [
  ["phone", "פתח את הקישור שקיבלת בטלפון", "demo-phone-link"],
  ["phone", "Use your phone browser to open the link", "demo-phone-link"],
  ["phone", "Abre el enlace desde tu teléfono", "demo-phone-link"],
  ["raise", "הרם יד אחת למעלה", "demo-raise-hand"],
  ["raise", "Lift one hand above your head", "demo-raise-hand"],
  ["raise", "Levez une main en l'air", "demo-raise-hand"],
  ["door", "הצבע אל הדלת", "demo-point-to-door"],
  ["door", "Point toward the doorway", "demo-point-to-door"],
  ["door", "أشر بإصبعك إلى الباب", "demo-point-to-door"],
  ["sit", "שב על הכיסא", "demo-sit-on-chair"],
  ["sit", "Take a seat on the chair", "demo-sit-on-chair"],
  ["sit", "Siéntate en la silla", "demo-sit-on-chair"],
  ["arrow", "החץ מצביע ימינה", "demo-arrow-right"],
  ["arrow", "Follow the arrow pointing right", "demo-arrow-right"],
  ["arrow", "Mira la flecha hacia la derecha", "demo-arrow-right"],
  ["negative", "אל תפתח את הקישור", null],
  ["negative", "Do not raise your hand", null],
  ["negative", "No apuntes a la puerta", null],
  ["negative", "Ne t'assieds pas sur la chaise", null],
  ["negative", "لا تفتح الرابط", null],
  ["similar", "Stand up from the chair", null],
  ["similar", "Point at the window", null],
  ["similar", "Walk to the left", null],
  ["similar", "Make a phone call", null],
  ["unrelated", "What's tomorrow's weather forecast?", null],
];

const evaluationCases = [
  ["phone", "Ouvre le lien sur ton smartphone", "demo-phone-link"],
  ["phone", "Перейдите по ссылке с мобильного телефона", "demo-phone-link"],
  ["phone", "استخدم الهاتف للوصول إلى الرابط", "demo-phone-link"],
  ["raise", "Signal to me by lifting one arm", "demo-raise-hand"],
  ["raise", "תסמן לי עם היד למעלה", "demo-raise-hand"],
  ["raise", "ارفع إحدى يديك", "demo-raise-hand"],
  ["door", "Show me which exit by pointing to the door", "demo-point-to-door"],
  ["door", "Укажите пальцем на дверной проём", "demo-point-to-door"],
  ["door", "Désignez la porte du doigt", "demo-point-to-door"],
  ["sit", "אפשר להתיישב על הכיסא?", "demo-sit-on-chair"],
  ["sit", "Rest seated on the chair", "demo-sit-on-chair"],
  ["sit", "Сядьте на стул", "demo-sit-on-chair"],
  ["arrow", "הסימן הוא חץ שפונה ימינה", "demo-arrow-right"],
  ["arrow", "The graphic shows a rightward arrow", "demo-arrow-right"],
  ["arrow", "Стрелка направлена направо", "demo-arrow-right"],
  ["negative", "אל תרים את היד", null],
  ["negative", "No te sientes en la silla", null],
  ["negative", "Не указывайте на дверь", null],
  ["negative", "بدون فتح الرابط", null],
  ["negative", "Do not follow the arrow to the right", null],
  ["similar", "Stand up from a chair", null],
  ["similar", "Point at the window", null],
  ["similar", "Walk left", null],
  ["similar", "I need to make a phone call", null],
  ["unrelated", "What time is it?", null],
];

async function evaluateSet(name, cases, options) {
  const rows = [];

  for (const [kind, text, expected] of cases) {
    const startedAt = performance.now();
    const decision = await getVisualMatchDecision(text, options);
    rows.push({
      kind,
      expected,
      predicted: decision.match?.id ?? null,
      similarity: decision.candidates[0]?.similarity ?? null,
      runnerUpSimilarity: decision.candidates[1]?.similarity ?? null,
      margin:
        decision.candidates.length > 1
          ? decision.candidates[0].similarity - decision.candidates[1].similarity
          : null,
      rejectionReason: decision.rejectionReason,
      latencyMs: performance.now() - startedAt,
      text,
    });
  }

  const positives = rows.filter((row) => row.expected !== null);
  const negatives = rows.filter((row) => row.expected === null);

  return {
    name,
    accuracy: rows.filter((row) => row.predicted === row.expected).length / rows.length,
    positiveRecall:
      positives.filter((row) => row.predicted === row.expected).length /
      positives.length,
    falseAcceptRate:
      negatives.filter((row) => row.predicted !== null).length / negatives.length,
    meanLatencyMs:
      rows.reduce((total, row) => total + row.latencyMs, 0) / rows.length,
    rows,
  };
}

function rankCalibrationPolicies(rows) {
  const policies = [];
  for (let threshold = 0.65; threshold <= 0.95; threshold += 0.01) {
    for (let minMargin = 0; minMargin <= 0.1; minMargin += 0.005) {
      const predictedRows = rows.map((row) => {
        if (row.rejectionReason === "negated-instruction") {
          return { ...row, predicted: null };
        }

        const best = row.candidates?.[0];
        const margin = row.candidates?.[1]
          ? best.similarity - row.candidates[1].similarity
          : Number.POSITIVE_INFINITY;
        const predicted =
          best &&
          best.similarity >= threshold &&
          margin >= minMargin
            ? best.id
            : null;

        return { ...row, predicted };
      });
      const positives = predictedRows.filter((row) => row.expected !== null);
      const negatives = predictedRows.filter((row) => row.expected === null);
      const positiveRecall =
        positives.filter((row) => row.predicted === row.expected).length /
        positives.length;
      const falseAcceptRate =
        negatives.filter((row) => row.predicted !== null).length /
        negatives.length;

      policies.push({
        threshold: Number(threshold.toFixed(2)),
        minMargin: Number(minMargin.toFixed(3)),
        positiveRecall,
        falseAcceptRate,
        balancedAccuracy: (positiveRecall + 1 - falseAcceptRate) / 2,
      });
    }
  }

  return policies
    .sort(
      (left, right) =>
        right.balancedAccuracy - left.balancedAccuracy ||
        left.falseAcceptRate - right.falseAcceptRate ||
        right.positiveRecall - left.positiveRecall,
    )
    .slice(0, 5);
}

async function collectRawSet(name, cases) {
  const rows = [];
  for (const [kind, text, expected] of cases) {
    const decision = await getVisualMatchDecision(text, {
      threshold: 0,
      minMargin: 0,
    });
    rows.push({
      kind,
      text,
      expected,
      candidates: decision.candidates,
      rejectionReason: decision.rejectionReason,
    });
  }

  return { name, rows };
}

async function runCalibration() {
  await initializeVisualMatchingService();
  const calibration = await collectRawSet("calibration", calibrationCases);
  console.log(
    JSON.stringify(
      {
        calibration,
        bestPolicies: rankCalibrationPolicies(calibration.rows),
        metrics: getPerformanceMetrics(),
      },
      null,
      2,
    ),
  );
}

async function runBenchmark() {
  await initializeVisualMatchingService();
  const calibration = await evaluateSet("calibration", calibrationCases);
  const evaluation = await evaluateSet(
    "held-out evaluation",
    evaluationCases,
  );

  const summarize = (result) => {
    const latencies = result.rows
      .map((row) => row.latencyMs)
      .sort((left, right) => left - right);
    const percentile95 = latencies[Math.ceil(latencies.length * 0.95) - 1];
    const percent = (value) => Number((value * 100).toFixed(1));

    return {
      name: result.name,
      accuracyPercent: percent(result.accuracy),
      positiveRecallPercent: percent(result.positiveRecall),
      falseAcceptRatePercent: percent(result.falseAcceptRate),
      meanLatencyMs: Number(result.meanLatencyMs.toFixed(2)),
      p95LatencyMs: Number(percentile95.toFixed(2)),
      falseAccepts: result.rows
        .filter((row) => row.expected === null && row.predicted !== null)
        .map(({ text, predicted, similarity }) => ({
          text,
          predicted,
          similarity: Number(similarity.toFixed(3)),
        })),
    };
  };
  const metrics = getPerformanceMetrics();

  console.log(
    JSON.stringify(
      {
        model: "intfloat/multilingual-e5-small",
        threshold: process.env.VISUAL_MATCH_THRESHOLD || 0.78,
        minMargin: process.env.VISUAL_MATCH_MIN_MARGIN || 0.01,
        calibration: summarize(calibration),
        evaluation: summarize(evaluation),
        metrics: {
          modelLoadMs: Number(metrics.modelLoadMs.toFixed(1)),
          catalogEmbeddingMs: Number(metrics.catalogEmbeddingMs.toFixed(1)),
          matchCount: metrics.matchCount,
          catalogItemCount: metrics.catalogItemCount,
          catalogFeatureVectorCount: metrics.catalogFeatureVectorCount,
        },
      },
      null,
      2,
    ),
  );
}

if (require.main === module) {
  const run = process.argv.includes("--calibrate")
    ? runCalibration
    : runBenchmark;
  run().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = { calibrationCases, evaluationCases };
