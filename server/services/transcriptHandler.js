const { randomUUID } = require("crypto");

const { addMessage, clearHistory } = require("./contextService");
const { analyzeInstruction } = require("./aiService");

const SPEAKERS = new Set(["dispatcher", "citizen"]);
const MAX_RECENT_EVENT_FINGERPRINTS = 512;
const MAX_PENDING_UTTERANCES = 6;
const MAX_PENDING_SEGMENTS = 24;
const MAX_PENDING_CHARACTERS = 3200;
const PENDING_CONTEXT_TTL_MS = 15000;
const MAX_ANALYSIS_ATTEMPTS = 4;
const ANALYSIS_DEADLINE_MS = 10000;
const sessionBuffers = new Map();

// Pending grounding expires after 15 seconds and is bounded to 6 utterances,
// 24 segments, and 3200 characters; terminal results and cleanup clear it.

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
    contextRevision: 0,
    activeInstruction: null,
    pendingDispatcherMessages: [],
    analysisJob: null,
    speakers: {
      dispatcher: createSpeakerBuffer(),
      citizen: createSpeakerBuffer()
    },
    pendingNegation: false,
    negativeIds: new Set(),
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

function getPendingSegmentCount(state) {
  return state.pendingDispatcherMessages.reduce(
    (count, message) => count + message.segments.length,
    0
  );
}

function getPendingCharacterCount(state) {
  return state.pendingDispatcherMessages.reduce(
    (count, message) =>
      count + message.segments.reduce(
        (segmentCount, segment, index) =>
          segmentCount + segment.text.length + (index === 0 ? 0 : 1),
        0
      ),
    0
  );
}

function prunePendingDispatcherMessages(state, now = Date.now()) {
  while (
    state.pendingDispatcherMessages.length > 0 &&
    now - state.pendingDispatcherMessages[0].addedAt >= PENDING_CONTEXT_TTL_MS
  ) {
    state.pendingDispatcherMessages.shift();
  }

  while (
    state.pendingDispatcherMessages.length > MAX_PENDING_UTTERANCES ||
    getPendingSegmentCount(state) > MAX_PENDING_SEGMENTS ||
    getPendingCharacterCount(state) > MAX_PENDING_CHARACTERS
  ) {
    state.pendingDispatcherMessages.shift();
  }
}

function appendPendingDispatcherMessage(state, segments) {
  prunePendingDispatcherMessages(state);
  state.pendingDispatcherMessages.push({
    addedAt: Date.now(),
    segments: segments.map(({ transcriptId, text }) => ({
      transcriptId,
      text
    }))
  });
  prunePendingDispatcherMessages(state);
}

function getPendingGroundingSegments(state) {
  prunePendingDispatcherMessages(state);
  return state.pendingDispatcherMessages.flatMap((message) =>
    message.segments.map((segment) => ({ ...segment }))
  );
}

function sameGroundingSegments(first, second) {
  return (
    first.length === second.length &&
    first.every(
      (segment, index) =>
        segment.transcriptId === second[index].transcriptId &&
        segment.text === second[index].text
    )
  );
}

function settleAnalysisWaiter(waiter, result, error) {
  if (!waiter || waiter.settled) {
    return;
  }
  waiter.settled = true;
  if (error) {
    waiter.reject(error);
  } else {
    waiter.resolve(result);
  }
}

function createStaleAnalysisResult(sessionId) {
  return createResult(sessionId, "INCOMPLETE", "STALE_ANALYSIS");
}

function applyAnalysisResult(sessionId, state, analysis) {
  if (analysis.status === "MATCH" && typeof analysis.text === "string") {
    const result = createInstructionResult(
      sessionId,
      state,
      analysis.text,
      analysis.transcriptIds
    );
    state.pendingDispatcherMessages = [];
    return result;
  }

  if (analysis.status === "CANCELLED") {
    const result = cancelActiveInstruction(
      sessionId,
      state,
      analysis.transcriptIds
    );
    state.pendingDispatcherMessages = [];
    return result;
  }

  if (analysis.status === "NO_MATCH") {
    state.pendingDispatcherMessages = [];
    return createResult(sessionId, analysis.status);
  }

  if (analysis.status === "INCOMPLETE") {
    return createResult(sessionId, analysis.status);
  }

  throw new Error("AI analysis returned an unsupported status");
}

async function runAnalysisJob(sessionId, state, job) {
  try {
    for (let attempt = 0; attempt < MAX_ANALYSIS_ATTEMPTS; attempt += 1) {
      if (
        sessionBuffers.get(sessionId) !== state ||
        state.analysisJob !== job ||
        job.cancelled
      ) {
        settleAnalysisWaiter(
          job.latestWaiter,
          createStaleAnalysisResult(sessionId)
        );
        return;
      }

      const remainingMs = job.deadlineAt - Date.now();
      if (remainingMs <= 0 || job.deadlineExceeded) {
        settleAnalysisWaiter(
          job.latestWaiter,
          createResult(sessionId, "INCOMPLETE", "ANALYSIS_INCOMPLETE")
        );
        return;
      }

      const requestContextRevision = state.contextRevision;
      const requestRevision = state.revision;
      const groundingSegments = getPendingGroundingSegments(state);
      if (groundingSegments.length === 0) {
        settleAnalysisWaiter(
          job.latestWaiter,
          createResult(sessionId, "INCOMPLETE", "ANALYSIS_INCOMPLETE")
        );
        return;
      }

      const requestController = new AbortController();
      const abortRequestForJobEnd = () => requestController.abort();
      job.abortController.signal.addEventListener(
        "abort",
        abortRequestForJobEnd,
        { once: true }
      );
      job.currentRequestController = requestController;

      const analysisPromise = analyzeInstruction(sessionId, {
        groundingSegments,
        signal: requestController.signal,
        timeoutMs: remainingMs
      }).then(
        (analysis) => ({ kind: "analysis", analysis }),
        (error) => ({ kind: "error", error })
      );
      const outcome = await Promise.race([
        analysisPromise,
        job.deadlinePromise.then(() => ({ kind: "deadline" }))
      ]);
      job.abortController.signal.removeEventListener(
        "abort",
        abortRequestForJobEnd
      );
      if (job.currentRequestController === requestController) {
        job.currentRequestController = null;
      }

      if (
        sessionBuffers.get(sessionId) !== state ||
        state.analysisJob !== job ||
        job.cancelled
      ) {
        settleAnalysisWaiter(
          job.latestWaiter,
          createStaleAnalysisResult(sessionId)
        );
        return;
      }

      if (
        outcome.kind === "deadline" ||
        job.deadlineExceeded ||
        Date.now() >= job.deadlineAt
      ) {
        job.deadlineExceeded = true;
        requestController.abort();
        settleAnalysisWaiter(
          job.latestWaiter,
          createResult(sessionId, "INCOMPLETE", "ANALYSIS_INCOMPLETE")
        );
        return;
      }

      if (outcome.kind === "error") {
        if (
          outcome.error.code === "STALE_CONTEXT" ||
          (outcome.error.code === "REQUEST_ABORTED" &&
            state.contextRevision !== requestContextRevision)
        ) {
          if (state.contextRevision !== requestContextRevision) {
            continue;
          }
          settleAnalysisWaiter(
            job.latestWaiter,
            createStaleAnalysisResult(sessionId)
          );
          return;
        }
        settleAnalysisWaiter(job.latestWaiter, undefined, outcome.error);
        return;
      }

      if (state.contextRevision !== requestContextRevision) {
        continue;
      }
      if (state.revision !== requestRevision) {
        settleAnalysisWaiter(
          job.latestWaiter,
          createStaleAnalysisResult(sessionId)
        );
        return;
      }

      const currentGroundingSegments = getPendingGroundingSegments(state);
      if (!sameGroundingSegments(groundingSegments, currentGroundingSegments)) {
        if (currentGroundingSegments.length === 0) {
          settleAnalysisWaiter(
            job.latestWaiter,
            createResult(sessionId, "INCOMPLETE", "ANALYSIS_INCOMPLETE")
          );
          return;
        }
        continue;
      }

      const result = applyAnalysisResult(sessionId, state, outcome.analysis);
      settleAnalysisWaiter(job.latestWaiter, result);
      return;
    }

    settleAnalysisWaiter(
      job.latestWaiter,
      createResult(sessionId, "INCOMPLETE", "ANALYSIS_INCOMPLETE")
    );
  } catch (error) {
    settleAnalysisWaiter(job.latestWaiter, undefined, error);
  } finally {
    if (state.analysisJob === job) {
      state.analysisJob = null;
    }
    clearTimeout(job.deadlineTimer);
    job.abortController.abort();
  }
}

function requestAnalysis(sessionId, state) {
  return new Promise((resolve, reject) => {
    const waiter = { resolve, reject, settled: false };
    if (state.analysisJob) {
      settleAnalysisWaiter(
        state.analysisJob.latestWaiter,
        createStaleAnalysisResult(sessionId)
      );
      state.analysisJob.latestWaiter = waiter;
      return;
    }

    const job = {
      latestWaiter: waiter,
      cancelled: false,
      deadlineAt: Date.now() + ANALYSIS_DEADLINE_MS,
      deadlineExceeded: false,
      abortController: new AbortController(),
      currentRequestController: null
    };
    job.deadlinePromise = new Promise((resolveDeadline) => {
      job.resolveDeadline = resolveDeadline;
      job.deadlineTimer = setTimeout(() => {
        job.deadlineExceeded = true;
        job.currentRequestController?.abort();
        resolveDeadline();
      }, ANALYSIS_DEADLINE_MS);
      if (typeof job.deadlineTimer.unref === "function") {
        job.deadlineTimer.unref();
      }
    });
    state.analysisJob = job;
    void runAnalysisJob(sessionId, state, job);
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

function markNegativeSources(state, utteranceText, ids) {
  // Never turn a negative source into an affirmative visual, even when the
  // analyzer returns only the verb from the second half of a broken sentence.
  const normalized = utteranceText.toLowerCase().replace(/[\u0591-\u05c7]/g, "")
    .replace(/[’‘]/g, "'").replace(/[^\p{L}'\s]/gu, " ").trim();
  const negative = state.pendingNegation ||
    /(?:^|\s)(?:לא|אסור|not|never|don't|dont|no)(?:\s|$)/u.test(normalized) ||
    /(?:^|\s)אל(?:$|\s+ת)/u.test(normalized);
  state.pendingNegation = /(?:^|\s)(?:אל|לא|אסור|אל\s+תעש[הוי]|don't|dont|never|not|do\s+not\s+do)$/u.test(normalized);
  if (!negative) return;
  for (const id of ids) state.negativeIds.add(id);
  while (state.negativeIds.size > MAX_RECENT_EVENT_FINGERPRINTS) {
    state.negativeIds.delete(state.negativeIds.values().next().value);
  }
}

function createInstructionResult(sessionId, state, text, transcriptIds) {
  if (transcriptIds.some(id => state.negativeIds.has(id))) {
    return createResult(sessionId, "NO_MATCH", "NEGATED_SOURCE");
  }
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
      text: activeInstruction.text
    };
  }

  const instruction = {
    sessionId,
    instructionId: randomUUID(),
    transcriptIds: [...transcriptIds],
    text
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

  const state = sessionBuffers.get(sessionId);
  if (state?.analysisJob) {
    state.analysisJob.cancelled = true;
    state.analysisJob.abortController.abort();
    state.analysisJob.currentRequestController?.abort();
    clearTimeout(state.analysisJob.deadlineTimer);
    state.analysisJob.resolveDeadline();
    settleAnalysisWaiter(
      state.analysisJob.latestWaiter,
      createStaleAnalysisResult(sessionId)
    );
    state.analysisJob.latestWaiter = null;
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

  if (speaker === "dispatcher") markNegativeSources(state, utteranceText, transcriptIds);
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
  state.contextRevision += 1;
  state.analysisJob?.currentRequestController?.abort();

  if (speaker !== "dispatcher") {
    return createResult(sessionId, "INCOMPLETE", "AWAITING_DISPATCHER");
  }

  appendPendingDispatcherMessage(state, completedSegments);
  return requestAnalysis(sessionId, state);
}

module.exports = {
  handleTranscript,
  cleanupSession
};
