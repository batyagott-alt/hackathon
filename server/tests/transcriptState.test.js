"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");

test("interim transcripts remain independent by session, speaker, and stream", async () => {
  const { updateTranscriptHistory } = await import(
    "../../client/src/services/transcriptState.js"
  );
  let history = [];
  history = updateTranscriptHistory(history, {
    sessionId: "session-a",
    speaker: "dispatcher",
    streamId: "dispatcher-stream",
    text: "Dispatcher partial",
    isFinal: false
  });
  history = updateTranscriptHistory(history, {
    sessionId: "session-a",
    speaker: "citizen",
    streamId: "citizen-stream",
    text: "Citizen partial",
    isFinal: false
  });
  history = updateTranscriptHistory(history, {
    sessionId: "session-b",
    speaker: "dispatcher",
    streamId: "dispatcher-stream",
    text: "Other session partial",
    isFinal: false
  });

  history = updateTranscriptHistory(history, {
    sessionId: "session-a",
    speaker: "dispatcher",
    streamId: "dispatcher-stream",
    transcriptId: "dispatcher-final-1",
    text: "Dispatcher final",
    isFinal: true
  });

  assert.deepEqual(history.map((item) => item.text), [
    "Citizen partial",
    "Other session partial",
    "Dispatcher final"
  ]);
});

test("repeated final deliveries do not duplicate, while distinct identical utterances remain", async () => {
  const { updateTranscriptHistory } = await import(
    "../../client/src/services/transcriptState.js"
  );
  let history = [];
  const firstUtterance = {
    sessionId: "dedupe-session",
    speaker: "citizen",
    streamId: "citizen-stream",
    transcriptId: "transcript-1",
    text: "Help me.",
    isFinal: true
  };
  history = updateTranscriptHistory(history, firstUtterance);
  history = updateTranscriptHistory(history, firstUtterance);
  history = updateTranscriptHistory(history, {
    ...firstUtterance,
    transcriptId: "transcript-2"
  });

  assert.equal(history.length, 2);
  assert.deepEqual(history.map((item) => item.transcriptId), [
    "transcript-1",
    "transcript-2"
  ]);
});

test("finalization only removes the interim from the matching stream", async () => {
  const { updateTranscriptHistory } = await import(
    "../../client/src/services/transcriptState.js"
  );
  let history = [];
  for (const [speaker, streamId] of [
    ["dispatcher", "dispatch-one"],
    ["dispatcher", "dispatch-two"],
    ["citizen", "citizen-one"]
  ]) {
    history = updateTranscriptHistory(history, {
      sessionId: "multi-stream",
      speaker,
      streamId,
      text: `${speaker}-${streamId}`,
      isFinal: false
    });
  }
  history = updateTranscriptHistory(history, {
    sessionId: "multi-stream",
    speaker: "dispatcher",
    streamId: "dispatch-one",
    transcriptId: "final-one",
    text: "Final one",
    isFinal: true
  });

  assert.deepEqual(
    history.filter((item) => !item.isFinal).map((item) => item.streamId),
    ["dispatch-two", "citizen-one"]
  );
});
