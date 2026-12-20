"use strict";

const { transcriptionService } = require("../services/transcriptionService");
const { translationService } = require("../services/translationService");
const { ttsService } = require("../services/ttsService");
const { instructionTtsService } = require("../services/instructionTtsService");

const SPEAKERS = new Set(["dispatcher", "citizen"]);
const PCM_CHUNK_BYTES = 3200;
const MAX_PENDING_TTS = 64;
const PENDING_TTS_TTL_MS = 5 * 60 * 1000;
const MAX_ROUTE_RECORDS_PER_SESSION = 200;

const sessionParticipants = new Map();
const registeredSockets = new WeakSet();
const ioPipelines = new WeakSet();
const routeHistoryBySession = new Map();
const latestDispatcherTranscriptBySession = new Map();
const pendingTts = new Map();
const ttsSequenceBySession = new Map();

function sessionRoom(sessionId) {
  return `liveaid:session:${encodeURIComponent(sessionId)}`;
}

function getTrustedContext(socket) {
  const context = socket.data && socket.data.liveAidParticipant;
  if (
    !context
    || typeof context.participantId !== "string"
    || context.participantId.trim() === ""
    || typeof context.sessionId !== "string"
    || context.sessionId.trim() === ""
    || !SPEAKERS.has(context.speaker)
  ) {
    return null;
  }
  return {
    participantId: context.participantId,
    sessionId: context.sessionId,
    speaker: context.speaker
  };
}

function acknowledge(callback, result) {
  if (typeof callback === "function") {
    callback(result);
  }
}

function emitError(socket, eventName, error, fallbackCode, fallbackMessage) {
  const detail = error && typeof error.message === "string" ? error.message : "";
  const unauthorized = /DEEPGRAM_API_KEY|\b401\b|\b403\b|unauthorized|forbidden|invalid.*key/i
    .test(detail);
  socket.emit(eventName, {
    code: unauthorized ? "DEEPGRAM_AUTH" : (error && error.code) || fallbackCode,
    message: unauthorized
      ? "Transcription authentication failed. Check the server configuration."
      : detail || fallbackMessage
  });
}

function audioBufferFrom(value) {
  if (Buffer.isBuffer(value)) {
    return Buffer.from(value);
  }
  if (value instanceof ArrayBuffer) {
    return Buffer.from(value);
  }
  if (ArrayBuffer.isView(value)) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  throw new TypeError("Audio must arrive as binary data.");
}

function getSessionMembers(sessionId, create = false) {
  let members = sessionParticipants.get(sessionId);
  if (!members && create) {
    members = new Map();
    sessionParticipants.set(sessionId, members);
  }
  return members;
}

function registerParticipant(io, socket, context) {
  const members = getSessionMembers(context.sessionId, true);
  let role = members.get(context.speaker);
  if (role && role.participantId !== context.participantId) {
    throw new Error("A different authenticated participant already occupies this session role.");
  }
  if (!role) {
    role = { participantId: context.participantId, socketIds: new Set() };
    members.set(context.speaker, role);
  }
  role.socketIds.add(socket.id);
  socket.join(sessionRoom(context.sessionId));
}

function getRoleSocketIds(sessionId, speaker, expectedParticipantId) {
  const role = getSessionMembers(sessionId)?.get(speaker);
  if (!role || role.participantId !== expectedParticipantId) {
    return [];
  }
  return [...role.socketIds];
}

function setRouteRecord(sessionId, transcriptId, requestKey) {
  let records = routeHistoryBySession.get(sessionId);
  if (!records) {
    records = new Map();
    routeHistoryBySession.set(sessionId, records);
  }
  records.delete(transcriptId);
  records.set(transcriptId, requestKey);
  while (records.size > MAX_ROUTE_RECORDS_PER_SESSION) {
    const oldestTranscriptId = records.keys().next().value;
    const oldRequestKey = records.get(oldestTranscriptId);
    records.delete(oldestTranscriptId);
    if (oldRequestKey) {
      translationService.cancelRequest(sessionId, oldRequestKey);
    }
  }
}

function getRouteRecord(sessionId, transcriptId) {
  return routeHistoryBySession.get(sessionId)?.get(transcriptId) || null;
}

function removePendingTts(sessionId, requestKey) {
  const key = `${sessionId}:${requestKey}`;
  const pending = pendingTts.get(key);
  if (pending) {
    clearTimeout(pending.timer);
    pendingTts.delete(key);
  }
  return pending || null;
}

function clearSessionState(sessionId) {
  const records = routeHistoryBySession.get(sessionId);
  if (records) {
    for (const requestKey of records.values()) {
      if (requestKey) {
        translationService.cancelRequest(sessionId, requestKey);
      }
    }
  }
  routeHistoryBySession.delete(sessionId);
  latestDispatcherTranscriptBySession.delete(sessionId);
  ttsSequenceBySession.delete(sessionId);
  for (const [key, pending] of pendingTts) {
    if (pending.sessionId === sessionId) {
      clearTimeout(pending.timer);
      pendingTts.delete(key);
    }
  }
  translationService.cancelSession(sessionId);
  ttsService.cancelSession(sessionId);
  instructionTtsService.cleanupSession(sessionId);
}

function publishInstruction(io, instruction) {
  const registered = instructionTtsService.registerInstruction(instruction);
  if (registered.replacedInstructionId) {
    io.to(sessionRoom(registered.sessionId)).emit("instruction:cancelled", {
      sessionId: registered.sessionId,
      instructionId: registered.replacedInstructionId,
      reason: "superseded"
    });
  }
  io.to(sessionRoom(registered.sessionId)).emit("instruction:update", registered);
  return registered;
}

function cancelInstruction(io, payload) {
  if (
    !payload
    || typeof payload.sessionId !== "string"
    || typeof payload.instructionId !== "string"
  ) {
    throw new TypeError("sessionId and instructionId are required to cancel an instruction.");
  }
  const result = instructionTtsService.cancelInstruction(
    payload.sessionId,
    payload.instructionId
  );
  if (!result.alreadyCancelled) {
    io.to(sessionRoom(payload.sessionId)).emit("instruction:cancelled", {
      sessionId: payload.sessionId,
      instructionId: payload.instructionId,
      reason: "cancelled"
    });
  }
  return result;
}

function rememberPendingTts(request) {
  const key = `${request.sessionId}:${request.translationRequestKey}`;
  removePendingTts(request.sessionId, request.translationRequestKey);
  if (pendingTts.size >= MAX_PENDING_TTS) {
    const oldestKey = pendingTts.keys().next().value;
    const oldest = pendingTts.get(oldestKey);
    if (oldest) {
      clearTimeout(oldest.timer);
      pendingTts.delete(oldestKey);
    }
  }
  const timer = setTimeout(() => pendingTts.delete(key), PENDING_TTS_TTL_MS);
  if (typeof timer.unref === "function") {
    timer.unref();
  }
  pendingTts.set(key, { ...request, timer });
}

function publishTranslationFailure(io, sessionId, request, error) {
  const detail = error && typeof error.message === "string" ? error.message : "";
  io.to(sessionRoom(sessionId)).emit("translation:error", {
    sessionId,
    speaker: request.speaker,
    transcriptId: request.transcriptId,
    translationRequestKey: request.requestKey,
    originalText: request.originalText,
    code: error && error.code ? error.code : "TRANSLATION_FAILED",
    message: detail || "Translation failed; the original transcript is preserved."
  });
}

function processTranslation(io, transcript) {
  if (!transcript || transcript.isFinal !== true || !transcript.transcriptId) {
    return;
  }
  instructionTtsService.recordTranscript(transcript);
  if (transcript.speaker === "dispatcher") {
    latestDispatcherTranscriptBySession.set(transcript.sessionId, transcript.transcriptId);
  }

  const routing = transcript.routing;
  const historyRequestKey = getRouteRecord(transcript.sessionId, transcript.transcriptId);
  if (
    !routing
    || routing.translationRequired !== true
    || !routing.translationTargetLanguage
    || !routing.translationRequestKey
  ) {
    if (historyRequestKey) {
      translationService.cancelRequest(transcript.sessionId, historyRequestKey);
      removePendingTts(transcript.sessionId, historyRequestKey);
    }
    routeHistoryBySession.get(transcript.sessionId)?.delete(transcript.transcriptId);
    return;
  }

  const requestKey = routing.translationRequestKey;
  setRouteRecord(transcript.sessionId, transcript.transcriptId, requestKey);
  const targetSpeaker = transcript.speaker === "citizen" ? "dispatcher" : "citizen";
  const request = {
    sessionId: transcript.sessionId,
    speaker: transcript.speaker,
    targetSpeaker,
    transcriptId: transcript.transcriptId,
    originalText: typeof transcript.originalText === "string"
      ? transcript.originalText
      : transcript.text,
    sourceLanguage: routing.sourceLanguage || transcript.language,
    targetLanguage: routing.translationTargetLanguage,
    translationRequestKey: requestKey,
    isFinal: true,
    speechFinal: transcript.speechFinal === true,
    semanticSentenceComplete: transcript.semanticSentenceComplete === true
  };

  let translationPromise;
  try {
    translationPromise = translationService.translate(request);
  } catch (error) {
    publishTranslationFailure(io, transcript.sessionId, {
      ...request,
      requestKey,
      originalText: request.originalText
    }, error);
    return;
  }

  translationPromise.then((result) => {
    if (
      result.status !== "translated"
      || getRouteRecord(transcript.sessionId, transcript.transcriptId) !== requestKey
    ) {
      return;
    }
    instructionTtsService.recordTranslation(result);

    const targetParticipant = getSessionMembers(transcript.sessionId)?.get(targetSpeaker);
    const targetParticipantId = targetParticipant ? targetParticipant.participantId : null;
    const canConfirmTts = transcript.speaker === "dispatcher"
      && routing.ttsRequired === true
      && routing.ttsStatus === "required"
      && Boolean(targetParticipantId);

    const update = {
      ...result,
      speaker: transcript.speaker,
      targetSpeaker,
      transcriptId: transcript.transcriptId,
      translationRequestKey: requestKey,
      originalText: request.originalText,
      translatedText: result.translatedText,
      speechFinal: transcript.speechFinal === true,
      semanticSentenceComplete: null,
      requiresTtsConfirmation: canConfirmTts,
      status: "translated"
    };
    io.to(sessionRoom(transcript.sessionId)).emit("translation:update", update);

    if (canConfirmTts) {
      rememberPendingTts({
        sessionId: transcript.sessionId,
        transcriptId: transcript.transcriptId,
        translationRequestKey: requestKey,
        targetParticipantId,
        translatedText: result.translatedText,
        targetLanguage: routing.translationTargetLanguage,
        targetCertain: true
      });
    }
  }).catch((error) => {
    if (error && (error.code === "ABORT_ERR" || error.name === "AbortError")) {
      return;
    }
    if (getRouteRecord(transcript.sessionId, transcript.transcriptId) !== requestKey) {
      return;
    }
    publishTranslationFailure(io, transcript.sessionId, {
      ...request,
      requestKey
    }, error);
  });
}

function ensureTranslationPipeline(io) {
  if (ioPipelines.has(io)) {
    return;
  }
  ioPipelines.add(io);
  transcriptionService.on("transcript", (transcript) => processTranslation(io, transcript));
  transcriptionService.on("routing:update", (update) => processTranslation(io, update));
}

function registerTranscriptSocket(io, socket) {
  if (registeredSockets.has(socket)) {
    return () => {};
  }
  registeredSockets.add(socket);

  const context = getTrustedContext(socket);
  if (!context) {
    socket.emit("transcript:error", {
      code: "AUTH_REQUIRED",
      message: "An authenticated session participant is required."
    });
    return () => {};
  }

  try {
    registerParticipant(io, socket, context);
  } catch (error) {
    socket.emit("transcript:error", {
      code: "SESSION_MEMBERSHIP",
      message: error.message
    });
    return () => {};
  }

  ensureTranslationPipeline(io);
  let stream = null;
  let disconnected = false;
  const unsubscribeTranscript = transcriptionService.subscribeTranscripts(
    (transcript) => socket.emit("transcript:update", transcript),
    { sessionId: context.sessionId }
  );
  const unsubscribers = [
    transcriptionService.on("routing:update", (update) => {
      if (update.sessionId === context.sessionId) {
        socket.emit("transcript:update", update);
      }
    }),
    transcriptionService.on("speech:start", (event) => {
      if (event.sessionId === context.sessionId) {
        socket.emit("speech:start", event);
      }
    }),
    transcriptionService.on("speech:end", (event) => {
      if (event.sessionId === context.sessionId) {
        socket.emit("speech:end", event);
      }
    }),
    transcriptionService.on("stream:error", (event) => {
      if (event.sessionId === context.sessionId) {
        emitError(socket, "transcript:error", event.error, "TRANSCRIPTION_FAILED",
          "Transcription stream failed.");
      }
    }),
    transcriptionService.on("stream:closed", (event) => {
      if (
        event.sessionId === context.sessionId
        && event.speaker === context.speaker
        && stream
        && event.streamId === stream.streamId
      ) {
        stream = null;
      }
    })
  ];

  function failActiveStream(error, message) {
    emitError(socket, "transcript:error", error, "INVALID_AUDIO", message);
    if (stream && !stream.closing) {
      stream.closing = true;
      void transcriptionService.endStream(context.sessionId, context.speaker).catch((closeError) => {
        emitError(
          socket,
          "transcript:error",
          closeError,
          "TRANSCRIPTION_CLOSE_FAILED",
          "The transcription stream could not be closed cleanly."
        );
      });
    }
  }

  socket.on("language:profile", (payload, callback) => {
    if (context.speaker !== "dispatcher") {
      acknowledge(callback, { ok: false, message: "Only the dispatcher can set this profile." });
      return;
    }
    if (!payload || payload.sessionId !== context.sessionId) {
      acknowledge(callback, { ok: false, message: "The session did not match." });
      return;
    }
    try {
      const result = transcriptionService.setDispatcherProfile(context.sessionId, payload.profile);
      socket.emit("language:update", result.sessionState);
      acknowledge(callback, { ok: true, sessionState: result.sessionState });
    } catch (error) {
      acknowledge(callback, { ok: false, message: error.message });
    }
  });

  socket.on("language:override", (payload, callback) => {
    if (
      context.speaker !== "dispatcher"
      || !payload
      || payload.sessionId !== context.sessionId
      || !SPEAKERS.has(payload.speaker)
    ) {
      acknowledge(callback, { ok: false, message: "The language override request is not authorized." });
      return;
    }
    try {
      const result = transcriptionService.overrideLanguage(
        context.sessionId,
        payload.speaker,
        payload.language
      );
      socket.emit("language:update", result.sessionState);
      acknowledge(callback, {
        ok: true,
        languageState: result.languageState,
        sessionState: result.sessionState
      });
    } catch (error) {
      acknowledge(callback, { ok: false, message: error.message });
    }
  });

  socket.on("audio:start", (payload, callback) => {
    if (
      !payload
      || payload.sessionId !== context.sessionId
      || payload.speaker !== context.speaker
    ) {
      acknowledge(callback, {
        ok: false,
        code: "SESSION_MEMBERSHIP",
        message: "The requested session and speaker do not match authenticated membership."
      });
      return;
    }
    if (stream) {
      acknowledge(callback, { ok: false, message: "This socket already has an active stream." });
      return;
    }
    try {
      stream = {
        ...transcriptionService.startStream(context.sessionId, context.speaker),
        nextSequence: 0,
        closing: false
      };
      acknowledge(callback, {
        ok: true,
        sessionId: context.sessionId,
        speaker: context.speaker,
        streamId: stream.streamId,
        languageState: transcriptionService.getSessionState(context.sessionId)
      });
    } catch (error) {
      stream = null;
      acknowledge(callback, { ok: false, code: "TRANSCRIPTION_START_FAILED", message: error.message });
    }
  });

  socket.on("audio:chunk", (payload) => {
    if (
      !payload
      || payload.sessionId !== context.sessionId
      || payload.speaker !== context.speaker
    ) {
      failActiveStream(new Error("Audio session or speaker did not match."), "Audio identity mismatch.");
      return;
    }
    if (!stream || stream.closing) {
      failActiveStream(new Error("No active audio stream exists."), "Start a recording before sending audio.");
      return;
    }
    if (!Number.isSafeInteger(payload.sequence) || payload.sequence !== stream.nextSequence) {
      failActiveStream(new Error("Audio chunks arrived out of sequence."), "Audio sequence is invalid.");
      return;
    }

    let audio;
    try {
      audio = audioBufferFrom(payload.audio);
    } catch (error) {
      failActiveStream(error, "Audio must be sent as binary PCM.");
      return;
    }
    if (audio.length !== PCM_CHUNK_BYTES) {
      failActiveStream(
        new Error(`PCM chunk has ${audio.length} bytes.`),
        `Each audio chunk must be exactly ${PCM_CHUNK_BYTES} bytes.`
      );
      return;
    }

    try {
      transcriptionService.sendAudio(context.sessionId, context.speaker, audio);
      stream.nextSequence += 1;
    } catch (error) {
      failActiveStream(error, "The transcription stream rejected this audio chunk.");
    }
  });

  socket.on("audio:end", async (payload, callback) => {
    if (
      !payload
      || payload.sessionId !== context.sessionId
      || payload.speaker !== context.speaker
    ) {
      acknowledge(callback, { ok: false, message: "The session and speaker did not match." });
      return;
    }
    if (!stream) {
      acknowledge(callback, { ok: true, alreadyStopped: true, sessionId: context.sessionId });
      return;
    }

    const endingStream = stream;
    endingStream.closing = true;
    try {
      const result = await transcriptionService.endStream(context.sessionId, context.speaker);
      if (stream === endingStream) {
        stream = null;
      }
      acknowledge(callback, { ok: true, ...result });
    } catch (error) {
      emitError(socket, "transcript:error", error, "TRANSCRIPTION_CLOSE_FAILED",
        "The transcription stream could not be closed cleanly.");
      acknowledge(callback, { ok: false, message: "The transcription stream could not be closed." });
    }
  });

  socket.on("tts:confirm", async (payload, callback) => {
    if (
      context.speaker !== "dispatcher"
      || !payload
      || payload.sessionId !== context.sessionId
      || typeof payload.translationRequestKey !== "string"
    ) {
      acknowledge(callback, { ok: false, message: "Only the dispatcher can confirm this session's speech." });
      return;
    }
    const pendingKey = `${context.sessionId}:${payload.translationRequestKey}`;
    const request = pendingTts.get(pendingKey);
    if (!request) {
      acknowledge(callback, { ok: false, code: "TTS_NOT_PENDING", message: "No confirmed translation is waiting for speech." });
      return;
    }
    if (latestDispatcherTranscriptBySession.get(context.sessionId) !== request.transcriptId) {
      removePendingTts(context.sessionId, request.translationRequestKey);
      acknowledge(callback, { ok: false, code: "TTS_OBSOLETE", message: "A newer dispatcher utterance superseded this instruction." });
      return;
    }
    if (payload.confirmed !== true) {
      removePendingTts(context.sessionId, request.translationRequestKey);
      acknowledge(callback, { ok: true, declined: true });
      return;
    }
    if (payload.semanticSentenceComplete !== true) {
      acknowledge(callback, {
        ok: false,
        code: "TTS_INCOMPLETE_INSTRUCTION",
        message: "Confirm that the translated text is a complete instruction before playing it."
      });
      return;
    }

    const targetSocketIds = getRoleSocketIds(
      context.sessionId,
      "citizen",
      request.targetParticipantId
    );
    if (targetSocketIds.length === 0) {
      acknowledge(callback, {
        ok: false,
        code: "TTS_TARGET_OFFLINE",
        message: "The intended citizen is not connected."
      });
      return;
    }

    removePendingTts(context.sessionId, request.translationRequestKey);
    const sequence = (ttsSequenceBySession.get(context.sessionId) || 0) + 1;
    ttsSequenceBySession.set(context.sessionId, sequence);
    try {
      const audioResult = await ttsService.synthesize({
        sessionId: context.sessionId,
        requestKey: request.translationRequestKey,
        sequence,
        translatedText: request.translatedText,
        targetLanguage: request.targetLanguage,
        isFinal: true,
        confirmed: true,
        semanticSentenceComplete: true,
        targetCertain: request.targetCertain
      });
      if (audioResult.status === "duplicate") {
        acknowledge(callback, { ok: true, duplicate: true });
        return;
      }
      for (const socketId of targetSocketIds) {
        io.to(socketId).emit("tts:audio", {
          sessionId: context.sessionId,
          requestKey: request.translationRequestKey,
          transcriptId: request.transcriptId,
          sequence,
          targetLanguage: request.targetLanguage,
          contentType: audioResult.contentType,
          audio: audioResult.audio
        });
      }
      acknowledge(callback, { ok: true, sequence });
    } catch (error) {
      emitError(socket, "tts:error", error, "TTS_FAILED",
        "Speech could not be generated; the translated text remains available.");
      acknowledge(callback, { ok: false, code: error.code || "TTS_FAILED", message: error.message });
    }
  });

  socket.on("tts:cancel", (payload, callback) => {
    if (!payload || payload.sessionId !== context.sessionId) {
      acknowledge(callback, { ok: false, message: "The session did not match." });
      return;
    }
    const cancelled = ttsService.cancelSession(context.sessionId);
    io.to(sessionRoom(context.sessionId)).emit("tts:cancel", {
      sessionId: context.sessionId,
      requestKey: typeof payload.requestKey === "string" ? payload.requestKey : null,
      cancelled
    });
    acknowledge(callback, { ok: true, cancelled });
  });

  socket.on("instruction:cancelled", (payload, callback) => {
    if (
      context.speaker !== "dispatcher"
      || !payload
      || payload.sessionId !== context.sessionId
      || typeof payload.instructionId !== "string"
    ) {
      acknowledge(callback, {
        ok: false,
        code: "INSTRUCTION_CANCEL_UNAUTHORIZED",
        message: "Only the dispatcher can cancel an instruction in this session."
      });
      return;
    }
    try {
      const result = cancelInstruction(io, payload);
      acknowledge(callback, { ok: true, ...result });
    } catch (error) {
      acknowledge(callback, {
        ok: false,
        code: error.code || "INSTRUCTION_CANCEL_FAILED",
        message: error.message
      });
    }
  });

  socket.on("instruction:approve", async (payload, callback) => {
    if (
      context.speaker !== "dispatcher"
      || !payload
      || payload.sessionId !== context.sessionId
      || typeof payload.instructionId !== "string"
    ) {
      acknowledge(callback, {
        ok: false,
        code: "INSTRUCTION_APPROVAL_UNAUTHORIZED",
        message: "Only the dispatcher can approve an instruction in this session."
      });
      return;
    }

    const instruction = instructionTtsService.getInstruction(
      context.sessionId,
      payload.instructionId
    );
    if (!instruction || !instructionTtsService.isActive(context.sessionId, payload.instructionId)) {
      acknowledge(callback, {
        ok: false,
        code: "INSTRUCTION_NOT_ACTIVE",
        message: "This instruction is no longer active."
      });
      return;
    }

    const sessionState = transcriptionService.getSessionState(context.sessionId);
    const citizenLanguageState = sessionState.speakers.citizen;
    if (
      !citizenLanguageState.communicationLanguage
      || !["stabilized", "manual_override"].includes(
        citizenLanguageState.communicationLanguageBasis
      )
    ) {
      acknowledge(callback, {
        ok: false,
        code: "INSTRUCTION_TARGET_UNCERTAIN",
        message: "The citizen language must be stabilized or manually confirmed first."
      });
      return;
    }

    const citizen = getSessionMembers(context.sessionId)?.get("citizen");
    const targetParticipantId = citizen && citizen.participantId;
    if (
      !targetParticipantId
      || getRoleSocketIds(context.sessionId, "citizen", targetParticipantId).length === 0
    ) {
      acknowledge(callback, {
        ok: false,
        code: "INSTRUCTION_TARGET_OFFLINE",
        message: "The intended citizen is not connected."
      });
      return;
    }

    try {
      const generated = await instructionTtsService.generateSpeech(
        context.sessionId,
        payload.instructionId,
        citizenLanguageState.communicationLanguage
      );
      if (generated.status === "translation_pending") {
        acknowledge(callback, {
          ok: false,
          code: "INSTRUCTION_TRANSLATION_PENDING",
          message: "A verified translation for this instruction is not available yet."
        });
        return;
      }
      if (generated.status !== "ready") {
        acknowledge(callback, {
          ok: false,
          code: "INSTRUCTION_NOT_ACTIVE",
          message: "This instruction was cancelled before its audio was ready."
        });
        return;
      }

      if (!instructionTtsService.isActive(context.sessionId, payload.instructionId)) {
        acknowledge(callback, {
          ok: false,
          code: "INSTRUCTION_NOT_ACTIVE",
          message: "This instruction was cancelled before playback."
        });
        return;
      }
      const currentSocketIds = getRoleSocketIds(
        context.sessionId,
        "citizen",
        targetParticipantId
      );
      if (currentSocketIds.length === 0) {
        acknowledge(callback, {
          ok: false,
          code: "INSTRUCTION_TARGET_OFFLINE",
          message: "The intended citizen disconnected before playback."
        });
        return;
      }

      const audio = instructionTtsService.takeAudioForPlayback(
        context.sessionId,
        payload.instructionId
      );
      if (!audio || !instructionTtsService.isActive(context.sessionId, payload.instructionId)) {
        acknowledge(callback, {
          ok: false,
          code: "INSTRUCTION_NOT_ACTIVE",
          message: "This instruction is no longer available for playback."
        });
        return;
      }

      for (const socketId of currentSocketIds) {
        io.to(socketId).emit("instruction:audio", {
          ...audio,
          targetLanguage: citizenLanguageState.communicationLanguage
        });
      }
      acknowledge(callback, { ok: true, status: "playing", instructionId: payload.instructionId });
    } catch (error) {
      emitError(socket, "tts:error", error, "INSTRUCTION_TTS_FAILED",
        "Instructional speech could not be generated.");
      acknowledge(callback, {
        ok: false,
        code: error.code || "INSTRUCTION_TTS_FAILED",
        message: error.message
      });
    }
  });

  socket.on("disconnect", () => {
    disconnected = true;
    unsubscribeTranscript();
    for (const unsubscribe of unsubscribers) {
      unsubscribe();
    }
    const members = getSessionMembers(context.sessionId);
    const role = members && members.get(context.speaker);
    if (role && role.participantId === context.participantId) {
      role.socketIds.delete(socket.id);
      if (role.socketIds.size === 0) {
        members.delete(context.speaker);
      }
    }
    const activeStream = stream;
    stream = null;
    if (members && members.size === 0) {
      sessionParticipants.delete(context.sessionId);
      clearSessionState(context.sessionId);
      void transcriptionService.cleanupSession(context.sessionId).catch((error) => {
        console.error("Transcription session cleanup failed:", error.message);
      });
    } else if (activeStream) {
      activeStream.closing = true;
      void transcriptionService.endStream(context.sessionId, context.speaker).catch((error) => {
        console.error("Transcription stream cleanup failed:", error.message);
      });
    }
  });

  return () => {
    if (disconnected) {
      return;
    }
    socket.disconnect(true);
  };
}

module.exports = {
  registerTranscriptSocket,
  publishInstruction,
  cancelInstruction
};
