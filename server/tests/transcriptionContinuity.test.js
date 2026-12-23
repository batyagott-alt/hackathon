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
    provider.onSpeechEnded({ text: "", speechFinal: true });
    t.mock.timers.tick(4800);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(seen.slice(i * 2).map(x => [x.text, x.speechFinal]),
      [["לא", false], ["לפתוח את הדלת", true]]);
  }
  assert.equal(service.getTranscriptHistory("call").length, 120);
  await service.cleanupSession("call");
});
