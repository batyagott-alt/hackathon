const assert = require("node:assert/strict");
const { test } = require("node:test");

const { addMessage, clearHistory } = require("../services/contextService");
const {
  analyzeInstruction,
  detectInstruction
} = require("../services/aiService");

const ENV_KEYS = ["ADAPTION_API_KEY", "ADAPTION_MODEL"];

async function createTestSession(t, messages) {
  const sessionId = `instruction-test-${Math.random().toString(36).slice(2)}`;
  const previousEnvironment = Object.fromEntries(
    ENV_KEYS.map((key) => [key, process.env[key]])
  );
  process.env.ADAPTION_API_KEY = "test-api-key";
  process.env.ADAPTION_MODEL = "test-model";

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

function mockAIResponse(t, content, status = 200) {
  return t.mock.method(global, "fetch", async (url, options) => {
    assert.equal(
      url,
      "https://api.prod.adaptionlabs.ai/api/v1/chat/completions"
    );
    assert.equal(options.method, "POST");
    assert.equal(options.headers.Authorization, "Bearer test-api-key");
    assert.equal(options.headers["Content-Type"], "application/json");

    const request = JSON.parse(options.body);
    assert.equal(request.model, "test-model");
    assert.equal(request.messages[0].role, "system");
    assert.equal(request.messages[1].role, "user");

    const requestData = JSON.parse(request.messages[1].content);
    const latestDispatcherMessage = requestData.conversation
      .filter(
        (message) =>
          message.speaker === "dispatcher" || message.role === "dispatcher"
      )
      .slice(-1)[0];
    let responseContent = content;
    try {
      const result = JSON.parse(content);
      if (!Array.isArray(result.transcriptIds)) {
        result.transcriptIds =
          result.status === "MATCH" || result.status === "CANCELLED"
            ? latestDispatcherMessage.segments.map(
                (segment) => segment.transcriptId
              )
            : [];
      }
      responseContent = JSON.stringify(result);
    } catch (error) {
      if (!(error instanceof SyntaxError)) {
        throw error;
      }
    }

    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => ({
        choices: [{ message: { content: responseContent } }]
      })
    };
  });
}

test("detectInstruction extracts a dispatcher instruction in its original text", async (t) => {
  const instruction = "Please raise your hand.";
  const sessionId = await createTestSession(t, [
    { speaker: "citizen", text: "I am ready." },
    { speaker: "dispatcher", text: instruction }
  ]);
  mockAIResponse(
    t,
    JSON.stringify({
      status: "MATCH",
      text: instruction
    })
  );

  assert.deepEqual(await detectInstruction(sessionId), {
    sessionId,
    text: instruction
  });
});

test("detectInstruction supports multilingual dispatcher transcripts without translating them", async (t) => {
  const instruction = "Por favor, levante la mano.";
  const sessionId = await createTestSession(t, [
    { role: "dispatcher", content: instruction }
  ]);
  mockAIResponse(
    t,
    JSON.stringify({
      status: "MATCH",
      text: instruction
    })
  );

  assert.deepEqual(await detectInstruction(sessionId), {
    sessionId,
    text: instruction
  });
});

test("detectInstruction returns null when the dispatcher cancels an earlier instruction", async (t) => {
  const cancellation = "Cancel that instruction. Do not sit down.";
  const sessionId = await createTestSession(t, [
    { speaker: "dispatcher", text: "Please sit on the chair." },
    {
      speaker: "dispatcher",
      text: cancellation
    }
  ]);
  mockAIResponse(
    t,
    JSON.stringify({ status: "CANCELLED", text: cancellation })
  );

  assert.equal(await detectInstruction(sessionId), null);
});

test("analyzeInstruction preserves a grounded CANCELLED status", async (t) => {
  const cancellation = "Cancel that instruction.";
  const sessionId = await createTestSession(t, [
    { speaker: "dispatcher", text: "Please sit on the chair." },
    { speaker: "dispatcher", text: cancellation }
  ]);
  mockAIResponse(
    t,
    JSON.stringify({ status: "CANCELLED", text: cancellation })
  );

  assert.deepEqual(await analyzeInstruction(sessionId), {
    sessionId,
    status: "CANCELLED",
    text: cancellation,
    transcriptIds: [`${sessionId}-transcript-1`]
  });
});

test("analyzeInstruction returns source transcript IDs for a grounded instruction", async (t) => {
  const instruction = "Please raise your hand.";
  const sessionId = await createTestSession(t, [
    { speaker: "dispatcher", text: instruction }
  ]);
  const transcriptId = `${sessionId}-transcript-0`;
  mockAIResponse(
    t,
    JSON.stringify({
      status: "MATCH",
      text: instruction
    })
  );

  assert.deepEqual(await analyzeInstruction(sessionId), {
    sessionId,
    status: "MATCH",
    text: instruction,
    transcriptIds: [transcriptId]
  });
});

test("analyzeInstruction rejects transcript IDs absent from dispatcher history", async (t) => {
  const instruction = "Please raise your hand.";
  const sessionId = await createTestSession(t, [
    { speaker: "dispatcher", text: instruction }
  ]);
  mockAIResponse(
    t,
    JSON.stringify({
      status: "MATCH",
      text: instruction,
      transcriptIds: ["fabricated-transcript-id"]
    })
  );

  await assert.rejects(analyzeInstruction(sessionId), {
    code: "INVALID_AI_RESPONSE"
  });
});

test("analyzeInstruction rejects source IDs belonging to citizen speech", async (t) => {
  const instruction = "Please raise your hand.";
  const sessionId = await createTestSession(t, [
    { speaker: "citizen", text: instruction },
    { speaker: "dispatcher", text: "I heard your request." }
  ]);
  mockAIResponse(
    t,
    JSON.stringify({
      status: "MATCH",
      text: instruction,
      transcriptIds: [`${sessionId}-transcript-0`]
    })
  );

  await assert.rejects(analyzeInstruction(sessionId), {
    code: "INVALID_AI_RESPONSE"
  });
});

test("analyzeInstruction preserves the INCOMPLETE status", async (t) => {
  const sessionId = await createTestSession(t, [
    { speaker: "dispatcher", text: "Maybe you could..." }
  ]);
  mockAIResponse(
    t,
    JSON.stringify({ status: "INCOMPLETE", text: null })
  );

  assert.deepEqual(await analyzeInstruction(sessionId), {
    sessionId,
    status: "INCOMPLETE",
    text: null,
    transcriptIds: []
  });
  assert.equal(await detectInstruction(sessionId), null);
});

test("detectInstruction rejects instruction text absent from dispatcher speech", async (t) => {
  const instruction = "Please raise your hand.";
  const sessionId = await createTestSession(t, [
    { speaker: "dispatcher", text: instruction }
  ]);
  mockAIResponse(
    t,
    JSON.stringify({
      status: "MATCH",
      text: "Please point to the door."
    })
  );

  await assert.rejects(detectInstruction(sessionId), {
    code: "INVALID_AI_RESPONSE"
  });
});

test("analyzeInstruction rejects cancellation text absent from latest dispatcher speech", async (t) => {
  const sessionId = await createTestSession(t, [
    { speaker: "dispatcher", text: "Please raise your hand." },
    { speaker: "dispatcher", text: "Can you hear me?" }
  ]);
  mockAIResponse(
    t,
    JSON.stringify({
      status: "CANCELLED",
      text: "Please raise your hand."
    })
  );

  await assert.rejects(analyzeInstruction(sessionId), {
    code: "INVALID_AI_RESPONSE"
  });
});

test("detectInstruction reports ungrounded text as an invalid AI response", async (t) => {
  const sessionId = await createTestSession(t, [
    { speaker: "citizen", text: "Please raise your hand." },
    { speaker: "dispatcher", text: "I heard the caller's request." }
  ]);
  mockAIResponse(
    t,
    JSON.stringify({
      status: "MATCH",
      text: "Please raise your hand."
    })
  );

  await assert.rejects(detectInstruction(sessionId), {
    code: "INVALID_AI_RESPONSE"
  });
});

test("detectInstruction distinguishes invalid model JSON from a genuine no-match", async (t) => {
  const sessionId = await createTestSession(t, [
    { speaker: "dispatcher", text: "Please raise your hand." }
  ]);
  mockAIResponse(t, "This is not JSON");

  await assert.rejects(detectInstruction(sessionId), {
    code: "INVALID_AI_RESPONSE"
  });
});

test("detectInstruction skips the model for an empty conversation", async (t) => {
  const sessionId = await createTestSession(t, []);
  let requestSent = false;
  t.mock.method(global, "fetch", async () => {
    requestSent = true;
    throw new Error("The model should not be called");
  });

  assert.equal(await detectInstruction(sessionId), null);
  assert.equal(requestSent, false);
});

test("detectInstruction propagates API errors without exposing credentials", async (t) => {
  const sessionId = await createTestSession(t, [
    { speaker: "dispatcher", text: "Please raise your hand." }
  ]);
  mockAIResponse(t, "{}", 401);

  await assert.rejects(detectInstruction(sessionId), {
    code: "API_ERROR",
    message: "Adaption API request failed with HTTP 401."
  });
});
