"use strict";

const SPEAKERS = new Set(["dispatcher", "citizen"]);
const DEFAULT_STABILIZATION = Object.freeze({
  windowSize: 5,
  minimumVotes: 3,
  minimumShare: 0.6
});
const DEFAULT_MAX_PENDING_UTTERANCES = 256;
const DEFAULT_MAX_FINAL_DEDUPE_ENTRIES = 1024;

function normalizeLanguageCode(value) {
  if (typeof value !== "string" || value.trim() === "") {
    return null;
  }

  try {
    const [canonicalCode] = Intl.getCanonicalLocales(value.trim().replace(/_/g, "-"));
    return canonicalCode && canonicalCode.toLowerCase() !== "und" ? canonicalCode : null;
  } catch (error) {
    return null;
  }
}

function getLanguageKey(languageCode) {
  const normalized = normalizeLanguageCode(languageCode);
  return normalized ? normalized.split("-")[0].toLowerCase() : null;
}

function languagesMatch(first, second) {
  const firstKey = getLanguageKey(first);
  const secondKey = getLanguageKey(second);
  return Boolean(firstKey && secondKey && firstKey === secondKey);
}

const TRANSCRIPTION_LANGUAGE_CODES = new Set(
  "af ar be bn bs bg ca zh hr cs da nl en et fi fr gl de el gu he hi hu id it ja kn ko lv lt mk ms mr no fa pl pt ro ru sr sk sl es sv tl ta te th tr uk vi xh zu".split(" ")
);

function normalizeTranscriptionLanguages(value = []) {
  if (!Array.isArray(value)) {
    throw new TypeError(
      "transcriptionLanguages must be an array."
    );
  }

  const result = [];

  for (const entry of value) {
    const code = getLanguageKey(entry);

    if (!code || !TRANSCRIPTION_LANGUAGE_CODES.has(code)) {
      throw new TypeError(
        "Unsupported transcription language code."
      );
    }

    if (!result.includes(code)) {
      result.push(code);
    }
  }

  return result;
}

function normalizeDispatcherProfile(profile) {
  if (!profile || typeof profile !== "object" || Array.isArray(profile)) {
    throw new TypeError("Dispatcher profile must be an object.");
  }

  const primaryLanguage = normalizeLanguageCode(profile.primaryLanguage);
  if (!primaryLanguage) {
    throw new TypeError("Dispatcher primaryLanguage must be a valid language code.");
  }

  const supportedInput = profile.supportedLanguages === undefined
    ? []
    : profile.supportedLanguages;
  if (!Array.isArray(supportedInput)) {
    throw new TypeError("Dispatcher supportedLanguages must be an array.");
  }

  const supportedLanguages = [];
  const seen = new Set();
  for (const value of supportedInput) {
    const language = normalizeLanguageCode(value);
    if (!language) {
      throw new TypeError("Every supported language must be a valid language code.");
    }

    const key = getLanguageKey(language);
    if (!seen.has(key)) {
      seen.add(key);
      supportedLanguages.push(language);
    }
  }

  return {
    primaryLanguage,
    supportedLanguages,
    transcriptionLanguages:
      normalizeTranscriptionLanguages(
        profile.transcriptionLanguages
      )
  };
}

function normalizeStabilizationOptions(options) {
  const stabilization = options.stabilization || options;
  const normalized = {
    windowSize: stabilization.windowSize === undefined
      ? DEFAULT_STABILIZATION.windowSize
      : stabilization.windowSize,
    minimumVotes: stabilization.minimumVotes === undefined
      ? DEFAULT_STABILIZATION.minimumVotes
      : stabilization.minimumVotes,
    minimumShare: stabilization.minimumShare === undefined
      ? DEFAULT_STABILIZATION.minimumShare
      : stabilization.minimumShare
  };

  if (
    !Number.isInteger(normalized.windowSize)
    || normalized.windowSize < 1
    || !Number.isInteger(normalized.minimumVotes)
    || normalized.minimumVotes < 1
    || normalized.minimumVotes > normalized.windowSize
    || typeof normalized.minimumShare !== "number"
    || !Number.isFinite(normalized.minimumShare)
    || normalized.minimumShare <= 0
    || normalized.minimumShare > 1
  ) {
    throw new TypeError("Invalid language stabilization thresholds.");
  }

  return normalized;
}

function createSpeakerState() {
  return {
    currentUtteranceLanguage: null,
    stabilizedLanguage: null,
    provisionalLanguage: null,
    manualOverride: null,
    finalLanguageVotes: []
  };
}

function hasMeaningfulText(text) {
  return typeof text === "string" && /[\p{L}\p{N}]/u.test(text);
}

function detectLanguage(transcription) {
  const directLanguage = normalizeLanguageCode(transcription.language);
  if (directLanguage) {
    return directLanguage;
  }

  if (Array.isArray(transcription.languages)) {
    for (const language of transcription.languages) {
      const normalized = normalizeLanguageCode(language);
      if (normalized) {
        return normalized;
      }
    }
  }

  if (!Array.isArray(transcription.words)) {
    return null;
  }

  const counts = new Map();
  for (const word of transcription.words) {
    const language = normalizeLanguageCode(word && word.language);
    const key = getLanguageKey(language);
    if (key) {
      const existing = counts.get(key);
      counts.set(key, {
        count: existing ? existing.count + 1 : 1,
        language
      });
    }
  }

  let dominant = null;
  for (const candidate of counts.values()) {
    if (!dominant || candidate.count > dominant.count) {
      dominant = candidate;
    }
  }
  return dominant ? dominant.language : null;
}

function getCommunicationLanguage(speakerState) {
  if (speakerState.manualOverride) {
    return {
      language: speakerState.manualOverride,
      basis: "manual_override"
    };
  }
  if (speakerState.stabilizedLanguage) {
    return {
      language: speakerState.stabilizedLanguage,
      basis: "stabilized"
    };
  }
  if (speakerState.provisionalLanguage) {
    return {
      language: speakerState.provisionalLanguage,
      basis: "provisional"
    };
  }
  return { language: null, basis: "unknown" };
}

function createLanguageService(options = {}) {
  const thresholds = normalizeStabilizationOptions(options);
  const fixedLanguage = options.fixedLanguage === undefined
    ? null
    : normalizeLanguageCode(options.fixedLanguage);
  if (options.fixedLanguage !== undefined && !fixedLanguage) {
    throw new TypeError("fixedLanguage must be a valid language code.");
  }
  const maxPendingUtterances = options.maxPendingUtterances === undefined
    ? DEFAULT_MAX_PENDING_UTTERANCES
    : options.maxPendingUtterances;
  const maxFinalDedupeEntries = options.maxFinalDedupeEntries === undefined
    ? DEFAULT_MAX_FINAL_DEDUPE_ENTRIES
    : options.maxFinalDedupeEntries;
  if (
    !Number.isInteger(maxPendingUtterances)
    || maxPendingUtterances < 1
    || !Number.isInteger(maxFinalDedupeEntries)
    || maxFinalDedupeEntries < 1
  ) {
    throw new TypeError("Language service cache limits must be positive integers.");
  }
  const sessions = new Map();
  let nextTranscriptId = 1;

  function getSession(sessionId) {
    if (typeof sessionId !== "string" || sessionId.trim() === "") {
      throw new TypeError("sessionId must be a non-empty string.");
    }

    let session = sessions.get(sessionId);
    if (!session) {
      session = {
        sessionId,
        dispatcherProfile: fixedLanguage
          ? {
            primaryLanguage: fixedLanguage,
            supportedLanguages: [fixedLanguage],
            transcriptionLanguages: []
          }
          : null,
        speakers: new Map(),
        pendingUtterances: new Map(),
        latestUtterances: new Map(),
        finalTranscriptsByKey: new Map()
      };
      sessions.set(sessionId, session);
    }
    return session;
  }

  function getSpeakerState(session, speaker) {
    if (!SPEAKERS.has(speaker)) {
      throw new TypeError('speaker must be "dispatcher" or "citizen".');
    }

    let speakerState = session.speakers.get(speaker);
    if (!speakerState) {
      speakerState = createSpeakerState();
      if (fixedLanguage) {
        speakerState.manualOverride = fixedLanguage;
      }
      session.speakers.set(speaker, speakerState);
    }
    return speakerState;
  }

  function snapshotSpeaker(session, speaker) {
    const speakerState = getSpeakerState(session, speaker);
    const communication = getCommunicationLanguage(speakerState);
    return {
      speaker,
      currentUtteranceLanguage: speakerState.currentUtteranceLanguage,
      stabilizedCommunicationLanguage: speakerState.stabilizedLanguage,
      provisionalCommunicationLanguage: speakerState.provisionalLanguage,
      manualOverride: speakerState.manualOverride,
      communicationLanguage: communication.language,
      communicationLanguageBasis: communication.basis
    };
  }

  function snapshotSession(session) {
    return {
      sessionId: session.sessionId,
      dispatcherProfile: session.dispatcherProfile
        ? {
          primaryLanguage: session.dispatcherProfile.primaryLanguage,
          supportedLanguages: [...session.dispatcherProfile.supportedLanguages],
          transcriptionLanguages: [...session.dispatcherProfile.transcriptionLanguages]
        }
        : null,
      speakers: {
        dispatcher: snapshotSpeaker(session, "dispatcher"),
        citizen: snapshotSpeaker(session, "citizen")
      },
      stabilization: { ...thresholds },
      pendingUtteranceCount: session.pendingUtterances.size,
      finalDedupeEntryCount: session.finalTranscriptsByKey.size
    };
  }

  function addPendingUtterance(session, utterance) {
    let evictedUpdate = null;
    if (
      !session.pendingUtterances.has(utterance.transcriptId)
      && session.pendingUtterances.size >= maxPendingUtterances
    ) {
      const oldest = session.pendingUtterances.values().next().value;
      if (oldest) {
        session.pendingUtterances.delete(oldest.transcriptId);
        oldest.routing = oldest.routing.status === "pending"
          ? {
            ...oldest.routing,
            reason: "pending_capacity_exceeded"
          }
          : {
            ...oldest.routing,
            ttsRequired: false,
            ttsStatus: "target_stabilization_capacity_exceeded"
          };
        oldest.lastRouteSignature = routeSignature(oldest.routing);
        evictedUpdate = makeRoutingUpdate(session, oldest, oldest.routing);
      }
    }

    session.pendingUtterances.set(utterance.transcriptId, utterance);
    return evictedUpdate;
  }

  function rememberFinalTranscript(session, key, result) {
    session.finalTranscriptsByKey.set(key, {
      ...result,
      routingUpdates: []
    });
    while (session.finalTranscriptsByKey.size > maxFinalDedupeEntries) {
      const oldestKey = session.finalTranscriptsByKey.keys().next().value;
      session.finalTranscriptsByKey.delete(oldestKey);
    }
  }

  function recordFinalLanguage(speakerState, language) {
    speakerState.finalLanguageVotes.push(language);
    if (speakerState.finalLanguageVotes.length > thresholds.windowSize) {
      speakerState.finalLanguageVotes.shift();
    }

    if (!speakerState.stabilizedLanguage && !speakerState.provisionalLanguage) {
      speakerState.provisionalLanguage = language;
    }

    const counts = new Map();
    for (const vote of speakerState.finalLanguageVotes) {
      const key = getLanguageKey(vote);
      const entry = counts.get(key);
      counts.set(key, {
        count: entry ? entry.count + 1 : 1,
        latestLanguage: vote
      });
    }

    let candidate = null;
    let tied = false;
    for (const [key, entry] of counts) {
      if (!candidate || entry.count > candidate.count) {
        candidate = { key, ...entry };
        tied = false;
      } else if (entry.count === candidate.count) {
        tied = true;
      }
    }

    if (
      !candidate
      || tied
      || candidate.count < thresholds.minimumVotes
      || candidate.count / speakerState.finalLanguageVotes.length < thresholds.minimumShare
    ) {
      return false;
    }

    if (getLanguageKey(speakerState.stabilizedLanguage) === candidate.key) {
      return false;
    }

    speakerState.stabilizedLanguage = candidate.latestLanguage;
    speakerState.provisionalLanguage = null;
    return true;
  }

  function evaluateRoute(session, utterance, allowCommunicationFallback) {
    const speakerState = getSpeakerState(session, utterance.speaker);
    const override = speakerState.manualOverride;
    let sourceLanguage = override || utterance.detectedLanguage;
    let sourceLanguageBasis = override
      ? "manual_override"
      : utterance.detectedLanguage
        ? "current_utterance"
        : "unknown";

    if (!sourceLanguage && allowCommunicationFallback) {
      const communication = getCommunicationLanguage(speakerState);
      sourceLanguage = communication.language;
      sourceLanguageBasis = communication.basis === "unknown"
        ? "unknown"
        : `${communication.basis}_fallback`;
    }

    const pending = (reason) => ({
      status: "pending",
      reason,
      sourceLanguage,
      sourceLanguageBasis,
      targetLanguage: null,
      targetLanguageBasis: "unknown",
      translationRequired: null,
      translationTargetLanguage: null,
      translationRequestKey: null,
      ttsRequired: null,
      ttsStatus: "pending_language"
    });

    if (utterance.speaker === "citizen") {
      const profile = session.dispatcherProfile;
      if (!sourceLanguage) {
        return pending("source_language_unknown");
      }
      if (!profile || !profile.primaryLanguage) {
        return pending("dispatcher_profile_missing");
      }

      const isSupported = languagesMatch(sourceLanguage, profile.primaryLanguage)
        || profile.supportedLanguages.some((language) => languagesMatch(sourceLanguage, language));
      if (isSupported) {
        return {
          status: "original_supported",
          reason: "dispatcher_understands_source_language",
          sourceLanguage,
          sourceLanguageBasis,
          targetLanguage: null,
          targetLanguageBasis: "not_needed",
          translationRequired: false,
          translationTargetLanguage: null,
          translationRequestKey: null,
          ttsRequired: false,
          ttsStatus: "not_applicable"
        };
      }

      return {
        status: "translation_required",
        reason: "source_language_not_supported_by_dispatcher",
        sourceLanguage,
        sourceLanguageBasis,
        targetLanguage: profile.primaryLanguage,
        targetLanguageBasis: "dispatcher_primary",
        translationRequired: true,
        translationTargetLanguage: profile.primaryLanguage,
        translationRequestKey: `${session.sessionId}:${utterance.transcriptId}:${getLanguageKey(profile.primaryLanguage)}`,
        ttsRequired: false,
        ttsStatus: "not_applicable"
      };
    }

    if (utterance.speaker !== "dispatcher") {
      throw new TypeError('speaker must be "dispatcher" or "citizen".');
    }

    const citizenState = getSpeakerState(session, "citizen");
    const citizenCommunication = getCommunicationLanguage(citizenState);
    if (!sourceLanguage) {
      return pending("source_language_unknown");
    }
    if (!citizenCommunication.language) {
      return pending("citizen_language_unknown");
    }

    if (languagesMatch(sourceLanguage, citizenCommunication.language)) {
      return {
        status: "original_supported",
        reason: "dispatcher_and_citizen_languages_match",
        sourceLanguage,
        sourceLanguageBasis,
        targetLanguage: citizenCommunication.language,
        targetLanguageBasis: citizenCommunication.basis,
        translationRequired: false,
        translationTargetLanguage: null,
        translationRequestKey: null,
        ttsRequired: false,
        ttsStatus: "not_applicable"
      };
    }

    const targetIsCertain = citizenCommunication.basis === "stabilized"
      || citizenCommunication.basis === "manual_override";
    return {
      status: "translation_required",
      reason: "dispatcher_language_differs_from_citizen",
      sourceLanguage,
      sourceLanguageBasis,
      targetLanguage: citizenCommunication.language,
      targetLanguageBasis: citizenCommunication.basis,
      translationRequired: true,
      translationTargetLanguage: citizenCommunication.language,
      translationRequestKey: `${session.sessionId}:${utterance.transcriptId}:${getLanguageKey(citizenCommunication.language)}`,
      ttsRequired: targetIsCertain,
      ttsStatus: targetIsCertain ? "required" : "waiting_for_stable_target"
    };
  }

  function routeSignature(route) {
    return JSON.stringify([
      route.status,
      route.reason,
      route.sourceLanguage,
      route.sourceLanguageBasis,
      route.targetLanguage,
      route.targetLanguageBasis,
      route.translationRequired,
      route.translationTargetLanguage,
      route.translationRequestKey,
      route.ttsRequired,
      route.ttsStatus
    ]);
  }

  function makeRoutingUpdate(session, utterance, route) {
    return {
      sessionId: session.sessionId,
      speaker: utterance.speaker,
      transcriptId: utterance.transcriptId,
      originalText: utterance.originalText,
      text: utterance.originalText,
      isFinal: true,
      speechFinal: utterance.speechFinal,
      routing: route,
      languageState: snapshotSpeaker(session, utterance.speaker),
      routingUpdate: true
    };
  }

  function updateUtteranceRoute(session, utterance, allowCommunicationFallback) {
    const route = evaluateRoute(session, utterance, allowCommunicationFallback);
    const signature = routeSignature(route);
    const changed = signature !== utterance.lastRouteSignature;
    utterance.routing = route;
    utterance.lastRouteSignature = signature;

    const stillPending = route.status === "pending"
      || route.ttsStatus === "waiting_for_stable_target";
    let evictedUpdate = null;
    if (stillPending) {
      evictedUpdate = addPendingUtterance(session, utterance);
    } else {
      session.pendingUtterances.delete(utterance.transcriptId);
    }

    return [
      evictedUpdate,
      changed ? makeRoutingUpdate(session, utterance, route) : null
    ].filter(Boolean);
  }

  function reevaluatePending(session, excludedTranscriptId = null) {
    const updates = [];
    for (const utterance of session.pendingUtterances.values()) {
      if (utterance.transcriptId === excludedTranscriptId) {
        continue;
      }

      updates.push(...updateUtteranceRoute(session, utterance, true));
    }
    return updates;
  }

  function reevaluateLatestUtterances(session) {
    const updates = [];
    for (const utterance of session.latestUtterances.values()) {
      updates.push(...updateUtteranceRoute(session, utterance, true));
    }
    return updates;
  }

  function setDispatcherProfile(sessionId, profile) {
    const session = getSession(sessionId);
    const normalized = normalizeDispatcherProfile(profile);
    if (
      fixedLanguage &&
      (
        !languagesMatch(normalized.primaryLanguage, fixedLanguage) ||
        normalized.supportedLanguages.some(
          (language) => !languagesMatch(language, fixedLanguage)
        ) ||
        normalized.transcriptionLanguages.length > 0
      )
    ) {
      throw new TypeError("This session supports English only.");
    }
    session.dispatcherProfile = fixedLanguage
      ? {
        primaryLanguage: fixedLanguage,
        supportedLanguages: [fixedLanguage],
        transcriptionLanguages: []
      }
      : normalized;
    const pendingUpdates = reevaluatePending(session);
    const latestUpdates = reevaluateLatestUtterances(session);
    const emittedIds = new Set();
    const routingUpdates = [...pendingUpdates, ...latestUpdates].filter((update) => {
      if (emittedIds.has(update.transcriptId)) {
        return false;
      }
      emittedIds.add(update.transcriptId);
      return true;
    });

    return {
      dispatcherProfile: {
        primaryLanguage: session.dispatcherProfile.primaryLanguage,
        supportedLanguages: [...session.dispatcherProfile.supportedLanguages],
        transcriptionLanguages: [...session.dispatcherProfile.transcriptionLanguages]
      },
      sessionState: snapshotSession(session),
      routingUpdates
    };
  }

  function getDeepgramLanguageHints(sessionId, speaker) {
    if (!SPEAKERS.has(speaker)) {
      throw new TypeError(
        'speaker must be "dispatcher" or "citizen".'
      );
    }

    if (fixedLanguage || speaker === "citizen") {
      return [];
    }

    const session = getSession(sessionId);

    if (!session.dispatcherProfile) {
      return [];
    }

    return [
      ...session.dispatcherProfile.transcriptionLanguages
    ];
  }

  function updateTranscription(sessionId, speaker, transcription) {
    if (!transcription || typeof transcription !== "object") {
      throw new TypeError("Transcription must be an object.");
    }

    const session = getSession(sessionId);
    const speakerState = getSpeakerState(session, speaker);
    const originalText = typeof transcription.text === "string" ? transcription.text : "";
    const meaningful = hasMeaningfulText(originalText);
    const detectedLanguage = meaningful
      ? fixedLanguage || detectLanguage(transcription)
      : null;
    const isFinal = transcription.isFinal === true;
    const streamId = typeof transcription.streamId === "string"
      ? transcription.streamId
      : null;
    const finalDedupeKey = isFinal
      && meaningful
      && streamId
      && Number.isFinite(transcription.start)
      && Number.isFinite(transcription.duration)
      ? JSON.stringify([
        speaker,
        streamId,
        transcription.providerEpoch ?? 0,
        transcription.start,
        transcription.duration,
        originalText
      ])
      : null;

    if (finalDedupeKey && session.finalTranscriptsByKey.has(finalDedupeKey)) {
      const previous = session.finalTranscriptsByKey.get(finalDedupeKey);
      return {
        ...previous,
        languageState: snapshotSpeaker(session, speaker),
        duplicate: true,
        routingUpdates: []
      };
    }

    speakerState.currentUtteranceLanguage = detectedLanguage;
    const transcriptId = isFinal && meaningful
      ? `${speaker}-${nextTranscriptId++}`
      : null;

    if (isFinal && meaningful && detectedLanguage) {
      recordFinalLanguage(speakerState, detectedLanguage);
    }

    let routing;
    let utterance = null;
    const capacityUpdates = [];
    if (isFinal && meaningful) {
      utterance = {
        transcriptId,
        speaker,
        originalText,
        detectedLanguage,
        speechFinal: transcription.speechFinal === true,
        lastRouteSignature: null,
        routing: null
      };
      session.latestUtterances.set(speaker, utterance);
      routing = evaluateRoute(session, utterance, false);
      utterance.routing = routing;
      utterance.lastRouteSignature = routeSignature(routing);
      if (routing.status === "pending" || routing.ttsStatus === "waiting_for_stable_target") {
        const capacityUpdate = addPendingUtterance(session, utterance);
        if (capacityUpdate) {
          capacityUpdates.push(capacityUpdate);
        }
      }
    } else {
      routing = {
        status: isFinal && !meaningful ? "ignored_empty" : "awaiting_final",
        reason: isFinal && !meaningful ? "empty_transcript" : "interim_result",
        sourceLanguage: detectedLanguage,
        translationRequired: null,
        translationTargetLanguage: null,
        translationRequestKey: null,
        ttsRequired: null,
        ttsStatus: "not_applicable"
      };
    }

    const routingUpdates = [
      ...capacityUpdates,
      ...reevaluatePending(session, transcriptId)
    ];
    const result = {
      sessionId,
      speaker,
      transcriptId,
      originalText,
      detectedLanguage,
      languageState: snapshotSpeaker(session, speaker),
      dispatcherProfile: session.dispatcherProfile
        ? {
          primaryLanguage: session.dispatcherProfile.primaryLanguage,
          supportedLanguages: [...session.dispatcherProfile.supportedLanguages],
          transcriptionLanguages: [...session.dispatcherProfile.transcriptionLanguages]
        }
        : null,
      routing,
      routingUpdates
    };
    if (finalDedupeKey) {
      rememberFinalTranscript(session, finalDedupeKey, result);
    }
    return result;
  }

  function overrideLanguage(sessionId, speaker, language) {
    const session = getSession(sessionId);
    const speakerState = getSpeakerState(session, speaker);
    if (
      fixedLanguage &&
      language !== null &&
      !(typeof language === "string" && language.trim() === "") &&
      !languagesMatch(language, fixedLanguage)
    ) {
      throw new TypeError("This session supports English only.");
    }
    if (language === null || (typeof language === "string" && language.trim() === "")) {
      speakerState.manualOverride = null;
    } else {
      const normalized = normalizeLanguageCode(language);
      if (!normalized) {
        throw new TypeError("Override language must be a valid language code or empty.");
      }
      speakerState.manualOverride = normalized;
    }

    const pendingUpdates = reevaluatePending(session);
    const latestUpdates = reevaluateLatestUtterances(session);
    const emittedIds = new Set();
    const routingUpdates = [...pendingUpdates, ...latestUpdates].filter((update) => {
      if (emittedIds.has(update.transcriptId)) {
        return false;
      }
      emittedIds.add(update.transcriptId);
      return true;
    });

    return {
      languageState: snapshotSpeaker(session, speaker),
      sessionState: snapshotSession(session),
      routingUpdates
    };
  }

  function getSessionState(sessionId) {
    return snapshotSession(getSession(sessionId));
  }

  function cleanupSession(sessionId) {
    return sessions.delete(sessionId);
  }

  return {
    setDispatcherProfile,
    getDeepgramLanguageHints,
    updateTranscription,
    overrideLanguage,
    getSessionState,
    cleanupSession
  };
}

module.exports = {
  transcriptionLanguageCodes: Object.freeze([...TRANSCRIPTION_LANGUAGE_CODES]),
  DEFAULT_STABILIZATION,
  createLanguageService,
  normalizeLanguageCode,
  languagesMatch
};
