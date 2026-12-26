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
  // The coordinator snapshots prototype permission at startup.
  process.env.VISUAL_PROTOTYPE_DEMO_MODE = "true";
  const workflow = require("../services/instructionWorkflow");
  process.env.VISUAL_PROTOTYPE_DEMO_MODE = "false";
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

  async function submit(sessionId, intent, status = "MATCH", invalid = false, visualDisposition,
    text = status === "MATCH" ? "Open the door." : "Don't open the door.") {
    const before = requests.length;
    const transcriptId = "source-" + before;
    content = JSON.stringify(status === "NO_MATCH"
      ? { status, text: null, transcriptIds: [], intent: "NONE" }
      : { status, text, transcriptIds: [transcriptId], visualDisposition, intent: status === "MATCH" ? intent : "NONE" });
    if (intent === "duplicate") {
      content = content.replace('"duplicate"', '"OTHER","intent":"OPEN_DOOR_FOR_ACCESS"');
    }
    const result = await workflow.processTranscript({
      sessionId, transcriptId, speaker: "dispatcher", text, language: "en",
      isFinal: true, speechFinal: true, confidence: 0.99, timestamp: Date.now() + before
    });
    assert.equal(requests.length, before + 1);
    assert.equal(result.status, invalid ? "INCOMPLETE" : status === "NO_MATCH" ? "CANCELLED" : status);
    return result;
  }

  const { eligibleCatalog } = require("../services/mediaSelection");
  assert.deepEqual(eligibleCatalog().map(item => item.id), ["aed-locator"]);
  process.env.VISUAL_PROTOTYPE_DEMO_MODE = "true";
  const active = await submit("demo", "OPEN_DOOR_FOR_ACCESS");
  assert.ok(requests[0].conversation.length);
  assert.equal(requests[0].catalog, undefined);
  assert.deepEqual(requests[0].allowedTranscriptIds, ["source-0"]);
  assert.equal(active.visualStatus, "pending");
  assert.equal(events.length, 1);
  assert.equal(events[0].role, "dispatcher");
  assert.equal(events[0].payload.mediaId, "open-door");
  await workflow.approve("demo", active.instructionId);
  assert.ok(events.some(e => e.role === "citizen" && e.event === "visual:display"));
  const cancelled = await submit("demo", "OPEN_DOOR_FOR_ACCESS", "CANCELLED", false, "CONFLICT");
  assert.equal(cancelled.instructionId, active.instructionId);
  assert.ok(events.some(e => e.role === "citizen" && e.event === "visual:clear"));

  for (const id of [null, "demo-raise-hand", "reassure-person", "unknown", "open-door ", ["open-door"], 2, "duplicate"]) {
    const session = "invalid-" + requests.length;
    const result = await submit(session, id, "MATCH", true);
    assert.equal(result.reason, "AI_UNAVAILABLE");
    await assert.rejects(workflow.approve(session, result.instructionId), {
      code: "VISUAL_APPROVAL_NOT_AVAILABLE"
    });
  }
  assert.equal(events.filter(e => e.event === "visual:proposal").length, 1);
  const pending = await submit("targeted", "OPEN_DOOR_FOR_ACCESS");
  assert.equal(pending.visualStatus, "pending");
  const start = events.length;
  const negated = await submit("targeted", null, "NO_MATCH");
  assert.equal(negated.instructionId, pending.instructionId);
  await assert.rejects(workflow.approve("targeted", pending.instructionId), {
    code: "VISUAL_APPROVAL_NOT_AVAILABLE"
  });
  const afterNegation = events.slice(start);
  assert.deepEqual(afterNegation.filter(e => e.event === "visual:clear" &&
    e.payload.instructionId === pending.instructionId).map(e => e.role).sort(),
    ["citizen", "dispatcher"]);
  assert.ok(!afterNegation.some(e => e.event === "visual:display"));

  process.env.VISUAL_PROTOTYPE_DEMO_MODE = "false";
  const blocked = await submit("disabled", "OPEN_DOOR_FOR_ACCESS");
  assert.equal(blocked.visualStatus, "no-match");
  await assert.rejects(workflow.approve("disabled", blocked.instructionId), {
    code: "VISUAL_APPROVAL_NOT_AVAILABLE"
  });
  assert.equal(events.filter(e => e.event === "visual:proposal").length, 2);
  process.env.VISUAL_PROTOTYPE_DEMO_MODE = "true";
  const cpr = ["Start CPR", "START_CPR_OR_CHEST_COMPRESSIONS", "cpr"];
  const ids = new Set();
  let displayed;
  for (const [text, intent, mediaId] of [
    cpr, ["Open the door", "OPEN_DOOR_FOR_ACCESS", "open-door"], cpr
  ]) {
    const offset = events.length;
    const result = await submit("repeat", intent, "MATCH", false, displayed && "KEEP", text);
    assert.equal(requests.at(-1).displayedText, displayed);
    assert.deepEqual(requests.at(-1).allowedTranscriptIds, ["source-" + (requests.length - 1)]);
    assert.equal(result.visualStatus, "pending");
    ids.add(result.instructionId);
    assert.ok(events.slice(offset).some(e => e.event === "visual:proposal" && e.payload.mediaId === mediaId));
    assert.ok(!events.slice(offset).some(e => e.event === "visual:display"));
    await workflow.approve("repeat", result.instructionId);
    assert.ok(events.slice(offset).some(e => e.event === "visual:display" && e.payload.mediaId === mediaId));
    displayed = text;
  }
  assert.equal(ids.size, 3);
  assert.equal(transformerLoads, 0);
});
