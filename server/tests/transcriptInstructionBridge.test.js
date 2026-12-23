"use strict";

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const test = require("node:test");

const {
  createTranscriptInstructionBridge
} = require("../services/transcriptInstructionBridge");

function createTranscriptionService() {
  const events = new EventEmitter();
  const subscribers = new Set();
  const history = new Map();
  return {
    events,
    history,
    on(event, listener) {
      events.on(event, listener);
      return () => events.removeListener(event, listener);
    },
    subscribeTranscripts(listener) {
      subscribers.add(listener);
      return () => subscribers.delete(listener);
    },
    publishTranscript(transcript) {
      const sessionHistory = history.get(transcript.sessionId) || [];
      sessionHistory.push(transcript);
      history.set(transcript.sessionId, sessionHistory);
      for (const listener of subscribers) {
        listener(transcript);
      }
    }
  };
}

function waitForCondition(predicate, timeoutMs = 500) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const check = () => {
      if (predicate()) {
        resolve();
      } else if (Date.now() >= deadline) {
        reject(new Error("Timed out waiting for bridge processing."));
      } else {
        setTimeout(check, 1);
      }
    };
    check();
  });
}

test("room-ending cancellation blocks AI publication but preserves finalized transcripts", async () => {
  const transcriptionService = createTranscriptionService();
  const sessionId = "room-ending-session";
  const processedTranscripts = [];
  const publishedInstructions = [];
  let resolveProcessing;
  let closeCount = 0;
  let transcriptionEndCount = 0;
  const instructionCoordinator = {
    processTranscript(transcript) {
      processedTranscripts.push(transcript);
      return new Promise((resolve) => {
        resolveProcessing = resolve;
      });
    },
    async closeSession() {
      closeCount += 1;
    },
    async cancelVisualization() {}
  };
  const bridge = createTranscriptInstructionBridge({
    io: {},
    transcriptionService,
    instructionCoordinator,
    publishInstruction(_io, result) {
      publishedInstructions.push(result);
    },
    cancelInstruction() {},
    async endTranscriptionSession(id) {
      transcriptionEndCount += 1;
      return { sessionId: id, ended: true };
    },
    onError(error) {
      throw error;
    },
    processingTimeoutMs: 200
  });

  try {
    transcriptionService.publishTranscript({
      sessionId,
      transcriptId: "before-ending",
      speaker: "dispatcher",
      text: "Please wave.",
      isFinal: true
    });
    await waitForCondition(() => processedTranscripts.length === 1);

    await bridge.beginSessionEnding(sessionId, "room-ending");
    assert.equal(closeCount, 1);

    const finalTranscript = {
      sessionId,
      transcriptId: "final-during-ending",
      speaker: "dispatcher",
      text: "Please point to the window.",
      isFinal: true
    };
    transcriptionService.publishTranscript(finalTranscript);
    await Promise.resolve();

    assert.deepEqual(
      transcriptionService.history.get(sessionId).map(({ transcriptId }) => transcriptId),
      ["before-ending", "final-during-ending"]
    );
    assert.equal(processedTranscripts.length, 1);

    bridge.onInstructionResult({
      sessionId,
      instructionId: "late-instruction",
      status: "MATCH",
      transcriptIds: ["before-ending"],
      text: "Please wave."
    });
    assert.deepEqual(publishedInstructions, []);

    const result = await Promise.race([
      bridge.endSession(sessionId, "room-ended"),
      new Promise((_, reject) => {
        setTimeout(
          () => reject(new Error("End session waited for cancelled AI work.")),
          75
        );
      })
    ]);
    assert.deepEqual(result, { sessionId, ended: true });
    assert.equal(transcriptionEndCount, 1);

    resolveProcessing({ sessionId, status: "MATCH", instructionId: "late-instruction" });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(publishedInstructions, []);
  } finally {
    resolveProcessing?.({ sessionId, status: "STALE" });
    bridge.dispose();
  }
});
