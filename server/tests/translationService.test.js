"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const {
  createAzureTranslatorProvider,
  createTranslationService
} = require("../services/translationService");

function request(overrides = {}) {
  return {
    sessionId: "session-a",
    speaker: "citizen",
    targetSpeaker: "dispatcher",
    transcriptId: "transcript-1",
    originalText: "Bonjour",
    sourceLanguage: "fr-FR",
    targetLanguage: "en-US",
    translationRequestKey: "request-1",
    isFinal: true,
    speechFinal: false,
    semanticSentenceComplete: false,
    ...overrides
  };
}

test("Azure Translator provider uses official v3 request shape and parses its response", async () => {
  let observedUrl;
  let observedOptions;
  const provider = createAzureTranslatorProvider({
    env: {
      AZURE_TRANSLATOR_KEY: "test-key",
      AZURE_TRANSLATOR_REGION: "westus"
    },
    fetch: async (url, options) => {
      observedUrl = new URL(url);
      observedOptions = options;
      return {
        ok: true,
        json: async () => [{
          detectedLanguage: { language: "fr" },
          translations: [{ text: "Hello" }]
        }]
      };
    }
  });

  const result = await createTranslationService({ provider }).translate(request());
  assert.equal(observedUrl.pathname, "/translate");
  assert.equal(observedUrl.searchParams.get("api-version"), "3.0");
  assert.equal(observedUrl.searchParams.get("from"), "fr");
  assert.equal(observedUrl.searchParams.get("to"), "en");
  assert.equal(observedOptions.method, "POST");
  assert.deepEqual(JSON.parse(observedOptions.body), [{ Text: "Bonjour" }]);
  assert.equal(result.translatedText, "Hello");
  assert.equal(result.sourceLanguage, "fr-FR");
});

test("translation preserves original text, retries temporary failures, and deduplicates results", async () => {
  let attempts = 0;
  const service = createTranslationService({
    provider: {
      async translate() {
        attempts += 1;
        if (attempts === 1) {
          const error = new Error("temporary provider failure");
          error.status = 503;
          throw error;
        }
        return { text: "Hello", detectedLanguage: "fr" };
      }
    },
    sleep: async () => {},
    maxRetries: 1
  });

  const result = await service.translate(request());
  const duplicate = await service.translate(request());
  assert.equal(attempts, 2);
  assert.equal(result.originalText, "Bonjour");
  assert.equal(result.translatedText, "Hello");
  assert.equal(result.sourceLanguage, "fr-FR");
  assert.equal(result.incompleteFragment, true);
  assert.equal(duplicate.duplicate, true);
  assert.equal((await service.translate(request({ isFinal: false }))).reason, "interim_transcript");
  assert.throws(() => service.translate(request({ targetLanguage: "invalid_!" })), /valid targetLanguage/);
});

test("session cancellation removes cached translations and aborts in-flight requests", async () => {
  const service = createTranslationService({
    provider: {
      translate({ signal }) {
        return new Promise((resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      }
    }
  });

  let translationCalls = 0;
  const cachedService = createTranslationService({
    provider: {
      async translate() {
        translationCalls += 1;
        return { text: "Hello" };
      }
    }
  });
  await cachedService.translate(request());
  assert.equal(cachedService.cancelSession("session-a"), 0);
  await cachedService.translate(request());
  assert.equal(translationCalls, 2);
  const pending = service.translate(request({ sessionId: "session-b" }));
  assert.equal(service.cancelSession("session-b"), 1);
  await assert.rejects(pending, /Translation session was closed/);
});

test("a provider that resolves after cancellation cannot repopulate translation cache", async () => {
  let resolveTranslation;
  let markStarted;
  const providerStarted = new Promise((resolve) => { markStarted = resolve; });
  const service = createTranslationService({
    provider: {
      translate() {
        return new Promise((resolve) => {
          resolveTranslation = resolve;
          markStarted();
        });
      }
    }
  });
  const pending = service.translate(request({ sessionId: "late-session" }));
  await providerStarted;
  service.cancelSession("late-session");
  resolveTranslation({ text: "Late result" });
  await assert.rejects(pending, /Translation session was closed/);
});
