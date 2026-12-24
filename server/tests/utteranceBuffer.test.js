"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { createTranscriptInstructionBridge } = require("../services/transcriptInstructionBridge");
const { createInstructionCoordinator } = require("../services/instructionCoordinator");
const { handleTranscript, cleanupSession } = require("../services/transcriptHandler");
const { resolveSelection } = require("../services/mediaSelection");

function setup(t) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  process.env.ADAPTION_API_KEY = "fixture";
  process.env.ADAPTION_MODEL = "fixture";
  process.env.VISUAL_PROTOTYPE_DEMO_MODE = "true";
  const bus = new EventEmitter(), requests = [], events = [], replies = [];
  const sessionId = "buffer";
  t.mock.method(global, "fetch", async (_, options) => {
    const input = JSON.parse(JSON.parse(options.body).messages[1].content);
    requests.push(input);
    const { text, transcriptIds } = input.conversation.at(-1);
    const intent = replies.shift() ?? "NONE";
    const result = intent === "NONE" ? { status: "NO_MATCH", text: null, transcriptIds: [], intent }
      : intent === "CANCEL" ? { status: "CANCELLED", text, transcriptIds, intent: "NONE" }
      : { status: "MATCH", text, transcriptIds, intent };
    return Response.json({ choices: [{ message: { content: JSON.stringify(result) } }] });
  });
  const coordinator = createInstructionCoordinator({
    handleTranscript, cleanupTranscriptSession: cleanupSession, getRoomStatus: () => "active",
    matchVisualInstruction: resolveSelection,
    emitToRole: (_, role, event, payload) => { events.push({role, event, payload}); }
  });
  const bridge = createTranscriptInstructionBridge({
    io: {}, instructionCoordinator: coordinator, transcriptionService: {
      on(name, fn) { bus.on(name, fn); return () => bus.off(name, fn); },
      subscribeTranscripts(fn) { return this.on("final", fn); }
    },
    publishInstruction() {}, cancelInstruction() {}, endTranscriptionSession() {}
  });
  t.after(() => { bridge.dispose(); cleanupSession(sessionId); });
  let sequence = 0;
  function send(text, {isFinal = true, speaker = "dispatcher", speechFinal = isFinal} = {}) {
    const payload = { text, sessionId, speaker, transcriptId: "tx" + ++sequence, streamId: speaker,
      timestamp: Date.now(), confidence: null, isFinal, speechFinal, language: /\p{Script=Hebrew}/u.test(text) ? "he" : "en" };
    bus.emit(isFinal ? "final" : "transcript", payload);
    return payload;
  }
  async function tick(ms) { t.mock.timers.tick(ms); await new Promise(resolve => setImmediate(resolve)); }
  const proposals = () => events.filter(e => e.event === "visual:proposal").map(e => e.payload);
  return { send, tick, events, requests, replies, proposals, bus, coordinator, sessionId };
}

test("a slow final following interim speech cannot release a partial question", async t => {
  const {send, tick, requests, proposals} = setup(t);
  send("Where is the defibrillator");
  await tick(210);
  send("Closest", {isFinal:false});
  await tick(950);
  assert.equal(requests.length, 0);
  send("Closest to you?");
  await tick(300);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].conversation[0].text, "Where is the defibrillator Closest to you?");
  assert.deepEqual(requests[0].allowedTranscriptIds, ["tx1", "tx3"]);
  assert.deepEqual(proposals(), []);
});

test("three endpoint fragments form one Hebrew directive, with earlier citizen context", async t => {
  const {send, tick, requests, replies, proposals, bus} = setup(t);
  send("אני בכניסה.", {speaker:"citizen"});
  await tick(1);
  replies.push("OPEN_DOOR_FOR_ACCESS");
  const first = send("פתחו");
  await tick(410);
  send("את הדלת");
  bus.emit("final", first);
  await tick(420);
  assert.equal(requests.length, 0);
  send("לצוות.");
  await tick(300);
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].conversation.map(m => m.text), ["אני בכניסה.", "פתחו את הדלת לצוות."]);
  assert.deepEqual(requests[0].allowedTranscriptIds, ["tx2", "tx3", "tx4"]);
  assert.deepEqual(proposals().map(p => p.mediaId), ["open-door"]);
});

test("a split prohibition and question leave the pending proposal intact, then a new directive replaces it", async t => {
  const {send, tick, requests, replies, proposals, events, coordinator, sessionId} = setup(t);
  replies.push("WASH_HANDS", "NONE", "NONE", "SEND_CURRENT_PHONE_LOCATION", "CANCEL");
  send("Wash your hands.");
  await tick(300);
  const first = proposals()[0];
  send("אל");
  await tick(440);
  send("תפתחו את הדלת.");
  await tick(300);
  send("Can you see");
  await tick(450);
  send("the gate?");
  await tick(300);
  assert.deepEqual(proposals(), [first]);
  assert.ok(!events.some(e => e.event === "visual:clear"));
  send("Send me", {speechFinal:false});
  await tick(1100);
  send("your location.");
  await tick(300);
  assert.deepEqual(proposals().map(p => p.mediaId), ["wash-hands", "share-location"]);
  const next = proposals()[1];
  assert.notEqual(next.instructionId, first.instructionId);
  assert.equal(next.requiresDispatcherApproval, true);
  send("Cancel");
  await tick(405);
  send("that instruction.");
  await tick(300);
  assert.equal(requests.length, 5);
  assert.equal(requests[1].conversation.at(-1).text, "אל תפתחו את הדלת.");
  await assert.rejects(coordinator.approve(sessionId, next.instructionId));
  assert.ok(!events.some(e => e.event === "visual:display"));
});
