"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const {
  registerTranscriptSocket,
  publishInstruction,
  cancelInstruction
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
    socket.trigger("audio:start", {
      sessionId: "socket-test",
      speaker: "dispatcher"
    }, (result) => { startAcknowledgement = result; });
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
