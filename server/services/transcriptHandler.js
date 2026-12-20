const { randomUUID } = require("crypto");

const { addMessage, clearHistory } = require("./contextService");
const { analyzeInstructionAndMatchMedia } = require("./aiService");
const {
  getMediaRecommendation,
  getPromptCatalog,
  loadMediaCatalog
} = require("./mediaCatalogService");

const SPEAKERS = new Set(["dispatcher", "citizen"]);
const MAX_RECENT_EVENT_FINGERPRINTS = 512;
const sessionBuffers = new Map();

function validateTranscript(transcript) {
  if (!transcript || typeof transcript !== "object" || Array.isArray(transcript)) {
    throw new TypeError("transcript must be an object");
  }

  if (
    typeof transcript.sessionId !== "string" ||
    transcript.sessionId.trim() === ""
  ) {
    throw new TypeError("transcript.sessionId must be a non-empty string");
  }

  if (!SPEAKERS.has(transcript.speaker)) {
    throw new TypeError(
      'transcript.speaker must be "dispatcher" or "citizen"'
    );
  }

  if (typeof transcript.text !== "string") {
    throw new TypeError("transcript.text must be a string");
  }

  if (
    transcript.isFinal &&
    (typeof transcript.transcriptId !== "string" ||
      transcript.transcriptId.trim() === "")
  ) {
    throw new TypeError(
      "Final transcript events must include a non-empty transcriptId"
    );
  }

  if (
    transcript.transcriptId !== undefined &&
    (typeof transcript.transcriptId !== "string" ||
      transcript.transcriptId.trim() === "")
  ) {
    throw new TypeError(
      "transcript.transcriptId must be a non-empty string when provided"
    );
  }

  if (
    typeof transcript.language !== "string" ||
    transcript.language.trim() === ""
  ) {
    throw new TypeError("transcript.language must be a non-empty string");
  }

  if (typeof transcript.isFinal !== "boolean") {
    throw new TypeError("transcript.isFinal must be a boolean");
  }

  if (typeof transcript.speechFinal !== "boolean") {
    throw new TypeError("transcript.speechFinal must be a boolean");
  }

  if (
    transcript.confidence !== null &&
    (typeof transcript.confidence !== "number" ||
      !Number.isFinite(transcript.confidence) ||
      transcript.confidence < 0 ||
      transcript.confidence > 1)
  ) {
    throw new TypeError("transcript.confidence must be null or a number from 0 to 1");
  }

  if (
    (typeof transcript.timestamp !== "string" ||
      transcript.timestamp.trim() === "") &&
    (typeof transcript.timestamp !== "number" ||
      !Number.isFinite(transcript.timestamp))
  ) {
    throw new TypeError(
      "transcript.timestamp must be a non-empty string or a finite number"
    );
  }

  if (
    transcript.isFinal &&
    !transcript.speechFinal &&
    transcript.text.trim() === ""
  ) {
    throw new TypeError(
      "Final transcript text can be empty only for a speech endpoint"
    );
  }
}

function createSpeakerBuffer() {
  return { text: "", segments: [] };
}

function createSessionBuffer() {
  return {
    revision: 0,
    activeInstruction: null,
    speakers: {
      dispatcher: createSpeakerBuffer(),
      citizen: createSpeakerBuffer()
    },
    seenTranscriptIds: new Set(),
    seenFingerprints: new Set(),
    fingerprintOrder: []
  };
}

function getSessionBuffer(sessionId) {
  let state = sessionBuffers.get(sessionId);
  if (!state) {
    state = createSessionBuffer();
    sessionBuffers.set(sessionId, state);
  }
  return state;
}

function getEventFingerprint(transcript) {
  return JSON.stringify([
    transcript.sessionId,
    transcript.transcriptId,
    transcript.speaker,
    transcript.text,
    transcript.language,
    transcript.isFinal,
    transcript.speechFinal,
    transcript.confidence,
    transcript.timestamp
  ]);
}

function registerEvent(state, transcript) {
  if (transcript.isFinal) {
    if (state.seenTranscriptIds.has(transcript.transcriptId)) {
      return false;
    }
    state.seenTranscriptIds.add(transcript.transcriptId);
    return true;
  }

  const fingerprint = getEventFingerprint(transcript);
  if (state.seenFingerprints.has(fingerprint)) {
    return false;
  }

  state.seenFingerprints.add(fingerprint);
  state.fingerprintOrder.push(fingerprint);
  if (state.fingerprintOrder.length > MAX_RECENT_EVENT_FINGERPRINTS) {
    const oldestFingerprint = state.fingerprintOrder.shift();
    state.seenFingerprints.delete(oldestFingerprint);
  }
  return true;
}

function appendSegment(buffer, transcript) {
  const segmentText = transcript.text.trim();
  if (segmentText === "") {
    return;
  }

  if (buffer.text === "") {
    buffer.text = segmentText;
  } else if (/^[,.;:!?]/.test(segmentText)) {
    buffer.text += segmentText;
  } else {
    buffer.text += ` ${segmentText}`;
  }

  buffer.segments.push({
    transcriptId: transcript.transcriptId,
    text: segmentText,
    language: transcript.language,
    confidence: transcript.confidence
  });
}

function createResult(sessionId, status, reason) {
  const result = { sessionId, status };
  if (reason) {
    result.reason = reason;
  }
  return result;
}

function normalizeInstructionText(text) {
  return text
    .normalize("NFKC")
    .trim()
    .replace(/\s+/g, " ")
    .replace(/[.!?。؟]+$/u, "")
    .toLowerCase();
}

function createInstructionResult(
  sessionId,
  state,
  text,
  transcriptIds,
  mediaRecommendation
) {
  const activeInstruction = state.activeInstruction;
  if (
    activeInstruction &&
    normalizeInstructionText(activeInstruction.text) ===
      normalizeInstructionText(text)
  ) {
    return {
      sessionId,
      status: "MATCH",
      instructionId: activeInstruction.instructionId,
      transcriptIds: [...activeInstruction.transcriptIds],
      text: activeInstruction.text,
      mediaRecommendation: activeInstruction.mediaRecommendation
    };
  }

  const instructionId = randomUUID();
  const instruction = {
    sessionId,
    instructionId,
    transcriptIds: [...transcriptIds],
    text,
    mediaRecommendation: mediaRecommendation
      ? { ...mediaRecommendation, sessionId, instructionId }
      : null
  };
  state.activeInstruction = instruction;

  const result = { status: "MATCH", ...instruction };
  if (activeInstruction) {
    result.cancelledInstruction = {
      sessionId,
      instructionId: activeInstruction.instructionId,
      transcriptIds: [...activeInstruction.transcriptIds]
    };
    result.replacesInstructionId =
      result.cancelledInstruction.instructionId;
  }
  return result;
}

function cancelActiveInstruction(sessionId, state, cancellationTranscriptIds) {
  const cancelledInstruction = state.activeInstruction;
  state.activeInstruction = null;
  const result = { sessionId, status: "CANCELLED" };
  if (cancelledInstruction) {
    result.instructionId = cancelledInstruction.instructionId;
    result.transcriptIds = [...cancelledInstruction.transcriptIds];
  }
  result.cancellationTranscriptIds = [...cancellationTranscriptIds];
  return result;
}

function cleanupSession(sessionId) {
  if (typeof sessionId !== "string" || sessionId.trim() === "") {
    throw new TypeError("sessionId must be a non-empty string");
  }

  const removed = sessionBuffers.delete(sessionId);
  clearHistory(sessionId);
  return removed;
}

async function handleTranscript(transcript) {
  validateTranscript(transcript);

  const { sessionId, speaker } = transcript;
  const state = getSessionBuffer(sessionId);
  if (!registerEvent(state, transcript)) {
    return createResult(
      sessionId,
      "INCOMPLETE",
      "DUPLICATE_EVENT_IGNORED"
    );
  }

  state.revision += 1;
  if (!transcript.isFinal) {
    return createResult(sessionId, "INCOMPLETE", "INTERIM_EVENT_IGNORED");
  }

  const speakerBuffer = state.speakers[speaker];
  appendSegment(speakerBuffer, transcript);
  if (!transcript.speechFinal) {
    return createResult(
      sessionId,
      "INCOMPLETE",
      "AWAITING_SPEECH_ENDPOINT"
    );
  }

  const utteranceText = speakerBuffer.text.trim();
  const language =
    speakerBuffer.segments.length > 0
      ? speakerBuffer.segments[speakerBuffer.segments.length - 1].language
      : transcript.language;
  const confidenceValues = speakerBuffer.segments
    .map((segment) => segment.confidence)
    .filter((confidence) => typeof confidence === "number");
  const confidence =
    confidenceValues.length === 0
      ? null
      : confidenceValues.reduce((total, value) => total + value, 0) /
        confidenceValues.length;
  const completedSegments = speakerBuffer.segments;
  const transcriptIds = completedSegments.map(
    (segment) => segment.transcriptId
  );

  speakerBuffer.text = "";
  speakerBuffer.segments = [];

  if (utteranceText === "") {
    return createResult(sessionId, "INCOMPLETE", "EMPTY_SPEECH_ENDPOINT");
  }

  addMessage(sessionId, {
    speaker,
    text: utteranceText,
    language,
    confidence,
    timestamp: transcript.timestamp,
    speechFinal: true,
    transcriptIds,
    segments: completedSegments.map(({ transcriptId, text }) => ({
      transcriptId,
      text
    }))
  });

  if (speaker !== "dispatcher") {
    return createResult(sessionId, "INCOMPLETE", "AWAITING_DISPATCHER");
  }

  const analysisRevision = state.revision;
  let analysis;
  let catalog;
  try {
    catalog = loadMediaCatalog();
    analysis = await analyzeInstructionAndMatchMedia(
      sessionId,
      getPromptCatalog(catalog)
    );
  } catch (error) {
    if (error.code === "STALE_CONTEXT") {
      return createResult(sessionId, "INCOMPLETE", "STALE_ANALYSIS");
    }
    throw error;
  }

  if (
    sessionBuffers.get(sessionId) !== state ||
    state.revision !== analysisRevision
  ) {
    return createResult(sessionId, "INCOMPLETE", "STALE_ANALYSIS");
  }

  if (analysis.status === "MATCH" && typeof analysis.text === "string") {
    const mediaRecommendation = getMediaRecommendation(
      analysis.mediaId,
      catalog
    );
    return createInstructionResult(
      sessionId,
      state,
      analysis.text,
      analysis.transcriptIds,
      mediaRecommendation
    );
  }

  if (analysis.status === "CANCELLED") {
    return cancelActiveInstruction(
      sessionId,
      state,
      analysis.transcriptIds
    );
  }

  if (analysis.status === "NO_MATCH" || analysis.status === "INCOMPLETE") {
    return createResult(sessionId, analysis.status);
  }

  throw new Error("AI analysis returned an unsupported status");
}

module.exports = {
  handleTranscript,
  cleanupSession
};
