"use strict";

const { instructionTtsService } = require("./instructionTtsService");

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
  processingTimeoutMs = 2500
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
  function release(sessionId, continued = false) {
    const entry = pending.get(sessionId);
    if (!entry) return;
    clearTimeout(entry.timer);
    pending.delete(sessionId);
    enqueueTranscript(continued ? { ...entry.transcript, speechFinal: false } : entry.transcript);
  }

  function receiveTranscript(transcript) {
    if (!transcript || disposed || endingSessions.has(transcript.sessionId)) return;
    if (transcript.speaker !== "dispatcher") return enqueueTranscript(transcript);
    const { sessionId } = transcript;
    const previous = pending.get(sessionId);
    if (!transcript.isFinal) return;
    if (previous && previous.transcript.transcriptId === transcript.transcriptId) return;
    release(sessionId, true);
    // Keep the last segment available for a separate, textless endpoint.
    const timer = transcript.speechFinal ? setTimeout(() => release(sessionId), 300) : null;
    pending.set(sessionId, { transcript, timer });
  }
  const activeStreams = new Set();
  const streamWaiters = new Map();
  const endingSessions = new Set();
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
          instructionTtsService.isActive(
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

  function enqueueTranscript(transcript) {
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
        return instructionCoordinator.processTranscript(transcript);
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
        pending.get(event.sessionId)?.timer?.refresh();
    }
  });
  const unsubscribeEndpoint = transcriptionService.on("speech:end", event => {
    if (event.speaker !== "dispatcher") return;
    const entry = pending.get(event.sessionId);
    if (!entry || entry.timer || entry.transcript.streamId !== event.streamId) return;
    entry.transcript = { ...entry.transcript, speechFinal: true };
    entry.timer = setTimeout(() => release(event.sessionId), 300);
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
    const tasks = sessionTasks.get(sessionId);
    if (pending.has(sessionId)) {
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

  async function endSession(sessionId, reason = "room-ended") {
    if (endingSessions.has(sessionId)) {
      return { sessionId, alreadyEnding: true };
    }
    await flushSession(sessionId, processingTimeoutMs);
    endingSessions.add(sessionId);
    let coordinatorError = null;
    try {
      await instructionCoordinator.closeSession(sessionId, reason);
    } catch (error) {
      coordinatorError = error;
      report(error, { sessionId, phase: "coordinator-cleanup" });
    }
    try {
      const result = await endTranscriptionSession(sessionId);
      if (coordinatorError) {
        throw coordinatorError;
      }
      return result;
    } finally {
      endingSessions.delete(sessionId);
    }
  }

  async function cancelVisualization(sessionId, instructionId) {
    if (endingSessions.has(sessionId)) {
      return { sessionId, instructionId, alreadyEnded: true };
    }
    return instructionCoordinator.cancelVisualization(sessionId, instructionId);
  }

  async function closeCoordinatorSession(sessionId, reason = "session-cleaned") {
    clearTimeout(pending.get(sessionId)?.timer);
    pending.delete(sessionId);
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
  }

  return {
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
