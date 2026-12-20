"use strict";

const crypto = require("node:crypto");
const http = require("node:http");
const path = require("node:path");
const dotenv = require("dotenv");
const express = require("express");
const { Server } = require("socket.io");

dotenv.config({ path: path.resolve(__dirname, "..", ".env") });

const {
  createTranscriptionConnection,
  sendAudioChunk,
  closeTranscriptionConnection,
  closeAllTranscriptionConnections
} = require("../services/deepgramService");
const { createLanguageService } = require("../services/languageService");

const HOST = "127.0.0.1";
const PORT = 3001;
const PCM_CHUNK_BYTES = 3200;
const SPEAKERS = new Set(["dispatcher", "citizen"]);
const ALLOWED_ORIGINS = new Set([
  "http://localhost:3001",
  "http://127.0.0.1:3001"
]);

const app = express();
app.disable("x-powered-by");

app.get("/", (request, response) => {
  response.set("Cache-Control", "no-store");
  response.sendFile(path.join(__dirname, "microphoneDemo.html"));
});

app.get("/pcmProcessor.js", (request, response) => {
  response.set("Cache-Control", "no-store");
  response.sendFile(path.join(__dirname, "pcmProcessor.js"));
});

app.get("/health", (request, response) => {
  response.json({ status: "ok" });
});

const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 64 * 1024 });
const languageService = createLanguageService();
const activeClients = new Set();
let shuttingDown = false;

io.use((socket, next) => {
  const origin = socket.handshake.headers.origin;
  if (!origin || ALLOWED_ORIGINS.has(origin)) {
    next();
    return;
  }

  next(new Error("This demo accepts connections from localhost only."));
});

function acknowledge(callback, result) {
  if (typeof callback === "function") {
    callback(result);
  }
}

function publicError(error) {
  const detail = error && typeof error.message === "string" ? error.message : "";

  if (
    /DEEPGRAM_API_KEY|\b401\b|\b403\b|unauthorized|forbidden|invalid.*key/i.test(detail)
  ) {
    return {
      code: "DEEPGRAM_AUTH",
      message: "Deepgram authentication failed. Check DEEPGRAM_API_KEY in server/.env."
    };
  }

  if (/buffer is full/i.test(detail)) {
    return {
      code: "AUDIO_BUFFER_FULL",
      message: "The audio connection is taking too long. Stop and try recording again."
    };
  }

  if (/ECONN|ENOTFOUND|ETIMEDOUT|network|socket hang up/i.test(detail)) {
    return {
      code: "NETWORK",
      message: "The transcription service could not be reached. Check the internet connection."
    };
  }

  return {
    code: "TRANSCRIPTION",
    message: "Real-time transcription failed. Check the server and Deepgram configuration."
  };
}

function emitTranscriptError(client, error) {
  if (client.connected) {
    client.emit("transcript:error", publicError(error));
  }
}

function emitRoutingUpdates(client, updates) {
  if (!client.connected) {
    return;
  }
  for (const update of updates) {
    client.emit("transcript:update", update);
  }
}

function emitLanguageState(client, result) {
  if (!client.connected) {
    return;
  }
  client.emit("language:update", {
    sessionState: result.sessionState,
    languageState: result.languageState,
    dispatcherProfile: result.dispatcherProfile,
    routingUpdates: result.routingUpdates
  });
  emitRoutingUpdates(client, result.routingUpdates);
}

function audioBufferFrom(value) {
  if (Buffer.isBuffer(value)) {
    return value;
  }

  if (value instanceof ArrayBuffer) {
    return Buffer.from(value);
  }

  if (ArrayBuffer.isView(value)) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }

  throw new TypeError("Audio must arrive as binary data.");
}

function startTranscription(state, speaker, ack) {
  if (state.disconnected || shuttingDown) {
    acknowledge(ack, { ok: false, message: "The demo connection is closing." });
    return;
  }

  const stream = {
    id: crypto.randomUUID(),
    speaker,
    nextSequence: 0,
    closing: false,
    hasReportedError: false,
    lastReportedError: null,
    endAcknowledgements: []
  };
  state.stream = stream;

  try {
    const languageHints = languageService.getDeepgramLanguageHints(state.sessionId, speaker);
    createTranscriptionConnection(state.sessionId, speaker, {
      onTranscript: (result) => {
        if (state.stream === stream && state.client.connected) {
          const languageResult = languageService.updateTranscription(
            state.sessionId,
            speaker,
            { ...result, streamId: stream.id }
          );
          state.client.emit("transcript:update", {
            ...result,
            ...languageResult,
            text: result.text,
            language: result.language,
            confidence: result.confidence,
            streamId: stream.id
          });
          emitRoutingUpdates(state.client, languageResult.routingUpdates);
        }
      },
      onError: (error) => {
        stream.hasReportedError = true;
        stream.lastReportedError = error;
        emitTranscriptError(state.client, error);
      },
      onClose: (details) => {
        if (state.stream === stream) {
          state.stream = null;
        }

        if (details.unexpected && !stream.hasReportedError) {
          emitTranscriptError(
            state.client,
            new Error(`Deepgram connection closed unexpectedly (${details.code}).`)
          );
        }

        const endResult = {
          ok: !details.unexpected && !stream.hasReportedError,
          sessionId: state.sessionId,
          message: details.unexpected
            ? "The transcription connection closed unexpectedly."
            : stream.hasReportedError
              ? "The transcription connection ended with an error."
              : undefined
        };
        for (const endAck of stream.endAcknowledgements) {
          acknowledge(endAck, endResult);
        }
        stream.endAcknowledgements = [];

        const pendingStart = state.pendingStart;
        state.pendingStart = null;
        if (pendingStart && !state.disconnected && !shuttingDown) {
          startTranscription(state, pendingStart.speaker, pendingStart.ack);
        } else if (state.disconnected || shuttingDown) {
          languageService.cleanupSession(state.sessionId);
          activeClients.delete(state);
        }
      }
    }, { languageHints });
  } catch (error) {
    if (state.stream === stream) {
      state.stream = null;
    }
    acknowledge(ack, {
      ok: false,
      ...publicError(error)
    });
    return;
  }

  acknowledge(ack, {
    ok: true,
    sessionId: state.sessionId,
    speaker,
    languageState: languageService.getSessionState(state.sessionId)
  });
}

io.on("connection", (client) => {
  const state = {
    client,
    sessionId: crypto.randomUUID(),
    stream: null,
    pendingStart: null,
    disconnected: false
  };
  activeClients.add(state);
  client.emit("session:ready", { sessionId: state.sessionId });

  client.on("language:profile", (payload, callback) => {
    const ack = typeof callback === "function" ? callback : () => {};
    if (
      !payload
      || payload.sessionId !== state.sessionId
      || state.disconnected
      || shuttingDown
    ) {
      acknowledge(ack, { ok: false, message: "The language profile session did not match." });
      return;
    }

    try {
      const result = languageService.setDispatcherProfile(state.sessionId, payload.profile);
      emitLanguageState(client, result);
      acknowledge(ack, {
        ok: true,
        sessionState: result.sessionState,
        routingUpdates: result.routingUpdates
      });
    } catch (error) {
      acknowledge(ack, { ok: false, message: error.message });
    }
  });

  client.on("language:override", (payload, callback) => {
    const ack = typeof callback === "function" ? callback : () => {};
    if (
      !payload
      || payload.sessionId !== state.sessionId
      || !SPEAKERS.has(payload.speaker)
      || state.disconnected
      || shuttingDown
    ) {
      acknowledge(ack, { ok: false, message: "The language override request was invalid." });
      return;
    }

    try {
      const result = languageService.overrideLanguage(
        state.sessionId,
        payload.speaker,
        payload.language
      );
      emitLanguageState(client, result);
      acknowledge(ack, {
        ok: true,
        sessionState: result.sessionState,
        languageState: result.languageState,
        routingUpdates: result.routingUpdates
      });
    } catch (error) {
      acknowledge(ack, { ok: false, message: error.message });
    }
  });

  client.on("audio:start", (payload, callback) => {
    const ack = typeof callback === "function" ? callback : () => {};
    const speaker = payload && payload.speaker ? payload.speaker : "dispatcher";
    if (shuttingDown || state.disconnected) {
      acknowledge(ack, { ok: false, message: "The demo server is shutting down." });
      return;
    }

    if (!SPEAKERS.has(speaker)) {
      acknowledge(ack, { ok: false, message: 'speaker must be "dispatcher" or "citizen".' });
      return;
    }

    if (state.stream && !state.stream.closing) {
      acknowledge(ack, { ok: false, message: "A recording is already active." });
      return;
    }

    if (state.stream && state.stream.closing) {
      if (state.pendingStart) {
        acknowledge(ack, { ok: false, message: "A new recording is already waiting to start." });
        return;
      }
      state.pendingStart = { speaker, ack };
      return;
    }

    startTranscription(state, speaker, ack);
  });

  client.on("audio:chunk", (payload) => {
    const stream = state.stream;
    if (
      !payload
      || typeof payload !== "object"
      || payload.sessionId !== state.sessionId
      || !SPEAKERS.has(payload.speaker)
    ) {
      emitTranscriptError(client, new Error("Audio session or speaker did not match."));
      return;
    }

    if (!stream || stream.closing) {
      emitTranscriptError(client, new Error("No active recording is available for this audio."));
      return;
    }

    if (payload.speaker !== stream.speaker) {
      emitTranscriptError(client, new Error("Audio speaker did not match the active recording."));
      return;
    }

    if (!Number.isSafeInteger(payload.sequence) || payload.sequence !== stream.nextSequence) {
      emitTranscriptError(client, new Error("Audio chunks arrived out of sequence."));
      stream.closing = true;
      closeTranscriptionConnection(state.sessionId, stream.speaker);
      return;
    }

    let audio;
    try {
      audio = audioBufferFrom(payload.audio);
    } catch (error) {
      emitTranscriptError(client, error);
      stream.closing = true;
      closeTranscriptionConnection(state.sessionId, stream.speaker);
      return;
    }

    if (audio.length !== PCM_CHUNK_BYTES) {
      emitTranscriptError(client, new Error("Each audio chunk must be exactly 3200 bytes."));
      stream.closing = true;
      closeTranscriptionConnection(state.sessionId, stream.speaker);
      return;
    }

    stream.nextSequence += 1;
    try {
      sendAudioChunk(state.sessionId, stream.speaker, audio);
    } catch (error) {
      if (stream.lastReportedError !== error) {
        stream.hasReportedError = true;
        emitTranscriptError(client, error);
      }
      stream.closing = true;
      closeTranscriptionConnection(state.sessionId, stream.speaker);
    }
  });

  client.on("audio:end", (payload, callback) => {
    const ack = typeof callback === "function" ? callback : () => {};
    if (!payload || payload.sessionId !== state.sessionId || !SPEAKERS.has(payload.speaker)) {
      acknowledge(ack, { ok: false, message: "Audio session or speaker did not match." });
      return;
    }

    const stream = state.stream;
    if (!stream) {
      acknowledge(ack, { ok: true, sessionId: state.sessionId, alreadyStopped: true });
      return;
    }

    if (payload.speaker !== stream.speaker) {
      acknowledge(ack, { ok: false, message: "Audio speaker did not match the active recording." });
      return;
    }

    stream.endAcknowledgements.push(ack);
    if (!stream.closing) {
      stream.closing = true;
      closeTranscriptionConnection(state.sessionId, stream.speaker);
    }
  });

  client.on("disconnect", () => {
    state.disconnected = true;

    if (state.pendingStart) {
      acknowledge(state.pendingStart.ack, {
        ok: false,
        message: "The demo connection closed before recording could start."
      });
      state.pendingStart = null;
    }

    if (state.stream && !state.stream.closing) {
      state.stream.closing = true;
      closeTranscriptionConnection(state.sessionId, state.stream.speaker);
    } else if (!state.stream) {
      languageService.cleanupSession(state.sessionId);
      activeClients.delete(state);
    }
  });
});

function shutdown() {
  if (shuttingDown) {
    return;
  }

  shuttingDown = true;
  for (const state of activeClients) {
    state.disconnected = true;
    if (state.stream && !state.stream.closing) {
      state.stream.closing = true;
      closeTranscriptionConnection(state.sessionId, state.stream.speaker);
    } else if (!state.stream) {
      languageService.cleanupSession(state.sessionId);
    }
  }
  closeAllTranscriptionConnections();
  io.close(() => {
    console.info("Microphone demo server stopped.");
  });
}

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);

server.on("error", (error) => {
  console.error("Microphone demo server error:", error.code || "SERVER_ERROR");
  process.exitCode = 1;
});

server.listen(PORT, HOST, () => {
  console.info(`LiveAid microphone demo: http://localhost:${PORT}`);
});
