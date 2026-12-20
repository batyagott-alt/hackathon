const path = require("path");
const { performance } = require("node:perf_hooks");
require("dotenv").config({
  path: path.resolve(__dirname, "..", ".env"),
  quiet: true
});

const { addMessage, clearHistory } = require("../services/contextService");
const { detectInstruction, sendToAI } = require("../services/aiService");
const { cases } = require("./aiInstructionIntegration");

const MODELS = [
  "gemma-4-31b-it",
  "gemma-4-26b-a4b-it",
  "glm-5.3-flash",
  "qwen3.5-397b",
  "deepseek-v4.1-flash-1017"
];

function getErrorMessage(error) {
  return error && typeof error.message === "string" ? error.message : "";
}

function classifyError(error) {
  const message = getErrorMessage(error);

  if (
    error.code === "INVALID_AI_RESPONSE" ||
    error.code === "INVALID_API_RESPONSE" ||
    error instanceof SyntaxError ||
    message === "Adaption API returned an invalid JSON response." ||
    message === "Adaption API returned a response without message content." ||
    message === "Adaption API returned an empty connection response."
  ) {
    return "invalid";
  }

  if (
    error.code === "API_ERROR" ||
    error.code === "RATE_LIMITED" ||
    error.code === "NETWORK_ERROR" ||
    error.code === "TIMEOUT" ||
    error.code === "HTTP_ERROR"
  ) {
    return "api";
  }

  if (error.code === "STALE_CONTEXT") {
    return "stale";
  }

  if (
    /^Adaption API request failed with HTTP \d+/.test(message) ||
    (error instanceof TypeError && message === "fetch failed")
  ) {
    return "api";
  }

  return "setup";
}

function getSafeErrorLabel(error) {
  const message = getErrorMessage(error);
  const httpStatus = message.match(/HTTP (\d+)/);
  if (httpStatus) {
    return `HTTP ${httpStatus[1]}`;
  }
  if (classifyError(error) === "invalid") {
    return "Invalid response";
  }
  if (classifyError(error) === "setup") {
    return "Setup error";
  }
  return "Network error";
}

async function checkModelConnection() {
  const response = await sendToAI([
    {
      role: "user",
      content: "Reply with the single word OK."
    }
  ]);

  if (response.trim() === "") {
    throw new Error("Adaption API returned an empty connection response.");
  }
}

function createModelResult(model) {
  return {
    model,
    connection: "Not tested",
    accuracy: "N/A",
    falsePositives: 0,
    falseNegatives: 0,
    apiErrors: 0,
    invalidResponses: 0,
    staleContexts: 0,
    setupErrors: 0,
    averageResponseTime: "N/A",
    totalTests: `0/${cases.length}`
  };
}

async function runModelTests(modelResult) {
  const outcomes = [];
  const responseTimes = [];

  for (let index = 0; index < cases.length; index += 1) {
    const testCase = cases[index];
    const sessionId = `model-benchmark-${Date.now()}-${index}`;
    let outcome = null;
    const startedAt = performance.now();

    try {
      for (const message of testCase.messages) {
        addMessage(sessionId, message);
      }

      const result = await detectInstruction(sessionId);
      if (result === null) {
        outcome = {
          expectedMediaId: testCase.expectedMediaId,
          actualMediaId: null
        };
      } else if (
        result &&
        typeof result === "object" &&
        result.sessionId === sessionId &&
        typeof result.mediaId === "string" &&
        typeof result.text === "string" &&
        result.text.trim() !== ""
      ) {
        outcome = {
          expectedMediaId: testCase.expectedMediaId,
          actualMediaId: result.mediaId
        };
      } else {
        modelResult.invalidResponses += 1;
      }
    } catch (error) {
      const errorType = classifyError(error);
      if (errorType === "api") {
        modelResult.apiErrors += 1;
      } else if (errorType === "invalid") {
        modelResult.invalidResponses += 1;
      } else if (errorType === "stale") {
        modelResult.staleContexts += 1;
      } else {
        modelResult.setupErrors += 1;
      }
    } finally {
      responseTimes.push(performance.now() - startedAt);
      clearHistory(sessionId);
    }

    if (outcome) {
      outcomes.push(outcome);
    }
  }

  for (const outcome of outcomes) {
    if (
      outcome.expectedMediaId === null &&
      outcome.actualMediaId !== null
    ) {
      modelResult.falsePositives += 1;
    }
    if (
      outcome.expectedMediaId !== null &&
      outcome.actualMediaId === null
    ) {
      modelResult.falseNegatives += 1;
    }
  }

  const correctCount = outcomes.filter(
    (outcome) => outcome.expectedMediaId === outcome.actualMediaId
  ).length;
  modelResult.accuracy =
    outcomes.length === 0
      ? "N/A"
      : `${((correctCount / outcomes.length) * 100).toFixed(1)}% (${correctCount}/${outcomes.length})`;
  modelResult.averageResponseTime =
    responseTimes.length === 0
      ? "N/A"
      : `${(
          responseTimes.reduce((total, responseTime) => total + responseTime, 0) /
          responseTimes.length
        ).toFixed(1)} ms`;
  modelResult.totalTests = `${cases.length}/${cases.length}`;
}

async function benchmarkModel(model) {
  const modelResult = createModelResult(model);
  process.env.ADAPTION_MODEL = model;

  try {
    await checkModelConnection();
  } catch (error) {
    const errorType = classifyError(error);
    modelResult.connection = `Skipped (${getSafeErrorLabel(error)})`;
    if (errorType === "api") {
      modelResult.apiErrors += 1;
    } else if (errorType === "invalid") {
      modelResult.invalidResponses += 1;
    } else {
      modelResult.setupErrors += 1;
    }
    return modelResult;
  }

  modelResult.connection = "Connected";
  await runModelTests(modelResult);
  return modelResult;
}

function printComparisonTable(results) {
  const headers = [
    "Model",
    "Connection",
    "Accuracy",
    "False positives",
    "False negatives",
    "API errors",
    "Invalid responses",
    "Stale contexts",
    "Setup errors",
    "Average test response time",
    "Tests"
  ];
  const rows = results.map((result) => [
    result.model,
    result.connection,
    result.accuracy,
    String(result.falsePositives),
    String(result.falseNegatives),
    String(result.apiErrors),
    String(result.invalidResponses),
    String(result.staleContexts),
    String(result.setupErrors),
    result.averageResponseTime,
    result.totalTests
  ]);
  const widths = headers.map((header, index) =>
    Math.max(header.length, ...rows.map((row) => row[index].length))
  );
  const border = `+${widths.map((width) => "-".repeat(width + 2)).join("+")}+`;
  const formatRow = (row) =>
    `| ${row.map((cell, index) => cell.padEnd(widths[index])).join(" | ")} |`;

  console.log(border);
  console.log(formatRow(headers));
  console.log(border);
  for (const row of rows) {
    console.log(formatRow(row));
  }
  console.log(border);
  console.log(
    "Accuracy is calculated from valid predictions only; API, setup, invalid-response, and stale-context results are excluded."
  );
  console.log(
    "Invalid model JSON returned as null by detectInstruction cannot be distinguished from a genuine no-match result."
  );
}

async function runBenchmark() {
  const originalModel = process.env.ADAPTION_MODEL;

  try {
    if (!process.env.ADAPTION_API_KEY) {
      throw new Error("ADAPTION_API_KEY is not configured in server/.env");
    }

    const results = [];
    for (const model of MODELS) {
      results.push(await benchmarkModel(model));
    }

    printComparisonTable(results);
    return results;
  } finally {
    if (originalModel === undefined) {
      delete process.env.ADAPTION_MODEL;
    } else {
      process.env.ADAPTION_MODEL = originalModel;
    }
  }
}

if (require.main === module) {
  runBenchmark().catch((error) => {
    console.error(`Model benchmark failed: ${getSafeErrorLabel(error)}`);
    process.exitCode = 1;
  });
}

module.exports = { runBenchmark, MODELS };
