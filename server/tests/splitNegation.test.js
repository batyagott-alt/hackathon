"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { createTranscriptInstructionBridge } = require("../services/transcriptInstructionBridge");
const { createInstructionCoordinator } = require("../services/instructionCoordinator");
const { handleTranscript, cleanupSession } = require("../services/transcriptHandler");
const { resolveSelection } = require("../services/mediaSelection");

const unavailable = { code: "VISUAL_APPROVAL_NOT_AVAILABLE" };
const drain = () => new Promise(resolve => setImmediate(resolve));
const noMatch = { status: "NO_MATCH", text: null, transcriptIds: [], intent: "NONE" };

function setup(t, beforeDisplay, allowUnreviewedMedicalPrototypes = false) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1700000000000 });
  for (const [key, value] of Object.entries({
    ADAPTION_API_KEY: "mock", ADAPTION_MODEL: "mock", VISUAL_PROTOTYPE_DEMO_MODE: "true"
  })) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  const replies = [], calls = [], events = [], errors = [];
  t.mock.method(global, "fetch", async (_, { body }) => {
    const input = JSON.parse(JSON.parse(body).messages[1].content);
    calls.push(input);
    calls.lastPrompt = JSON.parse(body).messages[0].content;
    const reply = await replies.shift();
    if (reply === "failed") return { ok: false, status: 503, headers: { get: () => null } };
    return { ok: true, json: async () => ({
      choices: [{ message: { content: JSON.stringify(reply) } }]
    }) };
  });
  const coordinator = createInstructionCoordinator({
    allowUnreviewedMedicalPrototypes,
    handleTranscript, cleanupTranscriptSession: cleanupSession,
    matchVisualInstruction: resolveSelection, getRoomStatus: () => "active",
    allowAutomaticMode: true,
    async emitToRole(id, role, event, payload, shouldDeliver) {
      if (event === "visual:display" && beforeDisplay && (await beforeDisplay()) === false) return false;
      if (!shouldDeliver()) return false;
      events.push({ id, role, event, payload });
      return true;
    }
  });
  const bus = new EventEmitter();
  const bridge = createTranscriptInstructionBridge({
    io: {}, instructionCoordinator: coordinator,
    transcriptionService: {
      subscribeTranscripts(fn) { return this.on("final", fn); },
      on(name, fn) { bus.on(name, fn); return () => bus.off(name, fn); }
    },
    publishInstruction() {}, endTranscriptionSession() {},
    cancelInstruction: (_, payload) => events.push({ event: "instruction:cancelled", payload }),
    onError: (error, context) => errors.push([error, context.phase])
  });
  coordinator.setInstructionResultHandler(bridge.onInstructionResult);
  t.after(() => {
    bridge.dispose();
    cleanupSession("a");
    cleanupSession("b");
    assert.deepEqual(errors.filter(([, phase]) => phase !== "provider-change"), []);
    assert.equal(replies.length, 0);
  });
  let seq = 0;
  function send(text, id = "a", epoch = 0, speaker = "dispatcher") {
    const transcriptId = "tx-" + ++seq;
    bus.emit("final", {
      sessionId: id, transcriptId, streamId: id, speaker, text, language: "en",
      confidence: 0.99, isFinal: true, speechFinal: true, timestamp: Date.now(),
      [Symbol.for("liveaid.transcription.providerTiming")]: { providerEpoch: epoch }
    });
    return transcriptId;
  }
  async function tick(ms = 300) { t.mock.timers.tick(ms); await drain(); }
  async function propose(id = "a", text = "Open the door.", mediaId = "open-door") {
    replies.push({ status: "MATCH", text, transcriptIds: [send(text, id)],
      intent: mediaId === "share-location" ? "SEND_CURRENT_PHONE_LOCATION" : "OPEN_DOOR_FOR_ACCESS" });
    await tick();
    const proposal = events.findLast(x => x.event === "visual:proposal" && x.id === id);
    assert.equal(proposal?.payload.mediaId, mediaId);
    return proposal.payload.instructionId;
  }
  return { send, tick, propose, coordinator, bridge, replies, calls, events };
}

for (const prefix of ["Don't", "Do not."]) {
  test(prefix + " holds approval immediately and cancels the original single-call selection", async t => {
    const { send, tick, propose, coordinator, bridge, replies, calls, events } = setup(t);
    const id = await propose();
    const first = send(prefix);
    await assert.rejects(coordinator.approve("a", id), unavailable);
    await assert.rejects(coordinator.setMode("a", "automatic"), unavailable);
    await tick(1788);
    await bridge.flushSession("a");
    assert.equal(calls.length, 1);
    const last = send("open the door.");
    replies.push(noMatch);
    await tick(299);
    await assert.rejects(coordinator.approve("a", id), unavailable);
    await tick(1);
    assert.equal(calls.length, 2);
    assert.ok(calls[1].allowedTranscriptIds.length);
    assert.deepEqual(calls[1].conversation.at(-1).transcriptIds, [first, last]);
    assert.equal(events.find(e => e.event === "instruction:cancelled")?.payload.instructionId, id);
    assert.equal(events.filter(e => e.event === "visual:clear" && e.payload.instructionId === id).length, 2);
    await assert.rejects(coordinator.approve("a", id), unavailable);
    assert.ok(!events.some(e => e.event === "visual:display"));
  });
}

test("a grounded DeepSeek cancellation retains both segment IDs and cancels exactly once", async t => {
  const { send, tick, propose, coordinator, replies, events } = setup(t);
  const id = await propose();
  const first = send("Don't");
  await tick(1800);
  const last = send("open the door.");
  replies.push({ status: "CANCELLED", text: "Don't open the door.",
    transcriptIds: [first, last], intent: "NONE" });
  await tick();
  assert.deepEqual(events.filter(e => e.event === "instruction:cancelled")
    .map(e => e.payload.instructionId), [id]);
  await assert.rejects(coordinator.approve("a", id), unavailable);
});

test("ordinary conversation stays available and a grounded unrelated prohibition restores approval", async t => {
  const { send, tick, propose, coordinator, replies, events } = setup(t);
  const id = await propose();
  const other = await propose("b");
  send("I don't know.", "b");
  replies.push(noMatch);
  await tick();
  send("Don't");
  await coordinator.approve("b", other);
  await assert.rejects(coordinator.approve("a", id), unavailable);
  send("touch the window.");
  replies.push(noMatch);
  await tick();
  await coordinator.approve("a", id);
  assert.deepEqual(events.filter(e => e.event === "visual:display").map(e => e.id), ["b", "a"]);
});

test("a positive MATCH from the prohibited suffix cannot display or unlock the old proposal", async t => {
  const { send, tick, propose, coordinator, replies, events } = setup(t);
  const id = await propose();
  send("Don't.");
  await tick(1800);
  const tx = send("open the door.");
  replies.push({ status: "MATCH", text: "open the door.", transcriptIds: [tx], intent: "OPEN_DOOR_FOR_ACCESS" });
  await tick();
  await assert.rejects(coordinator.approve("a", id), unavailable);
  assert.deepEqual(events.filter(e => e.event.startsWith("visual:")).map(e => e.event), ["visual:proposal"]);
});

test("a separate grounded replacement still uses the single-call media selection", async t => {
  const { send, tick, propose, coordinator, replies, events } = setup(t);
  const id = await propose();
  send("Do not");
  await tick(1700);
  const tx = send("open the door. Share your location.");
  replies.push({ status: "MATCH", text: "Share your location.", transcriptIds: [tx], intent: "SEND_CURRENT_PHONE_LOCATION" });
  await tick();
  const next = events.findLast(e => e.event === "visual:proposal").payload;
  assert.equal(next.mediaId, "share-location");
  await assert.rejects(coordinator.approve("a", id), unavailable);
  await coordinator.approve("a", next.instructionId);
});

test("an automatic visual finishing selection during a hold cannot bypass it", async () => {
  const events = [];
  let finish;
  const waiting = new Promise(resolve => { finish = resolve; });
  const coordinator = createInstructionCoordinator({
    getRoomStatus: () => "active", allowAutomaticMode: true,
    handleTranscript: async item => item, cleanupTranscriptSession() {},
    matchVisualInstruction: async input => {
      await waiting;
      return { ...input, mediaId: "mock", mediaUrl: "/mock.svg", mediaType: "animation",
        requiresDispatcherApproval: false, similarityScore: 1, medicalReviewStatus: "not_medical_instruction" };
    },
    emitToRole: (_, role, event) => events.push([role, event])
  });
  await coordinator.setMode("a", "automatic");
  const pending = coordinator.processTranscript({
    sessionId: "a", instructionId: "old", status: "MATCH", text: "Open the door."
  });
  await drain();
  coordinator.holdSplitNegation("a");
  finish();
  assert.equal((await pending).visualStatus, "pending");
  assert.deepEqual(events, [["dispatcher", "visual:proposal"]]);
});

for (const [name, reply] of [
  ["provider failure", "failed"], ["invalid", { status: "invalid" }],
  ["incomplete", { ...noMatch, status: "INCOMPLETE" }]
]) {
  test(name + " cannot release a hold, a newer validated proposal keeps its own ID", async t => {
    const { send, tick, propose, coordinator, replies, events } = setup(t);
    const id = await propose();
    send("Don't");
    await tick(800);
    send("open the door.");
    replies.push(reply);
    await tick();
    await assert.rejects(coordinator.approve("a", id), unavailable);
    const next = await propose("a", "Share your location.", "share-location");
    assert.notEqual(next, id);
    await assert.rejects(coordinator.approve("a", id), unavailable);
    await coordinator.approve("a", next);
    if (name === "provider failure") {
      const error = events.find(e => e.event === "transcript:error");
      assert.equal(error.payload.code, "AI_UNAVAILABLE");
      assert.equal(events.find(e => e.event === "transcript:recovered").payload.errorId, error.payload.errorId);
    }
  });
}

test("a delayed unrelated response cannot lift a newer prohibition", async t => {
  const { send, tick, propose, coordinator, replies } = setup(t);
  const id = await propose();
  let finish;
  replies.push(new Promise(resolve => { finish = resolve; }));
  send("Don't");
  send("touch the window.");
  await tick();
  send("Do not");
  finish(noMatch);
  await drain();
  await assert.rejects(coordinator.approve("a", id), unavailable);
  send("open the door.");
  replies.push(noMatch);
  await tick();
  await assert.rejects(coordinator.approve("a", id), unavailable);
});

for (const suffix of ["open the door please.", "please open the door.", "open the door, please."]) {
  test("targeted polite negation cancels the original ID: " + suffix, async t => {
    const { send, tick, propose, coordinator, replies, events } = setup(t);
    const id = await propose();
    send("Don't");
    await tick(1000);
    send(suffix);
    replies.push(noMatch);
    await tick();
    assert.deepEqual(events.filter(e => e.event === "instruction:cancelled")
      .map(e => e.payload.instructionId), [id]);
    await assert.rejects(coordinator.approve("a", id), unavailable);
  });
}

test("split reassurance restores approval of the same pending proposal", async t => {
  const { send, tick, propose, coordinator, replies, events } = setup(t);
  const id = await propose();
  send("Don't");
  await assert.rejects(coordinator.approve("a", id), unavailable);
  send("worry.");
  replies.push(noMatch);
  await tick();
  assert.equal((await coordinator.approve("a", id)).status, "displayed");
  assert.deepEqual(events.filter(e => e.event === "visual:display")
    .map(e => e.payload.instructionId), [id]);
});

test("a differently worded target cannot unlock a possibly negated door proposal", async t => {
  const { send, tick, propose, coordinator, replies, events } = setup(t);
  const id = await propose();
  send("Don't");
  send("open the entrance.");
  replies.push(noMatch);
  await tick();
  await assert.rejects(coordinator.approve("a", id), unavailable);
  assert.ok(!events.some(e => e.event === "visual:display" || e.event === "instruction:cancelled"));
});

test("ambiguous continuation does not unlock approval", async t => {
  const { send, tick, propose, coordinator, replies } = setup(t);
  const id = await propose();
  send("Do not");
  send("open it.");
  replies.push(noMatch);
  await tick();
  await assert.rejects(coordinator.approve("a", id), unavailable);
});

test("a valid cancellation survives a newer hold without releasing that hold", async t => {
  const { send, tick, propose, coordinator, replies, events } = setup(t);
  const id = await propose();
  let finish;
  replies.push(new Promise(resolve => { finish = resolve; }));
  send("Don't");
  send("open the door.");
  await tick();
  send("Do not");
  finish(noMatch);
  await drain();
  assert.deepEqual(events.filter(e => e.event === "instruction:cancelled")
    .map(e => e.payload.instructionId), [id]);
  await assert.rejects(coordinator.approve("a", id), unavailable);
  send("touch the window.");
  replies.push(noMatch);
  await tick();
  assert.equal(events.filter(e => e.event === "visual:clear").length, 2);
});

test("a hold during delivery rejects approval and leaves the same proposal retryable", async t => {
  let interrupt = true;
  const { send, tick, propose, coordinator, replies, events } = setup(t, () => {
    if (interrupt) send("Don't");
    interrupt = false;
  });
  const id = await propose();
  await assert.rejects(coordinator.approve("a", id), unavailable);
  assert.ok(!events.some(e => e.event === "visual:display"));
  send("touch the window.");
  replies.push(noMatch);
  await tick();
  assert.equal((await coordinator.approve("a", id)).status, "displayed");
  assert.equal(events.filter(e => e.event === "visual:display").length, 1);
});

test("the workflow cannot report displayed without a citizen socket", async t => {
  const { replies } = setup(t);
  const rooms = require("../services/roomService");
  t.mock.method(rooms, "getPublicRoom", () => ({ status: "active" }));
  const workflow = require("../services/instructionWorkflow");
  const sockets = [];
  workflow.attachSocketServer({ in: () => ({ fetchSockets: async () => sockets }) });
  t.after(() => workflow.closeSession("offline"));
  const text = "Open the door.";
  replies.push({ status: "MATCH", text, transcriptIds: ["tx"], intent: "OPEN_DOOR_FOR_ACCESS" });
  const { instructionId } = await workflow.processTranscript({
    sessionId: "offline", speaker: "dispatcher", transcriptId: "tx", text, language: "en",
    isFinal: true, speechFinal: true, confidence: 1, timestamp: Date.now()
  });
  await assert.rejects(workflow.approve("offline", instructionId), unavailable);
  const received = [];
  sockets.push({ data: { participant: { role: "citizen" } }, emit: event => received.push(event) });
  assert.equal((await workflow.approve("offline", instructionId)).status, "displayed");
  assert.deepEqual(received, ["visual:display"]);
});

test("reconnect cannot promote the suffix, and room cleanup removes the hold", async t => {
  const { send, tick, propose, coordinator, bridge, calls } = setup(t);
  const id = await propose();
  send("Don't");
  await tick(1000);
  send("open the door.", "a", 1);
  await tick();
  assert.equal(calls.length, 1);
  await assert.rejects(coordinator.approve("a", id), unavailable);
  await bridge.endSession("a");
  const fresh = await propose();
  assert.notEqual(fresh, id);
  await coordinator.approve("a", fresh);
});

for (const [intent, expected] of [["LOCATE_NEARBY_AED", 1], ["START_CPR_OR_CHEST_COMPRESSIONS", 0], ["NONE", 0]]) {
  test("adjacent citizen clarification is limited to pending informational links " + intent, async t => {
    const { send, tick, calls, events, replies } = setup(t);
    const text = "Is there an AED nearby?";
    const tx = send(text);
    replies.push({ ...noMatch, status: "LOOKUP_QUESTION" });
    await tick();
    assert.ok(!events.some(e => e.event === "visual:proposal"));
    replies.push(intent === "NONE" ? noMatch : { status: "MATCH", text, transcriptIds: [tx], intent });
    send(intent === "NONE" ? "I already found one." : "I don't know where to find one.", "a", 0, "citizen");
    await tick();
    assert.deepEqual(calls.at(-1).conversation.map(m => m.speaker), ["dispatcher", "citizen"]);
    assert.deepEqual(calls.at(-1).allowedTranscriptIds, [tx]);
    const proposals = events.filter(e => e.event === "visual:proposal");
    assert.equal(proposals.length, expected);
    if (expected) assert.equal(proposals[0].payload.mediaId, "aed-locator");
    assert.ok(!events.some(e => e.event === "visual:display"));
    send("More context.", "a", 0, "citizen");
    await tick();
    assert.equal(calls.length, 2);
  });
}

for (const status of ["NO_MATCH", "MATCH", "CANCELLED"]) {
  test("approved media clears on a direct prohibition but survives unrelated speech " + status, async t => {
    const { send, tick, propose, coordinator, events, replies } = setup(t);
    const id = await propose("a", "Open the door now.");
    await coordinator.approve("a", id);
    send("Don't move the chair.");
    replies.push({ ...noMatch, visualDisposition: "KEEP" });
    await tick();
    assert.ok(!events.some(e => e.event === "visual:clear"));
    const text = "Don't open the door.";
    const tx = send(text);
    replies.push(status === "NO_MATCH" ? { ...noMatch, visualDisposition: "CONFLICT" } : {
      status, visualDisposition: "CONFLICT", text: status === "MATCH" ? "open the door." : text, transcriptIds: [tx],
      intent: status === "MATCH" ? "OPEN_DOOR_FOR_ACCESS" : "NONE"
    });
    await tick();
    assert.deepEqual(events.filter(e => e.event === "visual:clear" && e.role === "citizen")
      .map(e => e.payload.instructionId), [id]);
  });
}

for (const active of [false, true]) {
  test("unpunctuated lookup clarification with active visual = " + active, async t => {
    const { send, tick, propose, coordinator, calls, events, replies } = setup(t);
    if (active) await coordinator.approve("a", await propose());
    events.length = calls.length = 0;
    const text = "Is an AED available nearby";
    const tx = send(text);
    replies.push({ ...noMatch, status: "LOOKUP_QUESTION", ...(active && { visualDisposition: "KEEP" }) });
    await tick(600);
    assert.ok(!events.some(e => e.event === "visual:proposal"));
    replies.push({ status: "MATCH", text, transcriptIds: [tx], intent: "LOCATE_NEARBY_AED",
      ...(active && { visualDisposition: "KEEP" }) });
    send("I can't locate it.", "a", 0, "citizen");
    await tick();
    assert.equal(calls.length, 2);
    assert.deepEqual(events.filter(e => e.event.startsWith("visual:")).map(e => [e.event,e.payload.mediaId]),
      [["visual:proposal", "aed-locator"]]);
  });
}

const lookup = { ...noMatch, status: "LOOKUP_QUESTION" };
const aedQuestion = "Is there a defibrillator nearby?";
const aedReply = "I don't know where to find one.";
const aedMatch = (ids, text = aedQuestion) => ({
  status: "MATCH", text, transcriptIds: ids, intent: "LOCATE_NEARBY_AED"
});

// Times start at the final transcript. The question enters analysis at +300 ms.
for (const delay of [5000, 14000, 15000, 15300, 16000]) {
  test("displayed handwashing stays until operator approves AED, reply at " + delay, async t => {
    const { send, tick, coordinator, events, calls, replies } = setup(t);
    const wash = "Wash your hands.";
    replies.push({ status: "MATCH", intent: "WASH_HANDS", text: wash, transcriptIds: [send(wash)] });
    await tick();
    const original = events.find(e => e.event === "visual:proposal").payload.instructionId;
    await coordinator.approve("a", original);
    events.length = calls.length = 0;
    const tx = send(aedQuestion);
    replies.push({ ...lookup, visualDisposition: "KEEP" });
    await tick();
    await tick(delay - 300);
    let finish;
    if (delay < 15300) replies.push(new Promise(resolve => { finish = resolve; }));
    send(aedReply, "a", 0, "citizen");
    await tick(0);
    assert.equal(events.length, 0);
    if (delay >= 15300) return assert.equal(calls.length, 1);
    assert.deepEqual(calls[1].allowedTranscriptIds, [tx]);
    assert.equal(calls[1].displayedText, wash);
    await tick(4000);
    finish({ ...aedMatch([tx]), visualDisposition: "CONFLICT" });
    await tick(0);
    assert.deepEqual(events.map(e => [e.event, e.payload.mediaId]), [["visual:proposal", "aed-locator"]]);
    const candidate = events[0].payload;
    assert.equal(candidate.requiresDispatcherApproval, true);
    await coordinator.approve("a", candidate.instructionId);
    assert.deepEqual(events.filter(e => e.role === "citizen").map(e => [e.event, e.payload.instructionId]),
      [["visual:display", candidate.instructionId], ["visual:clear", original]]);
  });
}

for (const restart of [false, true]) {
  test("grounded AED question across endpoints, restart=" + restart, async t => {
    const { send, tick, calls, events, replies, coordinator } = setup(t);
    await coordinator.setMode("a", "automatic");
    const first = send("Is there");
    replies.push({ ...noMatch, status: "INCOMPLETE" });
    await tick(600);
    const second = send("a");
    replies.push({ ...noMatch, status: "INCOMPLETE" });
    await tick(600);
    await tick(7800);
    const final = send(restart ? aedQuestion : "defibrillator nearby?");
    replies.push(lookup);
    await tick();
    await tick(14000);
    replies.push(aedMatch(restart ? [final] : [first, second, final]));
    send(aedReply, "a", 0, "citizen");
    await tick(0);
    assert.deepEqual(calls.at(-1).allowedTranscriptIds, restart ? [final] : [first, second, final]);
    assert.deepEqual(events.filter(e => e.event.startsWith("visual:")).map(e => e.event),
      ["visual:proposal"]);
    assert.equal(events.find(e => e.event === "visual:proposal").payload.mediaId, "aed-locator");
  });
}

for (const [prefix, question, verdict] of [
  ["Do not", aedQuestion, lookup],
  ["Cancel that.", aedQuestion, lookup],
  ["Is there a defibrillator", "Or did you mean something else?", noMatch],
  ["Is there a defibrillator", "Actually, never mind?", noMatch]
]) {
  test("no clarification for rejected fragments: " + prefix + " " + question, async t => {
    const { send, tick, events, replies, calls } = setup(t);
    send(prefix);
    // The bridge holds an unfinished prohibition until the next endpoint.
    if (prefix !== "Do not") replies.push({ ...noMatch, status: "INCOMPLETE" });
    await tick(600);
    send(question);
    replies.push(verdict);
    await tick(600);
    const count = calls.length;
    send(aedReply, "a", 0, "citizen");
    await tick();
    assert.equal(calls.length, count);
    assert.ok(!events.some(e => e.event === "visual:proposal"));
  });
}

test("an AED proposal can supersede a pending instruction but still needs approval", async t => {
  const { propose, coordinator, send, tick, replies, events } = setup(t);
  const pending = await propose();
  events.length = 0;
  const tx = send(aedQuestion);
  replies.push(lookup);
  await tick();
  send(aedReply, "a", 0, "citizen");
  replies.push(aedMatch([tx]));
  await tick();
  await assert.rejects(coordinator.approve("a", pending), unavailable);
  assert.deepEqual(events.filter(e => e.event === "visual:proposal").map(e => e.payload.mediaId),
    ["aed-locator"]);
  assert.ok(!events.some(e => e.event === "visual:display"));
});

test("a lookup cannot cherry-pick a suffix after a different unresolved fragment", async t => {
  const { send, tick, replies, events } = setup(t);
  send("Was it the other device or");
  replies.push({ ...noMatch, status: "INCOMPLETE" });
  await tick(600);
  const final = send(aedQuestion);
  replies.push(lookup);
  await tick();
  send(aedReply, "a", 0, "citizen");
  replies.push(aedMatch([final]));
  await tick();
  assert.ok(!events.some(e => e.event === "visual:proposal"));
});

test("a correction before the reply invalidates the previous lookup question", async t => {
  const { send, tick, replies, events, calls } = setup(t);
  send(aedQuestion);
  replies.push(lookup);
  await tick();
  send("Actually, disregard that.");
  replies.push(noMatch);
  await tick();
  send(aedReply, "a", 0, "citizen");
  await tick();
  assert.equal(calls.length, 2);
  assert.ok(!events.some(e => e.event === "visual:proposal"));
});

for (const correction of ["Do not look for one.", "Cancel that.", "Open the door."]) {
  test("late AED response cannot supersede " + correction, async t => {
    const { send, tick, events, replies } = setup(t);
    const tx = send(aedQuestion);
    replies.push(lookup);
    await tick();
    let finish;
    replies.push(new Promise(resolve => { finish = resolve; }));
    send(aedReply, "a", 0, "citizen");
    await tick(0);
    const next = send(correction);
    const replace = correction === "Open the door.";
    replies.push(replace ? { status: "MATCH", intent: "OPEN_DOOR_FOR_ACCESS", text: correction,
      transcriptIds: [next] } : correction === "Cancel that." ?
      { status: "CANCELLED", intent: "NONE", text: correction, transcriptIds: [next] } : noMatch);
    await tick();
    finish(aedMatch([tx]));
    await tick(0);
    assert.deepEqual(events.filter(e => e.event === "visual:proposal").map(e => e.payload.mediaId),
      replace ? ["open-door"] : []);
    assert.ok(!events.some(e => e.event === "visual:display"));
  });
}

for (const during of [false, true]) {
  test("AED reply during " + (during ? "analysis" : "aggregation") + " stays adjacent", async t => {
    const { send, tick, replies, calls, events } = setup(t);
    const text = "Is an AED available nearby";
    const tx = send(text);
    let finish;
    replies.push(new Promise(resolve => { finish = resolve; }));
    await tick(during ? 600 : 100);
    send("I cannot locate it.", "a", 0, "citizen");
    await tick(during ? 0 : 500);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].conversation[0].speaker, "dispatcher");
    replies.push({ ...noMatch, status: "LOOKUP_QUESTION" },
      { status: "MATCH", text, transcriptIds: [tx], intent: "LOCATE_NEARBY_AED" });
    finish(noMatch);
    await tick(0);
    assert.deepEqual(calls.at(-1).conversation.map(m => m.speaker), ["dispatcher", "citizen"]);
    assert.deepEqual(calls.at(-1).allowedTranscriptIds, [tx]);
    assert.deepEqual(events.map(e => [e.event, e.payload.mediaId]), [["visual:proposal", "aed-locator"]]);
  });
}

for (const restricted of [false, true]) {
  test("citizen burst is rechecked once before publication, restriction=" + restricted, async t => {
    const { send, tick, replies, calls, events, coordinator, propose } = setup(t);
    const text = "Open the door.";
    const first = await propose();
    await coordinator.approve("a", first);
    events.length = calls.length = 0;
    const tx = send("Wash your hands.");
    const match = { status: "MATCH", text: "Wash your hands.", transcriptIds: [tx],
      intent: "WASH_HANDS", visualDisposition: "KEEP" };
    let finish;
    replies.push(new Promise(resolve => { finish = resolve; }));
    await tick();
    for (const reply of ["Okay.", "Okay.", "Okay.", restricted ? "I cannot do that." : "Okay."]) {
      send(reply, "a", 0, "citizen");
      await tick(10);
    }
    assert.equal(calls.length, 1);
    assert.equal(events.length, 0);
    replies.push(restricted ? { ...noMatch, visualDisposition: "KEEP" } : match);
    finish(match);
    await tick(0);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].displayedText, text);
    assert.equal(calls[1].conversation.at(-1).text, restricted ? "I cannot do that." : "Okay.");
    assert.deepEqual(calls[1].allowedTranscriptIds, [tx]);
    assert.deepEqual(events.filter(e => e.event === "visual:proposal").map(e => e.payload.mediaId),
      restricted ? [] : ["wash-hands"]);
    assert.ok(!events.some(e => ["visual:display", "visual:clear", "transcript:error"].includes(e.event)));
  });
}

for (const demo of [false, true]) test("responsiveness intent respects prototype mode " + demo, async t => {
  const { send, tick, events, replies, coordinator, calls } = setup(t, undefined, demo);
  process.env.VISUAL_PROTOTYPE_DEMO_MODE = String(demo);
  const text = "Show the mannequin demo of the trapezius pinch responsiveness check.";
  replies.push({ status: "MATCH", text, transcriptIds: [send(text)], intent: "CHECK_RESPONSIVENESS" });
  await tick();
  const proposal = events.find(e => e.event === "visual:proposal")?.payload;
  assert.ok(!events.some(e => e.event === "visual:display"));
  assert.equal(calls.lastPrompt.includes("trapezius pinch stimulus"), demo);
  if (!demo) return assert.equal(proposal, undefined);
  assert.equal(proposal?.mediaId, "check-response");
  assert.equal(proposal.requiresDispatcherApproval, true);
  await coordinator.approve("a", proposal.instructionId);
  const display = events.find(e => e.event === "visual:display" && e.role === "citizen");
  assert.equal(display?.payload.mediaUrl, "/media/animations/trapezius-pinch-v14.gif");
  assert.equal(display.payload.recommendedPlayMode, "loop");
  assert.equal(display.payload.medicalReviewStatus, "unreviewed_prototype");
});

async function followUp(h, text, intent, visualDisposition = "KEEP") {
  const tx = h.send(text);
  h.replies.push(intent ? { status: "MATCH", text, transcriptIds: [tx], intent, visualDisposition }
    : { ...noMatch, visualDisposition });
  await h.tick();
}

async function approvedDoor(t) {
  const h = setup(t);
  h.original = await h.propose();
  await h.coordinator.approve("a", h.original);
  h.events.length = 0;
  h.cleared = () => h.events.some(e => e.event === "visual:clear" &&
    e.role === "citizen" && e.payload.instructionId === h.original);
  return h;
}

test("conversation, unmatched instruction and pending replacement preserve approved display until approval", async t => {
  const h = await approvedDoor(t);
  await followUp(h, "Thanks.", null);
  await followUp(h, "Read out the number.", "OTHER");
  assert.ok(h.events.some(e => e.event === "visual:no-match"));
  await followUp(h, "Share your location.", "SEND_CURRENT_PHONE_LOCATION");
  assert.equal(h.calls.at(-1).displayedText, "Open the door.");
  const proposal = h.events.find(e => e.event === "visual:proposal").payload;
  assert.ok(!h.cleared() && !h.events.some(e => e.event === "visual:display"));
  await h.coordinator.approve("a", proposal.instructionId);
  assert.equal(h.events.find(e => e.event === "visual:display").payload.instructionId, proposal.instructionId);
  await assert.rejects(h.coordinator.cancelVisualization("a", h.original), { code: "STALE_INSTRUCTION" });
});

for (const [text, intent, disposition] of [
  ["Close the door.", "OTHER", "CONFLICT"],
  ["That task is finished.", null, "OBSOLETE"],
  ["Don't open the door.", null, "KEEP"]
]) test("retained display is retired on " + text, async t => {
  const h = await approvedDoor(t);
  await followUp(h, "Read out the number.", "OTHER");
  assert.ok(!h.cleared());
  await followUp(h, text, intent, disposition);
  assert.ok(h.cleared());
});

test("stop displayed visual without cancelling the pending proposal", async t => {
  const h = await approvedDoor(t);
  await followUp(h, "Share your location.", "SEND_CURRENT_PHONE_LOCATION");
  const next = h.events.find(e => e.event === "visual:proposal").payload;
  await h.coordinator.cancelVisualization("a", h.original);
  assert.ok(h.cleared());
  await h.coordinator.approve("a", next.instructionId);
});

test("cancelling only a proposal preserves display until disconnect", async t => {
  const h = await approvedDoor(t);
  await followUp(h, "Share your location.", "SEND_CURRENT_PHONE_LOCATION");
  const next = h.events.find(e => e.event === "visual:proposal").payload;
  await h.coordinator.cancelVisualization("a", next.instructionId);
  assert.ok(!h.cleared());
  await h.coordinator.disconnectSession("a");
  assert.ok(h.cleared());
});

test("failed replacement delivery retains the approved display until room ending", async t => {
  let available = true;
  const h = setup(t, () => available);
  const original = await h.propose();
  await h.coordinator.approve("a", original);
  h.events.length = 0;
  available = false;
  await followUp(h, "Share your location.", "SEND_CURRENT_PHONE_LOCATION");
  const next = h.events.find(e => e.event === "visual:proposal").payload;
  await assert.rejects(h.coordinator.approve("a", next.instructionId), unavailable);
  assert.ok(!h.events.some(e => e.event === "visual:clear" && e.payload.instructionId === original));
  await h.coordinator.beginSessionEnding("a");
  assert.ok(h.events.some(e => e.role === "citizen" && e.event === "visual:clear" &&
    e.payload.instructionId === original));
});

for (const value of [undefined, null, "UNKNOWN", false]) {
  test("displayed visual rejects visualDisposition " + String(value) + " and remains stoppable", async t => {
    const h = await approvedDoor(t);
    const text = "Share your location.";
    h.replies.push({ status: "MATCH", text, transcriptIds: ["new"],
      intent: "SEND_CURRENT_PHONE_LOCATION", visualDisposition: value });
    const result = await h.coordinator.processTranscript({
      sessionId: "a", transcriptId: "new", streamId: "a", speaker: "dispatcher", text,
      language: "en", confidence: 1, isFinal: true, speechFinal: true, timestamp: Date.now()
    });
    assert.equal(result.status, "INCOMPLETE");
    assert.equal(result.reason, "AI_UNAVAILABLE");
    assert.equal(h.calls.length, 2);
    assert.ok(!h.events.some(e => e.event.startsWith("visual:")));
    await h.coordinator.cancelVisualization("a", h.original);
    assert.ok(h.cleared());
  });
}
