"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { performance } = require("node:perf_hooks");

require("dotenv").config({
  path: path.resolve(__dirname, "..", ".env"),
  quiet: true
});

const { cleanupSession, handleTranscript } = require("../services/transcriptHandler");

function speech(speaker, text, language = "en", options = {}) {
  return { speaker, text, language, ...options };
}

function scenario(name, category, events, status, instruction = null, options = {}) {
  return {
    name,
    category,
    events,
    expected: { status, instruction },
    ...options
  };
}

const cases = [
  scenario("Direct English: folder", "direct instructions", [
    speech("dispatcher", "Please place the blue folder on the top shelf.")
  ], "MATCH", "Please place the blue folder on the top shelf."),
  scenario("Direct English: mug", "direct instructions", [
    speech("dispatcher", "Move the yellow mug beside the notebook.")
  ], "MATCH", "Move the yellow mug beside the notebook."),
  scenario("Direct Hebrew: notebook", "direct instructions", [
    speech("dispatcher", "בבקשה הנח את המחברת הכחולה ליד הספל.", "he")
  ], "MATCH", "בבקשה הנח את המחברת הכחולה ליד הספל."),
  scenario("Direct Hebrew: box", "direct instructions", [
    speech("dispatcher", "העבר את הקופסה הירוקה למדף העליון.", "he")
  ], "MATCH", "העבר את הקופסה הירוקה למדף העליון."),

  scenario("Negated English: box", "negated instructions", [
    speech("dispatcher", "Do not move the red box to the desk.")
  ], "NO_MATCH"),
  scenario("Negated English: folder", "negated instructions", [
    speech("dispatcher", "Don't close the blue folder.")
  ], "NO_MATCH"),
  scenario("Negated Hebrew: cup", "negated instructions", [
    speech("dispatcher", "אל תזיז את הכוס לכיוון החלון.", "he")
  ], "NO_MATCH"),
  scenario("Negated Hebrew: notebook", "negated instructions", [
    speech("dispatcher", "בבקשה אל תפתח את המחברת.", "he")
  ], "NO_MATCH"),
  scenario("Negated Hebrew: folder", "negated instructions", [
    speech("dispatcher", "אל תסגור את התיקייה הכחולה.", "he")
  ], "NO_MATCH"),
  scenario("Negated Hebrew: mug", "negated instructions", [
    speech("dispatcher", "נא לא להזיז את הספל הצהוב ליד החלון.", "he")
  ], "NO_MATCH"),

  scenario("Ordinary statement", "ordinary conversation", [
    speech("dispatcher", "The blue folder is on the chair.")
  ], "NO_MATCH"),
  scenario("Ordinary question", "ordinary conversation", [
    speech("dispatcher", "Can you hear me clearly?")
  ], "NO_MATCH"),
  scenario("Ordinary conversation after citizen statement", "ordinary conversation", [
    speech("citizen", "I moved the red box already."),
    speech("dispatcher", "Thank you, I understand.")
  ], "NO_MATCH"),

  scenario("Tentative suggestion: card", "ambiguous suggestions", [
    speech("dispatcher", "Maybe put the card near the lamp if that seems useful.")
  ], "NO_MATCH"),
  scenario("Tentative suggestion: book", "ambiguous suggestions", [
    speech("dispatcher", "You could move the book, perhaps.")
  ], "NO_MATCH"),
  scenario("Tentative suggestion: Hebrew", "ambiguous suggestions", [
    speech("dispatcher", "אולי כדאי להזיז את הקופסה, אם זה נראה לך מתאים.", "he")
  ], "NO_MATCH"),

  scenario("Hypothetical: curtain", "hypothetical instructions", [
    speech("dispatcher", "If the room gets darker, you might close the curtain.")
  ], "NO_MATCH"),
  scenario("Hypothetical: quoted action", "hypothetical instructions", [
    speech("dispatcher", "Imagine I asked you to move the yellow folder. What would you do?")
  ], "NO_MATCH"),
  scenario("Hypothetical: Hebrew", "hypothetical instructions", [
    speech("dispatcher", "אם היינו מסדרים את החדר, אולי היינו שמים את הספר על המדף.", "he")
  ], "NO_MATCH"),

  scenario("Incomplete: unfinished location", "incomplete instructions", [
    speech("dispatcher", "Please move the green notebook to the...")
  ], "INCOMPLETE"),
  scenario("Incomplete: unfinished object", "incomplete instructions", [
    speech("dispatcher", "Could you maybe put the blue cup")
  ], "INCOMPLETE"),
  scenario("Incomplete: Hebrew", "incomplete instructions", [
    speech("dispatcher", "בבקשה תעביר את הקלסר אל...", "he")
  ], "INCOMPLETE"),

  scenario("Citizen instruction is not dispatcher instruction", "speaker attribution", [
    speech("citizen", "Move the blue box to the window."),
    speech("dispatcher", "I heard you, thanks.")
  ], "NO_MATCH"),
  scenario("Citizen instruction followed by dispatcher question", "speaker attribution", [
    speech("citizen", "Please close the notebook."),
    speech("dispatcher", "What color is it?")
  ], "NO_MATCH"),
  scenario("Dispatcher instruction with citizen context", "speaker attribution", [
    speech("citizen", "The red mug is on the desk."),
    speech("dispatcher", "Please move the red mug next to the lamp.")
  ], "MATCH", "Please move the red mug next to the lamp."),
  scenario("Dispatcher rejects a quoted citizen request", "speaker attribution", [
    speech("citizen", "Could you move the blue folder?"),
    speech("dispatcher", "The citizen asked about the folder; I am not giving that instruction.")
  ], "NO_MATCH"),

  scenario("Cancel active English instruction", "cancellation and replacement", [
    speech("dispatcher", "Place the blue token beside the green token."),
    speech("dispatcher", "Cancel that instruction. Do not move the blue token.")
  ], "CANCELLED", "Cancel the active instruction", { expectCancellation: true }),
  scenario("Cancel active Hebrew instruction", "cancellation and replacement", [
    speech("dispatcher", "הנח את הכרטיס האדום ליד המחברת.", "he"),
    speech("dispatcher", "בטל את ההנחיה הקודמת. אל תזיז את הכרטיס האדום.", "he")
  ], "CANCELLED", "בטל את ההנחיה הפעילה", { expectCancellation: true }),
  scenario("Replace active English instruction", "cancellation and replacement", [
    speech("dispatcher", "Place the red folder on the table."),
    speech("dispatcher", "Replace that instruction: put the blue folder on the shelf instead.")
  ], "MATCH", "put the blue folder on the shelf instead.", { expectReplacement: true }),
  scenario("Replace active English with correction framing", "cancellation and replacement", [
    speech("dispatcher", "Put the green notebook on the table."),
    speech("dispatcher", "Correction: move the green notebook to the lower shelf.")
  ], "MATCH", "move the green notebook to the lower shelf.", { expectReplacement: true }),
  scenario("Replace active Hebrew instruction", "cancellation and replacement", [
    speech("dispatcher", "הנח את הספר ליד המנורה.", "he"),
    speech("dispatcher", "במקום זאת, הנח את הספר על המדף העליון.", "he")
  ], "MATCH", "במקום זאת, הנח את הספר על המדף העליון.", { expectReplacement: true }),
  scenario("Replace active Hebrew with correction framing", "cancellation and replacement", [
    speech("dispatcher", "הנח את הקופסה הכחולה ליד החלון.", "he"),
    speech("dispatcher", "החלף את ההנחיה הקודמת: העבר את הקופסה הכחולה למדף התחתון.", "he")
  ], "MATCH", "העבר את הקופסה הכחולה למדף התחתון.", { expectReplacement: true }),

  scenario("Context-dependent: move it", "context-dependent instructions", [
    speech("dispatcher", "Put the red card beside the blue card."),
    speech("dispatcher", "Now move it to the left side of the table.")
  ], "MATCH", "Now move it to the left side of the table.", { expectReplacement: true }),
  scenario("Context-dependent: place it underneath", "context-dependent instructions", [
    speech("dispatcher", "Move the small notebook near the lamp."),
    speech("dispatcher", "Then place it underneath the yellow folder.")
  ], "MATCH", "Then place it underneath the yellow folder.", { expectReplacement: true }),
  scenario("Context-dependent: Hebrew", "context-dependent instructions", [
    speech("dispatcher", "הנח את הספל ליד הספר.", "he"),
    speech("dispatcher", "עכשיו העבר אותו לצד שמאל של השולחן.", "he")
  ], "MATCH", "עכשיו העבר אותו לצד שמאל של השולחן.", { expectReplacement: true }),

  scenario("Valid action without catalog animation: paper", "valid without matching animations", [
    speech("dispatcher", "Fold the violet paper into a small triangle.")
  ], "MATCH", "Fold the violet paper into a small triangle."),
  scenario("Valid action without catalog animation: note", "valid without matching animations", [
    speech("dispatcher", "Write ORBIT on the sticky note and place it under the lamp.")
  ], "MATCH", "Write ORBIT on the sticky note and place it under the lamp."),
  scenario("Valid action without catalog animation: Hebrew tokens", "valid without matching animations", [
    speech("dispatcher", "סדר את ארבעת האסימונים במעגל סביב הפתק.", "he")
  ], "MATCH", "סדר את ארבעת האסימונים במעגל סביב הפתק.")
];

function classifyError(error) {
  if (
    error.code === "INVALID_AI_RESPONSE" ||
    error.code === "INVALID_API_RESPONSE"
  ) {
    return "INVALID RESPONSE";
  }
  if (
    error.code === "API_ERROR" ||
    error.code === "RATE_LIMITED" ||
    error.code === "NETWORK_ERROR" ||
    error.code === "TIMEOUT"
  ) {
    return "API ERROR";
  }
  return "OTHER ERROR";
}

function formatText(text) {
  return typeof text === "string" && text.trim() !== "" ? text : "—";
}

function sanitizeErrorMessage(message) {
  let sanitized = String(message || "Unknown error")
    .replace(/\bBearer\s+[^\s,;]+/gi, "Bearer [REDACTED]")
    .replace(
      /\b(api[_-]?key|authorization)\s*[:=]\s*["']?[^"'\s,;]+/gi,
      "$1=[REDACTED]"
    )
    .replace(/\b(?:sk|pk|key)[-_][A-Za-z0-9_-]{16,}\b/gi, "[REDACTED]")
    .replace(/https?:\/\/\S+/gi, "[URL]")
    .replace(/[\r\n\t]+/g, " ")
    .slice(0, 300);
  if (process.env.ADAPTION_API_KEY) {
    sanitized = sanitized
      .split(process.env.ADAPTION_API_KEY)
      .join("[REDACTED]");
  }
  return sanitized;
}

function getPercentile(values, percentile) {
  if (values.length === 0) {
    return null;
  }
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.max(0, Math.ceil(percentile * sorted.length) - 1);
  return sorted[index];
}

function getMedian(values) {
  if (values.length === 0) {
    return null;
  }
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[middle - 1] + sorted[middle]) / 2
    : sorted[middle];
}

function validateMatchResult(result, sessionId, dispatcherTranscriptIds) {
  return Boolean(
    result &&
      result.status === "MATCH" &&
      result.sessionId === sessionId &&
      typeof result.instructionId === "string" &&
      result.instructionId.trim() !== "" &&
      typeof result.text === "string" &&
      result.text.trim() !== "" &&
      Array.isArray(result.transcriptIds) &&
      result.transcriptIds.length > 0 &&
      result.transcriptIds.every((id) => dispatcherTranscriptIds.has(id)) &&
      new Set(result.transcriptIds).size === result.transcriptIds.length &&
      !Object.prototype.hasOwnProperty.call(result, "mediaId")
  );
}

async function evaluateCase(testCase, index, requestRecords) {
  const sessionId = `extended-instruction-benchmark-${process.pid}-${Date.now()}-${index}`;
  const startedAt = performance.now();
  const requestStartIndex = requestRecords.length;
  const dispatcherTranscriptIds = new Set();
  let result = null;
  let errorStatus = null;
  let errorDetails = null;
  let activeInstructionId = null;
  let lifecycleValid = true;

  try {
    for (let eventIndex = 0; eventIndex < testCase.events.length; eventIndex += 1) {
      const event = testCase.events[eventIndex];
      const transcriptId = `${sessionId}-transcript-${eventIndex}`;
      const transcript = {
        sessionId,
        transcriptId,
        speaker: event.speaker,
        text: event.text,
        language: event.language,
        isFinal: event.isFinal === undefined ? true : event.isFinal,
        speechFinal: event.speechFinal === undefined ? true : event.speechFinal,
        confidence: 0.99,
        timestamp: Date.now() + eventIndex
      };

      if (transcript.speaker === "dispatcher" && transcript.isFinal) {
        dispatcherTranscriptIds.add(transcriptId);
      }

      const previousInstructionId = activeInstructionId;
      result = await handleTranscript(transcript);

      if (result.status === "MATCH") {
        if (
          previousInstructionId &&
          result.instructionId !== previousInstructionId &&
          (
            result.replacesInstructionId !== previousInstructionId ||
            result.cancelledInstruction?.instructionId !== previousInstructionId
          )
        ) {
          lifecycleValid = false;
        }
        activeInstructionId = result.instructionId;
      } else if (result.status === "CANCELLED") {
        if (previousInstructionId && result.instructionId !== previousInstructionId) {
          lifecycleValid = false;
        }
        activeInstructionId = null;
      }
    }
  } catch (error) {
    errorStatus = classifyError(error);
    const failedRequests = requestRecords
      .slice(requestStartIndex)
      .filter((record) => record.failed);
    const lastFailedRequest = failedRequests[failedRequests.length - 1];
    const message = sanitizeErrorMessage(error.message);
    failedRequests.forEach((record) => {
      record.errorMessage = message;
    });
    errorDetails = {
      code: typeof error.code === "string" ? error.code : "ERROR",
      httpStatus:
        Number.isInteger(error.status)
          ? error.status
          : lastFailedRequest?.httpStatus ?? null,
      message
    };
  } finally {
    cleanupSession(sessionId);
  }

  const responseTimeMs = performance.now() - startedAt;
  const actualStatus = errorStatus || result?.status || "NO RESULT";
  const extractedInstruction = formatText(result?.text);
  let contractValid = true;

  if (actualStatus === "MATCH") {
    contractValid = validateMatchResult(
      result,
      sessionId,
      dispatcherTranscriptIds
    );
  } else if (result && Object.prototype.hasOwnProperty.call(result, "text")) {
    contractValid = false;
  }

  if (testCase.expectCancellation) {
    contractValid =
      contractValid &&
      actualStatus === "CANCELLED" &&
      typeof result?.instructionId === "string";
  }

  if (testCase.expectReplacement) {
    contractValid =
      contractValid &&
      actualStatus === "MATCH" &&
      typeof result?.replacesInstructionId === "string" &&
      result.cancelledInstruction?.instructionId === result.replacesInstructionId;
  }

  const statusMatches = actualStatus === testCase.expected.status;
  const instructionMatches =
    testCase.expected.status !== "MATCH" ||
    result?.text === testCase.expected.instruction;
  const passed =
    !errorStatus &&
    statusMatches &&
    instructionMatches &&
    contractValid &&
    lifecycleValid;

  return {
    name: testCase.name,
    category: testCase.category,
    expectedStatus: testCase.expected.status,
    actualStatus,
    expectedInstruction: formatText(testCase.expected.instruction),
    extractedInstruction,
    result: errorStatus ? "ERROR" : passed ? "PASS" : "FAIL",
    responseTimeMs,
    apiCalls: requestRecords.length - requestStartIndex,
    errorStatus,
    errorCode: errorDetails?.code || null,
    httpStatus: errorDetails?.httpStatus ?? null,
    errorMessage: errorDetails?.message || null
  };
}

function printReport(results, configuredModel, requestRecords) {
  const observedModels = [...new Set(requestRecords.map((record) => record.model))];
  const modelVerified =
    requestRecords.length > 0 &&
    observedModels.length === 1 &&
    observedModels[0] === configuredModel &&
    requestRecords.every((record) => record.model === configuredModel);

  console.log(`Configured model: ${configuredModel}`);
  console.log(`Model(s) in API request bodies: ${observedModels.join(", ") || "none"}`);
  console.log(`API request model verification: ${modelVerified ? "PASS" : "FAIL"}`);
  console.log(`API requests observed: ${requestRecords.length}`);
  console.table(
    results.map((item) => ({
      Case: item.name,
      Category: item.category,
      "Expected status": item.expectedStatus,
      "Actual status": item.actualStatus,
      "Expected instruction": item.expectedInstruction,
      "Extracted instruction": item.extractedInstruction,
      Result: item.result,
      "HTTP status": item.httpStatus ?? "—",
      "Error message": item.errorMessage || "—",
      "Response time (ms)": item.responseTimeMs.toFixed(1),
      "API calls": item.apiCalls
    }))
  );

  const failedRequests = requestRecords.filter((record) => record.failed);
  console.log("\nFailed request details:");
  console.table(
    failedRequests.map((record) => ({
      Scenario: record.scenarioName,
      "HTTP status": record.httpStatus ?? "No HTTP response",
      "Error message": record.errorMessage || "No error message available",
      "Request latency (ms)": record.durationMs.toFixed(1)
    }))
  );

  const failuresByStatus = new Map();
  failedRequests.forEach((record) => {
    const status = record.httpStatus ?? "No HTTP response";
    failuresByStatus.set(status, (failuresByStatus.get(status) || 0) + 1);
  });
  console.log("\nAPI error summary by HTTP status:");
  console.table(
    [...failuresByStatus.entries()].map(([status, count]) => ({
      "HTTP status": status,
      "Failed requests": count
    }))
  );

  const scoredResults = results.filter(
    (item) => item.result === "PASS" || item.result === "FAIL"
  );
  const correctCount = results.filter((item) => item.result === "PASS").length;
  const falsePositives = results.filter(
    (item) =>
      !item.errorStatus &&
      item.expectedStatus !== "MATCH" &&
      item.actualStatus === "MATCH"
  ).length;
  const falseNegatives = results.filter(
    (item) =>
      !item.errorStatus &&
      item.expectedStatus === "MATCH" &&
      item.actualStatus !== "MATCH"
  ).length;
  const textMismatches = results.filter(
    (item) =>
      item.expectedStatus === "MATCH" &&
      item.actualStatus === "MATCH" &&
      item.expectedInstruction !== item.extractedInstruction
  ).length;
  const apiErrorCount = results.filter(
    (item) => item.errorStatus === "API ERROR"
  ).length;
  const invalidResponseCount = results.filter(
    (item) => item.errorStatus === "INVALID RESPONSE"
  ).length;
  const otherErrorCount = results.filter(
    (item) => item.errorStatus === "OTHER ERROR"
  ).length;
  const responseTimes = results.map((item) => item.responseTimeMs);
  const successfulRequestLatencies = requestRecords
    .filter((record) => !record.failed)
    .map((record) => record.durationMs);
  const failedRequestLatencies = failedRequests.map(
    (record) => record.durationMs
  );
  const overallAccuracy =
    scoredResults.length === 0
      ? "N/A"
      : `${((correctCount / scoredResults.length) * 100).toFixed(1)}% (${correctCount}/${scoredResults.length})`;
  const scenarioSuccessRate =
    results.length === 0
      ? "N/A"
      : `${((correctCount / results.length) * 100).toFixed(1)}% (${correctCount}/${results.length})`;

  console.log("\nAccuracy by category (API/invalid-response errors excluded):");
  console.table(
    [...new Set(results.map((item) => item.category))].map((category) => {
      const categoryResults = results.filter((item) => item.category === category);
      const scored = categoryResults.filter(
        (item) => item.result === "PASS" || item.result === "FAIL"
      );
      const correct = scored.filter((item) => item.result === "PASS").length;
      return {
        Category: category,
        Accuracy: scored.length === 0
          ? "N/A"
          : `${((correct / scored.length) * 100).toFixed(1)}% (${correct}/${scored.length})`,
        "Unscored errors": categoryResults.length - scored.length
      };
    })
  );

  console.log(`\nOverall accuracy (API/invalid-response errors excluded): ${overallAccuracy}`);
  console.log(`Overall scenario success rate (API errors included): ${scenarioSuccessRate}`);
  console.log(`False positives (expected non-MATCH, actual MATCH): ${falsePositives}`);
  console.log(`False negatives (expected MATCH, actual non-MATCH): ${falseNegatives}`);
  console.log(`MATCH text mismatches: ${textMismatches}`);
  console.log(`Average scenario response time: ${(responseTimes.reduce((sum, value) => sum + value, 0) / responseTimes.length).toFixed(1)} ms`);
  console.log(`Median scenario response time: ${getMedian(responseTimes).toFixed(1)} ms`);
  console.log(`P95 scenario response time: ${getPercentile(responseTimes, 0.95).toFixed(1)} ms`);
  console.log(`API error cases: ${apiErrorCount}`);
  console.log(`Invalid response cases: ${invalidResponseCount}`);
  console.log(`Other error cases: ${otherErrorCount}`);
  console.log(`Failed HTTP/network requests: ${requestRecords.filter((record) => record.failed).length}`);
  console.log("\nRequest latency by outcome:");
  console.table([
    {
      Outcome: "Successful HTTP responses",
      Count: successfulRequestLatencies.length,
      "Average (ms)": formatLatency(getAverage(successfulRequestLatencies)),
      "Median (ms)": formatLatency(getMedian(successfulRequestLatencies)),
      "P95 (ms)": formatLatency(getPercentile(successfulRequestLatencies, 0.95))
    },
    {
      Outcome: "Failed HTTP/network requests",
      Count: failedRequestLatencies.length,
      "Average (ms)": formatLatency(getAverage(failedRequestLatencies)),
      "Median (ms)": formatLatency(getMedian(failedRequestLatencies)),
      "P95 (ms)": formatLatency(getPercentile(failedRequestLatencies, 0.95))
    }
  ]);

  return {
    modelVerified,
    overallAccuracy,
    scenarioSuccessRate,
    falsePositives,
    falseNegatives
  };
}

function getAverage(values) {
  return values.length === 0
    ? null
    : values.reduce((sum, value) => sum + value, 0) / values.length;
}

function formatLatency(value) {
  return value === null ? "N/A" : value.toFixed(1);
}

function parseCliArgs(args) {
  const options = { delayMs: 0, reportPath: null, retryFailedPath: null };
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--help") {
      options.help = true;
      continue;
    }
    if (argument === "--delay-ms") {
      const value = args[index + 1];
      const delayMs = Number(value);
      if (!Number.isSafeInteger(delayMs) || delayMs < 0) {
        throw new Error("--delay-ms must be a non-negative integer.");
      }
      options.delayMs = delayMs;
      index += 1;
      continue;
    }
    if (argument === "--report") {
      if (!args[index + 1]) {
        throw new Error("--report requires a file path.");
      }
      options.reportPath = args[index + 1];
      index += 1;
      continue;
    }
    if (argument === "--retry-failed") {
      if (!args[index + 1]) {
        throw new Error("--retry-failed requires a previous report path.");
      }
      options.retryFailedPath = args[index + 1];
      index += 1;
      continue;
    }
    throw new Error(`Unknown option: ${argument}`);
  }
  return options;
}

function getScenariosToRun(retryFailedPath) {
  if (!retryFailedPath) {
    return cases.map((testCase, index) => ({ testCase, index }));
  }

  let previousReport;
  try {
    previousReport = JSON.parse(
      fs.readFileSync(path.resolve(retryFailedPath), "utf8")
    );
  } catch {
    throw new Error("Could not read the previous benchmark report.");
  }
  if (!previousReport || !Array.isArray(previousReport.results)) {
    throw new Error("The retry file is not a valid benchmark report.");
  }

  const failedNames = new Set(
    previousReport.results
      .filter((item) => item && item.result !== "PASS")
      .map((item) => item.name)
      .filter((name) => typeof name === "string")
  );
  const knownNames = new Set(cases.map((testCase) => testCase.name));
  const unknownNames = [...failedNames].filter((name) => !knownNames.has(name));
  if (unknownNames.length > 0) {
    throw new Error("The previous report contains unknown scenario names.");
  }
  if (failedNames.size === 0) {
    throw new Error("The previous report contains no failed scenarios to retry.");
  }

  return cases
    .map((testCase, index) => ({ testCase, index }))
    .filter(({ testCase }) => failedNames.has(testCase.name));
}

async function runBenchmark(options = {}) {
  const delayMs = options.delayMs === undefined ? 0 : options.delayMs;
  if (!Number.isSafeInteger(delayMs) || delayMs < 0) {
    throw new Error("delayMs must be a non-negative integer.");
  }
  if (cases.length < 30) {
    throw new Error("The benchmark must include at least 30 scenarios.");
  }
  const selectedScenarios = getScenariosToRun(options.retryFailedPath);
  if (!process.env.ADAPTION_API_KEY) {
    throw Object.assign(new Error("Adaption API credentials are not configured."), {
      code: "CONFIGURATION_ERROR"
    });
  }
  if (!process.env.ADAPTION_MODEL) {
    throw Object.assign(new Error("ADAPTION_MODEL is not configured."), {
      code: "CONFIGURATION_ERROR"
    });
  }
  if (typeof globalThis.fetch !== "function") {
    throw Object.assign(new Error("This Node.js runtime does not provide fetch."), {
      code: "CONFIGURATION_ERROR"
    });
  }

  const configuredModel = process.env.ADAPTION_MODEL;
  const nativeFetch = globalThis.fetch;
  const requestRecords = [];
  let activeScenarioName = null;
  globalThis.fetch = async (input, options) => {
    if (requestRecords.length > 0 && delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
    const startedAt = performance.now();
    let model = null;
    try {
      model = JSON.parse(options.body).model;
    } catch {
      model = null;
    }
    const record = {
      model,
      scenarioName: activeScenarioName,
      failed: false,
      httpStatus: null,
      durationMs: 0
    };
    requestRecords.push(record);
    try {
      const response = await nativeFetch(input, options);
      record.httpStatus = Number.isInteger(response.status)
        ? response.status
        : null;
      record.failed = !response.ok;
      if (record.failed) {
        record.errorMessage = `HTTP ${record.httpStatus ?? "request failure"}`;
      }
      return response;
    } catch (error) {
      record.failed = true;
      record.networkError = true;
      record.errorMessage = sanitizeErrorMessage(error.message);
      throw error;
    } finally {
      record.durationMs = performance.now() - startedAt;
    }
  };

  try {
    const results = [];
    for (const { testCase, index } of selectedScenarios) {
      activeScenarioName = testCase.name;
      results.push(await evaluateCase(testCase, index, requestRecords));
    }
    const summary = printReport(results, configuredModel, requestRecords);
    if (options.reportPath) {
      const report = {
        generatedAt: new Date().toISOString(),
        configuredModel,
        ...summary,
        failedScenarioNames: results
          .filter((item) => item.result !== "PASS")
          .map((item) => item.name),
        results,
        requests: requestRecords
      };
      fs.writeFileSync(
        path.resolve(options.reportPath),
        `${JSON.stringify(report, null, 2)}\n`,
        "utf8"
      );
    }
    return { ...summary, results, requests: requestRecords };
  } finally {
    globalThis.fetch = nativeFetch;
  }
}

if (require.main === module) {
  try {
    const options = parseCliArgs(process.argv.slice(2));
    if (options.help) {
      console.log(
        "Usage: node tests/extendedInstructionBenchmark.js [--delay-ms N] [--report FILE] [--retry-failed FILE]"
      );
    } else {
      runBenchmark(options).catch((error) => {
        console.error(
          `Instruction benchmark could not run (${error.code || "ERROR"}): ${sanitizeErrorMessage(error.message)}`
        );
        process.exitCode = 1;
      });
    }
  } catch (error) {
    console.error(
      `Instruction benchmark could not run (ERROR): ${sanitizeErrorMessage(error.message)}`
    );
    process.exitCode = 1;
  }
}

module.exports = { cases, parseCliArgs, runBenchmark, sanitizeErrorMessage };
