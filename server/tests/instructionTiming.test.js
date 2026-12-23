const test = require("node:test");
const assert = require("node:assert/strict");
const { createTranscriptInstructionBridge } = require("../services/transcriptInstructionBridge");

test("only dispatcher instructions wait for a quiet window and retain both source IDs", async t => {
  const seen = [];
  let send;
  const noop = () => {};
  const bridge = createTranscriptInstructionBridge({
    io: {},
    transcriptionService: {
      subscribeTranscripts(listener) { send = listener; return noop; },
      on: () => noop
    },
    instructionCoordinator: {
      processTranscript: item => seen.push(item),
      closeSession: noop, cancelVisualization: noop
    },
    publishInstruction: noop, cancelInstruction: noop, endTranscriptionSession: noop
  });
  t.after(() => bridge.dispose());
  const first = { sessionId: "a", speaker: "dispatcher", transcriptId: "1",
    text: "Do not", isFinal: true, speechFinal: true };
  send(first);
  send({ ...first, sessionId: "b", speaker: "citizen", transcriptId: "2" });
  await Promise.resolve();
  assert.deepEqual(seen.map(x => x.transcriptId), ["2"]);
  send({ ...first, transcriptId: "3", text: "open the door" });
  await Promise.resolve();
  assert.equal(seen[1].speechFinal, false);
  assert.equal(first.speechFinal, true);
  await new Promise(resolve => setTimeout(resolve, 340));
  assert.deepEqual(seen.map(x => x.transcriptId), ["2", "1", "3"]);
  assert.equal(seen[2].speechFinal, true);
  send({ ...first, sessionId: "c" });
  await bridge.flushSession("c");
  assert.equal(seen[3].sessionId, "c");
});
