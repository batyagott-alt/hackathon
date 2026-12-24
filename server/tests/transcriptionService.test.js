"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { createLanguageService } = require("../services/languageService");
const { createTranscriptionService } = require("../services/transcriptionService");

function createMockDeepgram() {
  const connections = new Map();
  const sentAudio = [];

  return {
    connections,
    sentAudio,
    createTranscriptionConnection(sessionId, speaker, callbacks, options) {
      connections.set(`${sessionId}:${speaker}`, { callbacks, options });
      return {};
    },
    sendAudioChunk(sessionId, speaker, audio) {
      sentAudio.push({ sessionId, speaker, audio });
    },
    closeTranscriptionConnection(sessionId, speaker) {
      const connection = connections.get(`${sessionId}:${speaker}`);
      if (!connection) {
        return false;
      }
      connection.callbacks.onClose({
        sessionId,
        speaker,
        unexpected: false,
        code: 1000
      });
      connections.delete(`${sessionId}:${speaker}`);
      return true;
    }
  };
}

test("transcription streams isolate sessions and speakers and retain all final flags", async () => {
  const mockDeepgram = createMockDeepgram();
  const languageService = createLanguageService();
  languageService.setDispatcherProfile("session-a", {
    primaryLanguage: "en",
    supportedLanguages: ["en", "fr"]
  });

  test("default transcription service keeps original English transcripts without translation", async () => {
    const mockDeepgram = createMockDeepgram();
    const service = createTranscriptionService({ deepgramService: mockDeepgram });
    const transcripts = [];
    service.subscribeTranscripts((result) => transcripts.push(result));

    await service.startStream("english-only-session", "citizen");
    const connection = mockDeepgram.connections.get("english-only-session:citizen");
    assert.deepEqual(connection.options.languageHints, []);
    connection.callbacks.onTranscript({
      text: "Open the door.",
      language: "fr",
      isFinal: true,
      speechFinal: true
    });

    assert.equal(transcripts.length, 1);
    assert.equal(transcripts[0].originalText, "Open the door.");
    assert.equal(transcripts[0].detectedLanguage, "en");
    assert.equal(transcripts[0].routing.status, "original_supported");
    assert.equal(transcripts[0].routing.translationRequired, false);
    await service.endStream("english-only-session", "citizen");
  });
  const service = createTranscriptionService({
    deepgramService: mockDeepgram,
    languageService
  });
  const transcripts = [];
  const finalized = [];
  service.subscribeTranscripts((result) => transcripts.push(result));
  service.subscribeTranscripts((result) => finalized.push(result), { finalizedOnly: true });

  const [dispatcher, citizen, otherSession] = await Promise.all([
    service.startStream("session-a", "dispatcher"),
    service.startStream("session-a", "citizen"),
    service.startStream("session-b", "dispatcher")
  ]);
  assert.notEqual(dispatcher.streamId, citizen.streamId);
  assert.notEqual(dispatcher.streamId, otherSession.streamId);
  assert.deepEqual(mockDeepgram.connections.get("session-a:dispatcher").options.languageHints, []);
  assert.deepEqual(mockDeepgram.connections.get("session-a:citizen").options.languageHints, []);

  service.sendAudio("session-a", "dispatcher", Buffer.alloc(3200));
  assert.equal(mockDeepgram.sentAudio.length, 1);
  assert.equal(mockDeepgram.sentAudio[0].speaker, "dispatcher");

  const dispatcherCallbacks = mockDeepgram.connections.get("session-a:dispatcher").callbacks;
  const partialResult = {
    text: "The original words",
    language: "en",
    isFinal: true,
    speechFinal: false,
    confidence: 0.81,
    timestamp: "2026-01-01T00:00:00.000Z",
    start: 0,
    duration: 1
  };
  dispatcherCallbacks.onTranscript(partialResult);
  dispatcherCallbacks.onTranscript(partialResult);

  assert.equal(transcripts.length, 1);
  assert.equal(finalized.length, 1);
  assert.equal(finalized[0].text, "The original words");
  assert.equal(finalized[0].originalText, "The original words");
  assert.equal(finalized[0].isFinal, true);
  assert.equal(finalized[0].speechFinal, false);
  assert.equal(finalized[0].semanticSentenceComplete, null);
  assert.ok(finalized[0].transcriptId);
  for (const field of [
    "sessionId",
    "transcriptId",
    "speaker",
    "text",
    "language",
    "isFinal",
    "speechFinal",
    "confidence",
    "timestamp"
  ]) {
    assert.ok(Object.hasOwn(finalized[0], field), `missing transcript field ${field}`);
  }
  const firstFinalId = finalized[0].transcriptId;

  const partial = { ...partialResult, isFinal: false, speechFinal: false, start: 2 };
  dispatcherCallbacks.onTranscript(partial);
  assert.equal(transcripts.length, 2);
  assert.equal(finalized.length, 1);
  dispatcherCallbacks.onTranscript({ ...partialResult, start: 2, duration: 1 });
  assert.equal(finalized.length, 2);
  assert.equal(finalized[1].text, finalized[0].text);
  assert.notEqual(finalized[1].transcriptId, firstFinalId);

  const boundaryEvents = [];
  service.on("speech:start", (event) => boundaryEvents.push(event));
  service.on("speech:end", (event) => boundaryEvents.push(event));
  const transcriptCountBeforeBoundaries = transcripts.length;
  dispatcherCallbacks.onSpeechStarted({ sessionId: "session-a", speaker: "dispatcher" });
  dispatcherCallbacks.onSpeechEnded({
    timestamp: "2026-01-01T00:00:02.000Z",
    speechFinal: true
  });
  assert.deepEqual(boundaryEvents.map((event) => event.semanticSentenceComplete), [null, null]);
  assert.equal(boundaryEvents[0].text, undefined);
  assert.equal(transcripts.length, transcriptCountBeforeBoundaries);

  await Promise.all([
    service.endStream("session-a", "dispatcher"),
    service.endStream("session-a", "citizen"),
    service.endStream("session-b", "dispatcher")
  ]);
  assert.equal(service.getSessionState("session-a").dispatcherProfile.primaryLanguage, "en");
});

test("session cleanup releases language state and duplicate subscription", async () => {
  const mockDeepgram = createMockDeepgram();
  const service = createTranscriptionService({
    deepgramService: mockDeepgram,
    languageService: createLanguageService()
  });
  let observed = 0;
  const unsubscribe = service.subscribeTranscripts(() => { observed += 1; }, {
    sessionId: "cleanup-session",
    speaker: "citizen",
    finalizedOnly: true
  });
  const stream = await service.startStream("cleanup-session", "citizen");
  const callbacks = mockDeepgram.connections.get("cleanup-session:citizen").callbacks;
  callbacks.onTranscript({
    text: "Hello",
    language: "en",
    isFinal: true,
    speechFinal: true,
    start: 0,
    duration: 1
  });
  assert.equal(observed, 1);
  unsubscribe();
  const result = await service.cleanupSession("cleanup-session");
  assert.equal(result.length, 1);
  assert.equal(service.getSessionState("cleanup-session").speakers.citizen.provisionalCommunicationLanguage, null);
  assert.notEqual(stream.streamId, "");
  assert.deepEqual(service.getTranscriptHistory("cleanup-session"), []);
});

test("reconnecting waits for the closing stream and retains bounded transcript history", async () => {
  const mockDeepgram = createMockDeepgram();
  let releaseClose;
  const originalClose = mockDeepgram.closeTranscriptionConnection;
  mockDeepgram.closeTranscriptionConnection = (sessionId, speaker) => {
    const connection = mockDeepgram.connections.get(`${sessionId}:${speaker}`);
    if (!connection) {
      return false;
    }
    releaseClose = () => {
      connection.callbacks.onClose({
        sessionId,
        speaker,
        unexpected: false,
        code: 1000
      });
      mockDeepgram.connections.delete(`${sessionId}:${speaker}`);
    };
    return true;
  };
  const service = createTranscriptionService({
    deepgramService: mockDeepgram,
    languageService: createLanguageService(),
    maxTranscriptHistory: 2
  });

  const firstStream = await service.startStream("reconnect-session", "citizen");
  const callbacks = mockDeepgram.connections.get("reconnect-session:citizen").callbacks;
  callbacks.onTranscript({
    text: "First report",
    language: "en",
    isFinal: true,
    speechFinal: true,
    start: 0,
    duration: 1
  });
  callbacks.onTranscript({
    text: "Second report",
    language: "en",
    isFinal: true,
    speechFinal: true,
    start: 2,
    duration: 1
  });
  callbacks.onTranscript({
    text: "Third report",
    language: "en",
    isFinal: true,
    speechFinal: true,
    start: 4,
    duration: 1
  });
  const history = service.getTranscriptHistory("reconnect-session");
  assert.equal(history.length, 2);
  assert.deepEqual(history.map((item) => item.text), ["Second report", "Third report"]);

  const closePromise = service.endStream(
    "reconnect-session",
    "citizen",
    firstStream.streamId
  );
  let replacementResolved = false;
  const replacementPromise = service.startStream("reconnect-session", "citizen")
    .then((result) => {
      replacementResolved = true;
      return result;
    });
  await Promise.resolve();
  assert.equal(replacementResolved, false);
  assert.equal(mockDeepgram.connections.size, 1);
  releaseClose();
  await closePromise;
  const replacementStream = await replacementPromise;
  assert.notEqual(replacementStream.streamId, firstStream.streamId);
  assert.equal(mockDeepgram.connections.size, 1);
  assert.deepEqual(
    service.getTranscriptHistory("reconnect-session").map((item) => item.text),
    ["Second report", "Third report"]
  );
  mockDeepgram.closeTranscriptionConnection = originalClose;
  await service.cleanupSession("reconnect-session");
});

test("stale stream cleanup cannot close a replacement stream", async () => {
  const mockDeepgram = createMockDeepgram();
  const service = createTranscriptionService({
    deepgramService: mockDeepgram,
    languageService: createLanguageService()
  });
  const oldStream = await service.startStream("stream-id-session", "dispatcher");
  await service.endStream("stream-id-session", "dispatcher", oldStream.streamId);
  const newStream = await service.startStream("stream-id-session", "dispatcher");

  const staleResult = await service.endStream(
    "stream-id-session",
    "dispatcher",
    oldStream.streamId
  );
  assert.equal(staleResult.staleStream, true);
  assert.equal(service.getSessionState("stream-id-session").sessionId, "stream-id-session");
  assert.equal(mockDeepgram.connections.has("stream-id-session:dispatcher"), true);
  await service.endStream("stream-id-session", "dispatcher", newStream.streamId);
});
