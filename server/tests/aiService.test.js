const assert = require("node:assert/strict");
const { test } = require("node:test");

const { addMessage, clearHistory } = require("../services/contextService");
const {
  analyzeInstruction,
  detectInstruction,
  sendToAI
} = require("../services/aiService");

const ENV_KEYS = [
  "ADAPTION_API_KEY",
  "ADAPTION_MODEL",
  "ADAPTION_TIMEOUT_MS"
];

let sessionCounter = 0;

async function prepareTest(t, messages = []) {
  const sessionId = `ai-service-test-${Date.now()}-${sessionCounter++}`;

  const previousEnvironment = Object.fromEntries(
    ENV_KEYS.map((key) => [key, process.env[key]])
  );
  process.env.ADAPTION_API_KEY = "test-api-key";
  process.env.ADAPTION_MODEL = "test-model";
  process.env.ADAPTION_TIMEOUT_MS = "1000";

  for (const [index, message] of messages.entries()) {
    const transcriptId = `${sessionId}-transcript-${index}`;
    const text =
      typeof message.text === "string" ? message.text : message.content;
    addMessage(sessionId, {
      ...message,
      transcriptIds: [transcriptId],
      segments: [{ transcriptId, text }]
    });
  }

  t.after(async () => {
    clearHistory(sessionId);
    for (const key of ENV_KEYS) {
      if (previousEnvironment[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = previousEnvironment[key];
      }
    }
  });

  return sessionId;
}

function createResponse(data, status = 200, retryAfter = null) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name) => (name.toLowerCase() === "retry-after" ? retryAfter : null)
    },
    json: async () => data
  };
}

function parseTestJSON(value) {
  try {
    return JSON.parse(value);
  } catch (error) {
    if (error instanceof SyntaxError) {
      return null;
    }
    throw error;
  }
}

function createCompletionResponse(content, requestBody) {
  if (requestBody) {
    const request = parseTestJSON(requestBody);
    const userMessage = request?.messages?.find(
      (message) => message.role === "user"
    );
    const requestData = userMessage
      ? parseTestJSON(userMessage.content)
      : null;
    const result = parseTestJSON(content);
    if (Array.isArray(requestData?.conversation) && result) {
      const latestDispatcherMessage = requestData.conversation
        .filter((message) => message.speaker === "dispatcher")
        .slice(-1)[0];
      if (latestDispatcherMessage) {
        result.transcriptIds =
          result.status === "MATCH" || result.status === "CANCELLED"
            ? latestDispatcherMessage.segments.map(
                (segment) => segment.transcriptId
              )
            : [];
        content = JSON.stringify(result);
      }
    }
  }
  return createResponse({ choices: [{ message: { content } }] });
}

test("sendToAI sends one authenticated request using the configured model", async (t) => {
  await prepareTest(t);
  let requestCount = 0;

  t.mock.method(global, "fetch", async (url, options) => {
    requestCount += 1;
    assert.equal(
      url,
      "https://api.prod.adaptionlabs.ai/api/v1/chat/completions"
    );
    assert.equal(options.method, "POST");
    assert.equal(options.headers.Authorization, "Bearer test-api-key");
    assert.equal(options.headers["Content-Type"], "application/json");
    assert.equal(options.signal instanceof AbortSignal, true);
    assert.equal(JSON.parse(options.body).model, "test-model");
    return createCompletionResponse("OK");
  });

  assert.equal(await sendToAI([{ role: "user", content: "Test" }]), "OK");
  assert.equal(requestCount, 1);
});

test("sendToAI reports HTTP 429 and does not retry", async (t) => {
  await prepareTest(t);
  let requestCount = 0;
  t.mock.method(global, "fetch", async () => {
    requestCount += 1;
    return createResponse({}, 429, "3");
  });

  await assert.rejects(sendToAI([]), (error) => {
    assert.equal(error.code, "RATE_LIMITED");
    assert.equal(error.status, 429);
    assert.match(error.message, /Retry-After: 3/);
    return true;
  });
  assert.equal(requestCount, 1);
});

test("sendToAI reports network failures without exposing the API key", async (t) => {
  await prepareTest(t);
  let requestCount = 0;
  t.mock.method(global, "fetch", async () => {
    requestCount += 1;
    throw new Error("Underlying transport error");
  });

  await assert.rejects(sendToAI([]), (error) => {
    assert.equal(error.code, "NETWORK_ERROR");
    assert.equal(error.message.includes("test-api-key"), false);
    return true;
  });
  assert.equal(requestCount, 1);
});

test("sendToAI aborts timed-out requests and does not retry", async (t) => {
  await prepareTest(t);
  process.env.ADAPTION_TIMEOUT_MS = "5";
  let requestCount = 0;
  t.mock.method(global, "fetch", (_url, options) => {
    requestCount += 1;
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(new Error("Request aborted"));
      if (options.signal.aborted) {
        onAbort();
      } else {
        options.signal.addEventListener("abort", onAbort, { once: true });
      }
    });
  });

  await assert.rejects(sendToAI([]), (error) => {
    assert.equal(error.code, "TIMEOUT");
    assert.match(error.message, /timed out after 5 ms/);
    return true;
  });
  assert.equal(requestCount, 1);
});

test("sendToAI propagates session cancellation without exposing transport errors", async (t) => {
  await prepareTest(t);
  const abortController = new AbortController();
  t.mock.method(global, "fetch", (_url, options) =>
    new Promise((_resolve, reject) => {
      options.signal.addEventListener(
        "abort",
        () => reject(new Error("Request aborted")),
        { once: true }
      );
    })
  );

  const request = sendToAI([], { signal: abortController.signal });
  abortController.abort();

  await assert.rejects(request, (error) => {
    assert.equal(error.code, "REQUEST_ABORTED");
    assert.equal(error.message.includes("test-api-key"), false);
    return true;
  });
});

test("sendToAI rejects invalid timeout configuration before making a request", async (t) => {
  await prepareTest(t);
  process.env.ADAPTION_TIMEOUT_MS = "0";
  let requestCount = 0;
  t.mock.method(global, "fetch", async () => {
    requestCount += 1;
    return createCompletionResponse("OK");
  });

  await assert.rejects(sendToAI([]), { code: "CONFIGURATION_ERROR" });
  assert.equal(requestCount, 0);
});

test("sendToAI distinguishes other HTTP errors", async (t) => {
  await prepareTest(t);
  t.mock.method(global, "fetch", async () => createResponse({}, 503));

  await assert.rejects(sendToAI([]), (error) => {
    assert.equal(error.code, "API_ERROR");
    assert.equal(error.status, 503);
    assert.match(error.message, /HTTP 503/);
    return true;
  });
});

test("sendToAI reports an invalid API JSON response", async (t) => {
  await prepareTest(t);
  t.mock.method(global, "fetch", async () => ({
    ok: true,
    status: 200,
    json: async () => {
      throw new SyntaxError("Invalid JSON");
    }
  }));

  await assert.rejects(sendToAI([]), {
    code: "INVALID_API_RESPONSE"
  });
});

test("detectInstruction returns null for a genuine no-match response", async (t) => {
  const sessionId = await prepareTest(t, [
    { speaker: "dispatcher", text: "Tell me your name." }
  ]);
  t.mock.method(global, "fetch", async (_url, options) =>
    createCompletionResponse(
      '{"status":"NO_MATCH","text":null}',
      options.body
    )
  );

  assert.equal(await detectInstruction(sessionId), null);
});

test("detectInstruction accepts a valid response for repeated dispatcher text", async (t) => {
  const instruction = "Please raise your hand.";
  const sessionId = await prepareTest(t, [
    { speaker: "dispatcher", text: instruction },
    { speaker: "dispatcher", text: instruction }
  ]);
  t.mock.method(global, "fetch", async (_url, options) =>
    createCompletionResponse(
      JSON.stringify({
        status: "MATCH",
        text: instruction
      }),
      options.body
    )
  );

  assert.deepEqual(await detectInstruction(sessionId), {
    sessionId,
    text: instruction
  });
});

test("analyzeInstruction rejects grounding scopes that reach back past newer dispatcher speech", async (t) => {
  const firstText = "Please raise your hand.";
  const sessionId = await prepareTest(t, [
    { speaker: "dispatcher", text: firstText },
    { speaker: "dispatcher", text: "The caller is ready." }
  ]);
  const firstTranscriptId = `${sessionId}-transcript-0`;
  t.mock.method(global, "fetch", async () =>
    createResponse({
      choices: [{
        message: {
          content: JSON.stringify({
            status: "MATCH",
            text: firstText,
            transcriptIds: [firstTranscriptId]
          })
        }
      }]
    })
  );

  await assert.rejects(
    analyzeInstruction(sessionId, {
      groundingSegments: [{
        transcriptId: firstTranscriptId,
        text: firstText
      }]
    }),
    { code: "INVALID_AI_RESPONSE" }
  );
});

test("detectInstruction rejects results when newer conversation messages arrive", async (t) => {
  const instruction = "Please raise your hand.";
  const sessionId = await prepareTest(t, [
    { speaker: "dispatcher", text: instruction }
  ]);
  let resolveFetch;
  let notifyFetchStarted;
  const fetchStarted = new Promise((resolve) => {
    notifyFetchStarted = resolve;
  });

  let requestBody;
  t.mock.method(global, "fetch", (_url, options) => {
    requestBody = options.body;
    notifyFetchStarted();
    return new Promise((resolve) => {
      resolveFetch = resolve;
    });
  });

  const detection = detectInstruction(sessionId);
  await fetchStarted;
  addMessage(sessionId, {
    speaker: "dispatcher",
    text: "Please point to the door."
  });
  resolveFetch(
    createCompletionResponse(
      JSON.stringify({
        status: "MATCH",
        text: instruction
      }),
      requestBody
    )
  );

  await assert.rejects(detection, { code: "STALE_CONTEXT" });
});
