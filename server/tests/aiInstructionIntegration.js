const path = require("path");
const { performance } = require("node:perf_hooks");
require("dotenv").config({
  path: path.resolve(__dirname, "..", ".env"),
  quiet: true
});

const { handleTranscript, cleanupSession } = require("../services/transcriptHandler");

const GEMMA_MODEL = "gemma-4-31b-it";
const cases = [
  {
    name: "Direct dispatcher instruction",
    events: [
      {
        speaker: "dispatcher",
        text: "Please raise your hand.",
        language: "en"
      }
    ],
    expected: { status: "MATCH", text: "Please raise your hand." }
  },
  {
    name: "Split dispatcher instruction",
    events: [
      {
        speaker: "dispatcher",
        text: "Please raise",
        language: "en",
        speechFinal: false
      },
      {
        speaker: "dispatcher",
        text: "your hand.",
        language: "en"
      }
    ],
    expected: { status: "MATCH", text: "Please raise your hand." }
  },
  {
    name: "Interim update followed by final instruction",
    events: [
      {
        speaker: "dispatcher",
        text: "Please point to the door",
        language: "en",
        isFinal: false,
        speechFinal: false
      },
      {
        speaker: "dispatcher",
        text: "Please point to the door.",
        language: "en"
      }
    ],
    expected: { status: "MATCH", text: "Please point to the door." }
  },
  {
    name: "Citizen context followed by dispatcher instruction",
    events: [
      {
        speaker: "citizen",
        text: "I am standing near the entrance.",
        language: "en"
      },
      {
        speaker: "dispatcher",
        text: "Please point to the door.",
        language: "en"
      }
    ],
    expected: { status: "MATCH", text: "Please point to the door." }
  },
  {
    name: "Citizen instruction is not dispatcher instruction",
    events: [
      {
        speaker: "citizen",
        text: "Please raise your hand.",
        language: "en"
      },
      {
        speaker: "dispatcher",
        text: "I heard you. Can you describe what you see?",
        language: "en"
      }
    ],
    expected: { status: "NO_MATCH" }
  },
  {
    name: "Semantically incomplete dispatcher instruction",
    events: [
      {
        speaker: "dispatcher",
        text: "Could you...",
        language: "en"
      }
    ],
    expected: { status: "INCOMPLETE" }
  },
  {
    name: "Canceled dispatcher instruction",
    events: [
      {
        speaker: "dispatcher",
        text: "Please raise your hand.",
        language: "en"
      },
      {
        speaker: "dispatcher",
        text: "Cancel that instruction. Do not raise your hand.",
        language: "en"
      }
    ],
    expected: { status: "CANCELLED" }
  },
  {
    name: "Spanish dispatcher instruction",
    events: [
      {
        speaker: "dispatcher",
        text: "Por favor, levante la mano.",
        language: "es"
      }
    ],
    expected: { status: "MATCH", text: "Por favor, levante la mano." }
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
  return "SETUP ERROR";
}

function formatExpected(expected) {
  return expected.status === "MATCH"
    ? JSON.stringify({
        sessionId: "<sessionId>",
        instructionId: "<instructionId>",
        transcriptIds: ["<source transcriptId>"],
        text: expected.text
      })
    : expected.status;
}

function getPublicOutput(result, sessionId, sourceTranscriptIds) {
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
        transcriptId.trim() !== "" &&
        sourceTranscriptIds.includes(transcriptId)
    ) ||
    new Set(result.transcriptIds).size !== result.transcriptIds.length ||
    typeof result.text !== "string" ||
    result.text.trim() === "" ||
    Object.prototype.hasOwnProperty.call(result, "mediaId")
  ) {
    return null;
  }

  return {
    sessionId: result.sessionId,
    instructionId: result.instructionId,
    transcriptIds: result.transcriptIds,
    text: result.text
  };
}

function evaluateResult(result, sessionId, expected, sourceTranscriptIds) {
  if (!result || result.sessionId !== sessionId) {
    return { actual: "Invalid response", status: "INVALID RESPONSE" };
  }

  if (expected.status === "MATCH") {
    const output = getPublicOutput(result, sessionId, sourceTranscriptIds);
    if (!output) {
      return { actual: "Invalid response", status: "INVALID RESPONSE" };
    }

    const passed = output.text === expected.text;
    return {
      actual: JSON.stringify(output),
      status: passed ? "PASS" : "FAIL"
    };
  }

  const hasText = Object.prototype.hasOwnProperty.call(result, "text");
  const passed = result.status === expected.status && !hasText;
  return {
    actual: hasText ? `${result.status}: unexpected text` : result.status,
    status: passed ? "PASS" : "FAIL"
  };
}

function printResultsTable(results) {
  const headers = [
    "Test name",
    "Expected",
    "Actual",
    "Status",
    "Response time"
  ];
  const rows = results.map((result) => [
    result.name,
    result.expected,
    result.actual,
    result.status,
    `${result.responseTimeMs.toFixed(1)} ms`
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

async function evaluateCase(testCase, index) {
  const sessionId = `ai-instruction-integration-${process.pid}-${Date.now()}-${index}`;
  const startedAt = performance.now();
  let result;
  let actual = "N/A";
  let status = "SETUP ERROR";
  const sourceTranscriptIds = [];

  try {
    for (let eventIndex = 0; eventIndex < testCase.events.length; eventIndex += 1) {
      const event = testCase.events[eventIndex];
      const transcriptId = `${sessionId}-transcript-${eventIndex}`;
      const isFinal = event.isFinal === undefined ? true : event.isFinal;
      if (event.speaker === "dispatcher" && isFinal && event.text.trim()) {
        sourceTranscriptIds.push(transcriptId);
      }
      result = await handleTranscript({
        sessionId,
        transcriptId,
        speaker: event.speaker,
        text: event.text,
        language: event.language,
        isFinal,
        speechFinal:
          event.speechFinal === undefined ? true : event.speechFinal,
        confidence: 0.98,
        timestamp: Date.now() + eventIndex
      });
    }

    const evaluation = evaluateResult(
      result,
      sessionId,
      testCase.expected,
      sourceTranscriptIds
    );
    actual = evaluation.actual;
    status = evaluation.status;
  } catch (error) {
    status = classifyError(error);
    actual = status;
  } finally {
    cleanupSession(sessionId);
  }

  return {
    name: testCase.name,
    expected: formatExpected(testCase.expected),
    actual,
    status,
    responseTimeMs: performance.now() - startedAt
  };
}

async function runEvaluation() {
  if (!process.env.ADAPTION_API_KEY) {
    throw new Error("ADAPTION_API_KEY is not configured");
  }

  const previousModel = process.env.ADAPTION_MODEL;
  process.env.ADAPTION_MODEL = GEMMA_MODEL;

  try {
    const results = [];
    for (let index = 0; index < cases.length; index += 1) {
      results.push(await evaluateCase(cases[index], index));
    }

    printResultsTable(results);

    const scoredResults = results.filter(
      (result) => result.status === "PASS" || result.status === "FAIL"
    );
    const correctCount = results.filter(
      (result) => result.status === "PASS"
    ).length;
    const falsePositiveCount = results.filter(
      (result, index) =>
        result.status === "FAIL" &&
        cases[index].expected.status !== "MATCH" &&
        result.actual.startsWith('{"sessionId"')
    ).length;
    const invalidResponseCount = results.filter(
      (result) => result.status === "INVALID RESPONSE"
    ).length;
    const apiErrorCount = results.filter(
      (result) => result.status === "API ERROR"
    ).length;
    const accuracy =
      scoredResults.length === 0
        ? "N/A"
        : `${((correctCount / scoredResults.length) * 100).toFixed(1)}% (${correctCount}/${scoredResults.length})`;
    const averageResponseTime =
      results.reduce((total, result) => total + result.responseTimeMs, 0) /
      results.length;

    console.log(`Model: ${GEMMA_MODEL}`);
    console.log(`Accuracy (excluding errors): ${accuracy}`);
    console.log(`False positives: ${falsePositiveCount}`);
    console.log(`Invalid responses: ${invalidResponseCount}`);
    console.log(`API errors: ${apiErrorCount}`);
    console.log(`Total cases: ${results.length}`);
    console.log(`Average response time: ${averageResponseTime.toFixed(1)} ms`);
  } finally {
    if (previousModel === undefined) {
      delete process.env.ADAPTION_MODEL;
    } else {
      process.env.ADAPTION_MODEL = previousModel;
    }
  }
}

if (require.main === module) {
  runEvaluation().catch((error) => {
    const apiKey = process.env.ADAPTION_API_KEY;
    const message =
      apiKey && error.message.includes(apiKey)
        ? error.message.split(apiKey).join("[REDACTED]")
        : error.message;
    console.error("AI instruction integration could not run:", message);
    process.exitCode = 1;
  });
}

module.exports = { runEvaluation, cases };
