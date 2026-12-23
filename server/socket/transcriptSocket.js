"use strict";

const { transcriptionService } = require("../services/transcriptionService");
const { transcriptionLanguageCodes } = require("../services/languageService");
const { translationService } = require("../services/translationService");
const { ttsService } = require("../services/ttsService");
const { instructionTtsService } = require("../services/instructionTtsService");

const SPEAKERS = new Set(["dispatcher", "citizen"]);
const PCM_CHUNK_BYTES = 3200;
const MAX_PENDING_TTS = 64;
const PENDING_TTS_TTL_MS = 5 * 60 * 1000;
const MAX_ROUTE_RECORDS_PER_SESSION = 200;
const DEFAULT_RECONNECTION_GRACE_PERIOD_MS = 30_000;
const MAX_ENDED_SESSION_TOMBSTONES = 1000;

const sessionParticipants = new Map();
const sessionGraceTimers = new Map();
const sessionIoById = new Map();
const endedSessions = new Map();
const sessionTerminations = new Map();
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
  const graceTimer = sessionGraceTimers.get(context.sessionId);
  if (graceTimer) {
    clearTimeout(graceTimer);
    sessionGraceTimers.delete(context.sessionId);
  }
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
  sessionIoById.set(context.sessionId, io);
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

function hasConnectedParticipants(members) {
  if (!members) {
    return false;
  }
  for (const role of members.values()) {
    if (role.socketIds.size > 0) {
      return true;
    }
  }
  return false;
}

function isSessionEnded(sessionId) {
  return endedSessions.has(sessionId);
}

function rememberEndedSession(sessionId) {
  endedSessions.delete(sessionId);
  endedSessions.set(sessionId, Date.now());
  while (endedSessions.size > MAX_ENDED_SESSION_TOMBSTONES) {
    endedSessions.delete(endedSessions.keys().next().value);
  }
}

function getReconnectionGracePeriod(options = {}) {
  const configured = options.reconnectionGracePeriodMs === undefined
    ? Number(process.env.LIVEAID_RECONNECTION_GRACE_PERIOD_MS
      || DEFAULT_RECONNECTION_GRACE_PERIOD_MS)
    : options.reconnectionGracePeriodMs;
  if (!Number.isSafeInteger(configured) || configured < 0) {
    throw new TypeError("reconnectionGracePeriodMs must be a non-negative integer.");
  }
  return configured;
}

function endTranscriptionSession(sessionId) {
  if (typeof sessionId !== "string" || sessionId.trim() === "") {
    return Promise.reject(new TypeError("sessionId must be a non-empty string."));
  }
  const existingTermination = sessionTerminations.get(sessionId);
  if (existingTermination) {
    return existingTermination;
  }
  if (isSessionEnded(sessionId)) {
    return Promise.resolve({ sessionId, alreadyEnded: true });
  }

  rememberEndedSession(sessionId);
  const graceTimer = sessionGraceTimers.get(sessionId);
  if (graceTimer) {
    clearTimeout(graceTimer);
    sessionGraceTimers.delete(sessionId);
  }
  const io = sessionIoById.get(sessionId);
  if (io && typeof io.in === "function") {
    try {
      io.in(sessionRoom(sessionId)).disconnectSockets(true);
    } catch (error) {
      console.error("Could not disconnect all session participants:", error.message);
    }
  }
  sessionParticipants.delete(sessionId);
  clearSessionState(sessionId);

  const termination = Promise.resolve()
    .then(() => transcriptionService.cleanupSession(sessionId))
    .then((streams) => ({ sessionId, alreadyEnded: false, streams }))
    .finally(() => {
      sessionIoById.delete(sessionId);
      sessionTerminations.delete(sessionId);
    });
  sessionTerminations.set(sessionId, termination);
  return termination;
}

function scheduleSessionTermination(sessionId, gracePeriodMs) {
  const existing = sessionGraceTimers.get(sessionId);
  if (existing) {
    clearTimeout(existing);
  }
  const timer = setTimeout(() => {
    if (sessionGraceTimers.get(sessionId) !== timer) {
      return;
    }
    sessionGraceTimers.delete(sessionId);
    if (!hasConnectedParticipants(getSessionMembers(sessionId))) {
      void endTranscriptionSession(sessionId).catch((error) => {
        console.error("Transcription session cleanup failed:", error.message);
      });
    }
  }, gracePeriodMs);
  if (typeof timer.unref === "function") {
    timer.unref();
  }
  sessionGraceTimers.set(sessionId, timer);
}

function publishInstruction(io, instruction) {
  if (instruction && isSessionEnded(instruction.sessionId)) {
    throw new Error("The transcription session has ended.");
  }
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
  if (isSessionEnded(payload.sessionId)) {
    return { sessionId: payload.sessionId, instructionId: payload.instructionId, alreadyCancelled: true };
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
  if (
    !transcript
    || isSessionEnded(transcript.sessionId)
    || transcript.isFinal !== true
    || !transcript.transcriptId
  ) {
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

function registerTranscriptSocket(io, socket, options = {}) {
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
  if (isSessionEnded(context.sessionId)) {
    socket.emit("transcript:error", {
      code: "SESSION_ENDED",
      message: "This transcription session has ended."
    });
    return () => {};
  }

  try {
    getReconnectionGracePeriod(options);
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
  let streamEnded = false;
  let disconnected = false;
  function notifyDispatcher(state, details = {}) {
    if (context.speaker !== "citizen") return;
    const dispatcher = getSessionMembers(context.sessionId)?.get("dispatcher");
    for (const id of dispatcher?.socketIds || []) {
      io.to(id).emit("citizen:transcription", {
        sessionId: context.sessionId, state, ...details
      });
    }
  }
  const unsubscribeTranscript = transcriptionService.subscribeTranscripts(
    (transcript) => socket.emit("transcript:update", transcript),
    { sessionId: context.sessionId }
  );
  const unsubscribers = [
    transcriptionService.on("stream:connection", (event) => {
      if (event.sessionId === context.sessionId && event.speaker === context.speaker) {
        socket.emit("transcription:connection", event);
        if (stream && event.streamId === stream.streamId && !stream.closing) {
          notifyDispatcher(event.state, { attempt: event.attempt, limit: event.limit });
        }
      }
    }),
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
      if (event.sessionId === context.sessionId && event.speaker === context.speaker &&
          stream && event.streamId === stream.streamId && !stream.closing) {
        notifyDispatcher("interrupted");
      }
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
        if (!stream.closing) {
          notifyDispatcher("unavailable");
          socket.emit("audio:stopped", { streamId: stream.streamId });
        }
        streamEnded = true;
        stream = null;
      }
    })
  ];

  function failActiveStream(error, message) {
    emitError(socket, "transcript:error", error, "INVALID_AUDIO", message);
    if (stream && !stream.closing) {
      notifyDispatcher("unavailable");
      stream.closing = true;
      socket.emit("audio:stopped", { streamId: stream.streamId });
      void transcriptionService.endStream(
        context.sessionId,
        context.speaker,
        stream.streamId
      ).catch((closeError) => {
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

  socket.on("transcription:settings", (callback) => {
    const language = (process.env.DEEPGRAM_TRANSCRIPTION_LANGUAGE || "multi").trim();
    acknowledge(callback, {
      language,
      hintsEnabled: language === "multi" && process.env.DEEPGRAM_LANGUAGE_HINTS_ENABLED === "true",
      codes: transcriptionLanguageCodes
    });
  });

  socket.on("language:profile", (payload, callback) => {
    if (isSessionEnded(context.sessionId)) {
      acknowledge(callback, { ok: false, code: "SESSION_ENDED" });
      return;
    }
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
    if (isSessionEnded(context.sessionId)) {
      acknowledge(callback, { ok: false, code: "SESSION_ENDED" });
      return;
    }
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

  socket.on("transcript:resume", (payload, callback) => {
    if (
      isSessionEnded(context.sessionId)
      || !payload
      || payload.sessionId !== context.sessionId
      || payload.speaker !== context.speaker
    ) {
      acknowledge(callback, {
        ok: false,
        code: isSessionEnded(context.sessionId) ? "SESSION_ENDED" : "SESSION_MEMBERSHIP",
        message: "The transcript history request does not match this authenticated session."
      });
      return;
    }
    const history = transcriptionService.getTranscriptHistory(context.sessionId);
    for (const transcript of history) {
      socket.emit("transcript:update", transcript);
    }
    acknowledge(callback, { ok: true, count: history.length });
  });

  let streamStarting = false;
  socket.on("audio:start", async (payload, callback) => {
    if (process.env.DEEPGRAM_TRACE === "true") console.info("[STT] audio:start", context.speaker, Date.now());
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
    if (stream || streamStarting || isSessionEnded(context.sessionId)) {
      acknowledge(callback, {
        ok: false,
        code: isSessionEnded(context.sessionId) ? "SESSION_ENDED" : "STREAM_ALREADY_ACTIVE",
        message: isSessionEnded(context.sessionId)
          ? "This transcription session has ended."
          : "This socket already has an active stream."
      });
      return;
    }
    streamStarting = true;
    try {
      const started = await transcriptionService.startStream(context.sessionId, context.speaker);
      if (disconnected || isSessionEnded(context.sessionId)) {
        await transcriptionService.endStream(context.sessionId, context.speaker, started.streamId);
        acknowledge(callback, {
          ok: false,
          code: "SESSION_ENDED",
          message: "The session ended before the stream could start."
        });
        return;
      }
      stream = {
        ...started,
        nextSequence: 0,
        closing: false
      };
      streamEnded = false;
      acknowledge(callback, {
        ok: true,
        sessionId: context.sessionId,
        speaker: context.speaker,
        streamId: stream.streamId,
        languageState: transcriptionService.getSessionState(context.sessionId)
      });
    } catch (error) {
      stream = null;
      notifyDispatcher("unavailable");
      acknowledge(callback, { ok: false, code: "TRANSCRIPTION_START_FAILED", message: error.message });
    } finally {
      streamStarting = false;
    }
  });

  socket.on("audio:chunk", (payload) => {
    // Frames already in transit must not overwrite the original stream error.
    if (streamEnded || stream?.closing) return;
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
      || (payload.streamId !== undefined
        && (typeof payload.streamId !== "string" || payload.streamId.trim() === ""))
    ) {
      acknowledge(callback, { ok: false, message: "The session and speaker did not match." });
      return;
    }
    if (!stream || (payload.streamId && payload.streamId !== stream.streamId)) {
      acknowledge(callback, {
        ok: true,
        alreadyStopped: true,
        sessionId: context.sessionId,
        ...(payload.streamId ? { streamId: payload.streamId } : {}),
        ...(stream && payload.streamId ? { staleStream: true } : {})
      });
      return;
    }

    const endingStream = stream;
    endingStream.closing = true;
    try {
      const result = await transcriptionService.endStream(
        context.sessionId,
        context.speaker,
        endingStream.streamId
      );
      if (stream === endingStream) {
        streamEnded = true;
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
      if (isSessionEnded(context.sessionId)) {
        acknowledge(callback, { ok: false, code: "SESSION_ENDED" });
        return;
      }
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

  socket.on("disconnect", (reason) => {
    if (process.env.DEEPGRAM_TRACE === "true") console.info("[STT] socket disconnected", context.speaker, reason, Date.now());
    disconnected = true;
    unsubscribeTranscript();
    for (const unsubscribe of unsubscribers) {
      unsubscribe();
    }
    const members = getSessionMembers(context.sessionId);
    const role = members && members.get(context.speaker);
    if (role && role.participantId === context.participantId) {
      role.socketIds.delete(socket.id);
    }
    const activeStream = stream;
    stream = null;
    if (activeStream) {
      if (!activeStream.closing) notifyDispatcher("interrupted");
      activeStream.closing = true;
      void transcriptionService.endStream(
        context.sessionId,
        context.speaker,
        activeStream.streamId
      ).catch((error) => {
        console.error("Transcription stream cleanup failed:", error.message);
      });
    }
    if (
      !isSessionEnded(context.sessionId)
      && !hasConnectedParticipants(getSessionMembers(context.sessionId))
    ) {
      scheduleSessionTermination(
        context.sessionId,
        getReconnectionGracePeriod(options)
      );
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
  cancelInstruction,
  endTranscriptionSession
};
