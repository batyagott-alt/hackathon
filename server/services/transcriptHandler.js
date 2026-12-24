const validatedAnalysis = require("./validatedAnalysis");
const { randomUUID } = require("crypto");

const { addMessage, clearHistory } = require("./contextService");
const { analyzeInstruction } = require("./aiService");

const { transferSelection } = require("./mediaSelection");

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

function normalizeNegationText(text) {
  return text
    .normalize("NFKC")
    .replace(/[\u0591-\u05c7]/gu, "")
    .replace(/[’‘]/gu, "'")
    .replace(/\.{2,}|…/gu, " ")
    .toLowerCase()
    .replace(/\s+/gu, " ")
    .trim();
}

function hasNegationCue(text) {
  return /(?:^|\s)(?:don't|dont|do not|not|never|no|can't|cannot|לא|אין|אסור)(?=\s|$)/u.test(
    normalizeNegationText(text)
  ) || /(?:^|\s)אל\s+ת\p{L}+/u.test(normalizeNegationText(text));
}

// Only a standalone backchannel can be skipped on the dispatcher side.
function isContextOnly(speaker, text) {
  const normalized = normalizeNegationText(text).replace(/[.!?]+$/u, "").trim();
  if (!normalized) return true;
  if (speaker === "dispatcher") {
    return /^(?:ok(?:ay)?|uh huh|mm hmm|thanks|thank you|i hear you|got it)$/u.test(normalized);
  }
  // A caller cannot issue a dispatcher instruction. Still invalidate the
  // snapshot on objections, corrections, refusals and changes of situation.
  if (/^(?:yes,? )?that's correct$/u.test(normalized)) return true;
  const refusal = /\b(?:no|not|never|cannot|\w+n't|cant|dont|wont|isnt|wasnt|didnt|couldnt|shouldnt|wouldnt|unable)\b/u;
  const correction = /\b(?:cancel|withdraw|revoke|disregard|forget|wait|hold|wrong|instead|actually|correct(?:ion)?|meant|rather|different|but|except)\b/u;
  const change = /\b(?:stop(?:ped|ping)?|chang(?:e|ed|ing)|already|finished|done|fell|fallen|falling|turned|turning|became|becoming|arriv(?:e|ed|ing)|came|coming|entered|entering|left|leaving)\b/u;
  const warning = /\b(?:unsafe|danger|help|emergency|worse|unconscious|unresponsive|bleeding|breathing|choking|pain|collapsed|passed out|locked|blocked|fire|smoke)\b/u;
  return !hasNegationCue(normalized) && !isExplicitCancellation(normalized) &&
    ![refusal, correction, change, warning].some(pattern => pattern.test(normalized));
}

function getNegatedInstructionScope(text, instructionText) {
  const source = normalizeNegationText(text);
  const instruction = normalizeNegationText(instructionText);
  if (!instruction) return "uncertain";

  const locations = [];
  let searchFrom = 0;
  while (searchFrom < source.length) {
    const index = source.indexOf(instruction, searchFrom);
    if (index === -1) break;
    locations.push(index);
    searchFrom = index + instruction.length;
  }
  if (locations.length === 0) return "uncertain";

  const negationPattern =
    /(?:^|\s)(?:don't|dont|do not|not|never|no|can't|cannot|לא|אין|אסור)(?=\s|$)|(?:^|\s)אל\s+ת\p{L}+/u;
  for (const index of locations) {
    const clauseStart = Math.max(
      source.lastIndexOf(",", index),
      source.lastIndexOf(";", index),
      source.lastIndexOf(":", index),
      source.lastIndexOf(".", index),
      source.lastIndexOf("!", index),
      source.lastIndexOf("?", index),
      source.lastIndexOf("؟", index),
      source.lastIndexOf("׃", index)
    ) + 1;
    const clause = source.slice(clauseStart, index + instruction.length);
    if (negationPattern.test(clause)) return "negated";
  }
  return "clear";
}

function joinSegments(segments) {
  return segments.reduce((text, segment) => {
    if (text === "") return segment.text.trim();
    return /^[,.;:!?؟׃]/u.test(segment.text.trim())
      ? text + segment.text.trim()
      : `${text} ${segment.text.trim()}`;
  }, "");
}

function isExplicitCancellation(text) {
  const normalized = normalizeNegationText(text);
  return /^(?:(?:please|kindly)\s+)?(?:cancel|stop|withdraw|revoke|disregard|forget)(?:\s+(?:that|this|the|my|previous|active|current))?(?:\s+instruction)?[.!?؟׃]*$/u.test(
    normalized
  ) || /^(?:(?:בבקשה)\s+)?(?:בטל|בטלי|תבטל|תבטלי|עצור|עצרי|תעצור|תעצרי)(?:\s+את)?(?:\s+ההנחיה(?:\s+(?:הפעילה|הקודמת))?|\s+הפעולה|\s+זה)?[.!?؟׃]*$/u.test(
    normalized
  );
}

function normalizeProhibition(text) {
  return normalizeNegationText(text)
    .replace(/\b(?:please|kindly)\b,?\s*/gu, "")
    .replace(/,\s*(?=[.!]*$)/u, "").trim();
}

function isCancellationGrounded(state, cancellationText, directSegments) {
  if (isExplicitCancellation(cancellationText)) return true;
  const activeText = normalizeNegationText(state.activeInstruction?.text || "")
    .replace(/^(?:(?:please|kindly)\s+|בבקשה\s+|נא\s+)/u, "")
    .replace(/[.!?؟׃]+$/u, "");
  if (!activeText) return false;
  const source = joinSegments(directSegments ?? getPendingGroundingSegments(state));
  function isNegated(form) {
    if (!directSegments) return getNegatedInstructionScope(source, form) === "negated";
    // NO_MATCH requires a direct prohibition of the complete action in the latest utterance.
    return normalizeProhibition(source).split(/(?:[.!;]+\s+|,\s*)/u).some(clause => {
      const prohibition =
        /^(?:(?:please|kindly|בבקשה|נא)\s+)?(?:don't|dont|do not|never|אל|לא)\s+(.+?)[.!]*$/u.exec(clause);
      return prohibition?.[1].trim() === form && getNegatedInstructionScope(clause, form) === "negated";
    });
  }
  if (isNegated(activeText)) return true;

  const hebrewImperative = /^([\u05d0-\u05ea]{2,})(\s+[\u05d0-\u05ea].*)$/u.exec(activeText);
  if (hebrewImperative) {
    const negatedForm = `ת${hebrewImperative[1]}${hebrewImperative[2]}`;
    return isNegated(negatedForm);
  }
  return false;
}

function applyAnalysisResult(sessionId, state, analysis) {
  if (analysis.status === "MATCH" && typeof analysis.text === "string") {
    const groundingSegments = getPendingGroundingSegments(state);
    const scope = getNegatedInstructionScope(
      joinSegments(groundingSegments),
      analysis.text
    );
    if (scope !== "clear") {
      state.pendingDispatcherMessages = [];
      return createResult(sessionId, "NO_MATCH", "NEGATED_SOURCE");
    }
    const result = createInstructionResult(
      sessionId,
      state,
      analysis.text,
      analysis.transcriptIds
    );
    transferSelection(analysis, result);
    state.pendingDispatcherMessages = [];
    return result;
  }

  if (analysis.status === "CANCELLED") {
    // An explicit cancellation with nothing active still returns CANCELLED with
    // no instructionId; only a cancellation the transcript cannot ground is held.
    if (!isCancellationGrounded(state, analysis.text)) {
      state.pendingDispatcherMessages = [];
      return createResult(sessionId, "NO_MATCH", "NEGATED_SOURCE");
    }
    const result = cancelActiveInstruction(
      sessionId,
      state,
      analysis.transcriptIds
    );
    state.pendingDispatcherMessages = [];
    return result;
  }

  if (analysis.status === "NO_MATCH") {
    const latest = state.pendingDispatcherMessages.at(-1)?.segments;
    if (validatedAnalysis.has(analysis) && latest &&
        isCancellationGrounded(state, "", latest)) {
      state.pendingDispatcherMessages = [];
      const result = cancelActiveInstruction(
        sessionId, state, latest.map(segment => segment.transcriptId)
      );
      // Preserve provider recovery even though the grounded status changed.
      validatedAnalysis.add(result);
      return result;
    }
    const reason = hasNegationCue(
      joinSegments(getPendingGroundingSegments(state))
    )
      ? "NEGATED_SOURCE"
      : undefined;
    const result = createResult(sessionId, analysis.status, reason);
    // Different words can describe the same action. Permit only a standalone
    // reassurance or a known independent prohibition, never an unknown target.
    if (latest && state.activeInstruction && reason === "NEGATED_SOURCE") {
      const source = normalizeProhibition(joinSegments(latest));
      const action = normalizeProhibition(state.activeInstruction.text);
      const prohibition = /^(?:don't|dont|do not)\s+(.+?)[.!]*$/u.exec(source)?.[1];
      if (prohibition === "worry" ||
          (prohibition === "touch the window" && /^open the door[.!]*$/u.test(action))) {
        result.unrelatedNegation = true;
      }
    }
    state.pendingDispatcherMessages = [];
    return result;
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
        isContextOnly: message => job.contextOnly.has(message),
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
      if (validatedAnalysis.has(outcome.analysis) && result.status === outcome.analysis.status) {
        validatedAnalysis.add(result);
      }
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
      contextOnly: new WeakSet(),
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

function createInstructionResult(sessionId, state, text, transcriptIds) {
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

  if (!transcript.isFinal) {
    if (!isContextOnly(speaker, transcript.text)) state.revision += 1;
    return createResult(sessionId, "INCOMPLETE", "INTERIM_EVENT_IGNORED");
  }

  const speakerBuffer = state.speakers[speaker];
  appendSegment(speakerBuffer, transcript);
  if (!transcript.speechFinal) {
    if (!isContextOnly(speaker, speakerBuffer.text)) state.revision += 1;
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

  const contextOnly = state.analysisJob && isContextOnly(speaker, utteranceText);
  const message = {
    speaker,
    text: utteranceText,
    language,
    confidence,
    timestamp: transcript.timestamp,
    speechFinal: true,
    transcriptIds,
    // Keep acknowledgements in context but never offer them as instruction sources.
    segments: contextOnly && speaker === "dispatcher"
      ? []
      : completedSegments.map(({ transcriptId, text }) => ({ transcriptId, text }))
  };
  addMessage(sessionId, message);
  if (contextOnly) {
    state.analysisJob.contextOnly.add(message);
    return createResult(sessionId, "INCOMPLETE",
      speaker === "citizen" ? "AWAITING_DISPATCHER" : "CONTEXT_ONLY");
  }

  state.revision += 1;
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
