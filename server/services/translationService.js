"use strict";

const { normalizeLanguageCode } = require("./languageService");

const DEFAULT_TRANSLATOR_ENDPOINT = "https://api.cognitive.microsofttranslator.com";
const DEFAULT_TIMEOUT_MS = 8000;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_MAX_QUEUE_DEPTH = 64;
const DEFAULT_RESULT_CACHE_SIZE = 200;

function isMeaningfulText(text) {
  return typeof text === "string" && /[\p{L}\p{N}]/u.test(text);
}

function translatorLanguageCode(language) {
  const normalized = normalizeLanguageCode(language);
  if (!normalized) {
    return null;
  }
  const [languageSubtag, regionOrScript] = normalized.split("-");
  return regionOrScript && /^[A-Z][a-z]{3}$/.test(regionOrScript)
    ? `${languageSubtag}-${regionOrScript}`
    : languageSubtag;
}

function createAzureTranslatorProvider(options = {}) {
  const env = options.env || process.env;
  const fetchImpl = options.fetch || globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    throw new Error("This Node.js runtime does not provide fetch.");
  }

  async function translate({ text, fromLanguage, toLanguage, signal }) {
    const key = env.AZURE_TRANSLATOR_KEY;
    const region = env.AZURE_TRANSLATOR_REGION;
    const endpointValue = env.AZURE_TRANSLATOR_ENDPOINT || DEFAULT_TRANSLATOR_ENDPOINT;
    if (!key || !region) {
      throw new Error("Azure Translator credentials are not configured.");
    }

    let endpoint;
    try {
      endpoint = new URL(endpointValue);
    } catch (error) {
      throw new Error("AZURE_TRANSLATOR_ENDPOINT must be a valid HTTPS URL.");
    }
    if (endpoint.protocol !== "https:") {
      throw new Error("AZURE_TRANSLATOR_ENDPOINT must use HTTPS.");
    }
    const basePath = endpoint.pathname.replace(/\/+$/, "");
    endpoint.pathname = basePath.endsWith("/translate")
      ? basePath
      : `${basePath}/translate`;
    endpoint.search = "";
    endpoint.searchParams.set("api-version", "3.0");
    endpoint.searchParams.set("to", toLanguage);
    if (fromLanguage) {
      endpoint.searchParams.set("from", fromLanguage);
    }

    let response;
    try {
      response = await fetchImpl(endpoint, {
        method: "POST",
        headers: {
          "Ocp-Apim-Subscription-Key": key,
          "Ocp-Apim-Subscription-Region": region,
          "Content-Type": "application/json; charset=UTF-8"
        },
        body: JSON.stringify([{ Text: text }]),
        signal
      });
    } catch (error) {
      if (signal && signal.aborted) {
        throw signal.reason || new Error("Translation request was cancelled.");
      }
      const networkError = new Error("Azure Translator could not be reached.");
      networkError.retryable = true;
      throw networkError;
    }

    if (!response.ok) {
      const serviceError = new Error(response.status === 400
        ? "Azure Translator rejected the language pair or request (HTTP 400)."
        : `Azure Translator returned HTTP ${response.status}.`);
      serviceError.status = response.status;
      serviceError.code = response.status === 400
        ? "TRANSLATOR_UNSUPPORTED_LANGUAGE_OR_REQUEST"
        : `TRANSLATOR_HTTP_${response.status}`;
      serviceError.retryable = [429, 502, 503, 504].includes(response.status);
      throw serviceError;
    }

    let payload;
    try {
      payload = await response.json();
    } catch (error) {
      throw new Error("Azure Translator returned an invalid response.");
    }
    const translation = Array.isArray(payload)
      && payload[0]
      && Array.isArray(payload[0].translations)
      ? payload[0].translations[0]
      : null;
    if (!translation || typeof translation.text !== "string") {
      throw new Error("Azure Translator response did not contain translated text.");
    }

    return {
      text: translation.text,
      detectedLanguage: payload[0].detectedLanguage
        && payload[0].detectedLanguage.language
        ? payload[0].detectedLanguage.language
        : null
    };
  }

  return { translate };
}

function createTranslationService(options = {}) {
  const provider = options.provider || createAzureTranslatorProvider(options);
  const timeoutMs = options.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : options.timeoutMs;
  const maxRetries = options.maxRetries === undefined ? DEFAULT_MAX_RETRIES : options.maxRetries;
  const maxQueueDepth = options.maxQueueDepth === undefined
    ? DEFAULT_MAX_QUEUE_DEPTH
    : options.maxQueueDepth;
  const resultCacheSize = options.resultCacheSize === undefined
    ? DEFAULT_RESULT_CACHE_SIZE
    : options.resultCacheSize;
  const sleep = options.sleep || ((milliseconds, signal) => new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(signal.reason || new Error("Translation request was cancelled."));
      return;
    }
    const timer = setTimeout(resolve, milliseconds);
    if (signal) {
      signal.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(signal.reason || new Error("Translation request was cancelled."));
      }, { once: true });
    }
  }));
  if (
    !Number.isInteger(timeoutMs) || timeoutMs < 1
    || !Number.isInteger(maxRetries) || maxRetries < 0
    || !Number.isInteger(maxQueueDepth) || maxQueueDepth < 1
    || !Number.isInteger(resultCacheSize) || resultCacheSize < 0
  ) {
    throw new TypeError("Invalid translation service limits.");
  }

  const inFlight = new Map();
  const resultCache = new Map();
  const queues = new Map();
  const queueDepths = new Map();

  function cacheResult(key, result) {
    if (resultCacheSize === 0) {
      return;
    }
    resultCache.set(key, result);
    while (resultCache.size > resultCacheSize) {
      resultCache.delete(resultCache.keys().next().value);
    }
  }

  function normalizeRequest(request) {
    if (!request || typeof request !== "object" || Array.isArray(request)) {
      throw new TypeError("Translation request must be an object.");
    }
    const originalText = typeof request.originalText === "string"
      ? request.originalText
      : request.text;
    if (request.isFinal !== true) {
      return { skipped: "interim_transcript" };
    }
    if (!isMeaningfulText(originalText)) {
      return { skipped: "empty_or_non_meaningful_text" };
    }
    const targetLanguage = normalizeLanguageCode(request.targetLanguage);
    if (!targetLanguage) {
      throw new TypeError("A valid targetLanguage is required for translation.");
    }
    const sessionId = request.sessionId;
    const requestKey = request.translationRequestKey || request.requestKey;
    if (typeof sessionId !== "string" || sessionId.trim() === "") {
      throw new TypeError("sessionId must be a non-empty string.");
    }
    if (typeof requestKey !== "string" || requestKey.trim() === "") {
      throw new TypeError("translationRequestKey must be a non-empty string.");
    }

    return {
      sessionId,
      speaker: request.speaker,
      originalText,
      requestKey,
      sourceLanguage: normalizeLanguageCode(request.sourceLanguage),
      targetLanguage,
      targetSpeaker: request.targetSpeaker || null,
      transcriptId: request.transcriptId || null,
      speechFinal: request.speechFinal === true,
      semanticSentenceComplete: request.semanticSentenceComplete === true,
      sequence: Number.isSafeInteger(request.sequence) ? request.sequence : null,
      signal: request.signal
    };
  }

  function retryable(error) {
    return error && (error.retryable === true || [429, 502, 503, 504].includes(error.status));
  }

  async function requestWithRetry(request, controller) {
    let attempt = 0;
    while (true) {
      const timeout = setTimeout(() => {
        controller.abort(new Error("Translation request timed out."));
      }, timeoutMs);
      try {
        const translated = await provider.translate({
          text: request.originalText,
            fromLanguage: translatorLanguageCode(request.sourceLanguage) || undefined,
            toLanguage: translatorLanguageCode(request.targetLanguage),
          signal: controller.signal
        });
        if (controller.signal.aborted) {
            throw controller.signal.reason || new Error("Translation request was cancelled.");
        }
        if (!translated || typeof translated.text !== "string") {
          throw new Error("Translation provider returned an invalid result.");
        }
        return {
          sessionId: request.sessionId,
          speaker: request.speaker,
          targetSpeaker: request.targetSpeaker,
          transcriptId: request.transcriptId,
          translationRequestKey: request.requestKey,
          originalText: request.originalText,
          translatedText: translated.text,
          sourceLanguage: request.sourceLanguage
            || normalizeLanguageCode(translated.detectedLanguage),
          targetLanguage: request.targetLanguage,
          speechFinal: request.speechFinal,
          semanticSentenceComplete: request.semanticSentenceComplete,
          incompleteFragment: !request.semanticSentenceComplete,
          sequence: request.sequence,
          status: "translated",
          timestamp: new Date().toISOString()
        };
      } catch (error) {
        if (controller.signal.aborted && !retryable(error)) {
          throw controller.signal.reason || error;
        }
        if (!retryable(error) || attempt >= maxRetries) {
          throw error;
        }
        attempt += 1;
        const waitMs = Math.min(1200, 100 * (2 ** (attempt - 1)));
        await sleep(waitMs, controller.signal);
      } finally {
        clearTimeout(timeout);
      }
    }
  }

  function translate(request) {
    const normalized = normalizeRequest(request);
    if (normalized.skipped) {
      return Promise.resolve({
        status: "skipped",
        reason: normalized.skipped,
        originalText: request && (request.originalText || request.text) || ""
      });
    }

    const dedupeKey = JSON.stringify([
      normalized.sessionId,
      normalized.requestKey,
      normalized.targetLanguage
    ]);
    if (resultCache.has(dedupeKey)) {
      return Promise.resolve({ ...resultCache.get(dedupeKey), duplicate: true });
    }
    if (inFlight.has(dedupeKey)) {
      return inFlight.get(dedupeKey).promise;
    }

    const orderKey = `${normalized.sessionId}:${normalized.targetSpeaker || normalized.speaker || "session"}`;
    const depth = queueDepths.get(orderKey) || 0;
    if (depth >= maxQueueDepth) {
      const capacityError = new Error("Translation queue is full for this session.");
      capacityError.code = "TRANSLATION_QUEUE_FULL";
      throw capacityError;
    }

    const controller = new AbortController();
    const externalSignal = normalized.signal;
    const abortFromCaller = () => controller.abort(
      externalSignal.reason || new Error("Translation request was cancelled.")
    );
    if (externalSignal) {
      if (externalSignal.aborted) {
        abortFromCaller();
      } else {
        externalSignal.addEventListener("abort", abortFromCaller, { once: true });
      }
    }

    const previous = queues.get(orderKey) || Promise.resolve();
    const promise = previous.catch(() => {}).then(async () => {
      if (controller.signal.aborted) {
        throw controller.signal.reason || new Error("Translation request was cancelled.");
      }
      return requestWithRetry(normalized, controller);
    }).then((result) => {
      cacheResult(dedupeKey, result);
      return result;
    }).finally(() => {
      if (externalSignal) {
        externalSignal.removeEventListener("abort", abortFromCaller);
      }
      if (inFlight.get(dedupeKey)?.promise === promise) {
        inFlight.delete(dedupeKey);
      }
      const remaining = (queueDepths.get(orderKey) || 1) - 1;
      if (remaining === 0) {
        queueDepths.delete(orderKey);
        queues.delete(orderKey);
      } else {
        queueDepths.set(orderKey, remaining);
      }
    });

    inFlight.set(dedupeKey, {
      promise,
      controller,
      sessionId: normalized.sessionId,
      requestKey: normalized.requestKey,
      targetLanguage: normalized.targetLanguage
    });
    queueDepths.set(orderKey, depth + 1);
    queues.set(orderKey, promise.catch(() => {}));
    return promise;
  }

  function cancelObsolete(sessionId, currentTargetLanguage) {
    const normalizedTarget = currentTargetLanguage === undefined
      ? null
      : normalizeLanguageCode(currentTargetLanguage);
    let cancelled = 0;
    for (const entry of inFlight.values()) {
      if (
        entry.sessionId === sessionId
        && (!normalizedTarget || entry.targetLanguage !== normalizedTarget)
      ) {
        entry.controller.abort(new Error("Translation request became obsolete."));
        cancelled += 1;
      }
    }
    return cancelled;
  }

  function cancelSession(sessionId) {
    let cancelled = 0;
    for (const entry of inFlight.values()) {
      if (entry.sessionId === sessionId) {
        entry.controller.abort(new Error("Translation session was closed."));
        cancelled += 1;
      }
    }
    const cachePrefix = `${JSON.stringify([sessionId]).slice(0, -1)},`;
    for (const key of resultCache.keys()) {
      if (key.startsWith(cachePrefix)) {
        resultCache.delete(key);
      }
    }
    return cancelled;
  }

  function cancelRequest(sessionId, requestKey) {
    let cancelled = 0;
    for (const entry of inFlight.values()) {
      if (entry.sessionId === sessionId && entry.requestKey === requestKey) {
        entry.controller.abort(new Error("Translation request was cancelled."));
        cancelled += 1;
      }
    }
    return cancelled;
  }

  return {
    translate,
    cancelObsolete,
    cancelRequest,
    cancelSession
  };
}

const translationService = createTranslationService();

module.exports = {
  createAzureTranslatorProvider,
  createTranslationService,
  translationService
};
