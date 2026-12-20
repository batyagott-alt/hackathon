"use strict";

const crypto = require("node:crypto");
const { EventEmitter } = require("node:events");
const deepgramService = require("./deepgramService");
const { createLanguageService } = require("./languageService");

const SPEAKERS = new Set(["dispatcher", "citizen"]);

function assertIdentity(sessionId, speaker) {
  if (typeof sessionId !== "string" || sessionId.trim() === "") {
    throw new TypeError("sessionId must be a non-empty string.");
  }
  if (!SPEAKERS.has(speaker)) {
    throw new TypeError('speaker must be "dispatcher" or "citizen".');
  }
}

function streamKey(sessionId, speaker) {
  return JSON.stringify([sessionId, speaker]);
}

function isMeaningfulTranscript(text) {
  return typeof text === "string" && /[\p{L}\p{N}]/u.test(text);
}

function createTranscriptionService(options = {}) {
  const provider = options.deepgramService || deepgramService;
  const languageService = options.languageService || createLanguageService();
  const events = new EventEmitter();
  const streams = new Map();
  const transcriptSubscribers = new Set();
  const languageHintsEnabled = options.languageHintsEnabled === undefined
    ? process.env.DEEPGRAM_LANGUAGE_HINTS_ENABLED === "true"
    : options.languageHintsEnabled === true;

  function reportSubscriberError(error, payload) {
    events.emit("subscriber:error", {
      error,
      sessionId: payload.sessionId,
      speaker: payload.speaker
    });
  }

  function publishTranscript(payload) {
    events.emit("transcript", payload);
    for (const subscription of transcriptSubscribers) {
      if (
        (subscription.sessionId && subscription.sessionId !== payload.sessionId)
        || (subscription.speaker && subscription.speaker !== payload.speaker)
        || (subscription.finalizedOnly && !payload.isFinal)
      ) {
        continue;
      }

      try {
        subscription.listener(payload);
      } catch (error) {
        reportSubscriberError(error, payload);
      }
    }
  }

  function subscribeTranscripts(listener, filters = {}) {
    if (typeof listener !== "function") {
      throw new TypeError("A transcript subscriber must be a function.");
    }
    if (!filters || typeof filters !== "object" || Array.isArray(filters)) {
      throw new TypeError("Transcript subscription filters must be an object.");
    }
    if (filters.speaker !== undefined && !SPEAKERS.has(filters.speaker)) {
      throw new TypeError('speaker must be "dispatcher" or "citizen".');
    }
    if (
      filters.sessionId !== undefined
      && (typeof filters.sessionId !== "string" || filters.sessionId.trim() === "")
    ) {
      throw new TypeError("sessionId filter must be a non-empty string.");
    }

    const subscription = {
      listener,
      sessionId: filters.sessionId,
      speaker: filters.speaker,
      finalizedOnly: filters.finalizedOnly === true
    };
    transcriptSubscribers.add(subscription);
    return () => transcriptSubscribers.delete(subscription);
  }

  function getStream(sessionId, speaker) {
    assertIdentity(sessionId, speaker);
    return streams.get(streamKey(sessionId, speaker));
  }

  function startStream(sessionId, speaker) {
    assertIdentity(sessionId, speaker);
    const key = streamKey(sessionId, speaker);
    if (streams.has(key)) {
      throw new Error("A transcription stream already exists for this session and speaker.");
    }

    const stream = {
      id: crypto.randomUUID(),
      key,
      sessionId,
      speaker,
      closing: false,
      closed: false,
      closePromise: null,
      resolveClose: null
    };
    stream.closePromise = new Promise((resolve) => {
      stream.resolveClose = resolve;
    });
    streams.set(key, stream);

    const languageHints = languageHintsEnabled && speaker === "dispatcher"
      ? languageService.getDeepgramLanguageHints(sessionId, speaker)
      : [];

    try {
      provider.createTranscriptionConnection(sessionId, speaker, {
        onTranscript(result) {
          if (stream.closed) {
            return;
          }

          const languageResult = languageService.updateTranscription(
            sessionId,
            speaker,
            { ...result, streamId: stream.id }
          );
          const meaningful = isMeaningfulTranscript(result.text);
          if (languageResult.duplicate || !meaningful) {
            return;
          }

          const transcript = {
            sessionId,
            speaker,
            text: typeof result.text === "string" ? result.text : "",
            originalText: typeof result.text === "string" ? result.text : "",
            language: languageResult.detectedLanguage || result.language || null,
            detectedLanguage: languageResult.detectedLanguage || null,
            isFinal: result.isFinal === true,
            speechFinal: result.speechFinal === true,
            semanticSentenceComplete: null,
            confidence: typeof result.confidence === "number" ? result.confidence : null,
            timestamp: result.timestamp || new Date().toISOString(),
            transcriptId: languageResult.transcriptId
              || `${stream.id}:${Number.isFinite(result.start) ? result.start : "live"}`,
            languageState: languageResult.languageState,
            dispatcherProfile: languageResult.dispatcherProfile,
            routing: languageResult.routing,
            streamId: stream.id,
            duplicate: false
          };

          publishTranscript(transcript);
          for (const routingUpdate of languageResult.routingUpdates) {
            events.emit("routing:update", {
              ...routingUpdate,
              semanticSentenceComplete: null,
              streamId: stream.id
            });
          }

        },
        onSpeechStarted(boundary) {
          if (!stream.closed) {
            events.emit("speech:start", {
              ...boundary,
              streamId: stream.id,
              semanticSentenceComplete: null
            });
          }
        },
        onSpeechEnded(result) {
          if (!stream.closed) {
            events.emit("speech:end", {
              sessionId,
              speaker,
              streamId: stream.id,
              timestamp: result.timestamp,
              speechFinal: true,
              semanticSentenceComplete: null
            });
          }
        },
        onError(error) {
          if (!stream.closed) {
            events.emit("stream:error", {
              sessionId,
              speaker,
              streamId: stream.id,
              error
            });
          }
        },
        onClose(details) {
          stream.closed = true;
          if (streams.get(key) === stream) {
            streams.delete(key);
          }
          events.emit("stream:closed", {
            ...details,
            streamId: stream.id,
            unexpected: details.unexpected === true
          });
          stream.resolveClose({
            ...details,
            streamId: stream.id
          });
        }
      }, { languageHints });
    } catch (error) {
      stream.closed = true;
      streams.delete(key);
      stream.resolveClose({ unexpected: true, error, streamId: stream.id });
      throw error;
    }

    events.emit("stream:started", {
      sessionId,
      speaker,
      streamId: stream.id
    });
    return {
      sessionId,
      speaker,
      streamId: stream.id
    };
  }

  function sendAudio(sessionId, speaker, audio) {
    const stream = getStream(sessionId, speaker);
    if (!stream || stream.closed || stream.closing) {
      throw new Error("No active transcription stream exists for this session and speaker.");
    }
    provider.sendAudioChunk(sessionId, speaker, audio);
  }

  function endStream(sessionId, speaker) {
    const stream = getStream(sessionId, speaker);
    if (!stream) {
      return Promise.resolve({ sessionId, speaker, alreadyClosed: true });
    }
    if (!stream.closing) {
      stream.closing = true;
      provider.closeTranscriptionConnection(sessionId, speaker);
    }
    return stream.closePromise;
  }

  async function cleanupSession(sessionId) {
    if (typeof sessionId !== "string" || sessionId.trim() === "") {
      throw new TypeError("sessionId must be a non-empty string.");
    }
    const closing = [];
    for (const speaker of SPEAKERS) {
      const stream = getStream(sessionId, speaker);
      if (stream) {
        closing.push(endStream(sessionId, speaker));
      }
    }
    const results = await Promise.all(closing);
    languageService.cleanupSession(sessionId);
    events.emit("session:cleaned", { sessionId });
    return results;
  }

  function closeAll() {
    const closing = [];
    for (const stream of streams.values()) {
      closing.push(endStream(stream.sessionId, stream.speaker));
    }
    return Promise.all(closing);
  }

  function setDispatcherProfile(sessionId, profile) {
    const result = languageService.setDispatcherProfile(sessionId, profile);
    for (const update of result.routingUpdates) {
      events.emit("routing:update", {
        ...update,
        semanticSentenceComplete: null
      });
    }
    return result;
  }

  function overrideLanguage(sessionId, speaker, language) {
    const result = languageService.overrideLanguage(sessionId, speaker, language);
    for (const update of result.routingUpdates) {
      events.emit("routing:update", {
        ...update,
        semanticSentenceComplete: null
      });
    }
    return result;
  }

  function getSessionState(sessionId) {
    return languageService.getSessionState(sessionId);
  }

  function on(eventName, listener) {
    events.on(eventName, listener);
    return () => events.removeListener(eventName, listener);
  }

  return {
    startStream,
    sendAudio,
    endStream,
    cleanupSession,
    closeAll,
    setDispatcherProfile,
    overrideLanguage,
    getSessionState,
    subscribeTranscripts,
    on
  };
}

const transcriptionService = createTranscriptionService();

module.exports = {
  createTranscriptionService,
  transcriptionService
};
