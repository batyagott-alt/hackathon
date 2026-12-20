"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const {
  createAzureSpeechProvider,
  createTtsService,
  escapeXml
} = require("../services/ttsService");

function request(overrides = {}) {
  return {
    sessionId: "session-a",
    requestKey: "speech-1",
    sequence: 1,
    translatedText: "Hello",
    targetLanguage: "en-US",
    isFinal: true,
    confirmed: true,
    semanticSentenceComplete: true,
    targetCertain: true,
    ...overrides
  };
}

test("Azure Speech provider sends escaped SSML and returns audio bytes", async () => {
  let observedUrl;
  let observedOptions;
  const provider = createAzureSpeechProvider({
    env: { AZURE_SPEECH_KEY: "test-key", AZURE_SPEECH_REGION: "westus" },
    fetch: async (url, options) => {
      observedUrl = url;
      observedOptions = options;
      return { ok: true, arrayBuffer: async () => Uint8Array.from([1, 2, 3]).buffer };
    }
  });
  const audio = await provider.synthesize({
    text: "<hello & goodbye>",
    voice: "en-US-JennyNeural",
    locale: "en-US",
    signal: new AbortController().signal
  });

  assert.equal(observedUrl, "https://westus.tts.speech.microsoft.com/cognitiveservices/v1");
  assert.match(observedOptions.body, /&lt;hello &amp; goodbye&gt;/);
  assert.equal(observedOptions.headers["X-Microsoft-OutputFormat"], "audio-24khz-160kbitrate-mono-mp3");
  assert.deepEqual([...audio], [1, 2, 3]);
  assert.equal(escapeXml(`"'`), "&quot;&apos;");
});

test("TTS requires confirmation, serializes speech, and suppresses duplicate synthesis", async () => {
  const calls = [];
  const service = createTtsService({
    provider: {
      async synthesize(input) {
        calls.push(input);
        return Buffer.from([7, 8]);
      }
    }
  });

  assert.throws(() => service.synthesize(request({ confirmed: false })), /confirmation/);
  const result = await service.synthesize(request());
  const duplicate = await service.synthesize(request());
  assert.equal(calls.length, 1);
  assert.equal(result.contentType, "audio/mpeg");
  assert.equal(result.targetLanguage, "en-US");
  assert.deepEqual([...result.audio], [7, 8]);
  assert.equal(duplicate.status, "duplicate");
  service.cancelSession("session-a");
  await service.synthesize(request());
  assert.equal(calls.length, 2);
  assert.throws(() => service.synthesize(request({
    requestKey: "unsupported",
    targetLanguage: "ja",
    sequence: 2
  })), /No approved native voice/);
});

test("newer speech instructions cancel obsolete synthesis", async () => {
  const service = createTtsService({
    provider: {
      synthesize({ signal }) {
        return new Promise((resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      }
    }
  });
  const older = service.synthesize(request());
  await Promise.resolve();
  const newer = service.synthesize(request({ requestKey: "speech-2", sequence: 2 }));
  await assert.rejects(older, /became obsolete/);
  service.cancelSession("session-a");
  await assert.rejects(newer, /session was closed/);
});
