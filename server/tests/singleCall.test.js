const { test } = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

test("controlled workflow uses one grounded selection per analysis and never loads E5", async t => {
  process.env.ADAPTION_API_KEY = "mock";
  process.env.ADAPTION_MODEL = "mock";
  process.env.VISUAL_PROTOTYPE_DEMO_MODE = "false";
  const load = Module._load;
  let transformerLoads = 0;
  t.mock.method(Module, "_load", function (name, ...args) {
    if (name === "@huggingface/transformers") {
      transformerLoads++;
      throw Error("Unexpected embedding dependency");
    }
    return load.call(this, name, ...args);
  });

  const rooms = require("../services/roomService");
  t.mock.method(rooms, "getPublicRoom", () => ({ status: "active" }));
  const workflow = require("../services/instructionWorkflow");
  const events = [];
  workflow.attachSocketServer({
    in: () => ({
      fetchSockets: async () => ["dispatcher", "citizen"].map(role => ({
        data: { participant: { role } },
        emit: (event, payload) => events.push({ role, event, payload })
      }))
    })
  });

  let content;
  const requests = [];
  t.mock.method(global, "fetch", async (_, { body }) => {
    const { messages } = JSON.parse(body);
    requests.push(JSON.parse(messages[1].content));
    return { ok: true, json: async () => ({ choices: [{ message: { content } }] }) };
  });

  async function submit(sessionId, mediaId, status = "MATCH") {
    const text = status === "MATCH" ? "Raise your hand." : "Don't raise your hand.";
    const before = requests.length;
    const transcriptId = "source-" + before;
    content = JSON.stringify({ status, text, transcriptIds: [transcriptId], mediaId });
    if (mediaId === "duplicate") {
      content = content.replace('"duplicate"', '"unknown","mediaId":"demo-raise-hand"');
    }
    const result = await workflow.processTranscript({
      sessionId, transcriptId, speaker: "dispatcher", text, language: "en",
      isFinal: true, speechFinal: true, confidence: 0.99, timestamp: Date.now() + before
    });
    assert.equal(requests.length, before + 1);
    assert.equal(result.status, status);
    return result;
  }

  const active = await submit("demo", "demo-raise-hand");
  assert.ok(requests[0].conversation.length);
  assert.ok(requests[0].catalog.some(item => item.id === "demo-raise-hand"));
  assert.ok(requests[0].catalog.every(item => !("mediaPath" in item)));
  assert.equal(active.visualStatus, "pending");
  assert.equal(events.length, 1);
  assert.equal(events[0].role, "dispatcher");
  assert.equal(events[0].payload.mediaId, "demo-raise-hand");
  await workflow.approve("demo", active.instructionId);
  assert.ok(events.some(e => e.role === "citizen" && e.event === "visual:display"));
  const cancelled = await submit("demo", "demo-raise-hand", "CANCELLED");
  assert.equal(cancelled.instructionId, active.instructionId);
  assert.ok(events.some(e => e.role === "citizen" && e.event === "visual:clear"));

  for (const id of [null, "open-door", "unknown", "demo-raise-hand ", ["demo-raise-hand"], 2, "duplicate"]) {
    const session = "invalid-" + requests.length;
    const result = await submit(session, id);
    assert.equal(result.visualStatus, "no-match");
    await assert.rejects(workflow.approve(session, result.instructionId), {
      code: "VISUAL_APPROVAL_NOT_AVAILABLE"
    });
  }
  assert.equal(events.filter(e => e.event === "visual:proposal").length, 1);
  assert.equal(transformerLoads, 0);
});
