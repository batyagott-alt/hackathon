"use strict";

const { languagesMatch, normalizeLanguageCode } = require("./languageService");
const { createTtsService } = require("./ttsService");

const MAX_TRANSCRIPTS_PER_SESSION = 200;
const MAX_TRANSLATIONS_PER_TRANSCRIPT = 8;
const MAX_INSTRUCTIONS_PER_SESSION = 200;

function validateIdentity(sessionId, instructionId) {
  if (typeof sessionId !== "string" || sessionId.trim() === "") {
    throw new TypeError("sessionId must be a non-empty string.");
  }
  if (typeof instructionId !== "string" || instructionId.trim() === "") {
    throw new TypeError("instructionId must be a non-empty string.");
  }
}

function normalizeInstruction(instruction) {
  if (!instruction || typeof instruction !== "object" || Array.isArray(instruction)) {
    throw new TypeError("Instruction must be an object.");
  }
  validateIdentity(instruction.sessionId, instruction.instructionId);
  if (!Array.isArray(instruction.transcriptIds)) {
    throw new TypeError("Instruction transcriptIds must be an array.");
  }
  const transcriptIds = [];
  const seen = new Set();
  for (const transcriptId of instruction.transcriptIds) {
    if (typeof transcriptId !== "string" || transcriptId.trim() === "") {
      throw new TypeError("Every instruction transcriptId must be a non-empty string.");
    }
    if (!seen.has(transcriptId)) {
      seen.add(transcriptId);
      transcriptIds.push(transcriptId);
    }
  }
  if (transcriptIds.length === 0) {
    throw new TypeError("An instruction must reference at least one transcriptId.");
  }
  if (typeof instruction.text !== "string" || !/[\p{L}\p{N}]/u.test(instruction.text)) {
    throw new TypeError("Instruction text must contain meaningful text.");
  }
  const replacesInstructionId = instruction.replacesInstructionId == null
    ? null
    : instruction.replacesInstructionId;
  if (
    replacesInstructionId !== null
    && (typeof replacesInstructionId !== "string" || replacesInstructionId.trim() === "")
  ) {
    throw new TypeError("replacesInstructionId must be a non-empty string when provided.");
  }
  return {
    sessionId: instruction.sessionId,
    instructionId: instruction.instructionId,
    transcriptIds,
    text: instruction.text,
    replacesInstructionId
  };
}

function snapshot(record) {
  return {
    sessionId: record.sessionId,
    instructionId: record.instructionId,
    transcriptIds: [...record.transcriptIds],
    text: record.text,
    replacesInstructionId: record.replacesInstructionId,
    status: record.status
  };
}

function hasMeaningfulText(text) {
  return typeof text === "string" && /[\p{L}\p{N}]/u.test(text);
}

function createInstructionTtsService(options = {}) {
  const speechService = options.ttsService || createTtsService(options);
  const instructionsBySession = new Map();
  const activeInstructionBySession = new Map();
  const transcriptsBySession = new Map();

  function getSessionInstructions(sessionId, create = false) {
    let instructions = instructionsBySession.get(sessionId);
    if (!instructions && create) {
      instructions = new Map();
      instructionsBySession.set(sessionId, instructions);
    }
    return instructions;
  }

  function getSessionTranscripts(sessionId, create = false) {
    let transcripts = transcriptsBySession.get(sessionId);
    if (!transcripts && create) {
      transcripts = new Map();
      transcriptsBySession.set(sessionId, transcripts);
    }
    return transcripts;
  }

  function pruneInstructions(sessionId, instructions) {
    while (instructions.size > MAX_INSTRUCTIONS_PER_SESSION) {
      let removableId = null;
      for (const [instructionId, record] of instructions) {
        if (
          instructionId !== activeInstructionBySession.get(sessionId)
          && (record.status === "cancelled" || record.status === "superseded")
        ) {
          removableId = instructionId;
          break;
        }
      }
      if (removableId === null) return;
      instructions.delete(removableId);
    }
  }

  function getInstruction(sessionId, instructionId) {
    validateIdentity(sessionId, instructionId);
    const record = getSessionInstructions(sessionId)?.get(instructionId);
    return record ? snapshot(record) : null;
  }

  function isActive(sessionId, instructionId) {
    const record = getSessionInstructions(sessionId)?.get(instructionId);
    return Boolean(
      record
      && record.status !== "cancelled"
      && record.status !== "superseded"
      && activeInstructionBySession.get(sessionId) === instructionId
    );
  }

  function cancelGeneration(record) {
    if (record.status !== "generating") {
      return false;
    }
    record.generationToken = null;
    record.generationPromise = null;
    return typeof speechService.cancelRequest === "function"
      ? speechService.cancelRequest(record.sessionId, `instruction:${record.instructionId}`)
      : false;
  }

  function registerInstruction(input) {
    const normalized = normalizeInstruction(input);
    const instructions = getSessionInstructions(normalized.sessionId, true);
    const previous = instructions.get(normalized.instructionId);
    if (previous) {
      if (
        previous.status === "cancelled"
        && previous.text === ""
        && previous.transcriptIds.length === 0
      ) {
        return { ...snapshot(previous), replacedInstructionId: null };
      }
      const unchanged = previous.text === normalized.text
        && previous.replacesInstructionId === normalized.replacesInstructionId
        && previous.transcriptIds.length === normalized.transcriptIds.length
        && previous.transcriptIds.every(
          (transcriptId, index) => transcriptId === normalized.transcriptIds[index]
        );
      if (!unchanged) {
        const conflict = new Error("An instructionId cannot be reused with different content.");
        conflict.code = "INSTRUCTION_ID_CONFLICT";
        throw conflict;
      }
      return { ...snapshot(previous), replacedInstructionId: null };
    }

    const activeInstructionId = activeInstructionBySession.get(normalized.sessionId) || null;
    if (activeInstructionId && normalized.replacesInstructionId !== activeInstructionId) {
      const conflict = new Error(
        "A new instruction must identify the active instruction it replaces."
      );
      conflict.code = "INSTRUCTION_REPLACEMENT_REQUIRED";
      throw conflict;
    }
    if (!activeInstructionId && normalized.replacesInstructionId !== null) {
      const conflict = new Error("The instruction to replace is no longer active.");
      conflict.code = "INSTRUCTION_REPLACEMENT_CONFLICT";
      throw conflict;
    }

    let replacedInstructionId = null;
    if (activeInstructionId) {
      const activeRecord = instructions.get(activeInstructionId);
      if (activeRecord) {
        cancelGeneration(activeRecord);
        activeRecord.audio = null;
        activeRecord.status = "superseded";
        activeRecord.playbackStarted = false;
      }
      replacedInstructionId = activeInstructionId;
    }

    const record = {
      ...normalized,
      status: "active",
      generationToken: null,
      generationPromise: null,
      audio: null,
      playbackStarted: false,
      speechSourceLanguage: null,
      speechTargetLanguage: null
    };
    instructions.set(record.instructionId, record);
    activeInstructionBySession.set(normalized.sessionId, record.instructionId);
    pruneInstructions(normalized.sessionId, instructions);
    return { ...snapshot(record), replacedInstructionId };
  }

  function recordTranscript(transcript) {
    if (
      !transcript
      || transcript.isFinal !== true
      || transcript.speaker !== "dispatcher"
      || typeof transcript.sessionId !== "string"
      || transcript.sessionId.trim() === ""
      || typeof transcript.transcriptId !== "string"
      || transcript.transcriptId.trim() === ""
      || !hasMeaningfulText(transcript.originalText || transcript.text)
    ) {
      return false;
    }
    const transcripts = getSessionTranscripts(transcript.sessionId, true);
    const previous = transcripts.get(transcript.transcriptId);
    const text = transcript.originalText || transcript.text;
    const language = normalizeLanguageCode(
      transcript.routing?.sourceLanguage
        || transcript.language
        || transcript.detectedLanguage
    ) || (previous && previous.text === text ? previous.language : null);
    transcripts.delete(transcript.transcriptId);
    transcripts.set(transcript.transcriptId, {
      transcriptId: transcript.transcriptId,
      speaker: transcript.speaker,
      text,
      language,
      translations: previous && previous.text === text ? previous.translations : new Map()
    });
    while (transcripts.size > MAX_TRANSCRIPTS_PER_SESSION) {
      transcripts.delete(transcripts.keys().next().value);
    }
    return true;
  }

  function recordTranslation(translation) {
    if (
      !translation
      || translation.status !== "translated"
      || typeof translation.sessionId !== "string"
      || typeof translation.transcriptId !== "string"
      || !hasMeaningfulText(translation.originalText)
      || !hasMeaningfulText(translation.translatedText)
    ) {
      return false;
    }
    const transcript = getSessionTranscripts(translation.sessionId)
      ?.get(translation.transcriptId);
    const sourceLanguage = normalizeLanguageCode(translation.sourceLanguage);
    const targetLanguage = normalizeLanguageCode(translation.targetLanguage);
    if (
      !transcript
      || transcript.text !== translation.originalText
      || !sourceLanguage
      || !targetLanguage
      || transcript.language !== sourceLanguage
      || languagesMatch(sourceLanguage, targetLanguage)
    ) {
      return false;
    }

    const key = JSON.stringify([sourceLanguage, targetLanguage]);
    transcript.translations.delete(key);
    transcript.translations.set(key, translation.translatedText);
    while (transcript.translations.size > MAX_TRANSLATIONS_PER_TRANSCRIPT) {
      transcript.translations.delete(transcript.translations.keys().next().value);
    }
    return true;
  }

  function resolveSpeechInput(sessionId, instruction, targetLanguage) {
    const transcripts = getSessionTranscripts(sessionId);
    if (!transcripts) return null;
    for (const transcriptId of instruction.transcriptIds) {
      const transcript = transcripts.get(transcriptId);
      if (!transcript || transcript.text !== instruction.text || !transcript.language) {
        continue;
      }
      if (languagesMatch(transcript.language, targetLanguage)) {
        return {
          text: transcript.text,
          sourceLanguage: transcript.language,
          targetLanguage,
          translationVerified: false
        };
      }
      const translatedText = transcript.translations.get(
        JSON.stringify([transcript.language, targetLanguage])
      );
      if (hasMeaningfulText(translatedText)) {
        return {
          text: translatedText,
          sourceLanguage: transcript.language,
          targetLanguage,
          translationVerified: true
        };
      }
    }
    return null;
  }

  async function generateSpeech(sessionId, instructionId, requestedTargetLanguage) {
    validateIdentity(sessionId, instructionId);
    const record = getSessionInstructions(sessionId)?.get(instructionId);
    if (!record || !isActive(sessionId, instructionId)) {
      return {
        status: record?.status === "superseded" ? "superseded" : "cancelled",
        sessionId,
        instructionId
      };
    }
    if (record.status === "generating") {
      return record.generationPromise;
    }
    if (record.status === "ready" || record.status === "playing") {
      return { status: record.status, sessionId, instructionId };
    }

    const targetLanguage = normalizeLanguageCode(requestedTargetLanguage);
    if (!targetLanguage) {
      throw new TypeError("A valid instruction target language is required.");
    }
    const speechInput = resolveSpeechInput(sessionId, record, targetLanguage);
    if (!speechInput) {
      return { status: "translation_pending", sessionId, instructionId, targetLanguage };
    }

    const generationToken = Symbol(instructionId);
    record.generationToken = generationToken;
    record.status = "generating";
    record.speechSourceLanguage = speechInput.sourceLanguage;
    record.speechTargetLanguage = targetLanguage;
    const requestKey = `instruction:${instructionId}`;
    const generation = Promise.resolve().then(() => {
      const current = getSessionInstructions(sessionId)?.get(instructionId);
      if (
        current !== record
        || !isActive(sessionId, instructionId)
        || current.generationToken !== generationToken
      ) {
        return {
          status: current?.status === "superseded" ? "superseded" : "cancelled",
          sessionId,
          instructionId
        };
      }
      return speechService.synthesize({
        sessionId,
        requestKey,
        sequence: 0,
        translatedText: speechInput.text,
        targetLanguage,
        isFinal: true,
        confirmed: true,
        semanticSentenceComplete: true,
        targetCertain: true
      });
    }).then((result) => {
      if (result && result.status === "cancelled") {
        return result;
      }
      const current = getSessionInstructions(sessionId)?.get(instructionId);
      if (
        current !== record
        || !isActive(sessionId, instructionId)
        || current.generationToken !== generationToken
      ) {
        return {
          status: current?.status === "superseded" ? "superseded" : "cancelled",
          sessionId,
          instructionId
        };
      }
      if (!result || result.status === "duplicate" || !result.audio) {
        throw new Error("Instructional speech did not return playable audio.");
      }
      record.audio = result.audio;
      record.status = "ready";
      return {
        status: "ready",
        ...snapshot(record),
        sourceLanguage: speechInput.sourceLanguage,
        targetLanguage,
        translationVerified: speechInput.translationVerified
      };
    }).catch((error) => {
      const current = getSessionInstructions(sessionId)?.get(instructionId);
      if (
        current !== record
        || !isActive(sessionId, instructionId)
        || current.generationToken !== generationToken
      ) {
        return {
          status: current?.status === "superseded" ? "superseded" : "cancelled",
          sessionId,
          instructionId
        };
      }
      record.status = "active";
      throw error;
    }).finally(() => {
      if (record.generationToken === generationToken) {
        record.generationToken = null;
        record.generationPromise = null;
      }
    });
    record.generationPromise = generation;
    return generation;
  }

  function takeAudioForPlayback(sessionId, instructionId) {
    validateIdentity(sessionId, instructionId);
    const record = getSessionInstructions(sessionId)?.get(instructionId);
    if (
      !record
      || !isActive(sessionId, instructionId)
      || record.status !== "ready"
      || record.playbackStarted
      || !record.audio
    ) {
      return null;
    }
    record.playbackStarted = true;
    record.status = "playing";
    const audio = record.audio;
    record.audio = null;
    return {
      ...snapshot(record),
      contentType: "audio/mpeg",
      audio
    };
  }

  function cancelInstruction(sessionId, instructionId) {
    validateIdentity(sessionId, instructionId);
    const instructions = getSessionInstructions(sessionId, true);
    let record = instructions.get(instructionId);
    if (!record) {
      record = {
        sessionId,
        instructionId,
        transcriptIds: [],
        text: "",
        replacesInstructionId: null,
        status: "cancelled",
        generationToken: null,
        generationPromise: null,
        audio: null,
        playbackStarted: false
      };
      instructions.set(instructionId, record);
      pruneInstructions(sessionId, instructions);
      return { status: "cancelled", alreadyCancelled: false, generationCancelled: false };
    }
    if (record.status === "cancelled" || record.status === "superseded") {
      return { status: record.status, alreadyCancelled: true, generationCancelled: false };
    }

    const generationCancelled = cancelGeneration(record);
    record.status = "cancelled";
    record.audio = null;
    record.playbackStarted = false;
    if (activeInstructionBySession.get(sessionId) === instructionId) {
      activeInstructionBySession.delete(sessionId);
    }
    pruneInstructions(sessionId, instructions);
    return { status: "cancelled", alreadyCancelled: false, generationCancelled };
  }

  function cleanupSession(sessionId) {
    if (typeof sessionId !== "string" || sessionId.trim() === "") {
      throw new TypeError("sessionId must be a non-empty string.");
    }
    const instructions = getSessionInstructions(sessionId);
    let cancelled = 0;
    if (instructions) {
      for (const record of instructions.values()) {
        cancelGeneration(record);
        if (record.status !== "cancelled" && record.status !== "superseded") {
          cancelled += 1;
        }
        record.status = "cancelled";
        record.generationToken = null;
        record.generationPromise = null;
        record.audio = null;
      }
      instructionsBySession.delete(sessionId);
    }
    activeInstructionBySession.delete(sessionId);
    transcriptsBySession.delete(sessionId);
    speechService.cancelSession(sessionId);
    return cancelled;
  }

  return {
    registerInstruction,
    getInstruction,
    isActive,
    recordTranscript,
    recordTranslation,
    generateSpeech,
    takeAudioForPlayback,
    cancelInstruction,
    cleanupSession
  };
}

const instructionTtsService = createInstructionTtsService();

module.exports = {
  createInstructionTtsService,
  instructionTtsService
};
