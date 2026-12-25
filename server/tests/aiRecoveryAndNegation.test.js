"use strict";

// Diagnostic tests for two reported issues:
//   1. the persistent "Instruction analysis is temporarily unavailable" message;
//   2. negation / cancellation handling and its downstream synchronization.
// Everything here is deterministic: the provider is replaced by a queued mock and
// the real transcript, analysis, grounding and coordination code is exercised.

const assert = require("node:assert/strict");
const test = require("node:test");

const { cleanupSession, handleTranscript } = require("../services/transcriptHandler");
const {
  createInstructionCoordinator
} = require("../services/instructionCoordinator");
const {
  createTranscriptInstructionBridge
} = require("../services/transcriptInstructionBridge");
const { clearHistory } = require("../services/contextService");

const AI_UNAVAILABLE_MESSAGE =
  "Instruction analysis is temporarily unavailable. Please repeat the instruction.";
const ANALYSIS_INCOMPLETE_MESSAGE =
  "Could not confirm the instruction. Please repeat the instruction.";
const ENV_KEYS = ["ADAPTION_API_KEY", "ADAPTION_MODEL", "ADAPTION_TIMEOUT_MS"];

function withAiEnvironment(t, overrides = {}) {
  const previous = Object.fromEntries(
    ENV_KEYS.map((key) => [key, process.env[key]])
  );
  process.env.ADAPTION_API_KEY = "test-api-key";
  process.env.ADAPTION_MODEL = "test-model";
  delete process.env.ADAPTION_TIMEOUT_MS;
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  t.after(() => {
    for (const key of ENV_KEYS) {
      if (previous[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = previous[key];
      }
    }
  });
}

function reply(content, status = 200) {
  return async () => ({
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    json: async () => ({ choices: [{ message: { content } }] })
  });
}

function httpFailure(status, retryAfter = null) {
  return async () => ({
    ok: false,
    status,
    headers: {
      get: (name) => (String(name).toLowerCase() === "retry-after" ? retryAfter : null)
    },
    json: async () => ({})
  });
}

function networkFailure() {
  return async () => {
    throw new TypeError("fetch failed");
  };
}

function unparseableBody() {
  return async () => ({
    ok: true,
    status: 200,
    headers: { get: () => null },
    json: async () => {
      throw new SyntaxError("Unexpected token < in JSON");
    }
  });
}

function missingContent() {
  return async () => ({
    ok: true,
    status: 200,
    headers: { get: () => null },
    json: async () => ({ choices: [] })
  });
}

function hangingRequest() {
  return (url, options) =>
    new Promise((resolve, reject) => {
      options.signal.addEventListener(
        "abort",
        () => reject(new Error("aborted")),
        { once: true }
      );
    });
}

function createAiQueue(t) {
  const queue = [];
  const calls = [];
  t.mock.method(global, "fetch", async (url, options) => {
    calls.push({ url, body: JSON.parse(options.body) });
    const behavior = queue.shift();
    assert.ok(behavior, "The AI request had no mocked response queued.");
    return behavior(url, options);
  });
  return {
    calls,
    push(...behaviors) {
      queue.push(...behaviors);
    }
  };
}

function createMatch(sessionId, instructionId) {
  return {
    sessionId,
    instructionId,
    mediaId: `media-${instructionId}`,
    mediaUrl: `/media/animations/media-${instructionId}.svg`,
    mediaType: "animation",
    similarityScore: 0.91,
    requiresDispatcherApproval: false,
    medicalReviewStatus: "not_medical_instruction"
  };
}

function createScenario(t, { language = "en" } = {}) {
  const sessionId = `diagnostic-${language}-${Math.random().toString(36).slice(2)}`;
  const emissions = [];
  const instructionResults = [];
  const ai = createAiQueue(t);
  const coordinator = createInstructionCoordinator({
    handleTranscript,
    cleanupTranscriptSession: cleanupSession,
    async matchVisualInstruction({ sessionId: id, instructionId }) {
      return createMatch(id, instructionId);
    },
    getRoomStatus() {
      return "active";
    },
    emitToRole(session, role, event, payload) {
      emissions.push({ sessionId: session, role, event, payload });
    },
    onInstructionResult(result) {
      instructionResults.push(result);
    },
    onMatchingError() {},
    onInstructionResultError() {}
  });

  let index = 0;
  function nextTranscript(text, { speechFinal = true, speaker = "dispatcher" } = {}) {
    index += 1;
    return {
      sessionId,
      transcriptId: `${sessionId}-tx-${index}`,
      speaker,
      text,
      language,
      isFinal: true,
      speechFinal,
      confidence: 0.95,
      timestamp: 1700000000000 + index
    };
  }

  t.after(() => {
    try {
      cleanupSession(sessionId);
    } catch {
      // The scenario already cleaned up its buffers.
    }
    clearHistory(sessionId);
  });

  return { sessionId, emissions, instructionResults, ai, coordinator, nextTranscript };
}

function eventNames(emissions, role) {
  return emissions
    .filter((entry) => !role || entry.role === role)
    .map((entry) => entry.event);
}

function matchReply(transcript, text) {
  return reply(
    JSON.stringify({
      status: "MATCH",
      text,
      transcriptIds: [transcript.transcriptId]
    })
  );
}

function cancelReply(transcripts, text, visualDisposition) {
  return reply(
    JSON.stringify({
      status: "CANCELLED",
      visualDisposition,
      text,
      transcriptIds: transcripts.map((transcript) => transcript.transcriptId)
    })
  );
}

// ---------------------------------------------------------------------------
// Issue 1: the persistent AI-unavailable message
// ---------------------------------------------------------------------------

test("issue 1: every AI failure mode produces the same generic AI-unavailable message", async (t) => {
  const failureModes = [
    { name: "API_ERROR (HTTP 500)", behavior: () => httpFailure(500) },
    { name: "API_ERROR (HTTP 503)", behavior: () => httpFailure(503) },
    { name: "RATE_LIMITED (HTTP 429)", behavior: () => httpFailure(429, "12") },
    { name: "NETWORK_ERROR", behavior: () => networkFailure() },
    {
      name: "TIMEOUT",
      behavior: () => hangingRequest(),
      env: { ADAPTION_TIMEOUT_MS: "40" }
    },
    {
      name: "INVALID_API_RESPONSE (unparseable body)",
      behavior: () => unparseableBody()
    },
    {
      name: "INVALID_API_RESPONSE (no message content)",
      behavior: () => missingContent()
    },
    {
      name: "INVALID_AI_RESPONSE (model output is not JSON)",
      behavior: () => reply("Sorry, I cannot help with that.")
    },
    {
      name: "INVALID_AI_RESPONSE (unknown status)",
      behavior: () =>
        reply(JSON.stringify({ status: "MAYBE", text: null, transcriptIds: [] }))
    }
  ];

  for (const failureMode of failureModes) {
    await t.test(failureMode.name, async (subtest) => {
      withAiEnvironment(subtest, failureMode.env);
      const scenario = createScenario(subtest);
      const transcript = scenario.nextTranscript("Open the door.");
      scenario.ai.push(failureMode.behavior());

      const result = await scenario.coordinator.processTranscript(transcript);

      assert.equal(result.status, "INCOMPLETE");
      assert.equal(result.reason, "AI_UNAVAILABLE");
      assert.deepEqual(eventNames(scenario.emissions), ["transcript:error"]);
      assert.equal(scenario.emissions[0].role, "dispatcher");
      assert.equal(scenario.emissions[0].payload.code, "AI_UNAVAILABLE");
      assert.equal(scenario.emissions[0].payload.message, AI_UNAVAILABLE_MESSAGE);
      assert.equal(
        scenario.emissions.some((entry) => entry.role === "citizen"),
        false,
        "the citizen must never see the AI failure"
      );
    });
  }
});

test("issue 1: grounding failures reuse the same generic AI-unavailable message", async (t) => {
  await t.test("the extracted text is not grounded in the cited segment", async (subtest) => {
    withAiEnvironment(subtest);
    const scenario = createScenario(subtest);
    const transcript = scenario.nextTranscript("Don't open the door.");
    scenario.ai.push(
      reply(
        JSON.stringify({
          status: "MATCH",
          text: "Open the door.",
          transcriptIds: [transcript.transcriptId]
        })
      )
    );

    const result = await scenario.coordinator.processTranscript(transcript);

    assert.equal(result.reason, "AI_UNAVAILABLE");
    assert.equal(scenario.emissions[0].payload.code, "AI_UNAVAILABLE");
    assert.equal(scenario.emissions[0].payload.message, AI_UNAVAILABLE_MESSAGE);
    assert.equal(scenario.instructionResults.length, 0);
  });

  await t.test("the cited transcript ID is absent from dispatcher speech", async (subtest) => {
    withAiEnvironment(subtest);
    const scenario = createScenario(subtest);
    const transcript = scenario.nextTranscript("Open the door.");
    scenario.ai.push(
      reply(
        JSON.stringify({
          status: "MATCH",
          text: "Open the door.",
          transcriptIds: ["ghost-transcript-id"]
        })
      )
    );

    const result = await scenario.coordinator.processTranscript(transcript);

    assert.equal(result.reason, "AI_UNAVAILABLE");
    assert.equal(scenario.emissions[0].payload.message, AI_UNAVAILABLE_MESSAGE);
  });
});

test("issue 1: a missing provider configuration produces the same generic message", async (t) => {
  withAiEnvironment(t, { ADAPTION_API_KEY: undefined });
  const scenario = createScenario(t);
  const transcript = scenario.nextTranscript("Open the door.");

  const result = await scenario.coordinator.processTranscript(transcript);

  assert.equal(result.reason, "AI_UNAVAILABLE");
  assert.equal(scenario.emissions[0].payload.code, "AI_UNAVAILABLE");
  assert.equal(scenario.emissions[0].payload.message, AI_UNAVAILABLE_MESSAGE);
});

test("issue 1: provider errors are not retried, so one transient failure shows the message", async (t) => {
  withAiEnvironment(t);
  const scenario = createScenario(t);
  const transcript = scenario.nextTranscript("Open the door.");
  scenario.ai.push(httpFailure(503));

  await scenario.coordinator.processTranscript(transcript);

  assert.equal(scenario.ai.calls.length, 1);
});

test("issue 1: retry and deadline exhaustion uses a different code and message", async (t) => {
  const emissions = [];
  const coordinator = createInstructionCoordinator({
    async handleTranscript({ sessionId }) {
      return { sessionId, status: "INCOMPLETE", reason: "ANALYSIS_INCOMPLETE" };
    },
    cleanupTranscriptSession() {},
    async matchVisualInstruction() {
      throw new Error("Visual matching must not run without a confirmed instruction.");
    },
    getRoomStatus() {
      return "active";
    },
    emitToRole(sessionId, role, event, payload) {
      emissions.push({ role, event, payload });
    }
  });

  const result = await coordinator.processTranscript({
    sessionId: "budget-exhausted",
    speaker: "dispatcher"
  });

  assert.equal(result.reason, "ANALYSIS_INCOMPLETE");
  assert.equal(emissions.length, 1);
  assert.equal(emissions[0].event, "transcript:error");
  assert.equal(emissions[0].payload.code, "INSTRUCTION_ANALYSIS_INCOMPLETE");
  assert.equal(emissions[0].payload.message, ANALYSIS_INCOMPLETE_MESSAGE);
  assert.notEqual(emissions[0].payload.message, AI_UNAVAILABLE_MESSAGE);
});

test("issue 1: a successful analysis after an AI failure emits a correlated recovery event", async (t) => {
  withAiEnvironment(t);
  const scenario = createScenario(t);

  const failed = scenario.nextTranscript("Open the door.");
  scenario.ai.push(httpFailure(500));
  const failureResult = await scenario.coordinator.processTranscript(failed);
  assert.equal(failureResult.reason, "AI_UNAVAILABLE");

  const recovered = scenario.nextTranscript("Open the door.");
  scenario.ai.push(matchReply(recovered, "Open the door."));
  const successResult = await scenario.coordinator.processTranscript(recovered);

  assert.equal(successResult.status, "MATCH");
  assert.equal(successResult.visualStatus, "pending");
  assert.equal(scenario.instructionResults.length, 1);

  assert.deepEqual(eventNames(scenario.emissions), [
    "transcript:error",
    "transcript:recovered",
    "visual:proposal"
  ]);
  assert.equal(scenario.emissions[1].role, "dispatcher");
  assert.ok(scenario.emissions[0].payload.errorId);
  assert.equal(scenario.emissions[1].payload.errorId, scenario.emissions[0].payload.errorId);
});

for (const status of ["NO_MATCH", "CANCELLED"]) {
  test("validated " + status + " recovers once", async (t) => {
    withAiEnvironment(t);
    const scenario = createScenario(t);
    scenario.ai.push(httpFailure(500));
    await scenario.coordinator.processTranscript(scenario.nextTranscript("Open the door."));
    const noMatch = () => reply(JSON.stringify({ status: "NO_MATCH", text: null, transcriptIds: [] }));
    const next = scenario.nextTranscript("Cancel.");
    scenario.ai.push(status === "CANCELLED" ? cancelReply([next], "Cancel.") : noMatch());
    assert.equal((await scenario.coordinator.processTranscript(next)).status, status);
    scenario.ai.push(noMatch());
    await scenario.coordinator.processTranscript(scenario.nextTranscript("Thank you."));
    assert.deepEqual(eventNames(scenario.emissions), ["transcript:error", "transcript:recovered"]);
  });
}

// ---------------------------------------------------------------------------
// Issue 2: negation and cancellation
// ---------------------------------------------------------------------------

for (const [language, action, prohibition, other, conversation, replacement] of [
  ["en", "Open the door.", "Don't open the door.", "Don't open the doorway.", "I can hear you.", "Raise your hand."],
  ["he", "פתח את הדלת.", "אל תפתח את הדלת.", "אל תפתח את הדלת השנייה.", "אני שומע אותך.", "הרם את היד."]
]) {
  function setup(t) {
    withAiEnvironment(t);
    const scenario = createScenario(t, { language });
    async function send(text, match, visualDisposition) {
      const tx = scenario.nextTranscript(text);
      scenario.ai.push(match ? matchReply(tx, match) :
        reply(JSON.stringify({ status: "NO_MATCH", text: null, transcriptIds: [], visualDisposition })));
      return scenario.coordinator.processTranscript(tx);
    }
    return { ...scenario, send };
  }

  async function assertTargetedCancellation(t, text) {
    const { send, coordinator, sessionId, emissions, ai, instructionResults } = setup(t);
    const first = await send(action, action);
    assert.equal(first.visualStatus, "pending");
    const cancelled = await send(text);
    assert.equal(cancelled.status, "CANCELLED");
    assert.equal(cancelled.instructionId, first.instructionId);
    assert.deepEqual(cancelled.cancellationTranscriptIds, [sessionId + "-tx-2"]);
    assert.equal(instructionResults.at(-1).status, "CANCELLED");
    await assert.rejects(coordinator.approve(sessionId, first.instructionId),
      { code: "VISUAL_APPROVAL_NOT_AVAILABLE" });
    assert.deepEqual(eventNames(emissions, "dispatcher"), ["visual:proposal", "visual:clear"]);
    assert.deepEqual(eventNames(emissions, "citizen"), ["visual:clear"]);
    for (const { payload } of emissions) assert.equal(payload.instructionId, first.instructionId);
    assert.equal(ai.calls.length, 2);
  }

  test(language + ": targeted NO_MATCH cancels pending proposal and blocks stale approval",
    t => assertTargetedCancellation(t, prohibition));

  const [polite, mixed, unrelated, positive] = language === "en"
    ? ["Please, don't open the door.", "Don't open the door, raise your hand instead.",
       "Don't open the window, open the door.", "raise your hand instead."]
    : ["בבקשה, אל תפתח את הדלת.", "אל תפתח את הדלת, הרם את היד במקום זאת.",
       "אל תפתח את החלון, פתח את הדלת.", "הרם את היד במקום זאת."];

  for (const text of [polite, mixed]) {
    test(language + ": comma NO_MATCH cancels only the original proposal: " + text,
      t => assertTargetedCancellation(t, text));
  }

  test(language + ": comma separates unrelated negation from the active action", async t => {
    const { send, coordinator, sessionId, emissions } = setup(t);
    const first = await send(action, action);
    assert.equal((await send(unrelated)).status, "NO_MATCH");
    await coordinator.approve(sessionId, first.instructionId);
    assert.deepEqual(eventNames(emissions, "citizen"), ["visual:display"]);
    assert.equal(emissions.at(-1).payload.instructionId, first.instructionId);
  });

  test(language + ": comma preserves a grounded positive MATCH", async t => {
    const { send, emissions } = setup(t);
    const first = await send(action, action);
    const next = await send(mixed, positive);
    assert.equal(next.visualStatus, "pending");
    assert.equal(next.replacesInstructionId, first.instructionId);
    assert.equal(next.text, positive);
    assert.equal(emissions.at(-1).payload.instructionId, next.instructionId);
  });

  test(language + ": validated NO_MATCH recovers AI and cancels only the grounded action", async t => {
    const { send, coordinator, emissions, ai, nextTranscript, sessionId } = setup(t);
    const first = await send(action, action);
    ai.push(httpFailure(503));
    const failed = await coordinator.processTranscript(nextTranscript(conversation));
    assert.equal(failed.reason, "AI_UNAVAILABLE");
    const result = await send(prohibition + " " + replacement);
    assert.equal(result.status, "CANCELLED");
    assert.equal(result.instructionId, first.instructionId);
    assert.deepEqual(result.cancellationTranscriptIds, [sessionId + "-tx-3"]);
    assert.deepEqual(eventNames(emissions, "dispatcher"), [
      "visual:proposal", "transcript:error", "transcript:recovered", "visual:clear"
    ]);
    assert.equal(emissions[1].payload.errorId, emissions[2].payload.errorId);
    assert.equal(ai.calls.length, 3);
  });

  test(language + ": negating an older action cannot cancel the replacement", async t => {
    const { send, coordinator, sessionId, emissions } = setup(t);
    const first = await send(action, action);
    const next = await send(replacement, replacement);
    assert.notEqual(first.instructionId, next.instructionId);
    assert.equal((await send(prohibition)).status, "NO_MATCH");
    await coordinator.approve(sessionId, next.instructionId);
    const displays = emissions.filter(entry => entry.event === "visual:display");
    assert.deepEqual(displays.map(entry => entry.payload.instructionId), [next.instructionId]);
  });

  test(language + ": unrelated negation and conversation preserve the visual", async t => {
    const { send, coordinator, sessionId, emissions } = setup(t);
    const first = await send(action, action);
    assert.equal((await send(other)).status, "NO_MATCH");
    await coordinator.approve(sessionId, first.instructionId);
    assert.equal((await send(conversation, null, "KEEP")).status, "NO_MATCH");
    assert.deepEqual(eventNames(emissions, "citizen"), ["visual:display"]);
    assert.equal(emissions.at(-1).payload.instructionId, first.instructionId);
  });

  test(language + ": mixed replacement survives delayed cancellation of the old proposal", async t => {
    const { subscribeToVisualCallEvents } = await import("../../client/src/services/visualCallEvents.js");
    const socket = new (require("node:events").EventEmitter)();
    const { send, sessionId, emissions } = setup(t);
    let pending;
    t.after(subscribeToVisualCallEvents(socket, sessionId, "dispatcher", {
      onProposal: proposal => { pending = proposal.instructionId; },
      onClear: () => { pending = null; }
    }));
    const first = await send(action, action);
    const next = await send(prohibition + " " + replacement, replacement);
    assert.equal(next.visualStatus, "pending");
    assert.equal(next.replacesInstructionId, first.instructionId);
    const dispatcher = emissions.filter(entry => entry.role === "dispatcher");
    for (const { event, payload } of dispatcher) {
      if (event === "visual:proposal") socket.emit(event, payload);
    }
    assert.equal(pending, next.instructionId);
    socket.emit("visual:clear", {
      sessionId, instructionId: first.instructionId, reason: "instruction-cancelled"
    });
    assert.equal(pending, next.instructionId);
  });
}

test("issue 2: negation with no active instruction stays NO_MATCH and changes nothing", async (t) => {
  withAiEnvironment(t);
  const scenario = createScenario(t);
  const transcript = scenario.nextTranscript("Don't open the door.");
  scenario.ai.push(
    reply(JSON.stringify({ status: "NO_MATCH", text: null, transcriptIds: [] }))
  );

  const result = await scenario.coordinator.processTranscript(transcript);

  assert.equal(result.status, "NO_MATCH");
  assert.equal(result.instructionId, undefined);
  assert.deepEqual(eventNames(scenario.emissions), Array(1).fill("instruction:held"));
  for (const entry of scenario.emissions) {
    assert.equal(entry.role, "dispatcher");
    assert.equal(entry.payload.reason, "NEGATED_SOURCE");
  }
  assert.equal(scenario.instructionResults.length, 0);
});

test("issue 2: a spurious CANCELLED with no active instruction cancels nothing", async (t) => {
  withAiEnvironment(t);
  const scenario = createScenario(t);
  const transcript = scenario.nextTranscript("Don't open the door.");
  scenario.ai.push(cancelReply([transcript], "Don't open the door."));

  const result = await scenario.coordinator.processTranscript(transcript);

  assert.equal(result.status, "NO_MATCH");
  assert.equal(result.instructionId, undefined);
  assert.deepEqual(eventNames(scenario.emissions), Array(1).fill("instruction:held"));
  for (const entry of scenario.emissions) {
    assert.equal(entry.role, "dispatcher");
    assert.equal(entry.payload.reason, "NEGATED_SOURCE");
  }
});

test("issue 2: negation cancels the active instruction and its pending proposal", async (t) => {
  withAiEnvironment(t);
  const scenario = createScenario(t);

  const open = scenario.nextTranscript("Open the door.");
  scenario.ai.push(matchReply(open, "Open the door."));
  const first = await scenario.coordinator.processTranscript(open);

  assert.equal(first.status, "MATCH");
  assert.equal(first.visualStatus, "pending");
  const proposal = scenario.emissions.find((entry) => entry.event === "visual:proposal");
  assert.equal(proposal.payload.instructionId, first.instructionId);

  const negate = scenario.nextTranscript("Don't open the door.");
  scenario.ai.push(cancelReply([negate], "Don't open the door."));
  const second = await scenario.coordinator.processTranscript(negate);

  assert.equal(second.status, "CANCELLED");
  assert.equal(second.instructionId, first.instructionId);
  assert.deepEqual(second.cancellationTranscriptIds, [negate.transcriptId]);

  const clear = scenario.emissions.find((entry) => entry.event === "visual:clear");
  assert.equal(clear.role, "citizen");
  assert.equal(clear.payload.instructionId, first.instructionId);
  assert.equal(clear.payload.reason, "instruction-cancelled");

  const cancellations = scenario.instructionResults.filter(
    (entry) => entry.status === "CANCELLED"
  );
  assert.equal(cancellations.length, 1);
  assert.equal(cancellations[0].instructionId, first.instructionId);

  assert.equal(
    scenario.emissions.some(
      (entry) => entry.role === "dispatcher" && entry.event === "visual:cancelled"
    ),
    false,
    "the dispatcher is never told to drop the pending proposal it still renders"
  );

  await assert.rejects(
    scenario.coordinator.approve(scenario.sessionId, first.instructionId),
    (error) => error.code === "VISUAL_APPROVAL_NOT_AVAILABLE"
  );
});

test("issue 2: negation clears an approved visual on both sides", async (t) => {
  withAiEnvironment(t);
  const scenario = createScenario(t);

  const open = scenario.nextTranscript("Open the door.");
  scenario.ai.push(matchReply(open, "Open the door."));
  const first = await scenario.coordinator.processTranscript(open);
  await scenario.coordinator.approve(scenario.sessionId, first.instructionId);

  assert.equal(scenario.emissions.at(-1).event, "visual:display");
  assert.equal(scenario.emissions.at(-1).role, "citizen");

  const negate = scenario.nextTranscript("Don't open the door.");
  scenario.ai.push(cancelReply([negate], "Don't open the door.", "CONFLICT"));
  const second = await scenario.coordinator.processTranscript(negate);

  assert.equal(second.status, "CANCELLED");
  assert.equal(second.instructionId, first.instructionId);

  const clears = scenario.emissions.filter(entry =>
    entry.event === "visual:clear" && entry.payload.instructionId === first.instructionId);
  assert.deepEqual(clears.map(entry => entry.role).sort(), ["citizen", "dispatcher"]);
  const clear = clears.at(-1);
  assert.equal(clear.payload.instructionId, first.instructionId);
  assert.equal(clear.payload.reason, "instruction-cancelled");
  assert.equal(
    scenario.emissions.some((entry) => entry.event === "visual:cancelled"),
    false
  );

  await assert.rejects(
    scenario.coordinator.cancelVisualization(scenario.sessionId, first.instructionId),
    (error) => error.code === "STALE_INSTRUCTION"
  );
});

test("issue 2: negation split across two speechFinal events cancels with both segment IDs", async (t) => {
  withAiEnvironment(t);
  const scenario = createScenario(t);

  const open = scenario.nextTranscript("Open the door.");
  scenario.ai.push(matchReply(open, "Open the door."));
  const first = await scenario.coordinator.processTranscript(open);

  const partOne = scenario.nextTranscript("Don't");
  scenario.ai.push(
    reply(JSON.stringify({ status: "INCOMPLETE", text: null, transcriptIds: [] }))
  );
  const incomplete = await scenario.coordinator.processTranscript(partOne);

  assert.equal(incomplete.status, "INCOMPLETE");
  assert.equal(
    scenario.emissions.filter((entry) => entry.event === "visual:clear").length,
    0,
    "an unfinished utterance must not clear the active visual"
  );

  const partTwo = scenario.nextTranscript("open the door.");
  scenario.ai.push(cancelReply([partOne, partTwo], "Don't open the door."));
  const cancelled = await scenario.coordinator.processTranscript(partTwo);

  assert.equal(cancelled.status, "CANCELLED");
  assert.equal(cancelled.instructionId, first.instructionId);
  assert.deepEqual(cancelled.cancellationTranscriptIds, [
    partOne.transcriptId,
    partTwo.transcriptId
  ]);
});

test("issue 2: a transcript that omits the negation becomes a new positive instruction", async (t) => {
  withAiEnvironment(t);
  const scenario = createScenario(t);

  const close = scenario.nextTranscript("Close the window.");
  scenario.ai.push(matchReply(close, "Close the window."));
  const first = await scenario.coordinator.processTranscript(close);
  assert.equal(first.status, "MATCH");

  // The recognizer dropped "Don't", so the model only ever sees a positive order.
  const misheard = scenario.nextTranscript("Open the door.");
  scenario.ai.push(matchReply(misheard, "Open the door."));
  const second = await scenario.coordinator.processTranscript(misheard);

  assert.equal(second.status, "MATCH");
  assert.notEqual(second.instructionId, first.instructionId);
  assert.equal(second.replacesInstructionId, first.instructionId);
  assert.equal(second.cancelledInstruction.instructionId, first.instructionId);

  const clear = scenario.emissions.find((entry) => entry.event === "visual:clear");
  assert.equal(clear.payload.reason, "instruction-replaced");
  assert.equal(clear.payload.instructionId, first.instructionId);
  const proposals = scenario.emissions.filter(
    (entry) => entry.event === "visual:proposal"
  );
  assert.equal(proposals.at(-1).payload.instructionId, second.instructionId);
});

test("issue 2: Hebrew prohibition with no active instruction stays NO_MATCH", async (t) => {
  withAiEnvironment(t);
  const scenario = createScenario(t, { language: "he" });

  for (const text of ["אל תפתח את הדלת.", "נא לא לפתוח את הדלת."]) {
    const transcript = scenario.nextTranscript(text);
    scenario.ai.push(
      reply(JSON.stringify({ status: "NO_MATCH", text: null, transcriptIds: [] }))
    );
    const result = await scenario.coordinator.processTranscript(transcript);
    assert.equal(result.status, "NO_MATCH");
    assert.equal(result.instructionId, undefined);
  }

  assert.deepEqual(eventNames(scenario.emissions), Array(2).fill("instruction:held"));
  for (const entry of scenario.emissions) {
    assert.equal(entry.role, "dispatcher");
    assert.equal(entry.payload.reason, "NEGATED_SOURCE");
  }
});

test("issue 2: Hebrew prohibition cancels the active Hebrew instruction", async (t) => {
  withAiEnvironment(t);
  const scenario = createScenario(t, { language: "he" });

  const open = scenario.nextTranscript("פתח את הדלת.");
  scenario.ai.push(matchReply(open, "פתח את הדלת."));
  const first = await scenario.coordinator.processTranscript(open);
  assert.equal(first.status, "MATCH");

  const negate = scenario.nextTranscript("אל תפתח את הדלת.");
  scenario.ai.push(cancelReply([negate], "אל תפתח את הדלת."));
  const second = await scenario.coordinator.processTranscript(negate);

  assert.equal(second.status, "CANCELLED");
  assert.equal(second.instructionId, first.instructionId);
  assert.deepEqual(second.cancellationTranscriptIds, [negate.transcriptId]);

  const clear = scenario.emissions.find((entry) => entry.event === "visual:clear");
  assert.equal(clear.payload.instructionId, first.instructionId);
  assert.equal(clear.payload.reason, "instruction-cancelled");
});

test("issue 2: Hebrew prohibition split across two speechFinal events", async (t) => {
  withAiEnvironment(t);
  const scenario = createScenario(t, { language: "he" });

  const open = scenario.nextTranscript("פתח את הדלת.");
  scenario.ai.push(matchReply(open, "פתח את הדלת."));
  const first = await scenario.coordinator.processTranscript(open);

  const partOne = scenario.nextTranscript("אל");
  scenario.ai.push(
    reply(JSON.stringify({ status: "INCOMPLETE", text: null, transcriptIds: [] }))
  );
  await scenario.coordinator.processTranscript(partOne);

  const partTwo = scenario.nextTranscript("תפתח את הדלת.");
  scenario.ai.push(cancelReply([partOne, partTwo], "אל תפתח את הדלת."));
  const cancelled = await scenario.coordinator.processTranscript(partTwo);

  assert.equal(cancelled.status, "CANCELLED");
  assert.equal(cancelled.instructionId, first.instructionId);
  assert.deepEqual(cancelled.cancellationTranscriptIds, [
    partOne.transcriptId,
    partTwo.transcriptId
  ]);
});

test("issue 2: a cancellation citing the wrong segment is rejected and cancels nothing", async (t) => {
  withAiEnvironment(t);
  const scenario = createScenario(t, { language: "he" });

  const open = scenario.nextTranscript("פתח את הדלת.");
  scenario.ai.push(matchReply(open, "פתח את הדלת."));
  const first = await scenario.coordinator.processTranscript(open);

  const negate = scenario.nextTranscript("אל תפתח את הדלת.");
  // The model reports the prohibition but grounds it in the earlier positive order.
  scenario.ai.push(
    reply(
      JSON.stringify({
        status: "CANCELLED",
        text: "אל תפתח את הדלת.",
        transcriptIds: [open.transcriptId]
      })
    )
  );
  const result = await scenario.coordinator.processTranscript(negate);

  assert.equal(result.reason, "AI_UNAVAILABLE");
  assert.equal(
    scenario.emissions.filter((entry) => entry.event === "visual:clear").length,
    0,
    "a rejected cancellation must not clear the visual"
  );

  // The active instruction survived, so its proposal is still approvable.
  await scenario.coordinator.approve(scenario.sessionId, first.instructionId);
  assert.equal(scenario.emissions.at(-1).event, "visual:display");
});

test("issue 2: the bridge publishes a cancellation only when the result names an instruction", async (t) => {
  const published = [];
  const cancelled = [];
  const bridge = createTranscriptInstructionBridge({
    io: {},
    transcriptionService: {
      subscribeTranscripts() {
        return () => {};
      },
      on() {
        return () => {};
      }
    },
    instructionCoordinator: {
      processTranscript() {},
      closeSession() {},
      cancelVisualization() {}
    },
    publishInstruction(_io, payload) {
      published.push(payload);
    },
    cancelInstruction(_io, payload) {
      cancelled.push(payload);
    },
    endTranscriptionSession: async () => {}
  });
  t.after(() => bridge.dispose());

  // Negation with nothing active: CANCELLED without an instruction ID.
  bridge.onInstructionResult({
    sessionId: "session-bridge",
    status: "CANCELLED",
    cancellationTranscriptIds: ["tx-9"]
  });
  assert.deepEqual(cancelled, [], "no instruction event for a no-op cancellation");

  bridge.onInstructionResult({
    sessionId: "session-bridge",
    status: "CANCELLED",
    instructionId: "instruction-1",
    transcriptIds: ["tx-1"]
  });
  assert.deepEqual(cancelled, [
    { sessionId: "session-bridge", instructionId: "instruction-1" }
  ]);

  bridge.onInstructionResult({
    sessionId: "session-bridge",
    status: "MATCH",
    instructionId: "instruction-2",
    transcriptIds: ["tx-2"],
    text: "Open the door."
  });
  assert.equal(published.length, 1);
  assert.equal(published[0].instructionId, "instruction-2");
});
