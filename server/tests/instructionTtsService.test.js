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
  const service = createInstructionTtsService({ ttsService: speech });
  const item = instruction("translation-session", "translate", ["source-1"]);
  service.registerInstruction(item);
  recordSpokenText(service, item, "en");

  assert.equal(
    (await service.generateSpeech(item.sessionId, item.instructionId, "fr")).status,
    "translation_pending"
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
