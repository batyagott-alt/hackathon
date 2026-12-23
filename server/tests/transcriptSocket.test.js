"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const {
  registerTranscriptSocket,
  publishInstruction,
  cancelInstruction,
  endTranscriptionSession
} = require("../socket/transcriptSocket");
const { transcriptionService } = require("../services/transcriptionService");
const { translationService } = require("../services/translationService");
const { ttsService } = require("../services/ttsService");
const { instructionTtsService } = require("../services/instructionTtsService");

function createSocket(id, context) {
  const handlers = new Map();
  const emitted = [];
  return {
    id,
    data: context ? { liveAidParticipant: context } : {},
    emitted,
    handlers,
    on(event, handler) {
      const eventHandlers = handlers.get(event) || [];
      eventHandlers.push(handler);
      handlers.set(event, eventHandlers);
    },
    emit(event, payload) {
      emitted.push({ event, payload });
    },
    join() {},
    disconnect() {
      for (const handler of handlers.get("disconnect") || []) {
        handler();
      }
    },
    trigger(event, ...args) {
      for (const handler of handlers.get(event) || []) {
        handler(...args);
      }
    }
  };
}

function createIo() {
  const emitted = [];
  return {
    emitted,
    to(room) {
      return {
        emit(event, payload) {
          emitted.push({ room, event, payload });
        }
      };
    }
  };
}

test("only approved grouped speech reaches the citizen once; fragment confirmation is rejected", async t => {
  const sessionId = "grouped-approval";
  const io = createIo();
  const { createInstructionTtsService } = require("../services/instructionTtsService");
  const calls = [];
  const local = createInstructionTtsService({
    translationService: { async translate(request) {
      calls.push(request.originalText);
      return { ...request, status: "translated", translatedText: "Kapıyı açın" };
    } },
    ttsService: { async synthesize(request) {
      calls.push(request.translatedText);
      return { audio: Buffer.from([1, 2]) };
    }, cancelSession() {} }
  });
  for (const [name, fn] of Object.entries(local)) t.mock.method(instructionTtsService, name, fn);
  t.mock.method(transcriptionService, "getSessionState", () => ({
    speakers: { citizen: { communicationLanguage: "tr", communicationLanguageBasis: "manual_override" } }
  }));
  const join = (id, speaker) => {
    const socket = createSocket(id, { sessionId, participantId: speaker, speaker });
    registerTranscriptSocket(io, socket);
    t.after(() => socket.disconnect());
    return socket;
  };
  const dispatcher = join("d", "dispatcher");
  const citizen = join("c", "citizen");
  join("newest", "citizen");
  const send = (socket, event, payload = {}) => new Promise(resolve =>
    socket.trigger(event, { sessionId, instructionId: "i", ...payload }, resolve));
  for (const text of ["Open", "the door"]) {
    local.recordTranscript({ sessionId, speaker: "dispatcher", transcriptId: text, language: "en", text, isFinal: true });
  }
  publishInstruction(io, { sessionId, instructionId: "i", text: "Open the door", transcriptIds: ["Open", "the door"] });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ["Open the door"]);
  assert.equal((await send(dispatcher, "tts:confirm", { confirmed: true, semanticSentenceComplete: true })).ok, false);
  assert.equal((await send(citizen, "instruction:approve")).ok, false);
  assert.equal(io.emitted.some(e => e.event.endsWith(":audio")), false);
  const results = await Promise.all([1, 2].map(() => send(dispatcher, "instruction:approve")));
  assert.ok(results.every(r => r.ok));
  await send(dispatcher, "instruction:approve");
  assert.deepEqual(calls, ["Open the door", "Kapıyı açın"]);
  const audio = io.emitted.filter(e => e.event.endsWith(":audio"));
  assert.deepEqual(audio.map(e => [e.room, e.event]), [["newest", "instruction:audio"]]);
});

test("citizen connection notices target only this room's dispatcher and current stream", async t => {
  const io = createIo();
  const events = new (require("node:events").EventEmitter)();
  t.mock.method(transcriptionService, "on", (name, listener) => {
    events.on(name, listener);
    return () => events.off(name, listener);
  });
  t.mock.method(transcriptionService, "startStream", async () => ({ streamId: "new" }));
  const sessionId = "notice-room";
  const join = (id, speaker, room = sessionId) => {
    const socket = createSocket(id, { participantId: id, sessionId: room, speaker });
    registerTranscriptSocket(io, socket);
    t.after(() => socket.disconnect());
    return socket;
  };
  join("dispatch", "dispatcher");
  join("other", "dispatcher", "other-room");
  const citizen = join("caller", "citizen");
  const response = await new Promise(resolve => citizen.trigger("audio:start", { sessionId, speaker: "citizen" }, resolve));
  assert.ok(response.ok);
  const data = { sessionId, speaker: "citizen", streamId: "new" };
  events.emit("stream:connection", { ...data, state: "connected", streamId: "old" });
  events.emit("stream:connection", { ...data, state: "reconnecting", attempt: 1, limit: 3 });
  events.emit("stream:connection", { ...data, state: "connected" });
  events.emit("stream:error", { ...data, error: new Error("interrupted") });
  events.emit("stream:closed", { ...data, unexpected: true });
  const notices = io.emitted.filter(e => e.event === "citizen:transcription");
  assert.deepEqual(notices.map(e => e.payload.state), ["reconnecting", "connected", "interrupted", "unavailable"]);
  assert.ok(notices.every(e => e.room === "dispatch" && e.payload.sessionId === sessionId));
});

test("socket audio handlers enforce authenticated identity, binary size, and sequence", async () => {
  const original = {
    subscribeTranscripts: transcriptionService.subscribeTranscripts,
    startStream: transcriptionService.startStream,
    sendAudio: transcriptionService.sendAudio,
    endStream: transcriptionService.endStream,
    getSessionState: transcriptionService.getSessionState,
    cleanupSession: transcriptionService.cleanupSession
  };
  const sentAudio = [];
  let closed = 0;
  let streamCount = 0;
  transcriptionService.subscribeTranscripts = () => () => {};
  transcriptionService.startStream = (sessionId, speaker) => ({
    sessionId,
    speaker,
    streamId: `mock-stream-${++streamCount}`
  });
  transcriptionService.sendAudio = (...args) => sentAudio.push(args);
  transcriptionService.endStream = async () => {
    closed += 1;
    return { alreadyClosed: false };
  };
  transcriptionService.getSessionState = () => ({ sessionId: "socket-test" });
  transcriptionService.cleanupSession = async () => [];

  try {
    const io = createIo();
    const unauthorized = createSocket("unauthorized");
    registerTranscriptSocket(io, unauthorized);
    assert.equal(unauthorized.emitted[0].event, "transcript:error");
    assert.equal(unauthorized.emitted[0].payload.code, "AUTH_REQUIRED");

    const socket = createSocket("dispatcher-socket", {
      participantId: "dispatcher-1",
      sessionId: "socket-test",
      speaker: "dispatcher"
    });
    const disconnect = registerTranscriptSocket(io, socket);
    let startAcknowledgement;
    await new Promise((resolve) => socket.trigger("audio:start", {
      sessionId: "socket-test",
      speaker: "dispatcher"
    }, (result) => {
      startAcknowledgement = result;
      resolve();
    }));
    assert.equal(startAcknowledgement.ok, true);

    socket.trigger("audio:chunk", {
      sessionId: "socket-test",
      speaker: "dispatcher",
      sequence: 0,
      audio: Buffer.alloc(3200)
    });
    assert.equal(sentAudio.length, 1);
    assert.equal(sentAudio[0][2].length, 3200);

    socket.trigger("audio:chunk", {
      sessionId: "socket-test",
      speaker: "dispatcher",
      sequence: 2,
      audio: Buffer.alloc(3200)
    });
    assert.equal(closed, 1);
    assert.ok(socket.emitted.some((event) => (
      event.event === "transcript:error" && event.payload.code === "INVALID_AUDIO"
    )));
    disconnect();
  } finally {
    Object.assign(transcriptionService, original);
  }
});

test("repeated audio end confirms cleanup without closing a newer or other speaker stream", async () => {
  const original = {
    subscribeTranscripts: transcriptionService.subscribeTranscripts,
    startStream: transcriptionService.startStream,
    endStream: transcriptionService.endStream,
    getSessionState: transcriptionService.getSessionState,
    cleanupSession: transcriptionService.cleanupSession
  };
  const sessionId = "audio-stream-recovery";
  const activeStreams = new Map();
  const closeCalls = [];
  let releaseFirstDispatcherClose;
  let dispatcherStreamCount = 0;
  let citizenStreamCount = 0;

  transcriptionService.subscribeTranscripts = () => () => {};
  transcriptionService.getSessionState = () => ({ sessionId });
  transcriptionService.startStream = async (requestedSessionId, speaker) => {
    if (activeStreams.has(speaker)) {
      throw new Error("STREAM_ALREADY_ACTIVE");
    }
    const streamId = speaker === "dispatcher"
      ? `dispatcher-${++dispatcherStreamCount}`
      : `citizen-${++citizenStreamCount}`;
    activeStreams.set(speaker, streamId);
    return { sessionId: requestedSessionId, speaker, streamId };
  };
  transcriptionService.endStream = (requestedSessionId, speaker, streamId) => {
    closeCalls.push({ speaker, streamId });
    if (activeStreams.get(speaker) !== streamId) {
      return Promise.resolve({
        sessionId: requestedSessionId,
        speaker,
        streamId,
        alreadyClosed: true,
        staleStream: true
      });
    }
    if (streamId === "dispatcher-1" && !releaseFirstDispatcherClose) {
      return new Promise((resolve) => {
        releaseFirstDispatcherClose = () => {
          activeStreams.delete(speaker);
          resolve({ sessionId: requestedSessionId, speaker, streamId });
        };
      });
    }
    activeStreams.delete(speaker);
    return Promise.resolve({ sessionId: requestedSessionId, speaker, streamId });
  };
  transcriptionService.cleanupSession = async () => [];

  const dispatcher = createSocket("recovery-dispatcher", {
    participantId: "recovery-dispatcher-id",
    sessionId,
    speaker: "dispatcher"
  });
  const citizen = createSocket("recovery-citizen", {
    participantId: "recovery-citizen-id",
    sessionId,
    speaker: "citizen"
  });
  try {
    registerTranscriptSocket(createIo(), dispatcher, { reconnectionGracePeriodMs: 60_000 });
    registerTranscriptSocket(createIo(), citizen, { reconnectionGracePeriodMs: 60_000 });

    async function start(socket, speaker) {
      return new Promise((resolve) => {
        socket.trigger("audio:start", { sessionId, speaker }, resolve);
      });
    }
    function acknowledgeEvent(socket, event, payload) {
      return new Promise((resolve) => {
        socket.trigger(event, payload, resolve);
      });
    }

    const dispatcherStart = await start(dispatcher, "dispatcher");
    const citizenStart = await start(citizen, "citizen");
    assert.equal(dispatcherStart.streamId, "dispatcher-1");
    assert.equal(citizenStart.streamId, "citizen-1");

    const duplicateStart = await start(dispatcher, "dispatcher");
    assert.equal(duplicateStart.code, "STREAM_ALREADY_ACTIVE");

    let recoveryFinished = false;
    const recoveryPromise = acknowledgeEvent(dispatcher, "audio:end", {
      sessionId,
      speaker: "dispatcher",
      streamId: dispatcherStart.streamId
    }).then((result) => {
      recoveryFinished = true;
      return result;
    });
    await Promise.resolve();
    assert.equal(recoveryFinished, false);
    assert.equal(activeStreams.get("dispatcher"), "dispatcher-1");
    assert.equal(activeStreams.get("citizen"), "citizen-1");

    releaseFirstDispatcherClose();
    const recoveryAck = await recoveryPromise;
    assert.equal(recoveryAck.ok, true);
    assert.equal(activeStreams.has("dispatcher"), false);
    assert.equal(activeStreams.get("citizen"), "citizen-1");

    const nextDispatcherStart = await start(dispatcher, "dispatcher");
    assert.equal(nextDispatcherStart.streamId, "dispatcher-2");

    const forgedRecovery = await acknowledgeEvent(dispatcher, "audio:end", {
      sessionId,
      speaker: "citizen",
      streamId: citizenStart.streamId
    });
    assert.equal(forgedRecovery.ok, false);
    const staleRecovery = await acknowledgeEvent(dispatcher, "audio:end", {
      sessionId,
      speaker: "dispatcher",
      streamId: dispatcherStart.streamId
    });
    assert.equal(staleRecovery.ok, true);
    assert.equal(staleRecovery.staleStream, true);
    const staleEnd = await acknowledgeEvent(dispatcher, "audio:end", {
      sessionId,
      speaker: "dispatcher",
      streamId: dispatcherStart.streamId
    });
    assert.equal(staleEnd.ok, true);
    assert.equal(staleEnd.staleStream, true);
    assert.equal(activeStreams.get("dispatcher"), "dispatcher-2");
    assert.equal(activeStreams.get("citizen"), "citizen-1");
    assert.deepEqual(closeCalls, [
      { speaker: "dispatcher", streamId: "dispatcher-1" }
    ]);

    assert.equal(
      (await acknowledgeEvent(dispatcher, "audio:end", {
        sessionId,
        speaker: "dispatcher",
        streamId: nextDispatcherStart.streamId
      })).ok,
      true
    );
    assert.equal(
      (await acknowledgeEvent(citizen, "audio:end", {
        sessionId,
        speaker: "citizen",
        streamId: citizenStart.streamId
      })).ok,
      true
    );
  } finally {
    dispatcher.disconnect();
    citizen.disconnect();
    await endTranscriptionSession(sessionId);
    Object.assign(transcriptionService, original);
  }
});

test("reconnect starts a new stream with sequence zero after the old stream closes", async () => {
  const original = {
    subscribeTranscripts: transcriptionService.subscribeTranscripts,
    startStream: transcriptionService.startStream,
    sendAudio: transcriptionService.sendAudio,
    endStream: transcriptionService.endStream,
    getSessionState: transcriptionService.getSessionState,
    getTranscriptHistory: transcriptionService.getTranscriptHistory,
    cleanupSession: transcriptionService.cleanupSession
  };
  const sentSequences = [];
  let activeStreamId = null;
  let releaseOldClose;
  let oldClosePromise;
  let streamCount = 0;
  transcriptionService.subscribeTranscripts = () => () => {};
  transcriptionService.getTranscriptHistory = () => [];
  transcriptionService.getSessionState = () => ({ sessionId: "rapid-reconnect" });
  transcriptionService.startStream = async () => {
    if (activeStreamId === "stream-1") {
      await oldClosePromise;
      activeStreamId = null;
    }
    activeStreamId = `stream-${++streamCount}`;
    return {
      sessionId: "rapid-reconnect",
      speaker: "dispatcher",
      streamId: activeStreamId
    };
  };
  transcriptionService.sendAudio = (sessionId, speaker, audio) => {
    sentSequences.push({ sessionId, speaker, bytes: audio.length });
  };
  transcriptionService.endStream = async (sessionId, speaker, streamId) => {
    if (streamId === "stream-1") {
      if (!oldClosePromise) {
        oldClosePromise = new Promise((resolve) => {
          releaseOldClose = () => {
            activeStreamId = null;
            resolve({ sessionId, speaker, streamId });
          };
        });
      }
      return oldClosePromise;
    }
    if (activeStreamId === streamId) {
      activeStreamId = null;
    }
    return { sessionId, speaker, streamId };
  };
  transcriptionService.cleanupSession = async () => [];

  const sessionId = "rapid-reconnect";
  try {
    const first = createSocket("first-connection", {
      participantId: "dispatcher-reconnect",
      sessionId,
      speaker: "dispatcher"
    });
    registerTranscriptSocket(createIo(), first, { reconnectionGracePeriodMs: 60_000 });
    let firstStarted;
    await new Promise((resolve) => first.trigger("audio:start", {
      sessionId,
      speaker: "dispatcher"
    }, (result) => {
      firstStarted = result;
      resolve();
    }));
    assert.equal(firstStarted.streamId, "stream-1");
    first.trigger("audio:chunk", {
      sessionId,
      speaker: "dispatcher",
      sequence: 0,
      audio: Buffer.alloc(3200)
    });
    first.disconnect();

    const second = createSocket("second-connection", {
      participantId: "dispatcher-reconnect",
      sessionId,
      speaker: "dispatcher"
    });
    registerTranscriptSocket(createIo(), second, { reconnectionGracePeriodMs: 60_000 });
    let secondStarted;
    const startPromise = new Promise((resolve) => second.trigger("audio:start", {
      sessionId,
      speaker: "dispatcher"
    }, (result) => {
      secondStarted = result;
      resolve();
    }));
    await Promise.resolve();
    assert.equal(secondStarted, undefined);
    releaseOldClose();
    await startPromise;
    assert.equal(secondStarted.streamId, "stream-2");
    second.trigger("audio:chunk", {
      sessionId,
      speaker: "dispatcher",
      sequence: 0,
      audio: Buffer.alloc(3200)
    });
    assert.equal(sentSequences.length, 2);
    assert.deepEqual(sentSequences.map((entry) => entry.bytes), [3200, 3200]);
    second.disconnect();
  } finally {
    await endTranscriptionSession(sessionId);
    Object.assign(transcriptionService, original);
  }
});

test("authenticated reconnect receives bounded final transcript history", async () => {
  const original = {
    subscribeTranscripts: transcriptionService.subscribeTranscripts,
    getTranscriptHistory: transcriptionService.getTranscriptHistory
  };
  const history = [
    { sessionId: "history-reconnect", transcriptId: "final-1", isFinal: true, text: "One" },
    { sessionId: "history-reconnect", transcriptId: "final-2", isFinal: true, text: "Two" }
  ];
  transcriptionService.subscribeTranscripts = () => () => {};
  transcriptionService.getTranscriptHistory = () => history;
  try {
    const socket = createSocket("history-connection", {
      participantId: "citizen-history",
      sessionId: "history-reconnect",
      speaker: "citizen"
    });
    registerTranscriptSocket(createIo(), socket, { reconnectionGracePeriodMs: 60_000 });
    assert.equal(socket.emitted.some((event) => event.event === "transcript:update"), false);
    let acknowledgement;
    socket.trigger("transcript:resume", {
      sessionId: "history-reconnect",
      speaker: "citizen"
    }, (result) => { acknowledgement = result; });
    const restored = socket.emitted.filter((event) => event.event === "transcript:update");
    assert.deepEqual(restored.map((event) => event.payload.transcriptId), ["final-1", "final-2"]);
    assert.deepEqual(acknowledgement, { ok: true, count: 2 });
    socket.disconnect();
  } finally {
    await endTranscriptionSession("history-reconnect");
    Object.assign(transcriptionService, original);
  }
});

test("temporary disconnect retains state, while permanent termination cleans it once", async () => {
  const original = {
    subscribeTranscripts: transcriptionService.subscribeTranscripts,
    getTranscriptHistory: transcriptionService.getTranscriptHistory,
    cleanupSession: transcriptionService.cleanupSession
  };
  let cleanups = 0;
  transcriptionService.subscribeTranscripts = () => () => {};
  transcriptionService.getTranscriptHistory = () => [];
  transcriptionService.cleanupSession = async () => {
    cleanups += 1;
    return [];
  };
  const sessionId = "temporary-disconnect";
  try {
    const first = createSocket("temporary-first", {
      participantId: "same-dispatcher",
      sessionId,
      speaker: "dispatcher"
    });
    registerTranscriptSocket(createIo(), first, { reconnectionGracePeriodMs: 60_000 });
    first.disconnect();
    assert.equal(cleanups, 0);

    const reconnected = createSocket("temporary-second", {
      participantId: "same-dispatcher",
      sessionId,
      speaker: "dispatcher"
    });
    registerTranscriptSocket(createIo(), reconnected, { reconnectionGracePeriodMs: 60_000 });
    assert.equal(reconnected.emitted.some((event) => event.payload?.code === "SESSION_ENDED"), false);
    const result = await endTranscriptionSession(sessionId);
    assert.equal(result.alreadyEnded, false);
    assert.equal(cleanups, 1);
    assert.equal((await endTranscriptionSession(sessionId)).alreadyEnded, true);
    assert.equal(cleanups, 1);
    reconnected.disconnect();

    const late = createSocket("temporary-late", {
      participantId: "same-dispatcher",
      sessionId,
      speaker: "dispatcher"
    });
    registerTranscriptSocket(createIo(), late);
    assert.equal(late.emitted[0].payload.code, "SESSION_ENDED");
  } finally {
    Object.assign(transcriptionService, original);
  }
});

test("instruction cancellation does not cancel later dispatcher conversation translation", async () => {
  const original = {
    transcriptionOn: transcriptionService.on,
    subscribeTranscripts: transcriptionService.subscribeTranscripts,
    cleanupSession: transcriptionService.cleanupSession,
    translate: translationService.translate,
    cancelRequest: translationService.cancelRequest,
    translationCancelSession: translationService.cancelSession,
    ttsCancelSession: ttsService.cancelSession,
    cancelInstruction: instructionTtsService.cancelInstruction,
    instructionCleanupSession: instructionTtsService.cleanupSession
  };
  const listeners = new Map();
  const emitted = [];
  const translated = [];
  let translationCancellations = 0;
  transcriptionService.on = (event, listener) => {
    const callbacks = listeners.get(event) || new Set();
    callbacks.add(listener);
    listeners.set(event, callbacks);
    return () => callbacks.delete(listener);
  };
  transcriptionService.subscribeTranscripts = () => () => {};
  transcriptionService.cleanupSession = async () => [];
  translationService.translate = async (request) => {
    translated.push(request);
    return {
      status: "translated",
      translatedText: "La situation est corrigée."
    };
  };
  translationService.cancelRequest = () => {
    translationCancellations += 1;
    return 0;
  };
  translationService.cancelSession = () => 0;
  ttsService.cancelSession = () => 0;
  instructionTtsService.cancelInstruction = () => ({
    status: "cancelled",
    alreadyCancelled: false,
    generationCancelled: false
  });
  instructionTtsService.cleanupSession = () => 0;

  try {
    const io = {
      to(room) {
        return {
          emit(event, payload) {
            emitted.push({ room, event, payload });
          }
        };
      }
    };
    const socket = createSocket("dispatcher-translation-socket", {
      participantId: "dispatcher-translation",
      sessionId: "translation-after-cancel",
      speaker: "dispatcher"
    });
    const disconnect = registerTranscriptSocket(io, socket);
    let cancellationAck;
    socket.trigger("instruction:cancelled", {
      sessionId: "translation-after-cancel",
      instructionId: "older-instruction"
    }, (result) => { cancellationAck = result; });
    assert.equal(cancellationAck.ok, true);

    const transcript = {
      sessionId: "translation-after-cancel",
      speaker: "dispatcher",
      transcriptId: "dispatcher-42",
      originalText: "Correction: use the north entrance.",
      text: "Correction: use the north entrance.",
      language: "en",
      isFinal: true,
      speechFinal: false,
      routing: {
        translationRequired: true,
        translationTargetLanguage: "fr",
        translationRequestKey: "conversation-correction-42",
        sourceLanguage: "en",
        ttsRequired: false,
        ttsStatus: "not_applicable"
      }
    };
    for (const listener of listeners.get("transcript") || []) {
      listener(transcript);
    }
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(translated.length, 1);
    assert.equal(translated[0].transcriptId, "dispatcher-42");
    assert.equal(translated[0].originalText, transcript.originalText);
    assert.equal(translationCancellations, 0);
    assert.ok(emitted.some((event) => (
      event.event === "translation:update"
      && event.payload.transcriptId === "dispatcher-42"
    )));
    disconnect();
  } finally {
    Object.assign(transcriptionService, {
      on: original.transcriptionOn,
      subscribeTranscripts: original.subscribeTranscripts,
      cleanupSession: original.cleanupSession
    });
    Object.assign(translationService, {
      translate: original.translate,
      cancelRequest: original.cancelRequest,
      cancelSession: original.translationCancelSession
    });
    ttsService.cancelSession = original.ttsCancelSession;
    Object.assign(instructionTtsService, {
      cancelInstruction: original.cancelInstruction,
      cleanupSession: original.instructionCleanupSession
    });
  }
});

test("socket instruction cancellation is isolated to its instruction and preserves transcript IDs", async () => {
  const original = {
    transcriptionOn: transcriptionService.on,
    subscribeTranscripts: transcriptionService.subscribeTranscripts,
    cleanupSession: transcriptionService.cleanupSession,
    translate: translationService.translate,
    cancelRequest: translationService.cancelRequest,
    translationCancelSession: translationService.cancelSession,
    ttsCancelSession: ttsService.cancelSession,
    cancelInstruction: instructionTtsService.cancelInstruction,
    instructionCleanupSession: instructionTtsService.cleanupSession
  };
  const emitted = [];
  let cancelCalls = 0;
  transcriptionService.on = () => () => {};
  transcriptionService.subscribeTranscripts = () => () => {};
  transcriptionService.cleanupSession = async () => [];
  translationService.translate = async () => ({ status: "translated", translatedText: "translated" });
  translationService.cancelRequest = () => 0;
  translationService.cancelSession = () => 0;
  ttsService.cancelSession = () => 0;
  instructionTtsService.cancelInstruction = (sessionId, instructionId) => {
    cancelCalls += 1;
    return { status: "cancelled", sessionId, instructionId };
  };
  instructionTtsService.cleanupSession = () => 0;

  try {
    const io = {
      to(room) {
        return {
          emit(event, payload) {
            emitted.push({ room, event, payload });
          }
        };
      }
    };
    const socket = createSocket("isolated-dispatcher", {
      participantId: "isolated-dispatcher-id",
      sessionId: "isolated-instruction-session",
      speaker: "dispatcher"
    });
    const disconnect = registerTranscriptSocket(io, socket);
    let acknowledgement;
    socket.trigger("instruction:cancelled", {
      sessionId: "isolated-instruction-session",
      instructionId: "old-instruction"
    }, (result) => { acknowledgement = result; });

    assert.equal(acknowledgement.ok, true);
    assert.equal(cancelCalls, 1);
    assert.ok(emitted.some((event) => (
      event.event === "instruction:cancelled"
      && event.payload.instructionId === "old-instruction"
    )));
    disconnect();
  } finally {
    Object.assign(transcriptionService, {
      on: original.transcriptionOn,
      subscribeTranscripts: original.subscribeTranscripts,
      cleanupSession: original.cleanupSession
    });
    Object.assign(translationService, {
      translate: original.translate,
      cancelRequest: original.cancelRequest,
      cancelSession: original.translationCancelSession
    });
    ttsService.cancelSession = original.ttsCancelSession;
    Object.assign(instructionTtsService, {
      cancelInstruction: original.cancelInstruction,
      cleanupSession: original.instructionCleanupSession
    });
  }
});

test("socket replacement explicitly supersedes only the named active instruction", () => {
  const sessionId = "instruction-replacement-socket-test";
  const io = createIo();
  try {
    publishInstruction(io, {
      sessionId,
      instructionId: "instruction-z",
      transcriptIds: ["transcript-1"],
      text: "Move to the entrance."
    });
    assert.throws(
      () => publishInstruction(io, {
        sessionId,
        instructionId: "instruction-a",
        transcriptIds: ["transcript-2"],
        text: "Use the north entrance."
      }),
      { code: "INSTRUCTION_REPLACEMENT_REQUIRED" }
    );

    const replacement = publishInstruction(io, {
      sessionId,
      instructionId: "instruction-a",
      replacesInstructionId: "instruction-z",
      transcriptIds: ["transcript-2"],
      text: "Use the north entrance."
    });
    assert.equal(replacement.replacedInstructionId, "instruction-z");
    assert.equal(instructionTtsService.isActive(sessionId, "instruction-z"), false);
    assert.equal(instructionTtsService.isActive(sessionId, "instruction-a"), true);

    const cancellationEvents = io.emitted.filter(
      (event) => event.event === "instruction:cancelled"
    );
    assert.equal(cancellationEvents.length, 1);
    assert.equal(cancellationEvents[0].payload.instructionId, "instruction-z");
    assert.equal(cancellationEvents[0].payload.reason, "superseded");
    const delayedCancellation = cancelInstruction(io, {
      sessionId,
      instructionId: "instruction-z"
    });
    assert.equal(delayedCancellation.status, "superseded");
    assert.equal(instructionTtsService.isActive(sessionId, "instruction-a"), true);
    assert.equal(
      io.emitted.filter((event) => event.event === "instruction:cancelled").length,
      1
    );
  } finally {
    instructionTtsService.cleanupSession(sessionId);
  }
});
