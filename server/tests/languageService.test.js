"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { createLanguageService, normalizeLanguageCode } = require("../services/languageService");

function finalTranscript(text, language, overrides = {}) {
  return {
    text,
    language: language || null,
    isFinal: true,
    ...overrides
  };
}

function setProfile(service, sessionId, primaryLanguage = "en", supportedLanguages = ["en", "fr", "he"]) {
  return service.setDispatcherProfile(sessionId, {
    primaryLanguage,
    supportedLanguages
  });
}

test("one citizen sentence can be routed using its provisional language", () => {
  const service = createLanguageService();
  setProfile(service, "single-sentence");

  const result = service.updateTranscription(
    "single-sentence",
    "citizen",
    finalTranscript("¿Puede ayudarme?", "es")
  );

  assert.equal(result.languageState.currentUtteranceLanguage, "es");
  assert.equal(result.languageState.provisionalCommunicationLanguage, "es");
  assert.equal(result.languageState.stabilizedCommunicationLanguage, null);
  assert.equal(result.routing.status, "translation_required");
  assert.equal(result.routing.translationRequired, true);
  assert.equal(result.routing.translationTargetLanguage, "en");
  assert.equal(result.originalText, "¿Puede ayudarme?");
});

test("dispatcher language switching stabilizes only after the configured window threshold", () => {
  const service = createLanguageService();
  setProfile(service, "switching", "en", ["en", "fr"]);

  for (let index = 0; index < 3; index += 1) {
    service.updateTranscription(
      "switching",
      "citizen",
      finalTranscript(`Citizen English ${index}`, "en")
    );
    service.updateTranscription(
      "switching",
      "dispatcher",
      finalTranscript(`Dispatcher English ${index}`, "en")
    );
  }
  assert.equal(
    service.getSessionState("switching").speakers.dispatcher.stabilizedCommunicationLanguage,
    "en"
  );

  service.updateTranscription("switching", "dispatcher", finalTranscript("Bonjour.", "fr"));
  service.updateTranscription("switching", "dispatcher", finalTranscript("Merci.", "fr"));
  assert.equal(
    service.getSessionState("switching").speakers.dispatcher.stabilizedCommunicationLanguage,
    "en"
  );

  const switched = service.updateTranscription(
    "switching",
    "dispatcher",
    finalTranscript("Je vais vous aider.", "fr")
  );
  assert.equal(switched.languageState.currentUtteranceLanguage, "fr");
  assert.equal(switched.languageState.stabilizedCommunicationLanguage, "fr");
  assert.equal(switched.routing.sourceLanguage, "fr");
  assert.equal(switched.routing.translationRequired, true);
  assert.equal(switched.routing.translationTargetLanguage, "en");
  assert.equal(switched.routing.ttsRequired, true);
});

test("a single foreign word does not switch a stabilized conversation language", () => {
  const service = createLanguageService();
  setProfile(service, "isolated-word", "en", ["en"]);

  for (let index = 0; index < 3; index += 1) {
    service.updateTranscription(
      "isolated-word",
      "citizen",
      finalTranscript(`English sentence ${index}`, "en")
    );
  }

  const mixedSentence = service.updateTranscription(
    "isolated-word",
    "citizen",
    finalTranscript("Please bring the croissant.", null, {
      words: [
        { language: "en" },
        { language: "en" },
        { language: "fr" },
        { language: "en" }
      ]
    })
  );

  assert.equal(mixedSentence.detectedLanguage, "en");
  assert.equal(mixedSentence.languageState.stabilizedCommunicationLanguage, "en");
  assert.equal(mixedSentence.routing.status, "original_supported");
});

test("missing language stays pending and is reevaluated without duplicating a final transcript", () => {
  const service = createLanguageService();
  setProfile(service, "missing-language", "en", ["en"]);

  const missing = finalTranscript("¿Puede ayudarme?", null, {
    streamId: "recording-a",
    start: 0,
    duration: 1.2
  });
  const pending = service.updateTranscription("missing-language", "citizen", missing);
  assert.equal(pending.routing.status, "pending");
  assert.equal(pending.routing.reason, "source_language_unknown");
  assert.equal(pending.originalText, "¿Puede ayudarme?");

  const duplicate = service.updateTranscription("missing-language", "citizen", missing);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.transcriptId, pending.transcriptId);
  assert.deepEqual(duplicate.routingUpdates, []);

  const later = service.updateTranscription(
    "missing-language",
    "citizen",
    finalTranscript("Gracias.", "es", {
      streamId: "recording-a",
      start: 1.2,
      duration: 0.8
    })
  );
  const reevaluated = later.routingUpdates.find(
    (update) => update.transcriptId === pending.transcriptId
  );
  assert.ok(reevaluated);
  assert.equal(reevaluated.originalText, "¿Puede ayudarme?");
  assert.equal(reevaluated.routing.translationRequired, true);
  assert.equal(reevaluated.routing.translationTargetLanguage, "en");
});

test("final transcript IDs are stable for duplicates and unique across sessions", () => {
  const service = createLanguageService();
  const input = finalTranscript("Same words.", "en", {
    streamId: "same-stream",
    start: 4,
    duration: 1
  });
  const first = service.updateTranscription("identity-a", "dispatcher", input);
  const duplicate = service.updateTranscription("identity-a", "dispatcher", input);
  const secondSession = service.updateTranscription("identity-b", "dispatcher", input);

  assert.equal(duplicate.transcriptId, first.transcriptId);
  assert.notEqual(secondSession.transcriptId, first.transcriptId);
});

test("manual override immediately changes routing without replacing detected language", () => {
  const service = createLanguageService();
  setProfile(service, "manual-override", "en", ["en", "fr"]);

  const detected = service.updateTranscription(
    "manual-override",
    "citizen",
    finalTranscript("Bonjour.", "fr")
  );
  assert.equal(detected.routing.status, "original_supported");

  const overridden = service.overrideLanguage("manual-override", "citizen", "de");
  const update = overridden.routingUpdates.find(
    (item) => item.transcriptId === detected.transcriptId
  );
  assert.ok(update);
  assert.equal(update.routing.sourceLanguage, "de");
  assert.equal(update.routing.translationRequired, true);
  assert.equal(update.routing.translationTargetLanguage, "en");
  assert.equal(overridden.languageState.currentUtteranceLanguage, "fr");
  assert.equal(overridden.languageState.manualOverride, "de");

  const cleared = service.overrideLanguage("manual-override", "citizen", null);
  const restored = cleared.routingUpdates.find(
    (item) => item.transcriptId === detected.transcriptId
  );
  assert.ok(restored);
  assert.equal(restored.routing.status, "original_supported");
  assert.equal(restored.routing.sourceLanguage, "fr");
});

test("simultaneous sessions keep profiles and speaker language state independent", () => {
  const service = createLanguageService();
  setProfile(service, "session-a", "en", ["en", "fr"]);
  setProfile(service, "session-b", "he", ["he"]);

  const first = service.updateTranscription(
    "session-a",
    "citizen",
    finalTranscript("Bonjour.", "fr")
  );
  const second = service.updateTranscription(
    "session-b",
    "citizen",
    finalTranscript("Bonjour.", "fr")
  );

  assert.equal(first.routing.status, "original_supported");
  assert.equal(second.routing.status, "translation_required");
  assert.equal(second.routing.translationTargetLanguage, "he");
  assert.equal(
    service.getSessionState("session-a").dispatcherProfile.primaryLanguage,
    "en"
  );
  assert.equal(
    service.getSessionState("session-b").dispatcherProfile.primaryLanguage,
    "he"
  );
  assert.equal(service.cleanupSession("session-a"), true);
  assert.equal(service.getSessionState("session-b").speakers.citizen.provisionalCommunicationLanguage, "fr");
});

test("transcription hints are separate from understood languages", () => {
  const service = createLanguageService();

  service.setDispatcherProfile("hints", {
    primaryLanguage: "en",
    supportedLanguages: ["fr", "he", "en"],
    transcriptionLanguages: ["he", "en", "he"]
  });

  assert.deepEqual(
    service.getDeepgramLanguageHints(
      "hints",
      "dispatcher"
    ),
    ["he", "en"]
  );

  assert.deepEqual(
    service.getDeepgramLanguageHints(
      "hints",
      "citizen"
    ),
    []
  );

  service.setDispatcherProfile("automatic", {
    primaryLanguage: "en"
  });

  assert.deepEqual(
    service.getDeepgramLanguageHints(
      "automatic",
      "dispatcher"
    ),
    []
  );

  assert.throws(() => {
    service.setDispatcherProfile("invalid", {
      primaryLanguage: "en",
      transcriptionLanguages: ["xx"]
    });
  }, /Unsupported transcription language/);
});

test("stabilization thresholds are configurable", () => {
  const service = createLanguageService({
    stabilization: {
      windowSize: 3,
      minimumVotes: 2,
      minimumShare: 0.66
    }
  });
  setProfile(service, "custom-threshold", "en", ["en", "fr"]);

  service.updateTranscription(
    "custom-threshold",
    "dispatcher",
    finalTranscript("Hello.", "en")
  );
  const stabilized = service.updateTranscription(
    "custom-threshold",
    "dispatcher",
    finalTranscript("Good morning.", "en")
  );

  assert.equal(stabilized.languageState.stabilizedCommunicationLanguage, "en");
});

test("non-finite stabilization thresholds are rejected", () => {
  assert.throws(
    () => createLanguageService({
      stabilization: { minimumShare: Number.NaN }
    }),
    /Invalid language stabilization thresholds/
  );
});

test("pending utterances and duplicate-final records stay bounded", () => {
  const service = createLanguageService({
    maxPendingUtterances: 2,
    maxFinalDedupeEntries: 2
  });

  test("fixed English mode keeps source transcripts and rejects multilingual controls", () => {
    const service = createLanguageService({ fixedLanguage: "en" });
    const result = service.updateTranscription(
      "english-only",
      "citizen",
      finalTranscript("Open the door.", "he", {
        words: [{ language: "he" }]
      })
    );

    assert.equal(result.originalText, "Open the door.");
    assert.equal(result.detectedLanguage, "en");
    assert.equal(result.routing.status, "original_supported");
    assert.equal(result.routing.translationRequired, false);
    assert.deepEqual(service.getDeepgramLanguageHints("english-only", "dispatcher"), []);
    assert.throws(
      () => service.setDispatcherProfile("english-only", {
        primaryLanguage: "he",
        supportedLanguages: ["he"]
      }),
      /English only/
    );
    assert.throws(
      () => service.overrideLanguage("english-only", "citizen", "he"),
      /English only/
    );
  });
  setProfile(service, "bounded-state", "en", ["en"]);

  const results = [0, 1, 2].map((index) => service.updateTranscription(
    "bounded-state",
    "citizen",
    finalTranscript(`Unknown phrase ${index}`, null, {
      streamId: "recording",
      start: index,
      duration: 1
    })
  ));
  const evicted = results[2].routingUpdates.find(
    (update) => update.transcriptId === results[0].transcriptId
  );
  const state = service.getSessionState("bounded-state");

  assert.ok(evicted);
  assert.equal(evicted.routing.reason, "pending_capacity_exceeded");
  assert.equal(state.pendingUtteranceCount, 2);
  assert.equal(state.finalDedupeEntryCount, 2);
});
