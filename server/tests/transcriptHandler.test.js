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

async function prepareTest(t, mockTimeout = "1000") {
  const previousEnvironment = Object.fromEntries(
    ENV_KEYS.map((key) => [key, process.env[key]])
  );
  process.env.ADAPTION_API_KEY = "test-api-key";
  process.env.ADAPTION_MODEL = "test-model";
  process.env.ADAPTION_TIMEOUT_MS = mockTimeout;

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
  if (requestBody) {
    const request = JSON.parse(requestBody);
    const userMessage = request.messages.find(
      (message) => message.role === "user"
    );
    if (userMessage) {
      const requestData = JSON.parse(userMessage.content);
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
  const responseBody = {
    ...response,
    transcriptIds: sourceIds
  };
  return {
    ok: true,
    status: 200,
    headers: { get: () => null },
    json: async () => ({
      choices: [{ message: { content: JSON.stringify(responseBody) } }]
    })
  };
}

function mockControlledAI(t, respond) {
  let requestCount = 0;
  let activeRequests = 0;
  let maxConcurrentRequests = 0;
  t.mock.method(global, "fetch", async (_url, options) => {
    activeRequests += 1;
    maxConcurrentRequests = Math.max(
      maxConcurrentRequests,
      activeRequests
    );
    try {
      const request = JSON.parse(options.body);
      const userMessage = request.messages.find(
        (message) => message.role === "user"
      );
      const conversation = JSON.parse(userMessage.content).conversation;
      const response = await respond(conversation, requestCount++);
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => ({
          choices: [{ message: { content: JSON.stringify(response) } }]
        })
      };
    } finally {
      activeRequests -= 1;
    }
  });

  return {
    getRequestCount: () => requestCount,
    getMaxConcurrentRequests: () => maxConcurrentRequests
  };
}

function createDeferred() {
  let resolve;
  const promise = new Promise((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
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

test("handleTranscript grounds English and Hebrew instructions across speech endpoints", async (t) => {
  const { createSessionId } = await prepareTest(t);
  const cases = [
    {
      parts: ["Please raise", "your hand."],
      expectedText: "Please raise your hand."
    },
    {
      parts: ["בבקשה תרים", "את היד."],
      expectedText: "בבקשה תרים את היד."
    }
  ];
  const ai = mockControlledAI(t, (conversation, requestIndex) => {
    const testCase = cases[Math.floor(requestIndex / 2)];
    if (requestIndex % 2 === 0) {
      return { status: "INCOMPLETE", text: null, transcriptIds: [] };
    }
    return {
      status: "MATCH",
      text: testCase.expectedText,
      transcriptIds: conversation
        .filter((message) => message.speaker === "dispatcher")
        .flatMap((message) =>
          message.segments.map((segment) => segment.transcriptId)
        )
    };
  });

  for (const testCase of cases) {
    const sessionId = createSessionId();
    const first = createTranscript(sessionId, {
      text: testCase.parts[0],
      speechFinal: true
    });
    const second = createTranscript(sessionId, {
      text: testCase.parts[1],
      speechFinal: true
    });

    assert.equal((await handleTranscript(first)).status, "INCOMPLETE");
    const result = await handleTranscript(second);

    assert.equal(result.status, "MATCH");
    assert.equal(result.text, testCase.expectedText);
    assert.deepEqual(result.transcriptIds, [
      first.transcriptId,
      second.transcriptId
    ]);
  }

  assert.equal(ai.getRequestCount(), 4);
});

test("extracts a short instruction fragmented across three speechFinal events", async (t) => {
  const { createSessionId } = await prepareTest(t);
  const sessionId = createSessionId();
  const parts = ["Please", "wave to", "the window."];
  const expectedText = parts.join(" ");
  const ai = mockControlledAI(t, (conversation, requestIndex) => {
    if (requestIndex < parts.length - 1) {
      return { status: "INCOMPLETE", text: null, transcriptIds: [] };
    }

    return {
      status: "MATCH",
      text: expectedText,
      transcriptIds: conversation
        .filter((message) => message.speaker === "dispatcher")
        .flatMap((message) =>
          message.segments.map((segment) => segment.transcriptId)
        )
    };
  });

  const events = parts.map((text) =>
    createTranscript(sessionId, { text, speechFinal: true })
  );
  const results = [];
  for (const event of events) {
    results.push(await handleTranscript(event));
  }

  assert.deepEqual(results.map((result) => result.status), [
    "INCOMPLETE",
    "INCOMPLETE",
    "MATCH"
  ]);
  assert.equal(results[2].text, expectedText);
  assert.deepEqual(
    results[2].transcriptIds,
    events.map((event) => event.transcriptId)
  );
  assert.equal(ai.getRequestCount(), 3);
});

test("grounds one instruction fragmented across six short speechFinal events", async (t) => {
  const { createSessionId } = await prepareTest(t);
  const sessionId = createSessionId();
  const parts = ["Please", "wave", "to", "the", "open", "window."];
  const expectedText = parts.join(" ");
  const ai = mockControlledAI(t, (conversation, requestIndex) => {
    if (requestIndex < parts.length - 1) {
      return { status: "INCOMPLETE", text: null, transcriptIds: [] };
    }

    return {
      status: "MATCH",
      text: expectedText,
      transcriptIds: conversation
        .filter((message) => message.speaker === "dispatcher")
        .flatMap((message) =>
          message.segments.map((segment) => segment.transcriptId)
        )
    };
  });
  const events = parts.map((text) =>
    createTranscript(sessionId, { text, speechFinal: true })
  );
  const results = [];
  for (const event of events) {
    results.push(await handleTranscript(event));
  }

  assert.equal(results.at(-1).status, "MATCH");
  assert.equal(results.at(-1).text, expectedText);
  assert.deepEqual(
    results.at(-1).transcriptIds,
    events.map((event) => event.transcriptId)
  );
  assert.equal(ai.getRequestCount(), 6);
});

test("coalesces rapid speechFinal events while analysis is pending without losing a valid instruction", async (t) => {
  const { createSessionId } = await prepareTest(t);
  const sessionId = createSessionId();
  const parts = ["Please", "wave to", "the window."];
  const expectedText = parts.join(" ");
  const events = parts.map((text) =>
    createTranscript(sessionId, { text, speechFinal: true })
  );
  let resolveFirstResponse;
  let notifyFirstRequest;
  const firstRequestStarted = new Promise((resolve) => {
    notifyFirstRequest = resolve;
  });
  const ai = mockControlledAI(t, (conversation, requestIndex) => {
    if (requestIndex === 0) {
      notifyFirstRequest();
      return new Promise((resolve) => {
        resolveFirstResponse = () => resolve({
          status: "MATCH",
          text: parts[0],
          transcriptIds: [events[0].transcriptId]
        });
      });
    }

    const dispatcherMessages = conversation.filter(
      (message) => message.speaker === "dispatcher"
    );
    assert.deepEqual(
      dispatcherMessages.map((message) => message.text),
      parts
    );
    return {
      status: "MATCH",
      text: expectedText,
      transcriptIds: dispatcherMessages.flatMap((message) =>
        message.segments.map((segment) => segment.transcriptId)
      )
    };
  });

  const firstPromise = handleTranscript(events[0]);
  await firstRequestStarted;
  const duplicateResult = await handleTranscript({
    ...events[0],
    text: "Changed duplicate payload."
  });
  const secondPromise = handleTranscript(events[1]);
  const thirdPromise = handleTranscript(events[2]);
  resolveFirstResponse();

  const [firstResult, secondResult, thirdResult] = await Promise.all([
    firstPromise,
    secondPromise,
    thirdPromise
  ]);
  assert.equal(duplicateResult.reason, "DUPLICATE_EVENT_IGNORED");
  assert.equal(firstResult.reason, "STALE_ANALYSIS");
  assert.equal(secondResult.reason, "STALE_ANALYSIS");
  assert.equal(thirdResult.status, "MATCH");
  assert.equal(thirdResult.text, expectedText);
  assert.deepEqual(
    thirdResult.transcriptIds,
    events.map((event) => event.transcriptId)
  );
  assert.equal(ai.getRequestCount(), 2);
  assert.equal(ai.getMaxConcurrentRequests(), 1);
});

test("does not turn negation split across English or Hebrew utterances into a match", async (t) => {
  const { createSessionId } = await prepareTest(t);
  const cases = [
    {
      parts: ["Please do not", "raise your hand."],
      language: "en"
    },
    {
      parts: ["בבקשה אל", "תרים את היד."],
      language: "he"
    }
  ];
  const ai = mockControlledAI(t, (_conversation, requestIndex) => {
    return requestIndex % 2 === 0
      ? { status: "INCOMPLETE", text: null, transcriptIds: [] }
      : { status: "NO_MATCH", text: null, transcriptIds: [] };
  });

  for (const testCase of cases) {
    const sessionId = createSessionId();
    const first = createTranscript(sessionId, {
      text: testCase.parts[0],
      language: testCase.language,
      speechFinal: true
    });
    const second = createTranscript(sessionId, {
      text: testCase.parts[1],
      language: testCase.language,
      speechFinal: true
    });

    assert.equal((await handleTranscript(first)).status, "INCOMPLETE");
    const result = await handleTranscript(second);
    assert.equal(result.status, "NO_MATCH");
    assert.equal(result.instructionId, undefined);
  }

  assert.equal(ai.getRequestCount(), 4);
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

test("a split negation blocks an action from a later transcript segment", async t => {
  const { createSessionId } = await prepareTest(t);
  const cases = [["en", "Do not...", "open the door"], ["he", "אל תעשה...", "עיסוי לב"], ["he", "אל", "תפתחי את הדלת"]];
  mockAIResponses(t, cases.flatMap(([, , text]) => [
    { status: "INCOMPLETE", text: null }, { status: "MATCH", text }, { status: "MATCH", text }
  ]));
  for (const [language, prefix, text] of cases) {
    const session = createSessionId();
    const send = phrase => handleTranscript(createTranscript(session, { text: phrase, language }));
    await send(prefix);
    assert.equal((await send(text)).status, "NO_MATCH");
    assert.equal((await send(text)).status, "MATCH");
  }
});

test("prohibitions cannot become positive instructions, including split source segments", async t => {
  const { createSessionId } = await prepareTest(t);
  const cases = [
    ["en", "Don't open the door.", "open the door."],
    ["he", "אל תפתח את הדלת.", "פתח את הדלת."],
    ["en", "Do not", "open the door"],
    ["he", "אל", "תפתח את הדלת"]
  ];
  const responses = cases.flatMap(([, first, match]) =>
    first === "Do not" || first === "אל"
      ? [
          { status: "INCOMPLETE", text: null },
          { status: "MATCH", text: match }
        ]
      : [{ status: "MATCH", text: match }]
  );
  mockControlledAI(t, (conversation, requestIndex) => {
    const response = responses[requestIndex];
    if (response.status !== "MATCH") {
      return { ...response, transcriptIds: [] };
    }
    const latestMessage = conversation
      .filter((message) => message.speaker === "dispatcher")
      .at(-1);
    const sourceSegment = latestMessage.segments.find((segment) =>
      segment.text.includes(response.text)
    );
    return {
      ...response,
      transcriptIds: [sourceSegment.transcriptId]
    };
  });
  for (const [language, first, rest] of cases) {
    const sessionId = createSessionId();
    const split = first === "Do not" || first === "אל";
    if (split) {
      assert.equal((await handleTranscript(createTranscript(sessionId, {
        language,
        text: first
      }))).status, "INCOMPLETE");
      const result = await handleTranscript(createTranscript(sessionId, { language, text: rest }));
      assert.equal(result.status, "NO_MATCH");
      assert.equal(result.reason, "NEGATED_SOURCE");
    } else {
      const result = await handleTranscript(createTranscript(sessionId, { language, text: first }));
      assert.equal(result.status, "NO_MATCH");
      assert.equal(result.reason, "NEGATED_SOURCE");
    }
  }
});

test("unrelated negation does not block a positive instruction in the same utterance", async t => {
  const { createSessionId } = await prepareTest(t);
  const cases = [
    ["en", "There is no time, open the door.", "open the door."],
    ["he", "אין זמן, פתח את הדלת.", "פתח את הדלת."]
  ];
  mockAIResponses(t, cases.map(([, , text]) => ({ status: "MATCH", text })));
  for (const [language, mixed, positive] of cases) {
    const session = createSessionId();
    const result = await handleTranscript(createTranscript(session, {
      text: mixed,
      language
    }));
    assert.equal(result.status, "MATCH");
    assert.equal(result.text, positive);
  }
});

test("a negated action can be replaced by an explicit positive alternative in English and Hebrew", async t => {
  const { createSessionId } = await prepareTest(t);
  const cases = [
    ["en", "Open the door.", "Don't open the door. Raise your hand instead.", "Raise your hand instead."],
    ["he", "פתח את הדלת.", "אל תפתח את הדלת. הרם את היד במקום זאת.", "הרם את היד במקום זאת."]
  ];
  mockAIResponses(t, cases.flatMap(([, initial, , replacement]) => [
    { status: "MATCH", text: initial },
    { status: "MATCH", text: replacement }
  ]));
  for (const [language, initialText, replacementText, replacementInstruction] of cases) {
    const sessionId = createSessionId();
    const initial = await handleTranscript(createTranscript(sessionId, {
      language,
      text: initialText
    }));
    const replacement = await handleTranscript(createTranscript(sessionId, {
      language,
      text: replacementText
    }));
    assert.equal(initial.status, "MATCH");
    assert.equal(replacement.status, "MATCH");
    assert.equal(replacement.text, replacementInstruction);
    assert.equal(replacement.replacesInstructionId, initial.instructionId);
  }
});

test("a negative instruction cancels only the matching active instruction", async t => {
  const { createSessionId } = await prepareTest(t);
  const cases = [
    ["en", "Open the door.", "Don't open the door.", "Don't open the door."],
    ["he", "פתח את הדלת.", "אל תפתח את הדלת.", "אל תפתח את הדלת."]
  ];
  mockAIResponses(t, cases.flatMap(([, active, , cancellation]) => [
    { status: "MATCH", text: active },
    { status: "CANCELLED", text: cancellation }
  ]));
  for (const [language, activeText, cancellationText] of cases) {
    const sessionId = createSessionId();
    const active = await handleTranscript(createTranscript(sessionId, {
      language,
      text: activeText
    }));
    const cancellation = await handleTranscript(createTranscript(sessionId, {
      language,
      text: cancellationText
    }));
    assert.equal(cancellation.status, "CANCELLED");
    assert.equal(cancellation.instructionId, active.instructionId);
  }
});

test("an unrelated prohibition cannot cancel the active instruction", async t => {
  const { createSessionId } = await prepareTest(t);
  const sessionId = createSessionId();
  mockAIResponses(t, [
    { status: "MATCH", text: "Raise your hand." },
    { status: "CANCELLED", text: "Don't open the door." },
    { status: "MATCH", text: "Raise your hand." }
  ]);
  const active = await handleTranscript(createTranscript(sessionId, {
    text: "Raise your hand."
  }));
  const rejectedCancellation = await handleTranscript(createTranscript(sessionId, {
    text: "Don't open the door."
  }));

  assert.equal(rejectedCancellation.status, "NO_MATCH");
  assert.equal(rejectedCancellation.reason, "NEGATED_SOURCE");
  assert.equal(rejectedCancellation.instructionId, undefined);
  const repeated = await handleTranscript(createTranscript(sessionId, {
    text: "Raise your hand."
  }));
  assert.equal(repeated.instructionId, active.instructionId);
});

test("a cancellation result without a grounded active instruction is held", async t => {
  const { createSessionId } = await prepareTest(t);
  const sessionId = createSessionId();
  mockAIResponses(t, [
    { status: "CANCELLED", text: "Don't open the door." }
  ]);

  const result = await handleTranscript(createTranscript(sessionId, {
    text: "Don't open the door."
  }));
  assert.equal(result.status, "NO_MATCH");
  assert.equal(result.reason, "NEGATED_SOURCE");
});

test("a replacement action is detected after a prohibition in both languages", async t => {
  const { createSessionId } = await prepareTest(t);
  const cases = [
    ["en", "Don't open the door. Raise your hand instead.", "Raise your hand instead."],
    ["he", "אל תפתח את הדלת. הרם את היד במקום זאת.", "הרם את היד במקום זאת."]
  ];
  mockAIResponses(t, cases.map(([, , replacement]) => ({
    status: "MATCH",
    text: replacement
  })));
  for (const [language, source, replacement] of cases) {
    const result = await handleTranscript(createTranscript(createSessionId(), {
      language,
      text: source
    }));
    assert.equal(result.status, "MATCH");
    assert.equal(result.text, replacement);
  }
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

test("reanalyzes a pending dispatcher instruction after a citizen objection", async (t) => {
  const { createSessionId } = await prepareTest(t);
  const sessionId = createSessionId();
  const instruction = "Please raise your hand.";
  const dispatcherEvent = createTranscript(sessionId, { text: instruction });
  let resolveFirstResponse;
  let notifyFirstRequest;
  const firstRequestStarted = new Promise((resolve) => {
    notifyFirstRequest = resolve;
  });
  const ai = mockControlledAI(t, (conversation, requestIndex) => {
    const latestDispatcher = conversation
      .filter((message) => message.speaker === "dispatcher")
      .at(-1);
    const response = {
      status: "MATCH",
      text: instruction,
      transcriptIds: [dispatcherEvent.transcriptId]
    };
    if (requestIndex === 0) {
      notifyFirstRequest();
      return new Promise((resolve) => {
        resolveFirstResponse = () => resolve(response);
      });
    }
    assert.equal(latestDispatcher.text, instruction);
    return response;
  });

  const pendingDispatcherResult = handleTranscript(dispatcherEvent);
  await firstRequestStarted;
  const citizenResult = await handleTranscript(
    createTranscript(sessionId, {
      speaker: "citizen",
      text: "I cannot hear you."
    })
  );
  resolveFirstResponse();

  const dispatcherResult = await pendingDispatcherResult;
  assert.equal(citizenResult.reason, "AWAITING_DISPATCHER");
  assert.equal(dispatcherResult.status, "MATCH");
  assert.equal(dispatcherResult.text, instruction);
  assert.deepEqual(dispatcherResult.transcriptIds, [
    dispatcherEvent.transcriptId
  ]);
  assert.equal(ai.getRequestCount(), 2);
  assert.equal(ai.getMaxConcurrentRequests(), 1);
});

test("a replacement arriving during analysis supersedes the pending instruction", async (t) => {
  const { createSessionId } = await prepareTest(t);
  const sessionId = createSessionId();
  const original = createTranscript(sessionId, {
    text: "Please raise your hand."
  });
  const replacement = createTranscript(sessionId, {
    text: "Actually, point to the door instead."
  });
  let resolveOriginal;
  let notifyOriginalRequest;
  const originalRequestStarted = new Promise((resolve) => {
    notifyOriginalRequest = resolve;
  });
  const ai = mockControlledAI(t, (_conversation, requestIndex) => {
    if (requestIndex === 0) {
      notifyOriginalRequest();
      return new Promise((resolve) => {
        resolveOriginal = () => resolve({
          status: "MATCH",
          text: original.text,
          transcriptIds: [original.transcriptId]
        });
      });
    }
    return {
      status: "MATCH",
      text: replacement.text,
      transcriptIds: [replacement.transcriptId]
    };
  });

  const originalResultPromise = handleTranscript(original);
  await originalRequestStarted;
  const replacementResultPromise = handleTranscript(replacement);
  resolveOriginal();

  const [originalResult, replacementResult] = await Promise.all([
    originalResultPromise,
    replacementResultPromise
  ]);
  assert.equal(originalResult.reason, "STALE_ANALYSIS");
  assert.equal(replacementResult.status, "MATCH");
  assert.equal(replacementResult.text, replacement.text);
  assert.deepEqual(replacementResult.transcriptIds, [
    replacement.transcriptId
  ]);
  assert.equal(replacementResult.replacesInstructionId, undefined);
  assert.equal(ai.getRequestCount(), 2);
  assert.equal(ai.getMaxConcurrentRequests(), 1);
});

test("a cancellation arriving during analysis prevents the pending match from applying", async (t) => {
  const { createSessionId } = await prepareTest(t);
  const sessionId = createSessionId();
  const activeEvent = createTranscript(sessionId, {
    text: "Please raise your hand."
  });
  const pendingEvent = createTranscript(sessionId, {
    text: "Please point to the door."
  });
  const cancellationEvent = createTranscript(sessionId, {
    text: "Cancel that instruction."
  });
  let resolvePendingResponse;
  let notifyPendingRequest;
  const pendingRequestStarted = new Promise((resolve) => {
    notifyPendingRequest = resolve;
  });
  const ai = mockControlledAI(t, (_conversation, requestIndex) => {
    if (requestIndex === 0) {
      return {
        status: "MATCH",
        text: activeEvent.text,
        transcriptIds: [activeEvent.transcriptId]
      };
    }
    if (requestIndex === 1) {
      notifyPendingRequest();
      return new Promise((resolve) => {
        resolvePendingResponse = () => resolve({
          status: "MATCH",
          text: pendingEvent.text,
          transcriptIds: [pendingEvent.transcriptId]
        });
      });
    }
    return {
      status: "CANCELLED",
      text: cancellationEvent.text,
      transcriptIds: [cancellationEvent.transcriptId]
    };
  });

  const active = await handleTranscript(activeEvent);
  const pendingResultPromise = handleTranscript(pendingEvent);
  await pendingRequestStarted;
  const cancellationResultPromise = handleTranscript(cancellationEvent);
  resolvePendingResponse();

  const [pendingResult, cancellationResult] = await Promise.all([
    pendingResultPromise,
    cancellationResultPromise
  ]);
  assert.equal(pendingResult.reason, "STALE_ANALYSIS");
  assert.equal(cancellationResult.status, "CANCELLED");
  assert.equal(cancellationResult.instructionId, active.instructionId);
  assert.deepEqual(cancellationResult.cancellationTranscriptIds, [
    cancellationEvent.transcriptId
  ]);
  assert.equal(ai.getRequestCount(), 3);
  assert.equal(ai.getMaxConcurrentRequests(), 1);
});

test("rapid updates preserve the active instruction replacement contract", async (t) => {
  const { createSessionId } = await prepareTest(t);
  const sessionId = createSessionId();
  const activeEvent = createTranscript(sessionId, {
    text: "Please raise your hand."
  });
  const pendingEvent = createTranscript(sessionId, {
    text: "Please sit on the chair."
  });
  const unrelatedEvent = createTranscript(sessionId, {
    text: "I am checking."
  });
  const replacementEvent = createTranscript(sessionId, {
    text: "Instead, wave to the window."
  });
  let resolvePendingResponse;
  let notifyPendingRequest;
  const pendingRequestStarted = new Promise((resolve) => {
    notifyPendingRequest = resolve;
  });
  const ai = mockControlledAI(t, (_conversation, requestIndex) => {
    if (requestIndex === 0) {
      return {
        status: "MATCH",
        text: activeEvent.text,
        transcriptIds: [activeEvent.transcriptId]
      };
    }
    if (requestIndex === 1) {
      notifyPendingRequest();
      return new Promise((resolve) => {
        resolvePendingResponse = () => resolve({
          status: "MATCH",
          text: pendingEvent.text,
          transcriptIds: [pendingEvent.transcriptId]
        });
      });
    }
    return {
      status: "MATCH",
      text: replacementEvent.text,
      transcriptIds: [replacementEvent.transcriptId]
    };
  });

  const active = await handleTranscript(activeEvent);
  const pendingPromise = handleTranscript(pendingEvent);
  await pendingRequestStarted;
  const duplicateResult = await handleTranscript({
    ...pendingEvent,
    text: "Changed duplicate payload."
  });
  const unrelatedPromise = handleTranscript(unrelatedEvent);
  const replacementPromise = handleTranscript(replacementEvent);
  resolvePendingResponse();

  const [pendingResult, unrelatedResult, replacementResult] =
    await Promise.all([
      pendingPromise,
      unrelatedPromise,
      replacementPromise
    ]);
  assert.equal(duplicateResult.reason, "DUPLICATE_EVENT_IGNORED");
  assert.equal(pendingResult.reason, "STALE_ANALYSIS");
  assert.equal(unrelatedResult.reason, "STALE_ANALYSIS");
  assert.equal(replacementResult.status, "MATCH");
  assert.equal(replacementResult.replacesInstructionId, active.instructionId);
  assert.deepEqual(replacementResult.cancelledInstruction, {
    sessionId,
    instructionId: active.instructionId,
    transcriptIds: [activeEvent.transcriptId]
  });
  assert.deepEqual(replacementResult.transcriptIds, [
    replacementEvent.transcriptId
  ]);
  assert.equal(ai.getRequestCount(), 3);
  assert.equal(ai.getMaxConcurrentRequests(), 1);
});

test("coalesces rapid updates into one cancellation result for the active instruction", async (t) => {
  const { createSessionId } = await prepareTest(t);
  const sessionId = createSessionId();
  const activeEvent = createTranscript(sessionId, {
    text: "Please raise your hand."
  });
  const pendingEvent = createTranscript(sessionId, {
    text: "Please point to the door."
  });
  const unrelatedEvent = createTranscript(sessionId, {
    text: "The caller is ready."
  });
  const cancellationEvent = createTranscript(sessionId, {
    text: "Cancel that instruction."
  });
  let resolvePendingResponse;
  let notifyPendingRequest;
  const pendingRequestStarted = new Promise((resolve) => {
    notifyPendingRequest = resolve;
  });
  const ai = mockControlledAI(t, (_conversation, requestIndex) => {
    if (requestIndex === 0) {
      return {
        status: "MATCH",
        text: activeEvent.text,
        transcriptIds: [activeEvent.transcriptId]
      };
    }
    if (requestIndex === 1) {
      notifyPendingRequest();
      return new Promise((resolve) => {
        resolvePendingResponse = () => resolve({
          status: "MATCH",
          text: pendingEvent.text,
          transcriptIds: [pendingEvent.transcriptId]
        });
      });
    }
    return {
      status: "CANCELLED",
      text: cancellationEvent.text,
      transcriptIds: [cancellationEvent.transcriptId]
    };
  });

  const active = await handleTranscript(activeEvent);
  const pendingPromise = handleTranscript(pendingEvent);
  await pendingRequestStarted;
  const unrelatedPromise = handleTranscript(unrelatedEvent);
  const cancellationPromise = handleTranscript(cancellationEvent);
  resolvePendingResponse();

  const [pendingResult, unrelatedResult, cancellationResult] =
    await Promise.all([
      pendingPromise,
      unrelatedPromise,
      cancellationPromise
    ]);
  assert.equal(pendingResult.reason, "STALE_ANALYSIS");
  assert.equal(unrelatedResult.reason, "STALE_ANALYSIS");
  assert.equal(cancellationResult.status, "CANCELLED");
  assert.equal(cancellationResult.instructionId, active.instructionId);
  assert.deepEqual(cancellationResult.transcriptIds, [
    activeEvent.transcriptId
  ]);
  assert.deepEqual(cancellationResult.cancellationTranscriptIds, [
    cancellationEvent.transcriptId
  ]);
  assert.equal(ai.getRequestCount(), 3);
  assert.equal(ai.getMaxConcurrentRequests(), 1);
});

test("reanalyzes pending instruction with unrelated dispatcher updates and coalesces the retry", async (t) => {
  const { createSessionId } = await prepareTest(t);
  const sessionId = createSessionId();
  const instruction = "Please raise your hand.";
  const originalEvent = createTranscript(sessionId, { text: instruction });
  let resolveFirstResponse;
  let notifyFirstRequest;
  const firstRequestStarted = new Promise((resolve) => {
    notifyFirstRequest = resolve;
  });
  const ai = mockControlledAI(t, (conversation, requestIndex) => {
    const dispatcherMessages = conversation.filter(
      (message) => message.speaker === "dispatcher"
    );
    if (requestIndex === 0) {
      notifyFirstRequest();
      return new Promise((resolve) => {
        resolveFirstResponse = () => resolve({
          status: "MATCH",
          text: instruction,
          transcriptIds: [originalEvent.transcriptId]
        });
      });
    }

    if (
      requestIndex === 1 &&
      dispatcherMessages.at(-1).text === "The caller is listening."
    ) {
      return {
        status: "MATCH",
        text: instruction,
        transcriptIds: [originalEvent.transcriptId]
      };
    }

    return {
      status: "NO_MATCH",
      text: null,
      transcriptIds: []
    };
  });

  const originalPromise = handleTranscript(originalEvent);
  await firstRequestStarted;
  const unrelatedEvents = [
    createTranscript(sessionId, { text: "The room is quiet." }),
    createTranscript(sessionId, { text: "The caller is listening." })
  ];
  const unrelatedPromises = unrelatedEvents.map((event) =>
    handleTranscript(event)
  );
  resolveFirstResponse();

  const [originalResult, ...unrelatedResults] = await Promise.all([
    originalPromise,
    ...unrelatedPromises
  ]);

  assert.equal(originalResult.reason, "STALE_ANALYSIS");
  assert.equal(unrelatedResults[0].reason, "STALE_ANALYSIS");
  assert.equal(unrelatedResults[1].status, "MATCH");
  assert.equal(unrelatedResults[1].text, instruction);
  assert.deepEqual(unrelatedResults[1].transcriptIds, [
    originalEvent.transcriptId
  ]);
  assert.equal(ai.getRequestCount(), 2);
  assert.equal(ai.getMaxConcurrentRequests(), 1);
});

test("bounds pending grounding context by its expiration time", async (t) => {
  const { createSessionId } = await prepareTest(t);
  const sessionId = createSessionId();
  const first = createTranscript(sessionId, {
    text: "Please raise",
    speechFinal: true
  });
  const second = createTranscript(sessionId, {
    text: "your hand.",
    speechFinal: true
  });
  const getRequestCount = mockAIResponses(t, [
    { status: "INCOMPLETE", text: null },
    {
      status: "MATCH",
      text: "Please raise your hand.",
      transcriptIds: [first.transcriptId, second.transcriptId]
    }
  ]);

  await handleTranscript(first);
  const expiredAt = Date.now() + 15001;
  t.mock.method(Date, "now", () => expiredAt);

  await assert.rejects(handleTranscript(second), {
    code: "INVALID_AI_RESPONSE"
  });
  assert.equal(getRequestCount(), 2);
});

test("does not apply a response after its pending grounding context expires", async (t) => {
  const { createSessionId } = await prepareTest(t);
  const sessionId = createSessionId();
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const instruction = createTranscript(sessionId, {
    text: "Please raise your hand."
  });
  let resolveResponse;
  let notifyRequest;
  const requestStarted = new Promise((resolve) => {
    notifyRequest = resolve;
  });
  mockControlledAI(t, () => {
    notifyRequest();
    return new Promise((resolve) => {
      resolveResponse = resolve;
    });
  });

  const pendingResult = handleTranscript(instruction);
  await requestStarted;
  now += 15001;
  resolveResponse({
    status: "MATCH",
    text: instruction.text,
    transcriptIds: [instruction.transcriptId]
  });

  const result = await pendingResult;
  assert.equal(result.status, "INCOMPLETE");
  assert.equal(result.reason, "ANALYSIS_INCOMPLETE");
});

test("fails closed when fragments exceed the expanded grounding limits", async (t) => {
  const { createSessionId } = await prepareTest(t);
  const sevenPartInstruction = [
    "Please",
    "wave",
    "to",
    "the",
    "small",
    "window",
    "instead."
  ];
  const ai = mockControlledAI(t, (conversation, requestIndex) => {
    const dispatcherMessages = conversation.filter(
      (message) => message.speaker === "dispatcher"
    );
    if (requestIndex < 6) {
      return { status: "INCOMPLETE", text: null, transcriptIds: [] };
    }

    const latestMessage = dispatcherMessages.at(-1);
    if (requestIndex === 6) {
      return {
        status: "MATCH",
        text: sevenPartInstruction.join(" "),
        transcriptIds: dispatcherMessages.flatMap((message) =>
          message.segments.map((segment) => segment.transcriptId)
        )
      };
    }

    return {
      status: "MATCH",
      text: latestMessage.text,
      transcriptIds: latestMessage.segments.map(
        (segment) => segment.transcriptId
      )
    };
  });

  const utteranceSessionId = createSessionId();
  const utteranceEvents = sevenPartInstruction.map((text) =>
    createTranscript(utteranceSessionId, { text, speechFinal: true })
  );
  for (const event of utteranceEvents.slice(0, 6)) {
    assert.equal((await handleTranscript(event)).status, "INCOMPLETE");
  }
  await assert.rejects(handleTranscript(utteranceEvents[6]), {
    code: "INVALID_AI_RESPONSE"
  });

  const segmentSessionId = createSessionId();
  const segmentTexts = Array.from({ length: 25 }, (_value, index) =>
    index === 0 ? "Please wave" : `step ${index}`
  );
  for (const [index, text] of segmentTexts.entries()) {
    const result = handleTranscript(
      createTranscript(segmentSessionId, {
        text,
        speechFinal: index === segmentTexts.length - 1
      })
    );
    if (index < segmentTexts.length - 1) {
      assert.equal((await result).status, "INCOMPLETE");
    } else {
      assert.equal((await result).reason, "ANALYSIS_INCOMPLETE");
    }
  }

  const characterSessionId = createSessionId();
  const longInstruction = "Please wave to the window. ".repeat(120);
  const characterResult = await handleTranscript(
    createTranscript(characterSessionId, { text: longInstruction })
  );
  assert.equal(characterResult.reason, "ANALYSIS_INCOMPLETE");

  assert.equal(ai.getRequestCount(), 7);
  assert.equal(ai.getMaxConcurrentRequests(), 1);
});

test("retries at most four times while conversation context keeps changing", async (t) => {
  const { createSessionId } = await prepareTest(t);
  const sessionId = createSessionId();
  const instruction = createTranscript(sessionId, {
    text: "Please raise your hand."
  });
  const requestStarted = [
    createDeferred(),
    createDeferred(),
    createDeferred(),
    createDeferred()
  ];
  const resolveResponse = [];
  const ai = mockControlledAI(t, (_conversation, requestIndex) => {
    requestStarted[requestIndex].resolve();
    return new Promise((resolve) => {
      resolveResponse[requestIndex] = resolve;
    });
  });

  const pendingResult = handleTranscript(instruction);
  for (let attempt = 0; attempt < 4; attempt += 1) {
    await requestStarted[attempt].promise;
    await handleTranscript(
      createTranscript(sessionId, {
        speaker: "citizen",
        text: `Correction ${attempt + 1}.`
      })
    );
    resolveResponse[attempt]({
      status: "MATCH",
      text: instruction.text,
      transcriptIds: [instruction.transcriptId]
    });
  }

  const result = await pendingResult;
  assert.equal(result.status, "INCOMPLETE");
  assert.equal(result.reason, "ANALYSIS_INCOMPLETE");
  assert.equal(ai.getRequestCount(), 4);
  assert.equal(ai.getMaxConcurrentRequests(), 1);
});

test("performs one bounded recovery attempt against the latest context", async (t) => {
  const { createSessionId } = await prepareTest(t);
  const sessionId = createSessionId();
  const parts = ["Please", "wave to", "the window."];
  const events = parts.map((text) =>
    createTranscript(sessionId, { text, speechFinal: true })
  );
  const requestStarted = [
    createDeferred(),
    createDeferred(),
    createDeferred(),
    createDeferred()
  ];
  const resolveResponse = [];
  const ai = mockControlledAI(t, (conversation, requestIndex) => {
    requestStarted[requestIndex].resolve();
    const dispatcherMessages = conversation.filter(
      (message) => message.speaker === "dispatcher"
    );
    const response = {
      status: "MATCH",
      text: dispatcherMessages.map((message) => message.text).join(" "),
      transcriptIds: dispatcherMessages.flatMap((message) =>
        message.segments.map((segment) => segment.transcriptId)
      )
    };
    if (requestIndex < 3) {
      return new Promise((resolve) => {
        resolveResponse[requestIndex] = () => resolve(response);
      });
    }

    assert.ok(conversation.some(
      (message) => message.speaker === "citizen" && message.text === "I am not ready."
    ));
    return response;
  });

  const firstPromise = handleTranscript(events[0]);
  await requestStarted[0].promise;
  const secondPromise = handleTranscript(events[1]);
  resolveResponse[0]();

  await requestStarted[1].promise;
  const thirdPromise = handleTranscript(events[2]);
  resolveResponse[1]();

  await requestStarted[2].promise;
  const citizenResult = await handleTranscript(
    createTranscript(sessionId, {
      speaker: "citizen",
      text: "I am not ready."
    })
  );
  resolveResponse[2]();

  const recovered = await Promise.race([
    requestStarted[3].promise.then(() => true),
    new Promise((resolve) => setTimeout(() => resolve(false), 100))
  ]);
  if (!recovered) {
    await Promise.all([firstPromise, secondPromise, thirdPromise]);
    assert.fail("Expected one bounded recovery request against the latest context");
  }
  const [firstResult, secondResult, thirdResult] = await Promise.all([
    firstPromise,
    secondPromise,
    thirdPromise
  ]);
  assert.equal(citizenResult.reason, "AWAITING_DISPATCHER");
  assert.equal(firstResult.reason, "STALE_ANALYSIS");
  assert.equal(secondResult.reason, "STALE_ANALYSIS");
  assert.equal(thirdResult.status, "MATCH");
  assert.equal(thirdResult.text, parts.join(" "));
  assert.deepEqual(
    thirdResult.transcriptIds,
    events.map((event) => event.transcriptId)
  );
  assert.equal(ai.getRequestCount(), 4);
  assert.equal(ai.getMaxConcurrentRequests(), 1);
});

test("enforces one overall processing deadline across API attempts", async (t) => {
  const { createSessionId } = await prepareTest(t);
  const sessionId = createSessionId();
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const event = createTranscript(sessionId, {
    text: "Please wave to the window."
  });
  let resolveResponse;
  let notifyRequest;
  const requestStarted = new Promise((resolve) => {
    notifyRequest = resolve;
  });
  const ai = mockControlledAI(t, (conversation) => {
    notifyRequest();
    return new Promise((resolve) => {
      const dispatcherMessages = conversation.filter(
        (message) => message.speaker === "dispatcher"
      );
      resolveResponse = () => resolve({
        status: "MATCH",
        text: event.text,
        transcriptIds: dispatcherMessages.flatMap((message) =>
          message.segments.map((segment) => segment.transcriptId)
        )
      });
    });
  });

  const pendingResult = handleTranscript(event);
  await requestStarted;
  now += 10001;
  resolveResponse();

  const result = await pendingResult;
  assert.equal(result.status, "INCOMPLETE");
  assert.equal(result.reason, "ANALYSIS_INCOMPLETE");
  assert.equal(ai.getRequestCount(), 1);
});

test("aborts an in-flight API request when the overall deadline expires", async (t) => {
  const { createSessionId } = await prepareTest(t);
  const sessionId = createSessionId();
  const originalSetTimeout = global.setTimeout;
  const fakeDeadlineTimer = { unref() {} };
  let triggerDeadline;
  let notifyRequest;
  let requestSignal;
  const requestStarted = new Promise((resolve) => {
    notifyRequest = resolve;
  });
  let requestCount = 0;

  t.mock.method(global, "setTimeout", (callback, delay, ...args) => {
    if (delay === 10000) {
      triggerDeadline = callback;
      return fakeDeadlineTimer;
    }
    return originalSetTimeout(callback, delay, ...args);
  });
  t.mock.method(global, "fetch", (_url, options) => {
    requestCount += 1;
    requestSignal = options.signal;
    notifyRequest();
    return new Promise((_resolve, reject) => {
      options.signal.addEventListener(
        "abort",
        () => reject(new Error("Request aborted")),
        { once: true }
      );
    });
  });

  const pendingResult = handleTranscript(createTranscript(sessionId));
  await requestStarted;
  assert.equal(typeof triggerDeadline, "function");
  triggerDeadline();

  const result = await pendingResult;
  assert.equal(result.status, "INCOMPLETE");
  assert.equal(result.reason, "ANALYSIS_INCOMPLETE");
  assert.equal(requestSignal.aborted, true);
  assert.equal(requestCount, 1);
});

test("cleanup aborts active analysis and ignores a late provider response", async (t) => {
  const { createSessionId } = await prepareTest(t);
  const sessionId = createSessionId();
  const event = createTranscript(sessionId);
  const requestStarted = createDeferred();
  let resolveResponse;
  let requestSignal;
  let requestCount = 0;

  t.mock.method(global, "fetch", (_url, options) => {
    requestCount += 1;
    requestSignal = options.signal;
    return new Promise((resolveResponsePromise) => {
      resolveResponse = () => resolveResponsePromise(createAIResponse(
        { status: "MATCH", text: event.text },
        options.body,
        [event.transcriptId]
      ));
      requestStarted.resolve();
    });
  });

  const pendingResult = handleTranscript(event);
  await requestStarted.promise;
  assert.equal(cleanupSession(sessionId), true);
  assert.equal(requestSignal.aborted, true);

  const result = await pendingResult;
  assert.equal(result.status, "INCOMPLETE");
  assert.equal(result.reason, "STALE_ANALYSIS");

  resolveResponse();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(requestCount, 1);
  assert.deepEqual(getHistory(sessionId), []);
});

test("cleanup cancels a stale-context recovery request without another retry", async (t) => {
  const { createSessionId } = await prepareTest(t);
  const sessionId = createSessionId();
  const firstRequestStarted = createDeferred();
  const recoveryRequestStarted = createDeferred();
  const requestSignals = [];

  t.mock.method(global, "fetch", (_url, options) => {
    const requestIndex = requestSignals.length;
    requestSignals.push(options.signal);
    if (requestIndex === 0) {
      firstRequestStarted.resolve();
    } else {
      recoveryRequestStarted.resolve();
    }
    return new Promise((resolve, reject) => {
      options.signal.addEventListener(
        "abort",
        () => reject(new Error("Mock provider request aborted")),
        { once: true }
      );
    });
  });

  const pendingResult = handleTranscript(createTranscript(sessionId));
  await firstRequestStarted.promise;
  await handleTranscript(createTranscript(sessionId, {
    speaker: "citizen",
    text: "Wait, I misheard you.",
    transcriptId: `citizen-${sessionId}`
  }));
  await recoveryRequestStarted.promise;

  assert.equal(requestSignals.length, 2);
  assert.equal(cleanupSession(sessionId), true);
  assert.equal(requestSignals[1].aborted, true);

  const result = await pendingResult;
  assert.equal(result.status, "INCOMPLETE");
  assert.equal(result.reason, "STALE_ANALYSIS");
  assert.equal(requestSignals.length, 2);
});

test("continuous speech exhausts reanalysis without applying a stale suggestion", async (t) => {
  const { createSessionId } = await prepareTest(t);
  const sessionId = createSessionId();
  const parts = ["Please", "wave to", "the window."];
  const events = parts.map((text) =>
    createTranscript(sessionId, { text, speechFinal: true })
  );
  const requestStarted = [
    createDeferred(),
    createDeferred(),
    createDeferred(),
    createDeferred()
  ];
  const resolveResponse = [];
  const ai = mockControlledAI(t, (conversation, requestIndex) => {
    requestStarted[requestIndex].resolve();
    const dispatcherMessages = conversation.filter(
      (message) => message.speaker === "dispatcher"
    );
    return new Promise((resolve) => {
      resolveResponse[requestIndex] = () => resolve({
        status: "MATCH",
        text: dispatcherMessages.map((message) => message.text).join(" "),
        transcriptIds: dispatcherMessages.flatMap((message) =>
          message.segments.map((segment) => segment.transcriptId)
        )
      });
    });
  });

  const firstPromise = handleTranscript(events[0]);
  await requestStarted[0].promise;
  const secondPromise = handleTranscript(events[1]);
  resolveResponse[0]();

  await requestStarted[1].promise;
  const thirdPromise = handleTranscript(events[2]);
  resolveResponse[1]();

  await requestStarted[2].promise;
  const citizenResult = await handleTranscript(
    createTranscript(sessionId, {
      speaker: "citizen",
      text: "I am not ready."
    })
  );
  resolveResponse[2]();
  await requestStarted[3].promise;
  const secondCitizenResult = await handleTranscript(
    createTranscript(sessionId, {
      speaker: "citizen",
      text: "I am still not ready."
    })
  );
  resolveResponse[3]();

  const [firstResult, secondResult, thirdResult] = await Promise.all([
    firstPromise,
    secondPromise,
    thirdPromise
  ]);
  assert.equal(citizenResult.reason, "AWAITING_DISPATCHER");
  assert.equal(secondCitizenResult.reason, "AWAITING_DISPATCHER");
  assert.equal(firstResult.reason, "STALE_ANALYSIS");
  assert.equal(secondResult.reason, "STALE_ANALYSIS");
  assert.equal(thirdResult.reason, "ANALYSIS_INCOMPLETE");
  assert.equal(ai.getRequestCount(), 4);
  assert.equal(ai.getMaxConcurrentRequests(), 1);
});

test("preserves rate-limit errors during stale-context recovery", async (t) => {
  const { createSessionId } = await prepareTest(t);
  const sessionId = createSessionId();
  const instruction = createTranscript(sessionId, {
    text: "Please raise your hand."
  });
  let requestCount = 0;
  let resolveFirstResponse;
  let notifyFirstRequest;
  const firstRequestStarted = new Promise((resolve) => {
    notifyFirstRequest = resolve;
  });
  t.mock.method(global, "fetch", (_url, options) => {
    requestCount += 1;
    if (requestCount === 1) {
      notifyFirstRequest();
      return new Promise((resolve) => {
        resolveFirstResponse = () =>
          resolve(createAIResponse({
            status: "MATCH",
            text: instruction.text,
            transcriptIds: [instruction.transcriptId]
          }, options.body));
      });
    }
    return Promise.resolve({
      ok: false,
      status: 429,
      headers: { get: () => null }
    });
  });

  const pendingResult = handleTranscript(instruction);
  await firstRequestStarted;
  await handleTranscript(
    createTranscript(sessionId, {
      speaker: "citizen",
      text: "I am not ready."
    })
  );
  resolveFirstResponse();

  await assert.rejects(pendingResult, { code: "RATE_LIMITED" });
  assert.equal(requestCount, 2);
});

test("does not reactivate a completed instruction from historical transcript IDs", async (t) => {
  const { createSessionId } = await prepareTest(t);
  const sessionId = createSessionId();
  const original = createTranscript(sessionId, {
    text: "Please raise your hand."
  });
  const replacement = createTranscript(sessionId, {
    text: "Please point to the door."
  });
  const ai = mockControlledAI(t, (_conversation, requestIndex) => {
    if (requestIndex === 0) {
      return {
        status: "MATCH",
        text: original.text,
        transcriptIds: [original.transcriptId]
      };
    }
    if (requestIndex === 1) {
      return { status: "NO_MATCH", text: null, transcriptIds: [] };
    }
    if (requestIndex === 2) {
      return {
        status: "MATCH",
        text: original.text,
        transcriptIds: [original.transcriptId]
      };
    }
    return {
      status: "MATCH",
      text: replacement.text,
      transcriptIds: [replacement.transcriptId]
    };
  });

  const active = await handleTranscript(original);
  const prohibition = createTranscript(sessionId, {
    text: "Please do not raise your hand."
  });
  const negated = await handleTranscript(prohibition);
  assert.equal(negated.status, "CANCELLED");
  assert.equal(negated.instructionId, active.instructionId);
  assert.deepEqual(negated.transcriptIds, [original.transcriptId]);
  assert.deepEqual(negated.cancellationTranscriptIds, [prohibition.transcriptId]);
  await assert.rejects(
    handleTranscript(
      createTranscript(sessionId, {
        text: "We discussed this earlier."
      })
    ),
    { code: "INVALID_AI_RESPONSE" }
  );
  const nextInstruction = await handleTranscript(replacement);

  assert.equal(nextInstruction.status, "MATCH");
  assert.notEqual(nextInstruction.instructionId, active.instructionId);
  assert.deepEqual(nextInstruction.transcriptIds, [replacement.transcriptId]);
  assert.equal(nextInstruction.replacesInstructionId, undefined);
  assert.equal(nextInstruction.cancelledInstruction, undefined);
  assert.equal(ai.getRequestCount(), 4);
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
  let oldRequestSignal;
  let resolveOldRequest;
  let notifyOldRequestStarted;
  const oldRequestStarted = new Promise((resolve) => {
    notifyOldRequestStarted = resolve;
  });

  t.mock.method(global, "fetch", (_url, options) => {
    requestCount += 1;
    if (requestCount === 1) {
      oldRequestBody = options.body;
      oldRequestSignal = options.signal;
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
  assert.equal(oldRequestSignal.aborted, true);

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

test("an explicit cancellation with no active instruction stays CANCELLED", async (t) => {
  const { createSessionId } = await prepareTest(t);
  const sessionId = createSessionId();
  const cancellationEvent = createTranscript(sessionId, {
    text: "Cancel that instruction."
  });
  mockAIResponses(t, [
    { status: "CANCELLED", text: cancellationEvent.text }
  ]);

  const result = await handleTranscript(cancellationEvent);

  assert.equal(result.status, "CANCELLED");
  assert.equal(result.instructionId, undefined);
  assert.deepEqual(result.cancellationTranscriptIds, [
    cancellationEvent.transcriptId
  ]);
});

test("a prohibition with no active instruction is still held instead of cancelled", async (t) => {
  const { createSessionId } = await prepareTest(t);
  const sessionId = createSessionId();
  const prohibition = createTranscript(sessionId, {
    text: "Don't open the door."
  });
  mockAIResponses(t, [
    { status: "CANCELLED", text: prohibition.text }
  ]);

  const result = await handleTranscript(prohibition);

  assert.equal(result.status, "NO_MATCH");
  assert.equal(result.reason, "NEGATED_SOURCE");
  assert.equal(result.instructionId, undefined);
});

test("a repeated explicit cancellation stays CANCELLED and creates no instruction", async (t) => {
  const { createSessionId } = await prepareTest(t);
  const sessionId = createSessionId();
  const events = [0, 1, 2].map(() => createTranscript(sessionId, {
    text: "Cancel that instruction."
  }));
  mockAIResponses(t, events.map((event) => ({
    status: "CANCELLED",
    text: event.text
  })));

  for (const event of events) {
    const result = await handleTranscript(event);
    assert.equal(result.status, "CANCELLED");
    assert.equal(result.instructionId, undefined);
    assert.deepEqual(result.cancellationTranscriptIds, [event.transcriptId]);
  }
});

test("a cancellation while analysis is pending creates no suggestion", async (t) => {
  const { createSessionId } = await prepareTest(t);
  const sessionId = createSessionId();
  const pendingEvent = createTranscript(sessionId, {
    text: "Please point to the door."
  });
  const cancellationEvent = createTranscript(sessionId, {
    text: "Cancel that instruction."
  });
  let resolvePendingResponse;
  let notifyPendingRequest;
  const pendingRequestStarted = new Promise((resolve) => {
    notifyPendingRequest = resolve;
  });
  mockControlledAI(t, (_conversation, requestIndex) => {
    if (requestIndex === 0) {
      notifyPendingRequest();
      return new Promise((resolve) => {
        resolvePendingResponse = () => resolve({
          status: "MATCH",
          text: pendingEvent.text,
          transcriptIds: [pendingEvent.transcriptId]
        });
      });
    }
    return {
      status: "CANCELLED",
      text: cancellationEvent.text,
      transcriptIds: [cancellationEvent.transcriptId]
    };
  });

  const pendingResultPromise = handleTranscript(pendingEvent);
  await pendingRequestStarted;
  const cancellationResultPromise = handleTranscript(cancellationEvent);
  resolvePendingResponse();

  const [pendingResult, cancellationResult] = await Promise.all([
    pendingResultPromise,
    cancellationResultPromise
  ]);

  assert.equal(pendingResult.reason, "STALE_ANALYSIS");
  assert.equal(cancellationResult.status, "CANCELLED");
  assert.equal(cancellationResult.instructionId, undefined);
  assert.deepEqual(cancellationResult.cancellationTranscriptIds, [
    cancellationEvent.transcriptId
  ]);
});

test("a cancelled instruction is not resurrected by a later identical instruction", async (t) => {
  const { createSessionId } = await prepareTest(t);
  const sessionId = createSessionId();
  const activeEvent = createTranscript(sessionId, {
    text: "Please raise your hand."
  });
  const cancellationEvent = createTranscript(sessionId, {
    text: "Cancel that instruction."
  });
  const repeatedEvent = createTranscript(sessionId, {
    text: "Please raise your hand."
  });
  mockAIResponses(t, [
    { status: "MATCH", text: activeEvent.text },
    { status: "CANCELLED", text: cancellationEvent.text },
    { status: "MATCH", text: repeatedEvent.text }
  ]);

  const active = await handleTranscript(activeEvent);
  const cancellation = await handleTranscript(cancellationEvent);
  const repeated = await handleTranscript(repeatedEvent);

  assert.equal(cancellation.status, "CANCELLED");
  assert.equal(cancellation.instructionId, active.instructionId);
  assert.equal(repeated.status, "MATCH");
  assert.notEqual(repeated.instructionId, active.instructionId);
  assert.equal(repeated.replacesInstructionId, undefined);
});

test("one minute of overlapping conversation allows 2.5s analyses to finish", async t => {
  const { createSessionId } = await prepareTest(t, "5000");
  const sessionId = createSessionId();
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10000 });
  const requests = [];
  let active = 0;
  let aborted = 0;
  t.mock.method(global, "fetch", async (_, { signal, body }) => {
    const conversation = JSON.parse(JSON.parse(body).messages.at(-1).content).conversation;
    requests.push(conversation);
    assert.equal(++active, 1);
    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 2500);
        signal.addEventListener("abort", () => {
          clearTimeout(timer);
          aborted++;
          reject(new Error("aborted"));
        }, { once: true });
      });
      return createAIResponse({ status: "MATCH", text: conversation.at(-1).text }, body);
    } finally {
      active--;
    }
  });
  const results = [];
  const flush = () => new Promise(resolve => setImmediate(resolve));
  for (let round = 0; round < 12; round++) {
    const text = round % 2 ? "Open the door." : "Raise your hand.";
    const pending = handleTranscript(createTranscript(sessionId, { text }));
    for (let tick = 1; tick <= 10; tick++) {
      t.mock.timers.tick(500);
      await flush();
      await handleTranscript(createTranscript(sessionId, {
        speaker: "citizen", text: [
          "I can hear you.", "Yes, that's correct.", "I'm right here with him.",
          "Okay, I'm listening.", "Could you say that again?", "You're on speaker.",
          "That's correct.", "I'm still here.", "Yes, I'm following.", "Thank you."
        ][tick - 1]
      }));
      await flush();
    }
    results.push(await pending);
  }
  assert.deepEqual({
    completed: results.filter(r => r.status === "MATCH").length,
    incomplete: results.filter(r => r.status === "INCOMPLETE").length,
    aborted,
    requests: requests.length
  }, { completed: 12, incomplete: 0, aborted: 0, requests: 12 });
  assert.ok(requests[1].some(m => m.speaker === "citizen" && m.text === "I can hear you."));
  assert.equal(results[1].replacesInstructionId, results[0].instructionId);
});

test("a citizen correction supersedes a late response even after ordinary speech", async t => {
  const { createSessionId } = await prepareTest(t);
  const sessionId = createSessionId();
  const event = createTranscript(sessionId);
  const slow = createDeferred();
  const ai = mockControlledAI(t, (messages, index) => {
    if (!index) return slow.promise;
    assert.equal(messages.at(-1).text, "No, I cannot do that.");
    return { status: "NO_MATCH", text: null, transcriptIds: [] };
  });
  const pending = handleTranscript(event);
  for (const text of ["Okay", "No, I cannot do that."]) {
    await handleTranscript(createTranscript(sessionId, { speaker: "citizen", text }));
  }
  slow.resolve({ status: "MATCH", text: event.text, transcriptIds: [event.transcriptId] });
  assert.equal((await pending).status, "NO_MATCH");
  assert.equal(ai.getRequestCount(), 2);
  assert.equal(ai.getMaxConcurrentRequests(), 1);
});

test("interim context and dispatcher acknowledgements cannot starve or ground an instruction", async t => {
  const { createSessionId } = await prepareTest(t);
  const sessionId = createSessionId();
  const event = createTranscript(sessionId);
  const slow = createDeferred();
  const ai = mockControlledAI(t, () => slow.promise);
  const pending = handleTranscript(event);
  for (let i = 0; i < 12; i++) {
    await handleTranscript(createTranscript(sessionId, {
      speaker: "citizen", text: "I hear", isFinal: false, speechFinal: false
    }));
    const ack = await handleTranscript(createTranscript(sessionId, { text: "Okay." }));
    assert.equal(ack.reason, "CONTEXT_ONLY");
  }
  slow.resolve({ status: "MATCH", text: event.text, transcriptIds: [event.transcriptId] });
  const result = await pending;
  assert.equal(result.status, "MATCH");
  assert.deepEqual(result.transcriptIds, [event.transcriptId]);
  assert.equal(ai.getRequestCount(), 1);
  assert.equal(getHistory(sessionId).length, 13);
});

test("a late match cannot cross a citizen negation fragment", async t => {
  const { createSessionId } = await prepareTest(t);
  const sessionId = createSessionId();
  const event = createTranscript(sessionId);
  const slow = createDeferred();
  mockControlledAI(t, () => slow.promise);
  const pending = handleTranscript(event);
  await handleTranscript(createTranscript(sessionId, {
    speaker: "citizen", text: "No,", speechFinal: false
  }));
  slow.resolve({ status: "MATCH", text: event.text, transcriptIds: [event.transcriptId] });
  assert.equal((await pending).reason, "STALE_ANALYSIS");
});

test("a change in condition or a new arrival invalidates the earlier snapshot", async t => {
  const { createSessionId } = await prepareTest(t);
  const updates = ["He just fell.", "She stopped moving.", "The baby is turning blue.",
    "My husband is coming in.", "That's correct, but he stopped breathing.",
    "I'm right here with him and he's choking.", "She just collapsed in the hallway.",
    "The paramedics have arrived.", "Wait, the door is locked.", "He passed out."];
  const requests = [];
  const ai = mockControlledAI(t, messages => {
    const last = messages.at(-1);
    if (last.speaker === "citizen") {
      requests.push(last.text);
      return { status: "NO_MATCH", text: null, transcriptIds: [] };
    }
    return { status: "MATCH", text: last.text, transcriptIds: last.transcriptIds };
  });
  const results = [];
  for (const text of updates) {
    const sessionId = createSessionId();
    const pending = handleTranscript(createTranscript(sessionId));
    await handleTranscript(createTranscript(sessionId, { speaker: "citizen", text }));
    results.push((await pending).status);
  }
  assert.deepEqual(results, updates.map(() => "NO_MATCH"));
  assert.deepEqual(requests, updates);
  assert.equal(ai.getMaxConcurrentRequests(), 1);
});
