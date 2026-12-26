const test = require("node:test");
const assert = require("node:assert/strict");
const { createTranscriptionService } = require("../services/transcriptionService");
const { createTranscriptInstructionBridge } = require("../services/transcriptInstructionBridge");

test("five simulated minutes preserve Hebrew negatives and repeated speech after reconnect", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  let provider;
  const service = createTranscriptionService({
    deepgramService: {
      createTranscriptionConnection(sessionId, speaker, callbacks) { provider = callbacks; },
      closeTranscriptionConnection(sessionId, speaker) { provider.onClose({ sessionId, speaker }); }
    }
  });
  const seen = [];
  const noop = () => {};
  const bridge = createTranscriptInstructionBridge({
    io: {}, transcriptionService: service,
    instructionCoordinator: {
      processTranscript: item => seen.push(item),
      closeSession: noop, cancelVisualization: noop
    },
    publishInstruction: noop, cancelInstruction: noop, endTranscriptionSession: noop
  });
  t.after(() => bridge.dispose());
  await service.startStream("call", "dispatcher");
  for (let i = 0; i < 60; i++) {
    if (i === 30) {
      provider.onConnectionState({ state: "reconnecting" });
      provider.onConnectionState({ state: "connected" });
    }
    const start = (i % 30) * 5;
    const first = { text: "לא", language: "he", start, duration: 0.5, isFinal: true, speechFinal: true };
    provider.onTranscript(first);
    provider.onSpeechEnded(first);
    t.mock.timers.tick(200);
    const last = { ...first, text: "לפתוח את הדלת", start: start + 0.5, speechFinal: false };
    provider.onTranscript(last);
    provider.onTranscript(last);
    provider.onSpeechEnded({ text: "", start: start + 1, speechFinal: true });
    t.mock.timers.tick(4800);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(seen.slice(i * 2).map(x => [x.text, x.speechFinal]),
      [["לא", false], ["לפתוח את הדלת", true]]);
  }
  assert.equal(service.getTranscriptHistory("call").length, 120);
  await service.cleanupSession("call");
});

function mockBridge(t, processTranscript, io = {}) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const events = new (require("node:events").EventEmitter)();
  const errors = [];
  const noop = () => {};
  const bridge = createTranscriptInstructionBridge({
    io,
    transcriptionService: {
      subscribeTranscripts(listener) { return this.on("final", listener); },
      on(name, listener) {
        events.on(name, listener);
        return () => events.off(name, listener);
      }
    },
    instructionCoordinator: { processTranscript, closeSession: noop, cancelVisualization: noop },
    publishInstruction: noop, cancelInstruction: noop, endTranscriptionSession: noop,
    onError: error => errors.push(error)
  });
  t.after(() => {
    bridge.dispose();
    assert.deepEqual(errors, []);
  });
  return { events, bridge };
}

const segment = {
  sessionId: "a", streamId: "current", speaker: "dispatcher",
  transcriptId: "first", text: "Do not", language: "en",
  isFinal: true, speechFinal: false, confidence: null, timestamp: 1700000000000
};
const drain = () => new Promise(resolve => setImmediate(resolve));

test("only the matching endpoint completes the ordered utterance once after 300 ms", async t => {
  const { handleTranscript, cleanupSession } = require("../services/transcriptHandler");
  t.after(() => cleanupSession("a"));
  const seen = [];
  const { events } = mockBridge(t, item => {
    seen.push([item.text, item.speechFinal]);
    return handleTranscript(item);
  });
  const previous = {
    ADAPTION_API_KEY: process.env.ADAPTION_API_KEY,
    ADAPTION_MODEL: process.env.ADAPTION_MODEL
  };
  t.after(() => {
    for (const key of Object.keys(previous)) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  });
  process.env.ADAPTION_API_KEY = "mock";
  process.env.ADAPTION_MODEL = "mock";
  const request = t.mock.method(global, "fetch", async () => ({
    ok: true, status: 200,
    json: async () => ({ choices: [{ message: {
      content: JSON.stringify({ status: "NO_MATCH", text: null, transcriptIds: [] })
    } }] })
  }));
  const timing = Symbol.for("liveaid.transcription.providerTiming");
  const end = { sessionId: "a", speaker: "dispatcher", streamId: "current", speechFinal: true,
    [timing]: { providerEpoch: 0, start: 3.5 } };
  events.emit("final", { ...segment, [timing]: { providerEpoch: 0, start: 0, duration: 0.5 } });
  t.mock.timers.tick(2600);
  await drain();
  assert.equal(request.mock.callCount(), 0);
  events.emit("final", { ...segment, transcriptId: "last", text: "open the door.",
    [timing]: { providerEpoch: 0, start: 3, duration: 0.5 } });
  for (const change of [{ speaker: "citizen" }, { streamId: "old" }, { sessionId: "b" }]) {
    events.emit("speech:end", { ...end, ...change });
  }
  t.mock.timers.tick(301);
  await drain();
  assert.deepEqual(seen, []);
  events.emit("speech:end", end);
  t.mock.timers.tick(299);
  events.emit("speech:end", end);
  await drain();
  assert.equal(request.mock.callCount(), 0);
  t.mock.timers.tick(1);
  await drain();
  assert.equal(request.mock.callCount(), 1);
  const body = JSON.parse(request.mock.calls[0].arguments[1].body);
  const { conversation } = JSON.parse(body.messages.at(-1).content);
  assert.equal(conversation.at(-1).text, "Do not open the door.");
  assert.deepEqual(seen, [["Do not", false], ["open the door.", true]]);
  events.emit("speech:end", end);
  t.mock.timers.tick(5000);
  await drain();
  assert.equal(request.mock.callCount(), 1);
});

test("interim speech extends the window without splitting the negation", async t => {
  const seen = [];
  const { events } = mockBridge(t, item => seen.push([item.text, item.speechFinal]));
  events.emit("final", { ...segment, speechFinal: true });
  t.mock.timers.tick(200);
  events.emit("transcript", { ...segment, isFinal: false, text: "open" });
  t.mock.timers.tick(200);
  await drain();
  assert.deepEqual(seen, []);
  events.emit("final", { ...segment, transcriptId: "last", text: "open.", speechFinal: true });
  t.mock.timers.tick(300);
  await drain();
  assert.deepEqual(seen, [["Do not", false], ["open.", true]]);
});

test("idle time and draining do not confirm speech, and ending cancels pending timers", async t => {
  const seen = [];
  const { events, bridge } = mockBridge(t, item => seen.push([item.sessionId, item.speechFinal]));
  events.emit("final", segment);
  events.emit("final", { ...segment, sessionId: "b", speechFinal: true });
  await bridge.endSession("b");
  await bridge.flushSession("a");
  t.mock.timers.tick(10000);
  await drain();
  assert.deepEqual(seen, []);
  events.emit("final", { ...segment, sessionId: "b", transcriptId: "new", text: "Wave.", speechFinal: true });
  await bridge.flushSession("b");
  t.mock.timers.tick(5000);
  await drain();
  assert.deepEqual(seen, [["b", true]]);
});

test("captions stay immediate while a slow continuation is buffered exactly once", async t => {
  const { provider, service, seen } = await providerBridge(t);
  const captions = [];
  service.on("transcript", update => captions.push(update.text));
  const first = { ...segment, text: "Send me", start: 0, duration: 1, speechFinal: true };
  const interim = { ...first, text: "your", isFinal: false, speechFinal: false, start: 1 };
  const last = { ...first, text: "your location.", start: 1, duration: 2 };
  provider.onTranscript(first);
  assert.deepEqual(captions, ["Send me"]);
  t.mock.timers.tick(410);
  provider.onTranscript(interim);
  assert.deepEqual(captions, ["Send me", "your"]);
  t.mock.timers.tick(900);
  await drain();
  assert.deepEqual(seen, []);
  provider.onTranscript(last);
  provider.onTranscript(last);
  assert.deepEqual(captions, ["Send me", "your", "your location."]);
  assert.deepEqual(service.getTranscriptHistory("a").map(x => x.text), ["Send me", "your location."]);
  t.mock.timers.tick(299);
  await drain();
  assert.deepEqual(seen, []);
  t.mock.timers.tick(1);
  await drain();
  assert.deepEqual(seen, [["Send me", false], ["your location.", true]]);
});

test("only an empty endpoint covering all withdrawn interim audio releases the prior final", async t => {
  const { provider, service, seen } = await providerBridge(t);
  const first = { ...segment, text: "Open the door.", start: 0, duration: 1, speechFinal: true };
  provider.onTranscript(first);
  for (const duration of [0.2, 0.7]) {
    provider.onTranscript({ ...first, text: "uh", start: 1, duration, isFinal: false, speechFinal: false });
  }
  provider.onSpeechEnded({ text: "", start: 1, duration: 0.3, speechFinal: true });
  t.mock.timers.tick(800);
  await drain();
  assert.deepEqual(seen, []);
  provider.onSpeechEnded({ text: "", start: 1, duration: 0.8, speechFinal: true });
  t.mock.timers.tick(300);
  await drain();
  assert.deepEqual(seen, [["Open the door.", true]]);
  assert.deepEqual(service.getTranscriptHistory("a").map(x => x.text), ["Open the door."]);
});

async function providerBridge(t, io = {}) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  let provider;
  const service = createTranscriptionService({
    deepgramService: {
      createTranscriptionConnection(id, role, callbacks) { provider = callbacks; },
      closeTranscriptionConnection(sessionId, speaker) { provider.onClose({ sessionId, speaker }); }
    }
  });
  const seen = [], notices = [];
  const noop = () => {};
  const bridge = createTranscriptInstructionBridge({
    io, transcriptionService: service,
    instructionCoordinator: {
      processTranscript: item => seen.push([item.text, item.speechFinal]),
      closeSession: noop, cancelVisualization: noop
    },
    publishInstruction: noop, cancelInstruction: noop, endTranscriptionSession: noop,
    onError: (_, context) => notices.push(context.phase)
  });
  t.after(async () => {
    bridge.dispose();
    await service.cleanupSession("a");
  });
  await service.startStream("a", "dispatcher");
  return { provider, seen, notices, service };
}

function mockOverflowRoom() {
  const messages = [];
  const sockets = [["a", "dispatcher"], ["a", "citizen"], ["b", "dispatcher"]]
    .map(([sessionId, role]) => ({
      data: { participant: { sessionId, role } },
      emit: (event, payload) => messages.push({ sessionId, role, event, payload })
    }));
  const io = {
    in(id) {
      assert.equal(id, "a");
      return { fetchSockets: async () => sockets };
    }
  };
  return { messages, io };
}

test("1100 finals without a boundary remain captions only until a verified endpoint", async t => {
  const { io, messages } = mockOverflowRoom();
  const { provider, service, seen, notices } = await providerBridge(t, io);
  const send = (start, text, speechFinal = false) =>
    provider.onTranscript({ ...segment, start, duration: 0.5, text, speechFinal });
  for (let i = 0; i < 24; i++) send(i, i ? "ever" : "Do not");
  await drain();
  assert.equal(messages.length, 0);
  send(24, "open the door.");
  await drain();
  assert.equal(messages.length, 1);
  assert.equal(service.getTranscriptHistory("a").length, 25);
  assert.equal(service.getTranscriptHistory("a")[0].text, "Do not");
  for (let i = 25; i < 1100; i++) send(i, "open the door.");
  provider.onSpeechEnded({ text: "", start: 24.5, speechFinal: true });
  t.mock.timers.tick(10000);
  await drain();
  assert.deepEqual(seen, []);
  assert.equal(service.getTranscriptHistory("a").length, 200);
  assert.equal(service.getTranscriptHistory("a").at(-1).text, "open the door.");
  assert.equal(messages.length, 1);
  const [{ role, event, payload }] = messages;
  assert.equal(role, "dispatcher");
  assert.equal(event, "transcript:error");
  assert.equal(payload.sessionId, "a");
  assert.equal(payload.code, "INSTRUCTION_ANALYSIS_INCOMPLETE");
  assert.doesNotMatch(JSON.stringify(payload), /do not|ever|open the door/i);
  provider.onSpeechEnded({ text: "", start: 1099.5, speechFinal: true });
  t.mock.timers.tick(300);
  await drain();
  assert.deepEqual(seen, []);
  send(1101, "Raise your hand.", true);
  t.mock.timers.tick(300);
  await drain();
  assert.deepEqual(seen, [["Raise your hand.", true]]);
  assert.deepEqual(notices, []);
});

test("overflow releases buffered objects and retains no oversized last segment", async t => {
  const { io, messages } = mockOverflowRoom();
  const seen = [];
  const { events } = mockBridge(t, item => seen.push(item), io);
  const refs = [];
  function send(index) {
    const item = { ...segment, transcriptId: String(index),
      text: index === 1099 ? "x".repeat(10000) : "no" };
    refs.push(new WeakRef(item));
    events.emit("final", item);
  }
  for (let i = 0; i < 1100; i++) send(i);
  await drain();
  // With node --expose-gc the bridge is the only possible strong owner here.
  if (global.gc) {
    global.gc();
    assert.equal(refs.filter(ref => ref.deref()).length, 0);
  }
  assert.equal(messages.length, 1);
  assert.deepEqual(seen, []);
});

test("3200 characters including separators fit, one more holds the entire negated instruction", async t => {
  const { io, messages } = mockOverflowRoom();
  const { provider, seen } = await providerBridge(t, io);
  const send = (start, text, speechFinal) =>
    provider.onTranscript({ ...segment, start, duration: 0.5, text, speechFinal });
  send(0, "Do not", false);
  send(1, "x".repeat(3193), true);
  t.mock.timers.tick(600);
  await drain();
  assert.equal(seen.length, 2);
  assert.equal(messages.length, 0);
  seen.length = 0;
  send(2, "Do not", false);
  send(3, "x".repeat(3194), false);
  await drain();
  assert.equal(messages.length, 1);
  send(4, "open the door.", true);
  t.mock.timers.tick(299);
  send(5, "Open it now.", true);
  t.mock.timers.tick(300);
  await drain();
  assert.deepEqual(seen, []);
  send(6, "Raise your hand.", true);
  t.mock.timers.tick(300);
  await drain();
  assert.deepEqual(seen, [["Raise your hand.", true]]);
});

test("overflow blocks proposal generation only in its session and cleanup resets it", async t => {
  const { createInstructionCoordinator } = require("../services/instructionCoordinator");
  const { io, messages } = mockOverflowRoom();
  const proposals = [];
  const coordinator = createInstructionCoordinator({
    getRoomStatus: () => "active",
    cleanupTranscriptSession() {},
    handleTranscript: item => ({ ...item, status: "MATCH", instructionId: item.transcriptId }),
    matchVisualInstruction: ({ sessionId, instructionId }) => ({
      sessionId, instructionId, mediaId: "mock", mediaUrl: "/mock.svg", mediaType: "animation",
      similarityScore: 1, requiresDispatcherApproval: true, medicalReviewStatus: "not_medical_instruction"
    }),
    emitToRole: (id, role, event, payload) => proposals.push([id, role, event, payload.text])
  });
  const { events, bridge } = mockBridge(t, item => coordinator.processTranscript(item), io);
  events.emit("final", { ...segment, text: "Do not " + "x".repeat(3200) });
  await drain();
  assert.equal(messages.length, 1);
  events.emit("final", { ...segment, transcriptId: "suffix", text: "Open the door." });
  const valid = { ...segment, text: "Wave.", speechFinal: true, transcriptId: "valid" };
  events.emit("final", { ...valid, sessionId: "b" });
  t.mock.timers.tick(300);
  await drain();
  assert.deepEqual(proposals, [["b", "dispatcher", "visual:proposal", "Wave."]]);
  await bridge.endSession("a");
  events.emit("final", valid);
  t.mock.timers.tick(300);
  await drain();
  assert.deepEqual(proposals, [
    ["b", "dispatcher", "visual:proposal", "Wave."],
    ["a", "dispatcher", "visual:proposal", "Wave."]
  ]);
});

test("reconnect mid-phrase isolates epochs, retains captions and holds a possible positive tail", async t => {
  const { provider, seen, notices, service } = await providerBridge(t);
  const first = { ...segment, start: 0, duration: 0.5 };
  provider.onTranscript(first);
  provider.onTranscript({ ...first, text: "ever", start: 0.5 });
  provider.onConnectionState({ state: "reconnecting" });
  provider.onConnectionState({ state: "connected" });
  provider.onTranscript({ ...first, text: "open the door.", speechFinal: true });
  t.mock.timers.tick(300);
  await drain();
  assert.deepEqual(seen, []);
  assert.deepEqual(notices, ["provider-change"]);
  assert.deepEqual(service.getTranscriptHistory("a").map(x => x.text),
    ["Do not", "ever", "open the door."]);
  provider.onTranscript({ ...first, text: "Raise your hand.", start: 2, speechFinal: true });
  t.mock.timers.tick(300);
  await drain();
  assert.deepEqual(seen, [["Raise your hand.", true]]);
});

test("a reconnect inside the 300 ms window cannot release a negation early", async t => {
  const { provider, seen, notices, service } = await providerBridge(t);
  const first = { ...segment, start: 0, duration: 0.5, speechFinal: true };
  provider.onTranscript(first);
  t.mock.timers.tick(200);
  provider.onConnectionState({ state: "reconnecting" });
  provider.onConnectionState({ state: "connected" });
  provider.onTranscript({ ...first, text: "Raise your hand." });
  t.mock.timers.tick(500);
  await drain();
  assert.deepEqual(seen, []);
  assert.deepEqual(notices, ["provider-change"]);
  assert.deepEqual(service.getTranscriptHistory("a").map(x => x.text),
    ["Do not", "Raise your hand."]);
});

test("late and untimed speech:end cannot finalize a newer segment", async t => {
  const { provider, seen, notices } = await providerBridge(t);
  const first = { ...segment, start: 0, duration: 0.5 };
  provider.onTranscript(first);
  t.mock.timers.tick(2600);
  provider.onTranscript({ ...first, text: "raise", start: 3 });
  provider.onSpeechEnded({ text: "", start: 0.5, speechFinal: true });
  provider.onSpeechEnded({ text: "", speechFinal: true });
  t.mock.timers.tick(3000);
  await drain();
  assert.deepEqual(seen, []);
  provider.onTranscript({ ...first, text: "your hand.", start: 4 });
  provider.onSpeechEnded({ text: "", start: 4.5, speechFinal: true });
  t.mock.timers.tick(300);
  await drain();
  assert.deepEqual(seen, [["Do not", false], ["raise", false], ["your hand.", true]]);
  assert.deepEqual(notices, []);
});
