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
  invokeCallback(connection.callbacks.onError, error);
}

function sendToDeepgram(connection, audioChunk) {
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
    if (!connection.closed && connection.socket.readyState !== WebSocket.CLOSED) {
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
  if (connection.closeStreamSent || connection.socket.readyState !== WebSocket.OPEN) {
    return;
  }

  connection.closeStreamSent = true;
  armShutdownTimeout(connection);

  try {
    connection.socket.send(CLOSE_STREAM_MESSAGE, { binary: false }, (error) => {
      if (error) {
        notifyError(connection, error);
      }
    });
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
  if (Array.isArray(alternative.languages) && alternative.languages.length > 0) {
    return alternative.languages[0];
  }

  if (!Array.isArray(alternative.words)) {
    return null;
  }

  const languageCounts = new Map();
  for (const word of alternative.words) {
    if (typeof word.language !== "string" || word.language.trim() === "") {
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
    notifyError(connection, new Error("Deepgram sent an invalid JSON message."));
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

  const alternative = message.channel
    && Array.isArray(message.channel.alternatives)
    ? message.channel.alternatives[0]
    : undefined;

  const result = {
    sessionId: connection.sessionId,
    speaker: connection.speaker,
    text: alternative ? alternative.transcript : "",
    language: alternative ? getTranscriptLanguage(alternative) : null,
    isFinal: Boolean(message.is_final),
    speechFinal: Boolean(message.speech_final),
    start: typeof message.start === "number" ? message.start : null,
    duration: typeof message.duration === "number" ? message.duration : null,
    confidence: alternative && typeof alternative.confidence === "number"
      ? alternative.confidence
      : null,
    timestamp: new Date().toISOString()
  };

  invokeCallback(connection.callbacks.onTranscript, result);

  // Deepgram marks the end of speech with speech_final on a Results message.
  if (result.speechFinal) {
    invokeCallback(connection.callbacks.onSpeechEnded, result);
  }
}

function createTranscriptionConnection(sessionId, speaker, callbacks = {}, options = {}) {
  validateIdentity(sessionId, speaker);

  if (!callbacks || typeof callbacks !== "object" || Array.isArray(callbacks)) {
    throw new TypeError("callbacks must be an object.");
  }
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw new TypeError("connection options must be an object.");
  }

  const connectionKey = getConnectionKey(sessionId, speaker);
  if (connections.has(connectionKey)) {
    throw new Error("A transcription connection already exists for this session and speaker.");
  }

  const apiKey = process.env.DEEPGRAM_API_KEY;
  if (!apiKey) {
    throw new Error("DEEPGRAM_API_KEY is not configured.");
  }

  const query = new URLSearchParams({
    model: "nova-3",
    language: "multi",
    encoding: "linear16",
    sample_rate: "16000",
    channels: "1",
    interim_results: "true",
    smart_format: "true",
    punctuate: "true",
    vad_events: "true",
    endpointing: "300"
  });
  if (options.languageHints !== undefined) {
    if (!Array.isArray(options.languageHints)) {
      throw new TypeError("languageHints must be an array.");
    }
    for (const languageHint of options.languageHints) {
      if (typeof languageHint !== "string" || languageHint.trim() === "") {
        throw new TypeError("Every language hint must be a non-empty language code.");
      }
      if (
        speaker === "dispatcher"
        && process.env[LANGUAGE_HINTS_ENABLED_ENV] === "true"
      ) {
        query.append("language_hint", languageHint.trim());
      }
    }
  }

  const socket = new WebSocket(`${DEEPGRAM_LISTEN_URL}?${query.toString()}`, {
    headers: {
      Authorization: `Token ${apiKey}`
    }
  });

  const connection = {
    connectionKey,
    sessionId,
    speaker,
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

  connection.listeners.open = () => {
    flushBufferedAudio(connection);
    if (connection.closeWhenOpen) {
      sendCloseStream(connection);
    }
  };

  connection.listeners.message = (rawMessage) => {
    handleDeepgramMessage(connection, rawMessage);
  };

  connection.listeners.error = (error) => {
    connection.errorReported = true;
    notifyError(connection, error);
  };

  connection.listeners.close = (code, reason) => {
    const unexpected = !connection.closing;
    cleanupConnection(connection);

    if (unexpected && !connection.errorReported) {
      connection.errorReported = true;
      notifyError(
        connection,
        new Error(`Deepgram connection closed unexpectedly (code ${code}).`)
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

  for (const [event, listener] of Object.entries(connection.listeners)) {
    socket.on(event, listener);
  }

  return socket;
}

function sendAudioChunk(sessionId, speaker, chunk) {
  validateIdentity(sessionId, speaker);

  if (!Buffer.isBuffer(chunk) && !(chunk instanceof Uint8Array)) {
    throw new TypeError("Audio chunks must be Buffer or Uint8Array binary data.");
  }

  const connection = connections.get(getConnectionKey(sessionId, speaker));
  if (!connection) {
    throw new Error("No transcription connection exists for this session and speaker.");
  }

  if (connection.closing) {
    throw new Error("Cannot send audio to a closing transcription connection.");
  }

  const audioChunk = Buffer.from(chunk);

  if (connection.socket.readyState === WebSocket.OPEN) {
    sendToDeepgram(connection, audioChunk);
    return;
  }

  if (connection.socket.readyState !== WebSocket.CONNECTING) {
    throw new Error("The transcription connection is not open.");
  }

  if (connection.bufferedAudioBytes + audioChunk.length > MAX_BUFFERED_AUDIO_BYTES) {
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

  const connection = connections.get(getConnectionKey(sessionId, speaker));
  return connection ? requestConnectionShutdown(connection) : false;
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
