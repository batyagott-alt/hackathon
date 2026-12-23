"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { createInstructionTtsService } = require("../services/instructionTtsService");

function instruction(sessionId, instructionId, transcriptIds = ["transcript-7"]) {
  return {
    sessionId,
    instructionId,
    transcriptIds,
    text: "Move to the safe entrance."
  };
}

function deferredSpeechService() {
  const requests = [];
  const cancellations = [];
  return {
    requests,
    cancellations,
    synthesize(request) {
      return new Promise((resolve, reject) => {
        requests.push({ request, resolve, reject });
      });
    },
    cancelRequest(sessionId, requestKey) {
      cancellations.push({ sessionId, requestKey });
      return true;
    },
    cancelSession() {}
  };
}

function resolveSpeech(speech, index) {
  speech.requests[index].resolve({
    status: "translated",
    audio: Buffer.from([1, 2, 3])
  });
}

function recordSpokenText(service, value, language = "en") {
  const transcriptId = value.transcriptIds[0];
  service.recordTranscript({
    sessionId: value.sessionId,
    transcriptId,
    speaker: "dispatcher",
    text: value.text,
    language,
    isFinal: true
  });
}

function groupedService(translate, translationTimeoutMs = 1000) {
  const translations = [];
  const speech = [];
  const service = createInstructionTtsService({
    translationTimeoutMs,
    translationService: {
      async translate(request) {
        translations.push(request);
        const translatedText = await translate(request, translations.length);
        return { ...request, status: "translated", translatedText };
      }
    },
    ttsService: {
      async synthesize(request) {
        speech.push(request);
        return { audio: Buffer.from([1]) };
      },
      cancelSession() {}
    }
  });
  function register(sessionId, phrases = ["Open", "the door"], language = "en") {
    const transcriptIds = phrases.map((text, index) => {
      const transcriptId = "part-" + index;
      service.recordTranscript({ sessionId, transcriptId, text, speaker: "dispatcher", language, isFinal: true });
      return transcriptId;
    });
    service.registerInstruction({ sessionId, instructionId: "group", transcriptIds, text: phrases.join(" ") });
  }
  return { service, translations, speech, register };
}

test("delayed grouped English to Turkish translation is shared and approved audio is consumed once", async () => {
  let release;
  const waiting = new Promise(resolve => { release = resolve; });
  const { service, translations, speech, register } = groupedService(() => waiting);
  register("a");
  const preview = service.prepareTranslation("a", "group", "tr");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(speech.length, 0);
  const approvals = [1, 2].map(() => service.generateSpeech("a", "group", "tr"));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(translations.length, 1);
  assert.equal(translations[0].originalText, "Open the door");
  assert.equal(translations[0].sourceLanguage, "en");
  assert.equal(translations[0].targetLanguage, "tr");
  assert.equal(speech.length, 0);
  release("Kapıyı açın");
  assert.equal((await preview).translatedText, "Kapıyı açın");
  await Promise.all(approvals);
  assert.equal(speech.length, 1);
  assert.equal(speech[0].translatedText, "Kapıyı açın");
  const audio = service.takeAudioForPlayback("a", "group");
  assert.deepEqual(audio.transcriptIds, ["part-0", "part-1"]);
  assert.equal(audio.sessionId, "a");
  assert.equal(audio.speaker, "dispatcher");
  assert.equal(audio.targetLanguage, "tr");
  assert.equal((await service.generateSpeech("a", "group", "tr")).status, "playing");
  assert.equal(service.takeAudioForPlayback("a", "group"), null);
  assert.equal(speech.length, 1);
});

test("Hebrew and English groups with identical IDs stay isolated across concurrent sessions", async () => {
  const { service, translations, speech, register } = groupedService(request =>
    request.sourceLanguage === "he" ? "Open the door" : "Kapıyı açın");
  register("a", ["תפתחי", "את הדלת"], "he");
  register("b");
  await Promise.all([service.generateSpeech("a", "group", "en"), service.generateSpeech("b", "group", "tr")]);
  assert.deepEqual(translations.map(r => r.originalText), ["תפתחי את הדלת", "Open the door"]);
  assert.equal(speech.find(r => r.sessionId === "b").translatedText, "Kapıyı açın");
  assert.equal(speech.find(r => r.sessionId === "a").translatedText, "Open the door");
});

test("a delayed Turkish preview cannot overwrite approval in the original language", async () => {
  const { service, register, speech } = groupedService(() => new Promise(() => {}));
  register("a");
  const preview = assert.rejects(service.prepareTranslation("a", "group", "tr"),
    { code: "INSTRUCTION_TRANSLATION_FAILED" });
  await new Promise(resolve => setImmediate(resolve));
  await service.generateSpeech("a", "group", "en");
  await preview;
  assert.equal(speech.length, 1);
  assert.equal(speech[0].translatedText, "Open the door");
  assert.equal(service.getInstruction("a", "group").translationFailed, false);
});

test("timeout and failure are retryable and late translations cannot play", async () => {
  let late;
  const { service, register, speech, translations } = groupedService((request, attempt) => {
    if (attempt === 1) return new Promise(resolve => { late = resolve; });
    if (attempt === 2) throw new Error("offline");
    return "Kapıyı açın";
  }, 25);
  register("a");
  for (let i = 0; i < 2; i++) {
    await assert.rejects(service.generateSpeech("a", "group", "tr"), { code: "INSTRUCTION_TRANSLATION_FAILED" });
    assert.equal(service.getInstruction("a", "group").translationFailed, true);
    assert.equal(speech.length, 0);
  }
  await service.generateSpeech("a", "group", "tr");
  late("stale");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(translations.length, 3);
  assert.equal(speech.length, 1);
  assert.equal(speech[0].translatedText, "Kapıyı açın");
});

test("missing dispatcher sources, citizen sources and invented text cannot generate speech", async () => {
  const { service, speech, translations } = groupedService(() => "unexpected");
  const item = instruction("a", "one");
  service.registerInstruction(item);
  assert.equal(service.recordTranscript({ ...item, speaker: "citizen", transcriptId: "transcript-7", isFinal: true }), false);
  await assert.rejects(service.generateSpeech("a", "one", "tr"));
  recordSpokenText(service, { ...item, text: "Move" });
  await assert.rejects(service.generateSpeech("a", "one", "tr"));
  assert.equal(translations.length + speech.length, 0);
});

test("cancelling a grouped translation suppresses synthesis", async () => {
  const { service, register, speech } = groupedService(() => new Promise(() => {}));
  register("a");
  const pending = service.generateSpeech("a", "group", "tr");
  await new Promise(resolve => setImmediate(resolve));
  service.cancelInstruction("a", "group");
  assert.equal((await pending).status, "cancelled");
  assert.equal(speech.length, 0);
});

test("instruction association preserves only Developer 3 transcriptIds", () => {
  const service = createInstructionTtsService({ ttsService: deferredSpeechService() });
  const payload = instruction("association-session", "instruction-a", ["transcript-7"]);
  const registered = service.registerInstruction(payload);
  const repeated = service.registerInstruction(payload);

  assert.deepEqual(registered.transcriptIds, ["transcript-7"]);
  assert.deepEqual(repeated.transcriptIds, ["transcript-7"]);
  assert.equal(repeated.instructionId, "instruction-a");
});

test("instructions require explicit replacement and never infer order from IDs", () => {
  const service = createInstructionTtsService({ ttsService: deferredSpeechService() });
  service.registerInstruction(instruction("replacement-session", "z-instruction"));

  assert.throws(
    () => service.registerInstruction(instruction("replacement-session", "a-instruction")),
    { code: "INSTRUCTION_REPLACEMENT_REQUIRED" }
  );
  assert.throws(
    () => service.registerInstruction({
      ...instruction("replacement-session", "a-instruction"),
      replacesInstructionId: "not-current"
    }),
    { code: "INSTRUCTION_REPLACEMENT_REQUIRED" }
  );
  assert.equal(service.isActive("replacement-session", "z-instruction"), true);
});

test("cancellation before registration or generation prevents TTS", async () => {
  const speech = deferredSpeechService();
  const service = createInstructionTtsService({ ttsService: speech });
  service.cancelInstruction("early-session", "early-instruction");
  assert.equal(
    service.registerInstruction(instruction("early-session", "early-instruction")).status,
    "cancelled"
  );
  assert.equal(
    (await service.generateSpeech("early-session", "early-instruction", "fr")).status,
    "cancelled"
  );
  service.registerInstruction(instruction("early-session", "not-generated"));
  service.cancelInstruction("early-session", "not-generated");
  assert.equal(
    (await service.generateSpeech("early-session", "not-generated", "fr")).status,
    "cancelled"
  );
  const beforeQueue = instruction("early-session", "cancel-before-queue");
  service.registerInstruction(beforeQueue);
  recordSpokenText(service, beforeQueue);
  const pendingGeneration = service.generateSpeech(
    "early-session",
    "cancel-before-queue",
    "en"
  );
  service.cancelInstruction("early-session", "cancel-before-queue");
  assert.equal((await pendingGeneration).status, "cancelled");
  assert.equal(speech.requests.length, 0);
});

test("cancellation during playback clears audio and blocks replay", async () => {
  const speech = deferredSpeechService();
  const service = createInstructionTtsService({ ttsService: speech });
  const item = instruction("play-session", "playing");
  service.registerInstruction(item);
  recordSpokenText(service, item);
  const generation = service.generateSpeech("play-session", "playing", "en");
  await Promise.resolve();
  resolveSpeech(speech, 0);
  assert.equal((await generation).status, "ready");
  const playback = service.takeAudioForPlayback("play-session", "playing");
  assert.equal(playback.status, "playing");
  assert.equal(playback.audio.length, 3);

  service.cancelInstruction("play-session", "playing");
  assert.equal(service.getInstruction("play-session", "playing").status, "cancelled");
  assert.equal(service.takeAudioForPlayback("play-session", "playing"), null);
  assert.equal(
    service.cancelInstruction("play-session", "playing").alreadyCancelled,
    true
  );
});

test("delayed cancellation of an older instruction cannot cancel a newer one", async () => {
  const speech = deferredSpeechService();
  const service = createInstructionTtsService({ ttsService: speech });
  const older = instruction("newer-session", "older");
  const newer = {
    ...instruction("newer-session", "newer", ["transcript-8"]),
    replacesInstructionId: "older"
  };
  service.registerInstruction(older);
  recordSpokenText(service, older);
  const olderGeneration = service.generateSpeech("newer-session", "older", "en");
  await Promise.resolve();

  service.registerInstruction(newer);
  recordSpokenText(service, newer);
  assert.equal(service.getInstruction("newer-session", "older").status, "superseded");
  const newerGeneration = service.generateSpeech("newer-session", "newer", "en");
  await Promise.resolve();
  assert.equal(service.cancelInstruction("newer-session", "older").status, "superseded");
  assert.equal(service.isActive("newer-session", "newer"), true);
  resolveSpeech(speech, 1);
  resolveSpeech(speech, 0);
  assert.equal((await olderGeneration).status, "superseded");
  assert.equal((await newerGeneration).status, "ready");
  assert.deepEqual(speech.cancellations, [{
    sessionId: "newer-session",
    requestKey: "instruction:older"
  }]);
});

test("instruction audio waits for a verified translation when languages differ", async () => {
  const speech = deferredSpeechService();
  const service = createInstructionTtsService({
    ttsService: speech,
    translationService: { async translate() { throw new Error("offline"); } }
  });
  const item = instruction("translation-session", "translate", ["source-1"]);
  service.registerInstruction(item);
  recordSpokenText(service, item, "en");

  await assert.rejects(
    service.generateSpeech(item.sessionId, item.instructionId, "fr"),
    { code: "INSTRUCTION_TRANSLATION_FAILED" }
  );
  assert.equal(speech.requests.length, 0);
  assert.equal(service.recordTranslation({
    sessionId: item.sessionId,
    transcriptId: "source-1",
    originalText: "Different original text",
    translatedText: "Texte traduit.",
    sourceLanguage: "en",
    targetLanguage: "fr",
    status: "translated"
  }), false);
  assert.equal(speech.requests.length, 0);

  assert.equal(service.recordTranslation({
    sessionId: item.sessionId,
    transcriptId: "source-1",
    originalText: item.text,
    translatedText: "Déplacez-vous vers l'entrée sûre.",
    sourceLanguage: "en",
    targetLanguage: "fr",
    status: "translated"
  }), true);
  const generation = service.generateSpeech(item.sessionId, item.instructionId, "fr");
  await Promise.resolve();
  assert.equal(speech.requests[0].request.translatedText, "Déplacez-vous vers l'entrée sûre.");
  assert.notEqual(speech.requests[0].request.translatedText, item.text);
  resolveSpeech(speech, 0);
  assert.equal((await generation).status, "ready");
});

test("late TTS results are rejected after cancellation", async () => {
  const speech = deferredSpeechService();
  const service = createInstructionTtsService({ ttsService: speech });
  const item = instruction("late-session", "late");
  service.registerInstruction(item);
  recordSpokenText(service, item);
  const generation = service.generateSpeech("late-session", "late", "en");
  await Promise.resolve();
  service.cancelInstruction("late-session", "late");
  resolveSpeech(speech, 0);

  assert.equal((await generation).status, "cancelled");
  assert.equal(service.takeAudioForPlayback("late-session", "late"), null);
});

test("instruction state and cancellation are isolated by session", async () => {
  const speech = deferredSpeechService();
  const service = createInstructionTtsService({ ttsService: speech });
  const first = instruction("session-one", "shared-id");
  const second = instruction("session-two", "shared-id", ["transcript-9"]);
  service.registerInstruction(first);
  service.registerInstruction(second);
  recordSpokenText(service, second);
  service.cancelInstruction("session-one", "shared-id");

  assert.equal(service.isActive("session-one", "shared-id"), false);
  assert.equal(service.isActive("session-two", "shared-id"), true);
  const generation = service.generateSpeech("session-two", "shared-id", "en");
  await Promise.resolve();
  resolveSpeech(speech, 0);
  assert.equal((await generation).status, "ready");
});
