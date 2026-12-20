"use strict";

const { normalizeLanguageCode } = require("./languageService");

const OUTPUT_FORMAT = "audio-24khz-160kbitrate-mono-mp3";
const DEFAULT_TIMEOUT_MS = 12000;
const DEFAULT_MAX_QUEUE_DEPTH = 16;
const MAX_COMPLETED_REQUESTS = 256;
const VOICES_BY_LANGUAGE = Object.freeze({
  en: { locale: "en-US", name: "en-US-JennyNeural" },
  es: { locale: "es-ES", name: "es-ES-ElviraNeural" },
  fr: { locale: "fr-FR", name: "fr-FR-DeniseNeural" },
  he: { locale: "he-IL", name: "he-IL-HilaNeural" },
  tr: { locale: "tr-TR", name: "tr-TR-EmelNeural" }
});

function isMeaningfulText(text) {
  return typeof text === "string" && /[\p{L}\p{N}]/u.test(text);
}

function escapeXml(text) {
  return text.replace(/[<>&"']/g, (character) => {
    switch (character) {
      case "&": return "&amp;";
      case "<": return "&lt;";
      case ">": return "&gt;";
      case "\"": return "&quot;";
      case "'": return "&apos;";
      default: return character;
    }
  });
}

function createAzureSpeechProvider(options = {}) {
  const env = options.env || process.env;
  const fetchImpl = options.fetch || globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    throw new Error("This Node.js runtime does not provide fetch.");
  }

  async function synthesize({ text, voice, locale, signal }) {
    const key = env.AZURE_SPEECH_KEY;
    const region = env.AZURE_SPEECH_REGION;
    if (!key || !region) {
      throw new Error("Azure Speech credentials are not configured.");
    }
    if (!/^[a-z0-9-]+$/i.test(region)) {
      throw new Error("AZURE_SPEECH_REGION is invalid.");
    }

    const ssml = [
      `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="${locale}">`,
      `<voice name="${voice}">${escapeXml(text)}</voice>`,
      "</speak>"
    ].join("");

    let response;
    try {
      response = await fetchImpl(
        `https://${region}.tts.speech.microsoft.com/cognitiveservices/v1`,
        {
          method: "POST",
          headers: {
            "Ocp-Apim-Subscription-Key": key,
            "Content-Type": "application/ssml+xml; charset=utf-8",
            "X-Microsoft-OutputFormat": OUTPUT_FORMAT
          },
          body: ssml,
          signal
        }
      );
    } catch (error) {
      if (signal && signal.aborted) {
        throw signal.reason || new Error("Speech synthesis was cancelled.");
      }
      const networkError = new Error("Azure Speech could not be reached.");
      networkError.retryable = true;
      throw networkError;
    }

    if (!response.ok) {
      const serviceError = new Error(`Azure Speech returned HTTP ${response.status}.`);
      serviceError.status = response.status;
      serviceError.retryable = [429, 502, 503, 504].includes(response.status);
      throw serviceError;
    }

    const audio = Buffer.from(await response.arrayBuffer());
    if (audio.length === 0) {
      throw new Error("Azure Speech returned an empty audio response.");
    }
    return audio;
  }

  return { synthesize };
}

function createTtsService(options = {}) {
  const provider = options.provider || createAzureSpeechProvider(options);
  const timeoutMs = options.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : options.timeoutMs;
  const maxQueueDepth = options.maxQueueDepth === undefined
    ? DEFAULT_MAX_QUEUE_DEPTH
    : options.maxQueueDepth;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1
      || !Number.isInteger(maxQueueDepth) || maxQueueDepth < 1) {
    throw new TypeError("Invalid text-to-speech service limits.");
  }

  const queues = new Map();
  const queueDepths = new Map();
  const inFlight = new Map();
  const completed = new Map();
  const latestSequenceBySession = new Map();

  function cacheKey(sessionId, requestKey) {
    return JSON.stringify([sessionId, requestKey]);
  }

  function rememberCompletion(requestKey) {
    completed.set(requestKey, Date.now());
    while (completed.size > MAX_COMPLETED_REQUESTS) {
      completed.delete(completed.keys().next().value);
    }
  }

  function selectVoice(language) {
    const normalized = normalizeLanguageCode(language);
    if (!normalized) {
      throw new TypeError("A valid target language is required for speech synthesis.");
    }
    const languageKey = normalized.split("-")[0].toLowerCase();
    const voice = VOICES_BY_LANGUAGE[languageKey];
    if (!voice) {
      const error = new Error(`No approved native voice is configured for ${normalized}.`);
      error.code = "TTS_VOICE_UNSUPPORTED";
      throw error;
    }
    return voice;
  }

  function synthesize(request) {
    if (!request || typeof request !== "object" || Array.isArray(request)) {
      throw new TypeError("Speech synthesis request must be an object.");
    }
    if (request.isFinal !== true || !isMeaningfulText(request.translatedText)) {
      throw new Error("Only meaningful finalized translations can be synthesized.");
    }
    if (request.confirmed !== true) {
      throw new Error("Dispatcher confirmation is required before speech synthesis.");
    }
    if (request.semanticSentenceComplete !== true) {
      throw new Error("The dispatcher must confirm the instruction is complete.");
    }
    if (request.targetCertain !== true) {
      throw new Error("The target language must be certain before speech synthesis.");
    }
    if (typeof request.sessionId !== "string" || request.sessionId.trim() === "") {
      throw new TypeError("sessionId must be a non-empty string.");
    }
    if (typeof request.requestKey !== "string" || request.requestKey.trim() === "") {
      throw new TypeError("requestKey must be a non-empty string.");
    }
    if (!Number.isSafeInteger(request.sequence) || request.sequence < 0) {
      throw new TypeError("A non-negative speech sequence number is required.");
    }

    const voice = selectVoice(request.targetLanguage);
    const previousSequence = latestSequenceBySession.get(request.sessionId) ?? -1;
    if (request.sequence < previousSequence) {
      const obsoleteError = new Error("This instruction is older than the current speech request.");
      obsoleteError.code = "TTS_OBSOLETE";
      throw obsoleteError;
    }
    if (request.sequence > previousSequence) {
      latestSequenceBySession.set(request.sessionId, request.sequence);
      cancelObsolete(request.sessionId, request.sequence);
    }

    const requestCacheKey = cacheKey(request.sessionId, request.requestKey);
    if (completed.has(requestCacheKey)) {
      return Promise.resolve({
        sessionId: request.sessionId,
        requestKey: request.requestKey,
        status: "duplicate",
        audio: null
      });
    }
    if (inFlight.has(requestCacheKey)) {
      return inFlight.get(requestCacheKey).promise;
    }

    const depth = queueDepths.get(request.sessionId) || 0;
    if (depth >= maxQueueDepth) {
      const capacityError = new Error("Speech synthesis queue is full for this session.");
      capacityError.code = "TTS_QUEUE_FULL";
      throw capacityError;
    }

    const controller = new AbortController();
    const previous = queues.get(request.sessionId) || Promise.resolve();
    const promise = previous.catch(() => {}).then(async () => {
      if (controller.signal.aborted) {
        throw controller.signal.reason || new Error("Speech synthesis was cancelled.");
      }
      if (latestSequenceBySession.get(request.sessionId) !== request.sequence) {
        const obsoleteError = new Error("This instruction became obsolete before synthesis.");
        obsoleteError.code = "TTS_OBSOLETE";
        throw obsoleteError;
      }

      const timeout = setTimeout(() => {
        controller.abort(new Error("Speech synthesis request timed out."));
      }, timeoutMs);
      try {
        const audio = await provider.synthesize({
          text: request.translatedText,
          voice: voice.name,
          locale: voice.locale,
          signal: controller.signal
        });
        if (controller.signal.aborted) {
          throw controller.signal.reason || new Error("Speech synthesis was cancelled.");
        }
        rememberCompletion(requestCacheKey);
        return {
          sessionId: request.sessionId,
          requestKey: request.requestKey,
          sequence: request.sequence,
          targetLanguage: normalizeLanguageCode(request.targetLanguage),
          voice: voice.name,
          contentType: "audio/mpeg",
          audio
        };
      } finally {
        clearTimeout(timeout);
      }
    }).finally(() => {
      if (inFlight.get(requestCacheKey)?.promise === promise) {
        inFlight.delete(requestCacheKey);
      }
      const remaining = (queueDepths.get(request.sessionId) || 1) - 1;
      if (remaining === 0) {
        queueDepths.delete(request.sessionId);
        queues.delete(request.sessionId);
      } else {
        queueDepths.set(request.sessionId, remaining);
      }
    });

    inFlight.set(requestCacheKey, {
      promise,
      controller,
      sessionId: request.sessionId,
      sequence: request.sequence
    });
    queueDepths.set(request.sessionId, depth + 1);
    queues.set(request.sessionId, promise.catch(() => {}));
    return promise;
  }

  function cancelObsolete(sessionId, currentSequence) {
    let cancelled = 0;
    for (const entry of inFlight.values()) {
      if (entry.sessionId === sessionId && entry.sequence < currentSequence) {
        entry.controller.abort(new Error("Speech synthesis request became obsolete."));
        cancelled += 1;
      }
    }
    return cancelled;
  }

  function cancelRequest(sessionId, requestKey) {
    const entry = inFlight.get(cacheKey(sessionId, requestKey));
    if (!entry) {
      return false;
    }
    entry.controller.abort(new Error("Speech synthesis request was cancelled."));
    return true;
  }

  function cancelSession(sessionId) {
    let cancelled = 0;
    for (const entry of inFlight.values()) {
      if (entry.sessionId === sessionId) {
        entry.controller.abort(new Error("Speech synthesis session was closed."));
        cancelled += 1;
      }
    }
    latestSequenceBySession.delete(sessionId);
    const completedPrefix = `${JSON.stringify([sessionId]).slice(0, -1)},`;
    for (const key of completed.keys()) {
      if (key.startsWith(completedPrefix)) {
        completed.delete(key);
      }
    }
    return cancelled;
  }

  return {
    synthesize,
    cancelObsolete,
    cancelRequest,
    cancelSession
  };
}

const ttsService = createTtsService();

module.exports = {
  createAzureSpeechProvider,
  createTtsService,
  escapeXml,
  ttsService
};
