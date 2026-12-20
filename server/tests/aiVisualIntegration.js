const fs = require("node:fs/promises");
const path = require("node:path");
const { performance } = require("node:perf_hooks");

require("dotenv").config({
  path: path.resolve(__dirname, "..", ".env"),
  quiet: true
});

const { handleTranscript, cleanupSession } = require("../services/transcriptHandler");
const { matchVisualInstruction } = require("../services/visualMatchingService");

const SERVER_ROOT = path.resolve(__dirname, "..");
const CATALOG_PATH = path.join(SERVER_ROOT, "data", "mediaCatalog.json");
const GEMMA_MODEL = "gemma-4-31b-it";

const cases = [
  {
    name: "Direct instruction",
    events: [
      { speaker: "dispatcher", text: "Open the link on your phone.", language: "en" }
    ],
    expectedMediaId: "demo-phone-link",
    expectedStatus: "MATCH"
  },
  {
    name: "Split instruction",
    events: [
      {
        speaker: "dispatcher",
        text: "Please raise",
        language: "en",
        speechFinal: false
      },
      { speaker: "dispatcher", text: "your hand.", language: "en" }
    ],
    expectedMediaId: "demo-raise-hand",
    expectedStatus: "MATCH"
  },
  {
    name: "Paraphrased instruction",
    events: [
      {
        speaker: "dispatcher",
        text: "Please lift one of your hands.",
        language: "en"
      }
    ],
    expectedMediaId: "demo-raise-hand",
    expectedStatus: "MATCH"
  },
  {
    name: "Ambiguous suggestion",
    events: [
      {
        speaker: "dispatcher",
        text: "Maybe move a little to the right if that seems best.",
        language: "en"
      }
    ],
    expectedMediaId: null,
    expectedStatus: "NO_MATCH"
  },
  {
    name: "Incomplete dispatcher utterance",
    events: [
      { speaker: "dispatcher", text: "Could you...", language: "en" }
    ],
    expectedMediaId: null,
    expectedStatus: "INCOMPLETE"
  },
  {
    name: "Canceled instruction",
    events: [
      { speaker: "dispatcher", text: "Please sit down on the chair.", language: "en" },
      {
        speaker: "dispatcher",
        text: "Cancel that instruction. Do not sit down.",
        language: "en"
      }
    ],
    expectedMediaId: null,
    expectedStatus: "CANCELLED",
    expectCancellation: true
  },
  {
    name: "Instruction spoken by citizen",
    events: [
      { speaker: "citizen", text: "Please raise your hand.", language: "en" }
    ],
    expectedMediaId: null,
    expectedStatus: "INCOMPLETE"
  }
];

function classifyError(error) {
  if (
    error.code === "INVALID_AI_RESPONSE" ||
    error.code === "INVALID_API_RESPONSE"
  ) {
    return "INVALID RESPONSE";
  }
  if (error.code === "STALE_CONTEXT") {
    return "STALE CONTEXT";
  }
  if (
    error.code === "API_ERROR" ||
    error.code === "RATE_LIMITED" ||
    error.code === "NETWORK_ERROR" ||
    error.code === "TIMEOUT"
  ) {
    return "API ERROR";
  }
  return "ERROR";
}

async function loadCatalogItems() {
  const contents = await fs.readFile(CATALOG_PATH, "utf8");
  const catalog = JSON.parse(contents);
  if (!catalog || !Array.isArray(catalog.items)) {
    throw new TypeError("mediaCatalog.json must contain an items array.");
  }

  return new Map(
    catalog.items
      .filter((item) => item && typeof item.id === "string")
      .map((item) => [item.id, item])
  );
}

function validateExpectedMediaIds(catalogItems) {
  for (const testCase of cases) {
    if (testCase.expectedMediaId === null) {
      continue;
    }

    const item = catalogItems.get(testCase.expectedMediaId);
    if (!item) {
      throw new Error(
        `Expected media ID is missing from mediaCatalog.json: ${testCase.expectedMediaId}`
      );
    }
    if (item.isDemo !== true || item.approved !== false) {
      throw new Error(
        `Integration scenarios require unapproved demo media: ${testCase.expectedMediaId}`
      );
    }
  }
}

function validateInstructionResult(result, sessionId, knownTranscriptIds) {
  if (
    !result ||
    result.status !== "MATCH" ||
    result.sessionId !== sessionId ||
    typeof result.instructionId !== "string" ||
    result.instructionId.trim() === "" ||
    !Array.isArray(result.transcriptIds) ||
    result.transcriptIds.length === 0 ||
    !result.transcriptIds.every(
      (transcriptId) =>
        typeof transcriptId === "string" &&
        knownTranscriptIds.has(transcriptId)
    ) ||
    new Set(result.transcriptIds).size !== result.transcriptIds.length ||
    typeof result.text !== "string" ||
    result.text.trim() === ""
  ) {
    throw new Error("handleTranscript returned an invalid instruction result.");
  }
}

function validateCancellation(
  result,
  activeInstruction,
  cancellationTranscriptIds
) {
  return (
    result.status === "CANCELLED" &&
    typeof activeInstruction?.instructionId === "string" &&
    result.instructionId === activeInstruction.instructionId &&
    Array.isArray(result.transcriptIds) &&
    result.transcriptIds.length > 0 &&
    result.transcriptIds.every((transcriptId) =>
      activeInstruction.transcriptIds.includes(transcriptId)
    ) &&
    Array.isArray(result.cancellationTranscriptIds) &&
    result.cancellationTranscriptIds.length > 0 &&
    result.cancellationTranscriptIds.every((transcriptId) =>
      cancellationTranscriptIds.has(transcriptId)
    )
  );
}

async function evaluateCase(testCase, index, catalogItems) {
  const sessionId = `ai-visual-integration-${process.pid}-${Date.now()}-${index}`;
  const startedAt = performance.now();
  const knownTranscriptIds = new Set();
  const suggestions = [];
  let activeInstruction = null;
  let currentDispatcherUtteranceTranscriptIds = [];
  let cancellationVerified = !testCase.expectCancellation;
  let aiExtractionTimeMs = 0;
  let visualMatchingTimeMs = 0;
  let finalStatus = "ERROR";
  let errorStatus = null;
  let actualAIStatus = "NOT RUN";
  let errorDetails = "None";

  try {
    for (let eventIndex = 0; eventIndex < testCase.events.length; eventIndex += 1) {
      const event = testCase.events[eventIndex];
      const transcriptId = `${sessionId}-transcript-${eventIndex}`;
      const isFinal = event.isFinal === undefined ? true : event.isFinal;
      const speechFinal =
        event.speechFinal === undefined ? true : event.speechFinal;
      if (event.speaker === "dispatcher" && isFinal) {
        knownTranscriptIds.add(transcriptId);
      }

      const input = {
        sessionId,
        transcriptId,
        speaker: event.speaker,
        text: event.text,
        language: event.language,
        isFinal,
        speechFinal,
        confidence: 0.98,
        timestamp: Date.now() + eventIndex
      };

      const analysisStartedAt = performance.now();
      if (event.speaker === "dispatcher" && isFinal && event.text.trim()) {
        currentDispatcherUtteranceTranscriptIds.push(transcriptId);
      }

      const suggestionCountBeforeAnalysis = suggestions.length;
      let result;
      try {
        result = await handleTranscript(input);
      } catch (error) {
        if (suggestions.length !== suggestionCountBeforeAnalysis) {
          throw new Error(
            "An analysis error unexpectedly produced a visual suggestion."
          );
        }
        throw error;
      }
      actualAIStatus = result.status;
      if (event.speaker === "dispatcher" && isFinal && speechFinal) {
        aiExtractionTimeMs += performance.now() - analysisStartedAt;
      }

      if (result.status === "MATCH") {
        validateInstructionResult(result, sessionId, knownTranscriptIds);
        const previousInstruction = activeInstruction;

        const visualStartedAt = performance.now();
        const visualResult = await matchVisualInstruction({
          sessionId: result.sessionId,
          instructionId: result.instructionId,
          text: result.text
        });
        visualMatchingTimeMs += performance.now() - visualStartedAt;

        if (visualResult !== null) {
          if (
            visualResult.sessionId !== result.sessionId ||
            visualResult.instructionId !== result.instructionId ||
            !catalogItems.has(visualResult.mediaId) ||
            catalogItems.get(visualResult.mediaId).isDemo !== true ||
            catalogItems.get(visualResult.mediaId).approved !== false
          ) {
            throw new Error(
              "Visual matching result does not match the source instruction."
            );
          }

          suggestions.push({
            sessionId: result.sessionId,
            instructionId: result.instructionId,
            transcriptIds: [...result.transcriptIds],
            mediaId: visualResult.mediaId,
            approved: false
          });
        }

        if (result.cancelledInstruction) {
          if (
            !previousInstruction ||
            result.cancelledInstruction.sessionId !== sessionId ||
            result.cancelledInstruction.instructionId !==
              previousInstruction.instructionId ||
            result.replacesInstructionId !== previousInstruction.instructionId ||
            !result.cancelledInstruction.transcriptIds.every((transcriptId) =>
              previousInstruction.transcriptIds.includes(transcriptId)
            )
          ) {
            throw new Error(
              "Replacement result does not cancel the previous instruction."
            );
          }
        }

        activeInstruction = {
          instructionId: result.instructionId,
          transcriptIds: [...result.transcriptIds]
        };
        finalStatus = "MATCH";
      } else if (result.status === "CANCELLED") {
        const cancellationTranscriptIds = new Set(
          currentDispatcherUtteranceTranscriptIds
        );
        cancellationVerified = validateCancellation(
          result,
          activeInstruction,
          cancellationTranscriptIds
        );
        if (!cancellationVerified) {
          throw new Error("Cancellation result targets the wrong instruction.");
        }
        activeInstruction = null;
        finalStatus = "CANCELLED";
        currentDispatcherUtteranceTranscriptIds = [];
      } else {
        if (result.status !== "NO_MATCH" && result.status !== "INCOMPLETE") {
          throw new Error(`Unsupported analysis status: ${result.status}`);
        }
        if (suggestions.length !== suggestionCountBeforeAnalysis) {
          throw new Error(
            `${result.status} unexpectedly produced a visual suggestion.`
          );
        }
        finalStatus = result.status;
      }
      if (event.speaker === "dispatcher" && isFinal && speechFinal) {
        currentDispatcherUtteranceTranscriptIds = [];
      }
    }
  } catch (error) {
    errorStatus = classifyError(error);
    finalStatus = errorStatus;
    if (actualAIStatus === "NOT RUN") {
      actualAIStatus = "ERROR";
    }
    const apiKey = process.env.ADAPTION_API_KEY;
    const message =
      typeof error.message === "string" ? error.message : String(error);
    const safeMessage =
      apiKey && message.includes(apiKey)
        ? message.split(apiKey).join("[REDACTED]")
        : message;
    errorDetails = `${errorStatus}: ${safeMessage}`;
  } finally {
    cleanupSession(sessionId);
  }

  const actualMediaId =
    finalStatus === "CANCELLED"
      ? null
      : suggestions.length
        ? suggestions[suggestions.length - 1].mediaId
        : null;
  const suggestionProvenanceValid = suggestions.every(
    (suggestion) =>
      suggestion.sessionId === sessionId &&
      suggestion.instructionId &&
      suggestion.transcriptIds.length > 0 &&
      suggestion.transcriptIds.every((transcriptId) =>
        knownTranscriptIds.has(transcriptId)
      ) &&
      suggestion.approved === false
  );
  const expectedStatusMatched =
    finalStatus === testCase.expectedStatus &&
    (testCase.expectCancellation ? cancellationVerified : true);
  const expectedMediaMatched = actualMediaId === testCase.expectedMediaId;
  const passed =
    errorStatus === null &&
    expectedStatusMatched &&
    expectedMediaMatched &&
    suggestionProvenanceValid;

  return {
    name: testCase.name,
    expectedAIStatus: testCase.expectedStatus,
    actualAIStatus,
    errorDetails,
    expectedMediaId: testCase.expectedMediaId || "No match",
    actualMediaId: actualMediaId || "No match",
    status: passed ? "PASS" : "FAIL",
    aiExtractionTimeMs,
    visualMatchingTimeMs,
    totalResponseTimeMs: performance.now() - startedAt,
    details: errorStatus || finalStatus
  };
}

function printResultsTable(results) {
  const headers = [
    "Test name",
    "Expected AI status",
    "Actual AI status",
    "Error details",
    "Expected media ID",
    "Actual media ID",
    "Pass/Fail",
    "AI extraction",
    "Visual matching",
    "Total response"
  ];
  const rows = results.map((result) => [
    result.name,
    result.expectedAIStatus,
    result.actualAIStatus,
    result.errorDetails,
    result.expectedMediaId,
    result.actualMediaId,
    result.status,
    `${result.aiExtractionTimeMs.toFixed(1)} ms`,
    `${result.visualMatchingTimeMs.toFixed(1)} ms`,
    `${result.totalResponseTimeMs.toFixed(1)} ms`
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
}

async function runIntegration() {
  if (!process.env.ADAPTION_API_KEY) {
    throw new Error("ADAPTION_API_KEY is not configured");
  }

  const catalogItems = await loadCatalogItems();
  validateExpectedMediaIds(catalogItems);

  const previousModel = process.env.ADAPTION_MODEL;
  process.env.ADAPTION_MODEL = GEMMA_MODEL;
  try {
    const results = [];
    for (let index = 0; index < cases.length; index += 1) {
      results.push(await evaluateCase(cases[index], index, catalogItems));
    }
    printResultsTable(results);

    console.log(`Model pair: ${GEMMA_MODEL} + intfloat/multilingual-e5-small`);
    console.log(
      `Passed: ${results.filter((result) => result.status === "PASS").length}/${results.length}`
    );
    console.log(
      "All visual matches are unapproved suggestions; this test does not display media."
    );
    console.log(
      "Transcript provenance is checked against the instruction result and retained with each test suggestion; visualMatchingService returns sessionId and instructionId but does not echo transcriptIds."
    );
  } finally {
    if (previousModel === undefined) {
      delete process.env.ADAPTION_MODEL;
    } else {
      process.env.ADAPTION_MODEL = previousModel;
    }
  }
}

if (require.main === module) {
  runIntegration().catch((error) => {
    console.error("AI and visual integration could not run:", error.message);
    process.exitCode = 1;
  });
}

module.exports = { runIntegration, cases };
