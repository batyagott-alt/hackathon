const WebSocket = require("ws");

const DEEPGRAM_LISTEN_URL = "wss://api.deepgram.com/v1/listen";
const SPEAKERS = new Set(["dispatcher", "citizen"]);
const MAX_BUFFERED_AUDIO_BYTES = 96000;
const SHUTDOWN_TIMEOUT_MS = 5000;
const CLOSE_STREAM_MESSAGE = JSON.stringify({ type: "CloseStream" });
const LANGUAGE_HINTS_ENABLED_ENV = "DEEPGRAM_LANGUAGE_HINTS_ENABLED";

const connections = new Map();

function getConnectionKey(sessionId, speaker) {
  return JSON.stringify([sessionId, speaker]);
}

function validateIdentity(sessionId, speaker) {
  if (typeof sessionId !== "string" || sessionId.trim() === "") {
    throw new TypeError("sessionId must be a non-empty string.");
  }

  if (!SPEAKERS.has(speaker)) {
    throw new TypeError('speaker must be "dispatcher" or "citizen".');
  }
}

function invokeCallback(callback, ...args) {
  if (typeof callback === "function") {
    callback(...args);
  }
}

function notifyError(connection, error) {
  trace(connection, "error", { code: error.code || error.name });
  invokeCallback(connection.callbacks.onError, error);
}

function trace(connection, event, details = {}) {
  if (!connection.stats) return;
  console.info("[STT]", JSON.stringify({
    speaker: connection.speaker, elapsedMs: Date.now() - connection.stats.start,
    event, ...details
  }));
}

function sendToDeepgram(connection, audioChunk) {
  connection.lastAudioAt = Date.now();
  try {
    connection.socket.send(audioChunk, { binary: true }, (error) => {
      if (error) {
        notifyError(connection, error);
      }
    });
  } catch (error) {
    notifyError(connection, error);
  }
}

function flushBufferedAudio(connection) {
  const bufferedChunks = connection.audioBuffer;
  connection.audioBuffer = [];
  connection.bufferedAudioBytes = 0;

  for (const audioChunk of bufferedChunks) {
    sendToDeepgram(connection, audioChunk);
  }
}

function clearShutdownTimer(connection) {
  if (connection.shutdownTimer) {
    clearTimeout(connection.shutdownTimer);
    connection.shutdownTimer = null;
  }
}

function armShutdownTimeout(connection) {
  clearShutdownTimer(connection);

  connection.shutdownTimer = setTimeout(() => {
    connection.shutdownTimer = null;

    if (
      !connection.closed &&
      connection.socket.readyState !== WebSocket.CLOSED
    ) {
      connection.socket.terminate();
    }
  }, SHUTDOWN_TIMEOUT_MS);
}

function cleanupConnection(connection) {
  clearShutdownTimer(connection);

  connection.closed = true;
  connection.audioBuffer = [];
  connection.bufferedAudioBytes = 0;

  if (connections.get(connection.connectionKey) === connection) {
    connections.delete(connection.connectionKey);
  }

  for (const [event, listener] of Object.entries(connection.listeners)) {
    connection.socket.removeListener(event, listener);
  }
}

function sendCloseStream(connection) {
  if (
    connection.closeStreamSent ||
    connection.socket.readyState !== WebSocket.OPEN
  ) {
    return;
  }

  connection.closeStreamSent = true;
  armShutdownTimeout(connection);

  try {
    connection.socket.send(
      CLOSE_STREAM_MESSAGE,
      { binary: false },
      (error) => {
        if (error) {
          notifyError(connection, error);
        }
      }
    );
  } catch (error) {
    notifyError(connection, error);
  }
}

function requestConnectionShutdown(connection) {
  if (connection.closing) {
    return false;
  }

  connection.closing = true;
  armShutdownTimeout(connection);

  if (connection.socket.readyState === WebSocket.CONNECTING) {
    connection.closeWhenOpen = true;
  } else if (connection.socket.readyState === WebSocket.OPEN) {
    sendCloseStream(connection);
  }

  return true;
}

function getTranscriptLanguage(alternative) {
  if (
    Array.isArray(alternative.languages) &&
    alternative.languages.length > 0
  ) {
    return alternative.languages[0];
  }

  if (!Array.isArray(alternative.words)) {
    return null;
  }

  const languageCounts = new Map();

  for (const word of alternative.words) {
    if (
      typeof word.language !== "string" ||
      word.language.trim() === ""
    ) {
      continue;
    }

    const language = word.language.trim();
    const key = language.split("-")[0].toLowerCase();
    const entry = languageCounts.get(key);

    languageCounts.set(key, {
      count: entry ? entry.count + 1 : 1,
      language
    });
  }

  let mostCommon = null;

  for (const entry of languageCounts.values()) {
    if (!mostCommon || entry.count > mostCommon.count) {
      mostCommon = entry;
    }
  }

  return mostCommon ? mostCommon.language : null;
}

function handleDeepgramMessage(connection, rawMessage) {
  let message;

  try {
    message = JSON.parse(rawMessage.toString());
  } catch (error) {
    notifyError(
      connection,
      new Error("Deepgram sent an invalid JSON message.")
    );
    return;
  }

  if (message.type === "SpeechStarted") {
    invokeCallback(connection.callbacks.onSpeechStarted, {
      sessionId: connection.sessionId,
      speaker: connection.speaker,
      timestamp: new Date().toISOString(),
      audioTimestamp: message.timestamp
    });

    return;
  }

  if (message.type !== "Results") {
    if (message.type === "Error") {
      notifyError(
        connection,
        new Error(message.description || "Deepgram returned an error.")
      );
    }

    return;
  }

  const alternative =
    message.channel && Array.isArray(message.channel.alternatives)
      ? message.channel.alternatives[0]
      : undefined;

  const result = {
    sessionId: connection.sessionId,
    speaker: connection.speaker,

    text:
      alternative && typeof alternative.transcript === "string"
        ? alternative.transcript
        : "",

    language: (alternative ? getTranscriptLanguage(alternative) : null)
      || connection.fixedLanguage,

    isFinal: Boolean(message.is_final),
    speechFinal: Boolean(message.speech_final),

    start:
      typeof message.start === "number"
        ? message.start
        : null,

    duration:
      typeof message.duration === "number"
        ? message.duration
        : null,

    confidence:
      alternative && typeof alternative.confidence === "number"
        ? alternative.confidence
        : null,

    timestamp: new Date().toISOString()
  };

  if (connection.stats) {
    const stats = connection.stats;
    stats.results++;
    if (result.text.trim()) {
      stats.texts++;
      if (!stats.hadText) trace(connection, "first-text");
      stats.hadText = true;
      if (result.isFinal) {
        stats.finals++;
        if (!stats.hadFinal) trace(connection, "first-final");
        stats.hadFinal = true;
      }
    }
  }
  // Opt in locally only. Transcripts may contain sensitive information.
  if (process.env.DEEPGRAM_DEBUG_TRANSCRIPTS === "true" && result.isFinal && result.text.trim()) {
    console.log("[DEEPGRAM RAW]", result.text);
  }

  invokeCallback(connection.callbacks.onTranscript, result);

  if (result.speechFinal) {
    invokeCallback(connection.callbacks.onSpeechEnded, result);
  }
}

function createTranscriptionConnection(
  sessionId,
  speaker,
  callbacks = {},
  options = {}
) {
  validateIdentity(sessionId, speaker);

  if (
    !callbacks ||
    typeof callbacks !== "object" ||
    Array.isArray(callbacks)
  ) {
    throw new TypeError("callbacks must be an object.");
  }

  if (
    !options ||
    typeof options !== "object" ||
    Array.isArray(options)
  ) {
    throw new TypeError("connection options must be an object.");
  }

  const connectionKey = getConnectionKey(sessionId, speaker);

  if (connections.has(connectionKey)) {
    throw new Error(
      "A transcription connection already exists for this session and speaker."
    );
  }

  const apiKey = process.env.DEEPGRAM_API_KEY;

  if (!apiKey) {
    throw new Error("DEEPGRAM_API_KEY is not configured.");
  }

  // "multi" supports language switching. Set "he" for a fixed-Hebrew test.
  const language = (process.env.DEEPGRAM_TRANSCRIPTION_LANGUAGE || "multi").trim();
  if (!/^(multi|[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})*)$/.test(language)) {
    throw new Error("Invalid DEEPGRAM_TRANSCRIPTION_LANGUAGE.");
  }
  const endpointing = (process.env.DEEPGRAM_ENDPOINTING_MS ?? "10").trim();
  if (!/^[1-9]\d*$/.test(endpointing) || !Number.isSafeInteger(Number(endpointing))) {
    throw new Error("DEEPGRAM_ENDPOINTING_MS must be a positive integer in milliseconds.");
  }
  const query = new URLSearchParams({
    model: "nova-3",
    language,
    // The microphone sends headerless PCM, unlike the SDK radio example.
    encoding: "linear16",
    sample_rate: "16000",
    channels: "1",
    interim_results: "true",
    smart_format: "true",
    endpointing
  });

  // Preserve the existing options interface.
  if (options.languageHints !== undefined) {
    if (!Array.isArray(options.languageHints)) {
      throw new TypeError("languageHints must be an array.");
    }

    for (const languageHint of options.languageHints) {
      if (
        typeof languageHint !== "string" ||
        languageHint.trim() === ""
      ) {
        throw new TypeError(
          "Every language hint must be a non-empty language code."
        );
      }

      if (
        query.get("language") === "multi" &&
        speaker === "dispatcher" &&
        process.env[LANGUAGE_HINTS_ENABLED_ENV] === "true"
      ) {
        query.append("language_hint", languageHint.trim());
      }
    }
  }

  const openSocket = () => new WebSocket(
    `${DEEPGRAM_LISTEN_URL}?${query.toString()}`,
    {
      headers: {
        Authorization: `Token ${apiKey}`
      }
    }
  );

  const socket = openSocket();
  let retries = 0;
  let retryReset = false;
  const connection = {
    connectionKey,
    stats: process.env.DEEPGRAM_TRACE === "true"
      ? { start: Date.now(), frames: 0, peak: 0, results: 0, texts: 0, finals: 0 }
      : null,
    sessionId,
    speaker,
    fixedLanguage: language === "multi" ? null : language,
    socket,
    callbacks,
    audioBuffer: [],
    bufferedAudioBytes: 0,
    closing: false,
    closeWhenOpen: false,
    closeStreamSent: false,
    closed: false,
    errorReported: false,
    shutdownTimer: null,
    listeners: {}
  };

  connections.set(connectionKey, connection);
  trace(connection, "requested");

  connection.listeners.open = () => {
    invokeCallback(callbacks.onConnectionState, { state: "connected", hints: query.getAll("language_hint") });
    trace(connection, "open", { queuedBytes: connection.bufferedAudioBytes });
    connection.lastAudioAt = Date.now();
    connection.keepAlive = setInterval(() => {
      const stats = connection.stats;
      if (stats && !connection.closing) {
        const { frames, peak, results, texts, finals } = stats;
        trace(connection, "window", { frames, peak, results, texts, finals,
          pendingBytes: connection.socket.bufferedAmount });
        stats.frames = stats.peak = stats.results = stats.texts = stats.finals = 0;
      }
      if (connection.closing || connection.socket.readyState !== WebSocket.OPEN ||
          Date.now() - connection.lastAudioAt < 3000) return;
      try {
        connection.socket.send('{"type":"KeepAlive"}', { binary: false });
      } catch (error) {
        notifyError(connection, error);
      }
    }, 3000);
    connection.keepAlive.unref?.();
    flushBufferedAudio(connection);

    if (connection.closeWhenOpen) {
      sendCloseStream(connection);
    }
  };

  connection.listeners.message = (rawMessage) => {
    handleDeepgramMessage(connection, rawMessage);
  };

  connection.listeners.error = (error) => {
    const status = /^Unexpected server response: (\d{3})$/.exec(error.message)?.[1];
    if (status) {
      error.code = `DEEPGRAM_HTTP_${status}`;
      console.warn("Deepgram handshake rejected", { speaker, status });
    }
    if (["ECONNRESET", "ETIMEDOUT", "EPIPE"].includes(error.code) && !connection.closing && retries < 3) {
      retryReset = true;
      return;
    }
    connection.errorReported = true;
    notifyError(connection, error);
  };

  connection.listeners.close = (code, reason) => {
    trace(connection, "close", { code, expected: connection.closing,
      reason: String(reason).match(/(?:NET|DATA)-\d+/)?.[0] });
    clearInterval(connection.keepAlive);
    const unexpected = !connection.closing;
    const transient = retryReset || [1006, 1011, 1012, 1013].includes(code);
    if (unexpected && transient && !connection.errorReported && retries < 3) {
      retryReset = false;
      retries += 1;
      invokeCallback(callbacks.onConnectionState, { state: "reconnecting", attempt: retries, limit: 3 });
      console.warn(`Deepgram disconnected (${speaker}, code ${code}), retry ${retries}/3`);
      for (const [event, listener] of Object.entries(connection.listeners)) {
        connection.socket.removeListener(event, listener);
      }
      connection.socket = openSocket();
      attachListeners(connection.socket);
      return;
    }

    cleanupConnection(connection);

    if (unexpected && !connection.errorReported) {
      connection.errorReported = true;

      notifyError(
        connection,
        new Error(
          `Deepgram connection closed unexpectedly (code ${code}).`
        )
      );
    }

    invokeCallback(connection.callbacks.onClose, {
      sessionId,
      speaker,
      code,
      reason: reason.toString(),
      unexpected
    });
  };

  function attachListeners(target) {
    for (const [event, listener] of Object.entries(connection.listeners)) {
      target.on(event, listener);
    }
  }
  attachListeners(socket);

  return socket;
}

function sendAudioChunk(sessionId, speaker, chunk) {
  validateIdentity(sessionId, speaker);

  if (!Buffer.isBuffer(chunk) && !(chunk instanceof Uint8Array)) {
    throw new TypeError(
      "Audio chunks must be Buffer or Uint8Array binary data."
    );
  }

  const connection = connections.get(
    getConnectionKey(sessionId, speaker)
  );

  if (!connection) {
    throw new Error(
      "No transcription connection exists for this session and speaker."
    );
  }

  if (connection.closing) {
    throw new Error(
      "Cannot send audio to a closing transcription connection."
    );
  }

  const audioChunk = Buffer.from(chunk);
  const stats = connection.stats;
  if (stats) {
    if (!stats.received) trace(connection, "first-audio");
    stats.received = true;
    stats.frames++;
    for (let i = 0; i + 1 < audioChunk.length; i += 2) {
      stats.peak = Math.max(stats.peak, Math.abs(audioChunk.readInt16LE(i)));
    }
  }

  if (connection.socket.readyState === WebSocket.OPEN) {
    sendToDeepgram(connection, audioChunk);
    return;
  }

  // Audio can still arrive between a remote close frame and the close event.
  if (connection.socket.readyState !== WebSocket.CONNECTING &&
      connection.socket.readyState !== WebSocket.CLOSING) {
    throw new Error(
      "The transcription connection is not open."
    );
  }

  if (
    connection.bufferedAudioBytes + audioChunk.length >
    MAX_BUFFERED_AUDIO_BYTES
  ) {
    const error = new Error(
      `The connecting audio buffer is full (maximum ${MAX_BUFFERED_AUDIO_BYTES} bytes).`
    );

    notifyError(connection, error);
    throw error;
  }

  connection.audioBuffer.push(audioChunk);
  connection.bufferedAudioBytes += audioChunk.length;
}

function closeTranscriptionConnection(sessionId, speaker) {
  validateIdentity(sessionId, speaker);

  const connection = connections.get(
    getConnectionKey(sessionId, speaker)
  );

  return connection
    ? requestConnectionShutdown(connection)
    : false;
}

function closeAllTranscriptionConnections() {
  let closedCount = 0;

  for (const connection of connections.values()) {
    if (requestConnectionShutdown(connection)) {
      closedCount += 1;
    }
  }

  return closedCount;
}

module.exports = {
  createTranscriptionConnection,
  sendAudioChunk,
  closeTranscriptionConnection,
  closeAllTranscriptionConnections
};
