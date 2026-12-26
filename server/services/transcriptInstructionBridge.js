"use strict";

const { instructionRegistry } = require("./instructionRegistry");
const providerTiming = Symbol.for("liveaid.transcription.providerTiming");
// Match transcriptHandler's grounding budget for a complete utterance.
// Bound both many short finals and a single large one before analysis.
const MAX_PENDING_SEGMENTS = 24;
const MAX_PENDING_CHARACTERS = 3200;
// Only a standalone English prohibition, not conversation such as "I don't".
const unfinishedProhibition = /^(?:(?:please|kindly),?\s+)?(?:don['’]?t|do\s+not)[.,!…]*$/iu;

function streamKey(sessionId, speaker) {
  return JSON.stringify([sessionId, speaker]);
}

function createTranscriptInstructionBridge({
  io,
  transcriptionService,
  instructionCoordinator,
  publishInstruction,
  cancelInstruction,
  endTranscriptionSession,
  onError = (error, context) => {
    console.error("Transcript instruction integration failed:", {
      ...context,
      message: error.message
    });
  },
  audioDrainTimeoutMs = 2500,
  processingTimeoutMs = 15000
}) {
  for (const [name, dependency] of Object.entries({
    io,
    transcriptionService,
    instructionCoordinator,
    publishInstruction,
    cancelInstruction,
    endTranscriptionSession,
    onError
  })) {
    if (!dependency) {
      throw new TypeError(`${name} is required.`);
    }
  }
  if (
    typeof transcriptionService.subscribeTranscripts !== "function" ||
    typeof transcriptionService.on !== "function" ||
    typeof instructionCoordinator.processTranscript !== "function" ||
    typeof instructionCoordinator.closeSession !== "function" ||
    typeof instructionCoordinator.cancelVisualization !== "function"
  ) {
    throw new TypeError("The bridge dependencies do not implement the required interfaces.");
  }
  if (
    typeof publishInstruction !== "function" ||
    typeof cancelInstruction !== "function" ||
    typeof endTranscriptionSession !== "function" ||
    typeof onError !== "function"
  ) {
    throw new TypeError("Instruction bridge callbacks must be functions.");
  }
  for (const [name, timeout] of Object.entries({
    audioDrainTimeoutMs,
    processingTimeoutMs
  })) {
    if (!Number.isSafeInteger(timeout) || timeout < 1) {
      throw new TypeError(`${name} must be a positive integer.`);
    }
  }

  const sessionTasks = new Map();
  // Only instruction analysis waits. Subscribers for captions and translation
  // receive the original events immediately, with their original boundaries.
  const pending = new Map();
  const aggregationMs = 300;
  // An acoustic endpoint may be a short pause inside a sentence. Unicode
  // sentence punctuation is a timing hint only, never an instruction decision.
  const sentenceEnd = /\p{Sentence_Terminal}[\p{Pe}\p{Pf}"']*$/u;
  function traceBoundary(event, entry) {
    if (process.env.VISUAL_TRACE === "true") {
      console.info("visual:utterance", {
        event, segments: entry.segments.length, waitMs: entry.waitMs ?? null
      });
    }
  }
  function sameSource(entry, event) {
    return entry.last.streamId === event.streamId &&
      entry.last[providerTiming]?.providerEpoch === event[providerTiming]?.providerEpoch;
  }
  function discardPending(sessionId) {
    clearTimeout(pending.get(sessionId)?.timer);
    pending.delete(sessionId);
  }
  function flushReplies(entry) {
    for (const reply of entry.replies ?? []) enqueueTranscript(reply);
    entry.replies = undefined;
  }
  function release(sessionId) {
    const entry = pending.get(sessionId);
    if (!entry?.confirmed || entry.unresolved) return;
    discardPending(sessionId);
    if (entry.interrupted) return;
    traceBoundary("release", entry);
    // Keep partial segments out of the session-wide analysis buffer until
    // the provider confirms a boundary within this stream and epoch.
    for (const segment of entry.segments) {
      const final = segment === entry.last;
      // Ignore endpoint punctuation only on the analysis copy. Keep the
      // original caption, private timing metadata and source IDs intact.
      const text = !final && unfinishedProhibition.test(segment.text.trim())
        ? segment.text.trim().replace(/[.,!…]+$/u, "") : segment.text;
      enqueueTranscript({ ...segment, text, speechFinal: final }, final ? entry.hold : undefined);
    }
    flushReplies(entry);
  }

  function scheduleRelease(entry) {
    clearTimeout(entry.timer);
    if (entry.confirmed && !entry.unresolved) {
      const complete = entry.interrupted || sentenceEnd.test(entry.last.text.trim());
      entry.waitMs = complete ? aggregationMs : 2 * aggregationMs;
      traceBoundary("endpoint", entry);
      entry.timer = setTimeout(() => release(entry.last.sessionId), entry.waitMs);
    }
  }

  async function notifyOverflow(sessionId, entry) {
    try {
      const sockets = await io.in(sessionId).fetchSockets();
      if (pending.get(sessionId) !== entry) return;
      for (const socket of sockets) {
        const participant = socket.data?.participant;
        if (participant?.sessionId === sessionId && participant.role === "dispatcher") {
          socket.emit("transcript:error", {
            sessionId,
            code: "INSTRUCTION_ANALYSIS_INCOMPLETE",
            message: "Could not confirm the instruction. Please pause, then repeat the instruction."
          });
        }
      }
    } catch (error) {
      report(error, { sessionId, phase: "notify-transcript-overflow" });
    }
  }

  function receiveTranscript(transcript) {
    if (!transcript || disposed || endingSessions.has(transcript.sessionId)) return;
    const { sessionId } = transcript;
    if (!transcript.isFinal) return;
    let entry = pending.get(sessionId);
    if (transcript.speaker !== "dispatcher") {
      // Preserve arrival order through the dispatcher's aggregation window.
      // Never withhold safety context from an earlier in-flight analysis.
      if (entry?.confirmed && !entry.unresolved && !entry.interrupted &&
          !sessionTasks.has(sessionId)) {
        entry.replies ??= [];
        if (entry.replies.length < MAX_PENDING_SEGMENTS) {
          entry.replies.push(transcript);
          return;
        }
        flushReplies(entry);
      }
      return enqueueTranscript(transcript);
    }
    if (transcript.speechFinal == null && !entry) return enqueueTranscript(transcript);
    if (entry && !sameSource(entry, transcript)) {
      flushReplies(entry);
      // A change during aggregation can split a prohibition even when the
      // first segment carried an endpoint. Keep both sides as captions only.
      discardPending(sessionId);
      report(new Error("Interrupted speech retained as captions only."), {
        sessionId, transcriptId: entry.last.transcriptId, phase: "provider-change"
      });
      entry = { segments: [], interrupted: true };
    }
    entry ??= { segments: [], characters: 0 };
    if (entry.last && (entry.last.transcriptId === transcript.transcriptId ||
        entry.segments.some(segment => segment.transcriptId === transcript.transcriptId))) return;
    // Continued dispatcher speech means the buffered reply preceded its end.
    if (entry.replies) flushReplies(entry);
    entry.interimEnd = undefined;
    entry.unresolved = false;
    if (!entry.interrupted) {
      const size = entry.characters + transcript.text.length + (entry.segments.length ? 1 : 0);
      if (entry.segments.length >= MAX_PENDING_SEGMENTS || size > MAX_PENDING_CHARACTERS) {
        // History already received the finals. Never analyze a truncated prefix
        // or a suffix that may have lost its negation. Wait for a real boundary.
        entry.segments.length = 0;
        entry.interrupted = true;
        void notifyOverflow(sessionId, entry);
      } else {
        entry.characters = size;
        if (unfinishedProhibition.test(transcript.text.trim())) {
          entry.unresolved = true;
          entry.hold = instructionCoordinator.holdSplitNegation?.(sessionId);
        }
        entry.segments.push(transcript);
      }
    }
    // Even the last overflowing segment may contain arbitrarily large text.
    entry.last = entry.interrupted ? {
      sessionId, streamId: transcript.streamId, transcriptId: transcript.transcriptId,
      [providerTiming]: transcript[providerTiming]
    } : transcript;
    entry.confirmed = transcript.speechFinal === true;
    pending.set(sessionId, entry);
    scheduleRelease(entry);
  }
  const activeStreams = new Set();
  const streamWaiters = new Map();
  const endingSessions = new Set();
  const endingSessionTasks = new Map();
  const endSessionTasks = new Map();
  let disposed = false;

  function report(error, context) {
    try {
      onError(error, context);
    } catch (reportingError) {
      console.error("Could not report transcript integration failure:", reportingError);
    }
  }

  function publishInstructionResult(result) {
    if (!result || typeof result.sessionId !== "string") {
      return;
    }
    if (endingSessions.has(result.sessionId)) {
      return;
    }

    try {
      if (
        result.status === "MATCH" &&
        typeof result.instructionId === "string" &&
        Array.isArray(result.transcriptIds) &&
        typeof result.text === "string"
      ) {
        const replacesInstructionId =
          result.replacesInstructionId &&
          instructionRegistry.isActive(
            result.sessionId,
            result.replacesInstructionId
          )
            ? result.replacesInstructionId
            : null;
        publishInstruction(io, {
          sessionId: result.sessionId,
          instructionId: result.instructionId,
          transcriptIds: result.transcriptIds,
          text: result.text,
          replacesInstructionId
        });
      } else if (
        result.status === "CANCELLED" &&
        typeof result.instructionId === "string"
      ) {
        cancelInstruction(io, {
          sessionId: result.sessionId,
          instructionId: result.instructionId
        });
      }
    } catch (error) {
      report(error, {
        sessionId: result.sessionId,
        instructionId: result.instructionId,
        status: result.status
      });
    }
  }

  function enqueueTranscript(transcript, hold) {
    if (
      disposed ||
      !transcript ||
      transcript.isFinal !== true ||
      typeof transcript.sessionId !== "string" ||
      endingSessions.has(transcript.sessionId)
    ) {
      return;
    }

    const { sessionId } = transcript;
    let tasks = sessionTasks.get(sessionId);
    if (!tasks) {
      tasks = new Set();
      sessionTasks.set(sessionId, tasks);
    }
    const task = Promise.resolve()
      .then(() => {
        if (disposed || endingSessions.has(sessionId)) {
          return null;
        }
        return instructionCoordinator.processTranscript(transcript, hold);
      })
      .catch((error) => {
        report(error, {
          sessionId,
          transcriptId: transcript.transcriptId,
          phase: "process-transcript"
        });
        return null;
      });
    void task.finally(() => {
      tasks.delete(task);
      if (tasks.size === 0 && sessionTasks.get(sessionId) === tasks) {
        sessionTasks.delete(sessionId);
      }
    });
    tasks.add(task);
  }

  function resolveStreamWaiters(key, result) {
    const waiters = streamWaiters.get(key);
    if (!waiters) {
      return;
    }
    streamWaiters.delete(key);
    for (const waiter of waiters) {
      clearTimeout(waiter.timer);
      waiter.resolve(result);
    }
  }

  const unsubscribeTranscripts = transcriptionService.subscribeTranscripts(
    receiveTranscript,
    { finalizedOnly: true }
  );
  const unsubscribeActivity = transcriptionService.on("transcript", event => {
    if (event.speaker === "dispatcher" && !event.isFinal && event.text?.trim()) {
      const entry = pending.get(event.sessionId);
      if (!entry || !sameSource(entry, event)) return;
      const last = entry.last[providerTiming];
      const interim = event[providerTiming];
      const end = Number.isFinite(interim?.start) && Number.isFinite(interim.duration) &&
        interim.duration > 0 ? interim.start + interim.duration : Infinity;
      if (Number.isFinite(last?.start) && Number.isFinite(last.duration) &&
          end <= last.start + last.duration) return;
      const continuing = entry.interimEnd !== undefined;
      entry.interimEnd = Math.max(entry.interimEnd ?? 0, end);
      if (continuing) return;
      // Never release the previous endpoint while a new hypothesis is
      // outstanding. Only finalized words may enter the transcript history.
      clearTimeout(entry.timer);
      entry.confirmed = false;
      flushReplies(entry);
      traceBoundary("continued", entry);
    }
  });
  const unsubscribeEndpoint = transcriptionService.on("speech:end", event => {
    if (event.speaker !== "dispatcher") return;
    const entry = pending.get(event.sessionId);
    if (!entry || entry.confirmed || !sameSource(entry, event)) return;
    const last = entry.last[providerTiming];
    const start = event[providerTiming]?.start;
    // Only contiguous provider audio positions identify the final segment.
    // Wall-clock arrival order cannot disambiguate a delayed empty result.
    if (!Number.isFinite(start) || !Number.isFinite(last?.start) ||
        !Number.isFinite(last.duration) || last.duration <= 0 ||
        Math.abs(start - (last.start + last.duration)) > 0.000001) return;
    // A contiguous empty final can withdraw an interim hypothesis. A late
    // endpoint covering only part of it cannot confirm the current turn.
    const duration = event[providerTiming]?.duration;
    if (entry.interimEnd !== undefined && (!Number.isFinite(duration) ||
        duration <= 0 || start + duration + 0.000001 < entry.interimEnd)) return;
    entry.interimEnd = undefined;
    entry.confirmed = true;
    scheduleRelease(entry);
  });
  const unsubscribeStreamStarted = transcriptionService.on(
    "stream:started",
    ({ sessionId, speaker }) => {
      activeStreams.add(streamKey(sessionId, speaker));
    }
  );
  const unsubscribeStreamClosed = transcriptionService.on(
    "stream:closed",
    ({ sessionId, speaker, unexpected }) => {
      const key = streamKey(sessionId, speaker);
      activeStreams.delete(key);
      resolveStreamWaiters(key, {
        closed: unexpected !== true,
        unexpected: unexpected === true
      });
    }
  );

  async function flushSession(sessionId, timeoutMs = processingTimeoutMs) {
    if (endingSessions.has(sessionId)) {
      return true;
    }

    const tasks = sessionTasks.get(sessionId);
    const entry = pending.get(sessionId);
    if (entry?.confirmed && !entry.unresolved) {
      release(sessionId);
      return flushSession(sessionId, timeoutMs);
    }
    if (!tasks || tasks.size === 0) {
      return true;
    }

    let timer;
    const completed = await Promise.race([
      Promise.all([...tasks]).then(() => true),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
        if (typeof timer.unref === "function") {
          timer.unref();
        }
      })
    ]);
    clearTimeout(timer);
    return completed;
  }

  async function waitForAudioEnd(sessionId, speaker, timeoutMs = audioDrainTimeoutMs) {
    const key = streamKey(sessionId, speaker);
    let closeResult = { closed: true, unexpected: false };

    if (activeStreams.has(key)) {
      closeResult = await new Promise((resolve) => {
        const waiters = streamWaiters.get(key) || new Set();
        const waiter = {
          resolve,
          timer: setTimeout(() => {
            waiters.delete(waiter);
            if (waiters.size === 0) {
              streamWaiters.delete(key);
            }
            resolve({ closed: false, timedOut: true });
          }, timeoutMs)
        };
        if (typeof waiter.timer.unref === "function") {
          waiter.timer.unref();
        }
        waiters.add(waiter);
        streamWaiters.set(key, waiters);
      });
    }

    const transcriptsProcessed = await flushSession(sessionId, timeoutMs);
    return { ...closeResult, transcriptsProcessed };
  }

  async function beforeRoomFinish(sessionId) {
    const completed = await flushSession(sessionId, processingTimeoutMs);
    if (!completed) {
      report(new Error("Final transcript processing exceeded its deadline."), {
        sessionId,
        phase: "room-end-drain"
      });
    }
  }

  function beginSessionEnding(sessionId, reason = "room-ending") {
    const existingTask = endingSessionTasks.get(sessionId);
    if (existingTask) {
      return existingTask;
    }

    endingSessions.add(sessionId);
    discardPending(sessionId);
    let closeTask;
    try {
      const beginEnding =
        instructionCoordinator.beginSessionEnding ||
        instructionCoordinator.closeSession;
      closeTask = beginEnding.call(instructionCoordinator, sessionId, reason);
    } catch (error) {
      report(error, { sessionId, phase: "coordinator-cleanup" });
      closeTask = Promise.resolve();
    }
    const task = Promise.resolve(closeTask).catch((error) => {
      report(error, { sessionId, phase: "coordinator-cleanup" });
    });
    endingSessionTasks.set(sessionId, task);
    return task;
  }

  async function endSession(sessionId, reason = "room-ended") {
    const existingTask = endSessionTasks.get(sessionId);
    if (existingTask) {
      return existingTask;
    }

    const closeTask = beginSessionEnding(sessionId, reason);
    const task = (async () => {
      try {
        await closeTask;
        return await endTranscriptionSession(sessionId);
      } finally {
        if (typeof instructionCoordinator.completeSessionEnding === "function") {
          instructionCoordinator.completeSessionEnding(sessionId);
        }
        endingSessions.delete(sessionId);
        endingSessionTasks.delete(sessionId);
        endSessionTasks.delete(sessionId);
      }
    })();
    endSessionTasks.set(sessionId, task);
    return task;
  }

  async function cancelVisualization(sessionId, instructionId) {
    if (endingSessions.has(sessionId)) {
      return { sessionId, instructionId, alreadyEnded: true };
    }
    return instructionCoordinator.cancelVisualization(sessionId, instructionId);
  }

  async function closeCoordinatorSession(sessionId, reason = "session-cleaned") {
    discardPending(sessionId);
    if (endingSessions.has(sessionId)) {
      return;
    }
    endingSessions.add(sessionId);
    try {
      await instructionCoordinator.closeSession(sessionId, reason);
    } finally {
      endingSessions.delete(sessionId);
    }
  }

  function dispose() {
    if (disposed) {
      return;
    }
    disposed = true;
    for (const entry of pending.values()) clearTimeout(entry.timer);
    pending.clear();
    unsubscribeTranscripts();
    unsubscribeActivity();
    unsubscribeEndpoint();
    unsubscribeStreamStarted();
    unsubscribeStreamClosed();
    for (const [key] of streamWaiters) {
      resolveStreamWaiters(key, { closed: false, disposed: true });
    }
    activeStreams.clear();
    sessionTasks.clear();
    endingSessions.clear();
    endingSessionTasks.clear();
    endSessionTasks.clear();
  }

  return {
    beginSessionEnding,
    beforeRoomFinish,
    cancelVisualization,
    closeCoordinatorSession,
    dispose,
    endSession,
    flushSession,
    onInstructionResult: publishInstructionResult,
    waitForAudioEnd
  };
}

module.exports = { createTranscriptInstructionBridge };
