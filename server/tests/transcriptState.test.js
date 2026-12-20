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

test("language profile snapshots update dispatcher state before any transcript", async () => {
  const { mergeLanguageUpdate } = await import(
    "../../client/src/services/transcriptState.js"
  );
  const current = {};
  const next = mergeLanguageUpdate(current, {
    sessionId: "language-session",
    speakers: {
      dispatcher: {
        speaker: "dispatcher",
        supportedLanguages: ["en", "fr"],
        manualOverride: null
      },
      citizen: {
        speaker: "citizen",
        communicationLanguage: "he",
        manualOverride: null
      }
    }
  }, "language-session");

  assert.deepEqual(next.dispatcher.supportedLanguages, ["en", "fr"]);
  assert.equal(next.citizen.communicationLanguage, "he");
  assert.notStrictEqual(next, current);
});

test("preview language updates apply only the citizen override", async () => {
  const { mergeLanguageUpdate } = await import(
    "../../client/src/services/transcriptState.js"
  );
  const dispatcher = {
    speaker: "dispatcher",
    supportedLanguages: ["en", "fr"],
    manualOverride: null
  };
  const current = { dispatcher };
  const next = mergeLanguageUpdate(current, {
    sessionState: {
      sessionId: "preview-session",
      speakers: {
        dispatcher,
        citizen: {
          speaker: "citizen",
          communicationLanguage: "tr",
          manualOverride: "tr"
        }
      }
    },
    languageState: {
      speaker: "citizen",
      communicationLanguage: "tr",
      manualOverride: "tr"
    }
  }, "preview-session");

  assert.equal(next.citizen.communicationLanguage, "tr");
  assert.equal(next.citizen.manualOverride, "tr");
  assert.deepEqual(next.dispatcher, dispatcher);
});

test("clearing a manual language override is applied immediately", async () => {
  const { mergeLanguageUpdate } = await import(
    "../../client/src/services/transcriptState.js"
  );
  const current = {
    citizen: {
      speaker: "citizen",
      communicationLanguage: "fr",
      manualOverride: "fr"
    }
  };
  const next = mergeLanguageUpdate(current, {
    sessionState: { sessionId: "override-session" },
    languageState: {
      speaker: "citizen",
      communicationLanguage: "en",
      manualOverride: null
    }
  }, "override-session");

  assert.equal(next.citizen.communicationLanguage, "en");
  assert.equal(next.citizen.manualOverride, null);
});

test("language updates are isolated by session and reject incomplete payloads", async () => {
  const { mergeLanguageUpdate } = await import(
    "../../client/src/services/transcriptState.js"
  );
  const current = { dispatcher: { speaker: "dispatcher", manualOverride: null } };
  const invalidUpdates = [
    { sessionId: "another-session", languageState: { speaker: "citizen" } },
    { languageState: { speaker: "citizen" } },
    {
      sessionId: "language-session",
      speakers: { dispatcher: { speaker: "citizen" }, citizen: { speaker: "citizen" } }
    },
    {
      sessionState: { sessionId: "language-session", speakers: { dispatcher: { speaker: "dispatcher" } } }
    },
    {
      sessionId: "language-session",
      sessionState: {
        sessionId: "another-session",
        speakers: {
          dispatcher: { speaker: "dispatcher" },
          citizen: { speaker: "citizen" }
        }
      }
    }
  ];

  for (const payload of invalidUpdates) {
    assert.strictEqual(
      mergeLanguageUpdate(current, payload, "language-session"),
      current
    );
  }
});
