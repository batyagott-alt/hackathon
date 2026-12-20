const assert = require("node:assert/strict");
const { test } = require("node:test");

const { getHistory } = require("../services/contextService");
const {
  handleTranscript,
  cleanupSession
} = require("../services/transcriptHandler");

const ENV_KEYS = [
  "ADAPTION_API_KEY",
  "ADAPTION_MODEL",
  "ADAPTION_TIMEOUT_MS"
];

let sessionCounter = 0;
let timestampCounter = Date.now();

async function prepareTest(t) {
  const previousEnvironment = Object.fromEntries(
    ENV_KEYS.map((key) => [key, process.env[key]])
  );
  process.env.ADAPTION_API_KEY = "test-api-key";
  process.env.ADAPTION_MODEL = "test-model";
  process.env.ADAPTION_TIMEOUT_MS = "1000";

  const sessionIds = new Set();
  t.after(async () => {
    for (const sessionId of sessionIds) {
      cleanupSession(sessionId);
    }
    for (const key of ENV_KEYS) {
      if (previousEnvironment[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = previousEnvironment[key];
      }
    }
  });

  return {
    createSessionId() {
      const sessionId = `transcript-test-${Date.now()}-${sessionCounter++}`;
      sessionIds.add(sessionId);
      return sessionId;
    }
  };
}

function createTranscript(sessionId, overrides = {}) {
  const timestamp = ++timestampCounter;
  return {
    sessionId,
    transcriptId: `transcript-${timestamp}`,
    speaker: "dispatcher",
    text: "Please raise your hand.",
    language: "en",
    isFinal: true,
    speechFinal: true,
    confidence: 0.96,
    timestamp,
    ...overrides
  };
}

function mockAIResponses(t, responses, onRequest) {
  let requestCount = 0;
  t.mock.method(global, "fetch", async (_url, options) => {
    const request = JSON.parse(options.body);
    if (onRequest) {
      onRequest(request, requestCount);
    }

    const response = responses[requestCount];
    requestCount += 1;
    assert.ok(response, "Unexpected AI request");

    return createAIResponse(response, options.body);
  });

  return () => requestCount;
}

function createAIResponse(response, requestBody, transcriptIds) {
  let sourceIds = transcriptIds || response.transcriptIds || [];
  let requestData;
  if (requestBody) {
    const request = JSON.parse(requestBody);
    const userMessage = request.messages.find(
      (message) => message.role === "user"
    );
    if (userMessage) {
      requestData = JSON.parse(userMessage.content);
      if (Array.isArray(requestData.conversation)) {
        const latestDispatcherMessage = requestData.conversation
          .filter((message) => message.speaker === "dispatcher")
          .slice(-1)[0];
        sourceIds =
          response.status === "MATCH" || response.status === "CANCELLED"
            ? latestDispatcherMessage.segments.map(
                (segment) => segment.transcriptId
              )
            : [];
      }
    }
  }
  const responseBody = Array.isArray(requestData?.catalog)
    ? {
        status: response.status,
        instructionText: response.instructionText ?? response.text ?? null,
        transcriptIds: sourceIds,
        mediaId: response.mediaId ?? null
      }
    : { ...response, transcriptIds: sourceIds };
  return {
    ok: true,
    status: 200,
    headers: { get: () => null },
    json: async () => ({
      choices: [{ message: { content: JSON.stringify(responseBody) } }]
    })
  };
}

test("handleTranscript combines finalized split segments in order", async (t) => {
  const { createSessionId } = await prepareTest(t);
  const sessionId = createSessionId();
  const getRequestCount = mockAIResponses(t, [
    {
      status: "MATCH",
      text: "Please raise your hand."
    }
  ]);

  const firstSegment = createTranscript(sessionId, {
    text: "Please raise",
    speechFinal: false
  });
  const firstResult = await handleTranscript(firstSegment);
  assert.equal(firstResult.status, "INCOMPLETE");
  assert.deepEqual(getHistory(sessionId), []);

  const finalSegment = createTranscript(sessionId, { text: "your hand." });
  const finalResult = await handleTranscript(finalSegment);
  assert.equal(finalResult.status, "MATCH");
  assert.equal(finalResult.text, "Please raise your hand.");
  assert.deepEqual(finalResult.transcriptIds, [
    firstSegment.transcriptId,
    finalSegment.transcriptId
  ]);
  assert.equal(getRequestCount(), 1);
  assert.deepEqual(getHistory(sessionId).map((message) => message.text), [
    "Please raise your hand."
  ]);
  assert.deepEqual(getHistory(sessionId)[0].transcriptIds, [
    firstSegment.transcriptId,
    finalSegment.transcriptId
  ]);
  assert.deepEqual(
    getHistory(sessionId)[0].segments.map((segment) => segment.transcriptId),
    [firstSegment.transcriptId, finalSegment.transcriptId]
  );
});

test("handleTranscript ignores interim updates and does not store them", async (t) => {
  const { createSessionId } = await prepareTest(t);
  const sessionId = createSessionId();
  const getRequestCount = mockAIResponses(t, [
    {
      status: "MATCH",
      text: "Please raise your hand."
    }
  ]);

  const interimResult = await handleTranscript(
    createTranscript(sessionId, {
      text: "Please raise your hand",
      isFinal: false,
      speechFinal: false
    })
  );
  assert.equal(interimResult.status, "INCOMPLETE");
  assert.deepEqual(getHistory(sessionId), []);
  assert.equal(getRequestCount(), 0);

  const finalResult = await handleTranscript(
    createTranscript(sessionId, { text: "Please raise your hand." })
  );
  assert.equal(finalResult.status, "MATCH");
  assert.equal(getRequestCount(), 1);
  assert.equal(getHistory(sessionId).length, 1);
});

test("handleTranscript requires transcriptId on finalized events", async (t) => {
  const { createSessionId } = await prepareTest(t);
  const sessionId = createSessionId();
  const event = createTranscript(sessionId);
  delete event.transcriptId;

  await assert.rejects(handleTranscript(event), {
    name: "TypeError",
    message: "Final transcript events must include a non-empty transcriptId"
  });
  assert.deepEqual(getHistory(sessionId), []);
});

test("handleTranscript preserves context when analysis is incomplete", async (t) => {
  const { createSessionId } = await prepareTest(t);
  const sessionId = createSessionId();
  const getRequestCount = mockAIResponses(
    t,
    [
      { status: "INCOMPLETE", text: null },
      {
        status: "MATCH",
        text: "Please raise your hand."
      }
    ],
    (request, requestIndex) => {
      if (requestIndex === 1) {
        const userData = JSON.parse(request.messages[1].content);
        assert.equal(userData.conversation.length, 2);
        assert.equal(userData.conversation[0].text, "Maybe you could...");
      }
    }
  );

  const incompleteResult = await handleTranscript(
    createTranscript(sessionId, {
      text: "Maybe you could...",
      language: "en"
    })
  );
  assert.equal(incompleteResult.status, "INCOMPLETE");
  assert.equal(getHistory(sessionId).length, 1);

  const completedResult = await handleTranscript(
    createTranscript(sessionId, { text: "Please raise your hand." })
  );
  assert.equal(completedResult.status, "MATCH");
  assert.equal(getRequestCount(), 2);
  assert.equal(getHistory(sessionId).length, 2);
});

test("handleTranscript keeps speaker buffers isolated across sessions", async (t) => {
  const { createSessionId } = await prepareTest(t);
  const firstSessionId = createSessionId();
  const secondSessionId = createSessionId();
  mockAIResponses(t, [
    {
      status: "MATCH",
      text: "Please point to the door."
    },
    {
      status: "MATCH",
      text: "Please raise your hand."
    }
  ]);

  await handleTranscript(
    createTranscript(firstSessionId, {
      text: "Please raise",
      speechFinal: false
    })
  );
  const secondResult = await handleTranscript(
    createTranscript(secondSessionId, {
      text: "Please point to the door."
    })
  );
  const firstResult = await handleTranscript(
    createTranscript(firstSessionId, { text: "your hand." })
  );

  assert.equal(secondResult.text, "Please point to the door.");
  assert.equal(firstResult.text, "Please raise your hand.");
  assert.deepEqual(getHistory(firstSessionId).map((message) => message.text), [
    "Please raise your hand."
  ]);
  assert.deepEqual(getHistory(secondSessionId).map((message) => message.text), [
    "Please point to the door."
  ]);
});

test("handleTranscript stores citizen speech and analyzes dispatcher speech only", async (t) => {
  const { createSessionId } = await prepareTest(t);
  const sessionId = createSessionId();
  let requestConversation;
  const getRequestCount = mockAIResponses(
    t,
    [
      {
        status: "MATCH",
        text: "Please point to the door."
      }
    ],
    (request) => {
      requestConversation = JSON.parse(request.messages[1].content).conversation;
    }
  );

  const citizenResult = await handleTranscript(
    createTranscript(sessionId, {
      speaker: "citizen",
      text: "I am near the entrance."
    })
  );
  assert.equal(citizenResult.status, "INCOMPLETE");
  assert.equal(getHistory(sessionId)[0].speaker, "citizen");
  assert.equal(getRequestCount(), 0);

  const dispatcherResult = await handleTranscript(
    createTranscript(sessionId, { text: "Please point to the door." })
  );
  assert.equal(dispatcherResult.status, "MATCH");
  assert.equal(getRequestCount(), 1);
  assert.deepEqual(
    requestConversation.map((message) => message.speaker),
    ["citizen", "dispatcher"]
  );
});

test("handleTranscript flushes buffered text on an empty speech endpoint", async (t) => {
  const { createSessionId } = await prepareTest(t);
  const sessionId = createSessionId();
  const getRequestCount = mockAIResponses(t, [
    {
      status: "MATCH",
      text: "Please raise your hand."
    }
  ]);

  await handleTranscript(
    createTranscript(sessionId, {
      text: "Please raise your hand.",
      speechFinal: false
    })
  );
  const endpointResult = await handleTranscript(
    createTranscript(sessionId, {
      text: "",
      speechFinal: true
    })
  );

  assert.equal(endpointResult.status, "MATCH");
  assert.equal(getRequestCount(), 1);
  assert.equal(getHistory(sessionId)[0].text, "Please raise your hand.");
});

test("handleTranscript does not process an exact duplicate event twice", async (t) => {
  const { createSessionId } = await prepareTest(t);
  const sessionId = createSessionId();
  const getRequestCount = mockAIResponses(t, [
    {
      status: "MATCH",
      text: "Please raise your hand."
    }
  ]);
  const event = createTranscript(sessionId);

  const firstResult = await handleTranscript(event);
  const duplicateResult = await handleTranscript({
    ...event,
    text: "A retransmitted event with changed transport metadata.",
    timestamp: event.timestamp + 1
  });

  assert.equal(firstResult.status, "MATCH");
  assert.equal(duplicateResult.status, "INCOMPLETE");
  assert.equal(duplicateResult.reason, "DUPLICATE_EVENT_IGNORED");
  assert.equal(getRequestCount(), 1);
  assert.equal(getHistory(sessionId).length, 1);
});

test("handleTranscript suppresses analysis results made stale by newer events", async (t) => {
  const { createSessionId } = await prepareTest(t);
  const sessionId = createSessionId();
  let resolveFetch;
  let notifyFetchStarted;
  let requestBody;
  const fetchStarted = new Promise((resolve) => {
    notifyFetchStarted = resolve;
  });

  t.mock.method(global, "fetch", (_url, options) => {
    requestBody = options.body;
    notifyFetchStarted();
    return new Promise((resolve) => {
      resolveFetch = resolve;
    });
  });

  const pendingResult = handleTranscript(createTranscript(sessionId));
  await fetchStarted;

  await handleTranscript(
    createTranscript(sessionId, {
      text: "Actually, point to the door.",
      isFinal: false,
      speechFinal: false
    })
  );
  resolveFetch(
    createAIResponse(
      { status: "MATCH", text: "Please raise your hand." },
      requestBody
    )
  );

  const result = await pendingResult;
  assert.equal(result.status, "INCOMPLETE");
  assert.equal(result.reason, "STALE_ANALYSIS");
  assert.equal(result.text, undefined);
});

test("cleanupSession removes buffers and conversation history", async (t) => {
  const { createSessionId } = await prepareTest(t);
  const sessionId = createSessionId();
  await handleTranscript(
    createTranscript(sessionId, {
      text: "Please raise",
      speechFinal: false
    })
  );

  assert.equal(cleanupSession(sessionId), true);
  assert.deepEqual(getHistory(sessionId), []);
  assert.equal(cleanupSession(sessionId), false);
});

test("handleTranscript creates an instruction with a unique ID", async (t) => {
  const { createSessionId } = await prepareTest(t);
  const sessionId = createSessionId();
  mockAIResponses(t, [
    { status: "MATCH", text: "Please raise your hand." }
  ]);

  const event = createTranscript(sessionId);
  const result = await handleTranscript(event);

  assert.equal(result.sessionId, sessionId);
  assert.equal(result.status, "MATCH");
  assert.match(
    result.instructionId,
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
  );
  assert.equal(result.text, "Please raise your hand.");
  assert.deepEqual(result.transcriptIds, [event.transcriptId]);
  assert.equal(result.replacesInstructionId, undefined);
  assert.equal(result.mediaRecommendation, null);
});

test("handleTranscript returns a catalog-validated visual recommendation for approval", async (t) => {
  const { createSessionId } = await prepareTest(t);
  const sessionId = createSessionId();
  const getRequestCount = mockAIResponses(t, [
    {
      status: "MATCH",
      text: "Please raise your hand.",
      mediaId: "demo-raise-hand"
    }
  ]);

  const event = createTranscript(sessionId);
  const result = await handleTranscript(event);

  assert.equal(getRequestCount(), 1);
  assert.equal(result.status, "MATCH");
  assert.deepEqual(result.mediaRecommendation, {
    sessionId,
    instructionId: result.instructionId,
    mediaId: "demo-raise-hand",
    mediaUrl: "/media/animations/demo-raise-hand.svg",
    mediaType: "animation",
    similarityScore: null,
    approved: false,
    requiresOperatorApproval: true,
    demoAutoDisplay: true
  });
});

test("handleTranscript preserves a valid instruction when no media is selected", async (t) => {
  const { createSessionId } = await prepareTest(t);
  const sessionId = createSessionId();
  mockAIResponses(t, [
    { status: "MATCH", text: "Please look behind you.", mediaId: null }
  ]);

  const result = await handleTranscript(
    createTranscript(sessionId, { text: "Please look behind you." })
  );

  assert.equal(result.status, "MATCH");
  assert.equal(result.text, "Please look behind you.");
  assert.equal(result.mediaRecommendation, null);
});

test("handleTranscript ignores instruction text returned for a non-active status", async (t) => {
  const { createSessionId } = await prepareTest(t);
  const sessionId = createSessionId();
  mockAIResponses(t, [
    {
      status: "INCOMPLETE",
      text: "Could you...",
      transcriptIds: ["fabricated-source-id"],
      mediaId: null
    }
  ]);

  const result = await handleTranscript(
    createTranscript(sessionId, { text: "Could you..." })
  );

  assert.equal(result.status, "INCOMPLETE");
  assert.equal(result.instructionId, undefined);
  assert.equal(result.mediaRecommendation, undefined);
});

test("handleTranscript rejects a model-selected media ID outside the catalog", async (t) => {
  const { createSessionId } = await prepareTest(t);
  const sessionId = createSessionId();
  mockAIResponses(t, [
    {
      status: "MATCH",
      text: "Please raise your hand.",
      mediaId: "not-in-the-catalog"
    }
  ]);

  await assert.rejects(handleTranscript(createTranscript(sessionId)), {
    code: "INVALID_AI_RESPONSE"
  });
});

test("handleTranscript reports cancellation when a new instruction replaces the active one", async (t) => {
  const { createSessionId } = await prepareTest(t);
  const sessionId = createSessionId();
  mockAIResponses(t, [
    { status: "MATCH", text: "Please raise your hand." },
    { status: "MATCH", text: "Please point to the door." }
  ]);

  const firstEvent = createTranscript(sessionId);
  const replacementEvent = createTranscript(sessionId, {
    text: "Please point to the door."
  });
  const first = await handleTranscript(firstEvent);
  const replacement = await handleTranscript(replacementEvent);

  assert.equal(replacement.status, "MATCH");
  assert.equal(replacement.text, "Please point to the door.");
  assert.deepEqual(replacement.transcriptIds, [
    replacementEvent.transcriptId
  ]);
  assert.notEqual(replacement.instructionId, first.instructionId);
  assert.deepEqual(replacement.cancelledInstruction, {
    sessionId,
    instructionId: first.instructionId,
    transcriptIds: [firstEvent.transcriptId]
  });
  assert.equal(replacement.replacesInstructionId, first.instructionId);
});

test("handleTranscript cancels the active instruction only after explicit cancellation", async (t) => {
  const { createSessionId } = await prepareTest(t);
  const sessionId = createSessionId();
  mockAIResponses(t, [
    { status: "MATCH", text: "Please raise your hand." },
    { status: "CANCELLED", text: "Cancel that instruction." }
  ]);

  const activeEvent = createTranscript(sessionId);
  const cancellationEvent = createTranscript(sessionId, {
    text: "Cancel that instruction."
  });
  const active = await handleTranscript(activeEvent);
  const cancellation = await handleTranscript(cancellationEvent);

  assert.deepEqual(cancellation, {
    sessionId,
    status: "CANCELLED",
    instructionId: active.instructionId,
    transcriptIds: [activeEvent.transcriptId],
    cancellationTranscriptIds: [cancellationEvent.transcriptId]
  });
});

test("handleTranscript reuses the active instruction ID for a repeated instruction", async (t) => {
  const { createSessionId } = await prepareTest(t);
  const sessionId = createSessionId();
  mockAIResponses(t, [
    { status: "MATCH", text: "Please raise your hand." },
    { status: "MATCH", text: "Please raise your hand" }
  ]);

  const firstEvent = createTranscript(sessionId);
  const repeatedEvent = createTranscript(sessionId, {
    text: "Please raise your hand"
  });
  const first = await handleTranscript(firstEvent);
  const repeated = await handleTranscript(repeatedEvent);

  assert.equal(repeated.instructionId, first.instructionId);
  assert.equal(repeated.text, first.text);
  assert.deepEqual(repeated.transcriptIds, [firstEvent.transcriptId]);
  assert.equal(repeated.cancelledInstruction, undefined);
  assert.equal(repeated.replacesInstructionId, undefined);
});

test("active instructions and cancellation are isolated by session", async (t) => {
  const { createSessionId } = await prepareTest(t);
  const firstSessionId = createSessionId();
  const secondSessionId = createSessionId();
  mockAIResponses(t, [
    { status: "MATCH", text: "Please raise your hand." },
    { status: "MATCH", text: "Please raise your hand." },
    { status: "CANCELLED", text: "Cancel that instruction." },
    { status: "MATCH", text: "Please raise your hand." }
  ]);

  const firstInstruction = await handleTranscript(
    createTranscript(firstSessionId)
  );
  const secondInstruction = await handleTranscript(
    createTranscript(secondSessionId)
  );
  const firstCancellation = await handleTranscript(
    createTranscript(firstSessionId, { text: "Cancel that instruction." })
  );
  const secondRepeat = await handleTranscript(
    createTranscript(secondSessionId)
  );

  assert.notEqual(firstInstruction.instructionId, secondInstruction.instructionId);
  assert.equal(firstCancellation.instructionId, firstInstruction.instructionId);
  assert.equal(secondRepeat.instructionId, secondInstruction.instructionId);
});

test("NO_MATCH and INCOMPLETE leave the active instruction unchanged", async (t) => {
  const { createSessionId } = await prepareTest(t);
  const sessionId = createSessionId();
  mockAIResponses(t, [
    { status: "MATCH", text: "Please raise your hand." },
    { status: "NO_MATCH", text: null },
    { status: "INCOMPLETE", text: null },
    { status: "MATCH", text: "Please raise your hand." }
  ]);

  const active = await handleTranscript(createTranscript(sessionId));
  const noMatch = await handleTranscript(
    createTranscript(sessionId, { text: "Can you hear me?" })
  );
  const incomplete = await handleTranscript(
    createTranscript(sessionId, { text: "Could you..." })
  );
  const repeated = await handleTranscript(
    createTranscript(sessionId, { text: "Please raise your hand." })
  );

  assert.equal(noMatch.status, "NO_MATCH");
  assert.equal(noMatch.instructionId, undefined);
  assert.equal(noMatch.replacesInstructionId, undefined);
  assert.equal(incomplete.status, "INCOMPLETE");
  assert.equal(incomplete.instructionId, undefined);
  assert.equal(incomplete.replacesInstructionId, undefined);
  assert.equal(repeated.instructionId, active.instructionId);
});

test("API errors leave the active instruction unchanged", async (t) => {
  const { createSessionId } = await prepareTest(t);
  const sessionId = createSessionId();
  let requestCount = 0;
  t.mock.method(global, "fetch", async (_url, options) => {
    requestCount += 1;
    if (requestCount === 2) {
      return {
        ok: false,
        status: 429,
        headers: { get: () => null }
      };
    }
    return createAIResponse({
      status: "MATCH",
      text: "Please raise your hand."
    }, options.body);
  });

  const active = await handleTranscript(createTranscript(sessionId));
  await assert.rejects(
    handleTranscript(
      createTranscript(sessionId, { text: "Cancel that instruction." })
    ),
    { code: "RATE_LIMITED" }
  );
  const repeated = await handleTranscript(
    createTranscript(sessionId, { text: "Please raise your hand." })
  );

  assert.equal(repeated.instructionId, active.instructionId);
});

test("a stale cancellation cannot cancel a newer active instruction", async (t) => {
  const { createSessionId } = await prepareTest(t);
  const sessionId = createSessionId();
  let requestCount = 0;
  let resolveCancellation;
  let cancellationRequestBody;
  let notifyCancellationStarted;
  const cancellationStarted = new Promise((resolve) => {
    notifyCancellationStarted = resolve;
  });

  t.mock.method(global, "fetch", (_url, options) => {
    requestCount += 1;
    if (requestCount === 1 || requestCount === 3) {
      return Promise.resolve(
        createAIResponse(
          { status: "MATCH", text: "Please raise your hand." },
          options.body
        )
      );
    }

    cancellationRequestBody = options.body;
    notifyCancellationStarted();
    return new Promise((resolve) => {
      resolveCancellation = resolve;
    });
  });

  const active = await handleTranscript(createTranscript(sessionId));
  const pendingCancellation = handleTranscript(
    createTranscript(sessionId, { text: "Cancel that instruction." })
  );
  await cancellationStarted;

  await handleTranscript(
    createTranscript(sessionId, {
      text: "A newer interim update.",
      isFinal: false,
      speechFinal: false
    })
  );
  resolveCancellation(
    createAIResponse({
      status: "CANCELLED",
      text: "Cancel that instruction."
    }, cancellationRequestBody)
  );

  const staleResult = await pendingCancellation;
  const repeated = await handleTranscript(
    createTranscript(sessionId, { text: "Please raise your hand." })
  );

  assert.equal(staleResult.status, "INCOMPLETE");
  assert.equal(staleResult.reason, "STALE_ANALYSIS");
  assert.equal(repeated.instructionId, active.instructionId);
});

test("cleanup removes active state and prevents stale results from affecting a reused session ID", async (t) => {
  const { createSessionId } = await prepareTest(t);
  const sessionId = createSessionId();
  const event = createTranscript(sessionId);
  let requestCount = 0;
  let oldRequestBody;
  let resolveOldRequest;
  let notifyOldRequestStarted;
  const oldRequestStarted = new Promise((resolve) => {
    notifyOldRequestStarted = resolve;
  });

  t.mock.method(global, "fetch", (_url, options) => {
    requestCount += 1;
    if (requestCount === 1) {
      oldRequestBody = options.body;
      notifyOldRequestStarted();
      return new Promise((resolve) => {
        resolveOldRequest = resolve;
      });
    }
    return Promise.resolve(
      createAIResponse(
        { status: "MATCH", text: "Please raise your hand." },
        options.body
      )
    );
  });

  const staleRequest = handleTranscript(event);
  await oldRequestStarted;
  assert.equal(cleanupSession(sessionId), true);

  const currentResult = await handleTranscript(event);
  resolveOldRequest(
    createAIResponse(
      { status: "MATCH", text: "Please raise your hand." },
      oldRequestBody
    )
  );
  const staleResult = await staleRequest;

  assert.equal(staleResult.status, "INCOMPLETE");
  assert.equal(staleResult.reason, "STALE_ANALYSIS");
  assert.equal(staleResult.instructionId, undefined);
  assert.equal(currentResult.status, "MATCH");
  assert.ok(currentResult.instructionId);
  assert.equal(getHistory(sessionId).length, 1);
});

test("cleanup resets the active instruction for a reused session ID", async (t) => {
  const { createSessionId } = await prepareTest(t);
  const sessionId = createSessionId();
  mockAIResponses(t, [
    { status: "MATCH", text: "Please raise your hand." },
    { status: "MATCH", text: "Please raise your hand." }
  ]);

  const first = await handleTranscript(createTranscript(sessionId));
  assert.equal(cleanupSession(sessionId), true);
  const afterCleanup = await handleTranscript(createTranscript(sessionId));

  assert.notEqual(afterCleanup.instructionId, first.instructionId);
});
