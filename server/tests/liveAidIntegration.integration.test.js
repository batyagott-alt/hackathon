"use strict";

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const http = require("node:http");
const test = require("node:test");
const express = require("express");
const { Server } = require("socket.io");
const { io: ioClient } = require("../../client/node_modules/socket.io-client");

const roomService = require("../services/roomService");
const instructionTtsService = require("../services/instructionTtsService")
  .instructionTtsService;
const { createInstructionCoordinator } = require("../services/instructionCoordinator");
const { createTranscriptInstructionBridge } = require("../services/transcriptInstructionBridge");
const { transcriptionService } = require("../services/transcriptionService");
const {
  registerRoomSocketHandlers
} = require("../socket/roomSocket");
const {
  registerVisualInstructionSocketHandlers
} = require("../socket/visualInstructionSocket");
const {
  registerTranscriptSocket,
  publishInstruction,
  cancelInstruction,
  endTranscriptionSession
} = require("../socket/transcriptSocket");

class MockTranscriptionService {
  constructor() {
    this.events = new EventEmitter();
    this.subscribers = new Set();
    this.streams = new Map();
    this.history = new Map();
    this.sentAudio = [];
    this.cleanupCalls = [];
    this.streamSequence = 0;
    this.heldCloses = new Map();
  }

  key(sessionId, speaker) {
    return JSON.stringify([sessionId, speaker]);
  }

  on(event, listener) {
    this.events.on(event, listener);
    return () => this.events.removeListener(event, listener);
  }

  subscribeTranscripts(listener, filters = {}) {
    const subscription = { listener, filters };
    this.subscribers.add(subscription);
    return () => this.subscribers.delete(subscription);
  }

  async startStream(sessionId, speaker) {
    const streamId = `mock-stream-${++this.streamSequence}`;
    this.streams.set(this.key(sessionId, speaker), { sessionId, speaker, streamId });
    this.events.emit("stream:started", { sessionId, speaker, streamId });
    return { sessionId, speaker, streamId };
  }

  sendAudio(sessionId, speaker, audio) {
    this.sentAudio.push({ sessionId, speaker, audio: Buffer.from(audio) });
  }

  holdNextClose(sessionId, speaker) {
    let release;
    const promise = new Promise((resolve) => {
      release = resolve;
    });
    this.heldCloses.set(this.key(sessionId, speaker), { promise, release });
    return () => release();
  }

  async endStream(sessionId, speaker, expectedStreamId) {
    const key = this.key(sessionId, speaker);
    const stream = this.streams.get(key);
    if (!stream || (expectedStreamId && stream.streamId !== expectedStreamId)) {
      return { sessionId, speaker, alreadyClosed: true };
    }

    const held = this.heldCloses.get(key);
    if (held) {
      this.heldCloses.delete(key);
      await held.promise;
    }
    this.streams.delete(key);
    this.events.emit("stream:closed", {
      sessionId,
      speaker,
      streamId: stream.streamId,
      unexpected: false
    });
    return { sessionId, speaker, streamId: stream.streamId };
  }

  publishTranscript(transcript) {
    if (transcript.isFinal === true) {
      const history = this.history.get(transcript.sessionId) || [];
      history.push({ ...transcript });
      this.history.set(transcript.sessionId, history);
    }
    this.events.emit("transcript", transcript);
    for (const { listener, filters } of this.subscribers) {
      if (
        (filters.sessionId && filters.sessionId !== transcript.sessionId) ||
        (filters.speaker && filters.speaker !== transcript.speaker) ||
        (filters.finalizedOnly && transcript.isFinal !== true)
      ) {
        continue;
      }
      listener(transcript);
    }
  }

  getTranscriptHistory(sessionId) {
    return (this.history.get(sessionId) || []).map((transcript) => ({ ...transcript }));
  }

  getSessionState(sessionId) {
    return {
      sessionId,
      speakers: {
        dispatcher: {},
        citizen: {
          communicationLanguage: "en",
          communicationLanguageBasis: "stabilized"
        }
      }
    };
  }

  async cleanupSession(sessionId) {
    this.cleanupCalls.push(sessionId);
    for (const stream of [...this.streams.values()]) {
      if (stream.sessionId === sessionId) {
        await this.endStream(sessionId, stream.speaker, stream.streamId);
      }
    }
    this.history.delete(sessionId);
    this.events.emit("session:cleaned", { sessionId });
    return [];
  }
}

function connectSocket(url) {
  return new Promise((resolve, reject) => {
    const socket = ioClient(url, {
      forceNew: true,
      reconnection: false,
      timeout: 3000,
      transports: ["websocket"]
    });
    const timeout = setTimeout(() => {
      socket.disconnect();
      reject(new Error("Timed out connecting the integration test socket."));
    }, 3500);
    socket.once("connect", () => {
      clearTimeout(timeout);
      resolve(socket);
    });
    socket.once("connect_error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
  });
}

function emitWithAck(socket, event, payload, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for ${event} acknowledgement.`));
    }, timeoutMs);
    const acknowledge = (result) => {
      clearTimeout(timer);
      resolve(result);
    };
    if (payload === undefined) {
      socket.emit(event, acknowledge);
    } else {
      socket.emit(event, payload, acknowledge);
    }
  });
}

function waitForEvent(socket, event, predicate = () => true, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(event, listener);
      reject(new Error(`Timed out waiting for ${event}.`));
    }, timeoutMs);
    const listener = (payload) => {
      if (!predicate(payload)) {
        return;
      }
      clearTimeout(timer);
      socket.off(event, listener);
      resolve(payload);
    };
    socket.on(event, listener);
  });
}

async function waitForCondition(predicate, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error("Timed out waiting for an integration condition.");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function monitor(socket) {
  const events = [];
  socket.onAny((event, ...args) => events.push({ event, payload: args[0] }));
  return {
    events,
    count(event, predicate = () => true) {
      return events.filter(
        (item) => item.event === event && predicate(item.payload)
      ).length;
    }
  };
}

function createTranscript(sessionId, speaker, text, transcriptId) {
  return {
    sessionId,
    speaker,
    text,
    originalText: text,
    transcriptId,
    language: "en",
    isFinal: true,
    speechFinal: true,
    timestamp: new Date().toISOString()
  };
}

test("server integration isolates rooms and coordinates final transcripts and cleanup", {
  timeout: 20000
}, async (t) => {
  const mockTranscription = new MockTranscriptionService();
  const serviceMethods = [
    "on",
    "subscribeTranscripts",
    "startStream",
    "sendAudio",
    "endStream",
    "cleanupSession",
    "getTranscriptHistory",
    "getSessionState"
  ];
  const originalMethods = Object.fromEntries(
    serviceMethods.map((name) => [name, transcriptionService[name]])
  );
  for (const name of serviceMethods) {
    transcriptionService[name] = mockTranscription[name].bind(mockTranscription);
  }

  const app = express();
  const httpServer = http.createServer(app);
  const io = new Server(httpServer, { cors: { origin: "*" } });
  const roomIds = [];
  const clients = new Set();
  const monitors = new Map();
  const activeInstructions = new Map();
  const instructionSequence = new Map();
  const detectionCalls = [];
  const matchingCalls = [];
  const pendingAnalysisBySession = new Map();
  const cancelledAnalysisSessions = new Set();
  let releaseHeldDispatcherA;
  const coordinator = createInstructionCoordinator({
    async handleTranscript(transcript) {
      detectionCalls.push({ sessionId: transcript.sessionId, transcriptId: transcript.transcriptId });
      if (transcript.speaker !== "dispatcher") {
        return { sessionId: transcript.sessionId, status: "INCOMPLETE" };
      }
      if (transcript.text === "Hold analysis during room ending") {
        return new Promise((_resolve, reject) => {
          pendingAnalysisBySession.set(transcript.sessionId, { reject });
        });
      }
      if (transcript.text === "AI unavailable") {
        throw Object.assign(new Error("mock provider details must not be exposed"), {
          name: "AIServiceError",
          code: "NETWORK_ERROR"
        });
      }
      if (transcript.text === "Analysis incomplete") {
        return {
          sessionId: transcript.sessionId,
          status: "INCOMPLETE",
          reason: "ANALYSIS_INCOMPLETE"
        };
      }
      if (transcript.text === "Provider recovered") {
        const result = { sessionId: transcript.sessionId, status: "NO_MATCH" };
        require("../services/validatedAnalysis").add(result);
        return result;
      }
      const currentId = activeInstructions.get(transcript.sessionId);
      if (transcript.text === "cancel current instruction") {
        activeInstructions.delete(transcript.sessionId);
        return {
          sessionId: transcript.sessionId,
          status: "CANCELLED",
          instructionId: currentId,
          transcriptIds: currentId ? [transcript.transcriptId] : []
        };
      }

      const sequence = (instructionSequence.get(transcript.sessionId) || 0) + 1;
      instructionSequence.set(transcript.sessionId, sequence);
      const instructionId = `${transcript.sessionId}-instruction-${sequence}`;
      activeInstructions.set(transcript.sessionId, instructionId);
      return {
        sessionId: transcript.sessionId,
        status: "MATCH",
        instructionId,
        transcriptIds: [transcript.transcriptId],
        text: transcript.text,
        ...(currentId ? { replacesInstructionId: currentId } : {})
      };
    },
    cleanupTranscriptSession(sessionId) {
      const pendingAnalysis = pendingAnalysisBySession.get(sessionId);
      if (pendingAnalysis) {
        pendingAnalysisBySession.delete(sessionId);
        cancelledAnalysisSessions.add(sessionId);
        pendingAnalysis.reject(Object.assign(
          new Error("Mock analysis cancelled for room termination."),
          { name: "AIServiceError", code: "REQUEST_ABORTED" }
        ));
      }
    },
    getRoomStatus(sessionId) {
      return roomService.getPublicRoom(sessionId).status;
    },
    allowAutomaticMode: true,
    async matchVisualInstruction({ sessionId, instructionId, text }) {
      matchingCalls.push({ sessionId, instructionId, text });
      return {
        sessionId,
        instructionId,
        mediaId: `mock-media-${instructionId}`,
        mediaUrl: `/mock/${instructionId}.svg`,
        mediaType: "animation",
        requiresDispatcherApproval: false,
        medicalReviewStatus: "not_medical_instruction",
        similarityScore: 0.97
      };
    },
    async emitToRole(sessionId, role, event, payload, shouldDeliver = () => true) {
      const sockets = await io.in(sessionId).fetchSockets();
      if (!shouldDeliver()) {
        return;
      }
      for (const socket of sockets) {
        if (!shouldDeliver()) {
          return;
        }
        if (socket.data.participant?.role === role) {
          socket.emit(event, payload);
        }
      }
    },
    onMatchingError(error) {
      assert.match(error.message, /visual/i);
    },
    onInstructionResultError(error) {
      throw error;
    }
  });
  const bridge = createTranscriptInstructionBridge({
    io,
    transcriptionService,
    instructionCoordinator: coordinator,
    publishInstruction,
    cancelInstruction,
    endTranscriptionSession,
    onError(error) {
      if (!/mock recognition service unavailable/.test(error.message)) {
        throw error;
      }
    },
    audioDrainTimeoutMs: 1500,
    processingTimeoutMs: 1500
  });
  const restoreInstructionHandler =
    coordinator.setInstructionResultHandler(bridge.onInstructionResult);

  const removeRoomListener = registerRoomSocketHandlers(io, roomService, {
    transcriptionService,
    waitForAudioEnd: bridge.waitForAudioEnd,
    onRoomEnding: (sessionId) => bridge.beginSessionEnding(sessionId),
    beforeRoomFinish: bridge.beforeRoomFinish,
    onRoomEnded: (sessionId) => bridge.endSession(sessionId),
    onSessionExpired: (sessionId) => bridge.closeCoordinatorSession(sessionId),
    onInstructionCancelled: bridge.cancelVisualization,
    onAuthenticatedJoin({ socket, sessionId, role }) {
      socket.data.liveAidParticipant = {
        participantId: `${sessionId}:${role}`,
        sessionId,
        speaker: role
      };
      registerTranscriptSocket(io, socket, { reconnectionGracePeriodMs: 80 });
      socket.data.liveAidTranscriptActive = true;
    }
  });
  registerVisualInstructionSocketHandlers(io, roomService, coordinator, {
    cancelInstruction
  });

  await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${httpServer.address().port}`;

  async function connectAndJoin(room, role) {
    const socket = await connectSocket(url);
    clients.add(socket);
    monitors.set(socket, monitor(socket));
    const joined = await emitWithAck(socket, "room:join", {
      sessionId: room.sessionId,
      role,
      token: room.tokens[role],
      participantId: "client-selected-identity"
    });
    assert.equal(joined.ok, true);
    const [serverSocket] = (await io.in(room.sessionId).fetchSockets()).filter(
      (candidate) => candidate.data.participant?.role === role
    );
    assert.equal(
      serverSocket.data.liveAidParticipant.participantId,
      `${room.sessionId}:${role}`
    );
    socket.on("room:end:request", async ({ sessionId }) => {
      await emitWithAck(socket, "audio:end", { sessionId, speaker: role });
      socket.emit("room:end:ready", { sessionId });
    });
    return socket;
  }

  async function startAudio(socket, sessionId, speaker) {
    const result = await emitWithAck(socket, "audio:start", { sessionId, speaker });
    assert.equal(result.ok, true);
    socket.emit("audio:chunk", {
      sessionId,
      speaker,
      sequence: 0,
      audio: Buffer.alloc(3200)
    });
  }

  const dispatchers = new Map();
  function dispatcherFor(sessionId) {
    const socket = dispatchers.get(sessionId);
    assert.ok(socket, `No dispatcher socket for ${sessionId}`);
    return socket;
  }

  async function endRoom(room, dispatcher) {
    const ending = emitWithAck(dispatcher, "room:end", undefined, 8000);
    const result = await ending;
    assert.equal(result.ok, true);
    assert.equal(result.room.status, "ended");
  }

  try {
    mockTranscription.events.emit("stream:started", {
      sessionId: "drain-timeout-session",
      speaker: "dispatcher",
      streamId: "drain-timeout-stream"
    });
    const drainStartedAt = Date.now();
    const timedOutDrain = await bridge.waitForAudioEnd(
      "drain-timeout-session",
      "dispatcher",
      30
    );
    assert.equal(timedOutDrain.closed, false);
    assert.equal(timedOutDrain.timedOut, true);
    assert.ok(Date.now() - drainStartedAt < 500);
    mockTranscription.events.emit("stream:closed", {
      sessionId: "drain-timeout-session",
      speaker: "dispatcher",
      streamId: "drain-timeout-stream",
      unexpected: false
    });

    const roomA = roomService.createRoom();
    const roomB = roomService.createRoom();
    roomIds.push(roomA.sessionId, roomB.sessionId);
    const dispatcherA = await connectAndJoin(roomA, "dispatcher");
    const citizenA = await connectAndJoin(roomA, "citizen");
    const dispatcherB = await connectAndJoin(roomB, "dispatcher");
    const citizenB = await connectAndJoin(roomB, "citizen");
    dispatchers.set(roomA.sessionId, dispatcherA);
    dispatchers.set(roomB.sessionId, dispatcherB);
    assert.equal(
      [...mockTranscription.subscribers].filter(
        ({ filters }) => filters.finalizedOnly === true
      ).length,
      1
    );

    await Promise.all([
      startAudio(dispatcherA, roomA.sessionId, "dispatcher"),
      startAudio(citizenA, roomA.sessionId, "citizen"),
      startAudio(dispatcherB, roomB.sessionId, "dispatcher"),
      startAudio(citizenB, roomB.sessionId, "citizen")
    ]);
    await waitForCondition(() => mockTranscription.sentAudio.length === 4);
    assert.equal(mockTranscription.sentAudio.length, 4);
    assert.deepEqual(
      mockTranscription.sentAudio.map(({ sessionId, speaker }) => [sessionId, speaker]).sort(),
      [
        [roomA.sessionId, "citizen"],
        [roomA.sessionId, "dispatcher"],
        [roomB.sessionId, "citizen"],
        [roomB.sessionId, "dispatcher"]
      ].sort()
    );

    const signalInA = waitForEvent(citizenA, "webrtc:signal");
    const isolatedSignal = waitForEvent(citizenB, "webrtc:signal", () => true, 150);
    const signalResult = await emitWithAck(dispatcherA, "webrtc:signal", {
      type: "offer",
      description: { type: "offer", sdp: "mock-sdp" }
    });
    assert.equal(signalResult.ok, true);
    assert.equal((await signalInA).from, "dispatcher");
    await assert.rejects(isolatedSignal, /Timed out waiting/);

    releaseHeldDispatcherA = mockTranscription.holdNextClose(
      roomA.sessionId,
      "dispatcher"
    );
    let audioEndAcknowledged = false;
    const audioEnd = emitWithAck(dispatcherA, "audio:end", {
      sessionId: roomA.sessionId,
      speaker: "dispatcher"
    }).then((result) => {
      audioEndAcknowledged = true;
      return result;
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(audioEndAcknowledged, false);
    const proposalA = waitForEvent(
      dispatcherA,
      "visual:proposal",
      (event) => event.sessionId === roomA.sessionId
    );
    mockTranscription.publishTranscript({
      ...createTranscript(
        roomA.sessionId,
        "dispatcher",
        "interim only",
        "a-interim-1"
      ),
      isFinal: false,
      speechFinal: false
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(detectionCalls.length, 0);
    mockTranscription.publishTranscript(
      createTranscript(roomA.sessionId, "dispatcher", "Move the patient's arm", "a-final-1")
    );
    const instructionA = await waitForEvent(
      dispatcherA,
      "instruction:update",
      (event) => event.sessionId === roomA.sessionId
    );
    const visualProposalA = await proposalA;
    assert.equal(visualProposalA.instructionId, instructionA.instructionId);
    assert.equal(visualProposalA.text, instructionA.text);
    assert.equal(monitors.get(citizenA).count("visual:display"), 0);
    assert.equal(monitors.get(dispatcherB).count("instruction:update"), 0);
    assert.equal(
      monitors.get(citizenB).count(
        "transcript:update",
        (event) => event.transcriptId === "a-final-1"
      ),
      0
    );
    releaseHeldDispatcherA();
    releaseHeldDispatcherA = null;
    assert.equal((await audioEnd).ok, true);

    const displayA = waitForEvent(
      citizenA,
      "visual:display",
      (event) => event.instructionId === instructionA.instructionId
    );
    const approvalA = await emitWithAck(dispatcherA, "visual:approve", {
      instructionId: instructionA.instructionId
    });
    assert.equal(approvalA.ok, true);
    assert.equal((await displayA).sessionId, roomA.sessionId);
    const deniedCitizenMode = await emitWithAck(citizenB, "visual:mode:set", {
      mode: "automatic"
    });
    assert.equal(deniedCitizenMode.ok, false);
    const modeResult = await emitWithAck(dispatcherB, "visual:mode:set", {
      mode: "automatic"
    });
    assert.equal(modeResult.ok, true);

    const proposalB = waitForEvent(
      dispatcherB,
      "visual:proposal",
      (event) => event.text === "Use the oxygen mask"
    );
    const displayB = waitForEvent(
      citizenB,
      "visual:display",
      (event) => event.text === "Use the oxygen mask"
    );
    mockTranscription.publishTranscript(
      createTranscript(roomB.sessionId, "dispatcher", "Use the oxygen mask", "b-final-1")
    );
    const instructionB1 = await waitForEvent(
      dispatcherB,
      "instruction:update",
      (event) => event.text === "Use the oxygen mask"
    );
    assert.equal((await proposalB).instructionId, instructionB1.instructionId);
    assert.equal((await displayB).instructionId, instructionB1.instructionId);
    assert.equal(monitors.get(citizenA).count("visual:display"), 1);
    assert.equal(monitors.get(citizenB).count("instruction:audio"), 0);

    const clearB1 = waitForEvent(
      citizenB,
      "visual:clear",
      (event) => event.instructionId === instructionB1.instructionId
    );
    const displayB2 = waitForEvent(
      citizenB,
      "visual:display",
      (event) => event.text === "Raise the bed"
    );
    const instructionB2Wait = waitForEvent(
      dispatcherB,
      "instruction:update",
      (event) => event.text === "Raise the bed"
    );
    mockTranscription.publishTranscript(
      createTranscript(roomB.sessionId, "dispatcher", "Raise the bed", "b-final-2")
    );
    const instructionB2 = await instructionB2Wait;
    assert.equal(instructionB2.replacesInstructionId, instructionB1.instructionId);
    assert.equal((await clearB1).instructionId, instructionB1.instructionId);
    assert.equal((await displayB2).instructionId, instructionB2.instructionId);
    assert.equal(
      matchingCalls.filter((item) => item.sessionId === roomB.sessionId).length,
      2
    );
    assert.equal(monitors.get(citizenB).count("instruction:audio"), 0);

    const clearCancelled = waitForEvent(
      citizenB,
      "visual:clear",
      (event) => event.instructionId === instructionB2.instructionId
    );
    const cancelNotice = waitForEvent(
      dispatcherB,
      "instruction:cancelled",
      (event) => event.instructionId === instructionB2.instructionId
    );
    mockTranscription.publishTranscript(
      createTranscript(
        roomB.sessionId,
        "dispatcher",
        "cancel current instruction",
        "b-final-3"
      )
    );
    assert.equal((await clearCancelled).instructionId, instructionB2.instructionId);
    assert.equal((await cancelNotice).instructionId, instructionB2.instructionId);

    const instructionB3Wait = waitForEvent(
      dispatcherB,
      "instruction:update",
      (event) => event.text === "Open the airway"
    );
    const displayB3 = waitForEvent(
      citizenB,
      "visual:display",
      (event) => event.text === "Open the airway"
    );
    mockTranscription.publishTranscript(
      createTranscript(roomB.sessionId, "dispatcher", "Open the airway", "b-final-4")
    );
    const instructionB3 = await instructionB3Wait;
    assert.equal((await displayB3).instructionId, instructionB3.instructionId);

    const manuallyClearedB3 = waitForEvent(
      citizenB,
      "visual:clear",
      (event) => event.instructionId === instructionB3.instructionId
    );
    const manuallyCancelledTtsB3 = waitForEvent(
      citizenB,
      "instruction:cancelled",
      (event) => event.instructionId === instructionB3.instructionId
    );
    const manualCancellation = await emitWithAck(dispatcherB, "instruction:cancelled", {
      sessionId: roomB.sessionId,
      instructionId: instructionB3.instructionId
    });
    assert.equal(manualCancellation.ok, true);
    assert.equal((await manuallyClearedB3).instructionId, instructionB3.instructionId);
    assert.equal((await manuallyCancelledTtsB3).instructionId, instructionB3.instructionId);

    const instructionB4Wait = waitForEvent(
      dispatcherB,
      "instruction:update",
      (event) => event.text === "Prepare the oxygen"
    );
    const displayB4 = waitForEvent(
      citizenB,
      "visual:display",
      (event) => event.text === "Prepare the oxygen"
    );
    mockTranscription.publishTranscript(
      createTranscript(roomB.sessionId, "dispatcher", "Prepare the oxygen", "b-final-5")
    );
    const instructionB4 = await instructionB4Wait;
    assert.equal((await displayB4).instructionId, instructionB4.instructionId);
    assert.equal(instructionB4.replacesInstructionId, null);
    assert.equal(
      matchingCalls.filter((item) => item.sessionId === roomB.sessionId).length,
      4
    );

    const visuallyClearedB4 = waitForEvent(
      citizenB,
      "visual:clear",
      (event) => event.instructionId === instructionB4.instructionId
    );
    const visuallyCancelledTtsB4 = waitForEvent(
      citizenB,
      "instruction:cancelled",
      (event) => event.instructionId === instructionB4.instructionId
    );
    const visualCancellation = await emitWithAck(dispatcherB, "visual:cancel", {
      instructionId: instructionB4.instructionId
    });
    assert.equal(visualCancellation.ok, true);
    assert.equal((await visuallyClearedB4).instructionId, instructionB4.instructionId);
    assert.equal((await visuallyCancelledTtsB4).instructionId, instructionB4.instructionId);

    const dispatcherAHistory = mockTranscription.getTranscriptHistory(roomA.sessionId);
    assert.equal(dispatcherAHistory.length, 1);
    dispatcherA.disconnect();
    clients.delete(dispatcherA);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(roomService.getPublicRoom(roomA.sessionId).status, "waiting");
    assert.equal(mockTranscription.cleanupCalls.includes(roomA.sessionId), false);
    const reconnectedDispatcherA = await connectAndJoin(roomA, "dispatcher");
    dispatchers.set(roomA.sessionId, reconnectedDispatcherA);
    const [serverReconnectedDispatcher] = (await io.in(roomA.sessionId).fetchSockets())
      .filter((candidate) => candidate.data.participant?.role === "dispatcher");
    assert.equal(
      serverReconnectedDispatcher.data.liveAidParticipant.participantId,
      `${roomA.sessionId}:dispatcher`
    );
    const resumedTranscript = waitForEvent(
      reconnectedDispatcherA,
      "transcript:update",
      (event) => event.transcriptId === "a-final-1"
    );
    const resumeResult = await emitWithAck(reconnectedDispatcherA, "transcript:resume", {
      sessionId: roomA.sessionId,
      speaker: "dispatcher"
    });
    assert.equal(resumeResult.ok, true);
    assert.equal((await resumedTranscript).text, "Move the patient's arm");
    assert.equal(roomService.getPublicRoom(roomA.sessionId).status, "active");

    await endRoom(roomA, reconnectedDispatcherA);
    assert.ok(mockTranscription.cleanupCalls.includes(roomA.sessionId));
    assert.equal(roomService.getPublicRoom(roomB.sessionId).status, "active");
    assert.equal(monitors.get(citizenB).count("room:updated", (room) => room.status === "ended"), 0);

    const sentBeforeFailure = mockTranscription.sentAudio.length;
    dispatcherB.emit("audio:chunk", {
      sessionId: roomB.sessionId,
      speaker: "dispatcher",
      sequence: 1,
      audio: Buffer.alloc(3200)
    });
    await waitForCondition(() => mockTranscription.sentAudio.length === sentBeforeFailure + 1);
    assert.equal(mockTranscription.sentAudio.length, sentBeforeFailure + 1);
    const unavailableNotice = waitForEvent(
      dispatcherB,
      "transcript:error",
      (event) =>
        event.sessionId === roomB.sessionId &&
        event.code === "AI_UNAVAILABLE"
    );
    const citizenProviderError = assert.rejects(
      waitForEvent(citizenB, "transcript:error", () => true, 120),
      /Timed out waiting/
    );
    mockTranscription.publishTranscript(
      createTranscript(roomB.sessionId, "dispatcher", "AI unavailable", "b-final-6")
    );
    const providerNotice = await unavailableNotice;
    assert.match(providerNotice.message, /temporarily unavailable/i);
    assert.doesNotMatch(providerNotice.message, /mock provider details/i);
    await citizenProviderError;
    assert.equal(roomService.getPublicRoom(roomB.sessionId).status, "active");

    const sentAfterProviderError = mockTranscription.sentAudio.length;
    dispatcherB.emit("audio:chunk", {
      sessionId: roomB.sessionId,
      speaker: "dispatcher",
      sequence: 2,
      audio: Buffer.alloc(3200)
    });
    await waitForCondition(() => mockTranscription.sentAudio.length === sentAfterProviderError + 1);

    const analysisIncompleteNotice = waitForEvent(
      dispatcherB,
      "transcript:error",
      (event) =>
        event.sessionId === roomB.sessionId &&
        event.code === "INSTRUCTION_ANALYSIS_INCOMPLETE"
    );
    const citizenAnalysisError = assert.rejects(
      waitForEvent(citizenB, "transcript:error", () => true, 120),
      /Timed out waiting/
    );
    mockTranscription.publishTranscript(
      createTranscript(
        roomB.sessionId,
        "dispatcher",
        "Analysis incomplete",
        "b-final-7"
      )
    );
    const incompleteNotice = await analysisIncompleteNotice;
    assert.match(incompleteNotice.message, /repeat the instruction/i);
    await citizenAnalysisError;

    const recovery = waitForEvent(dispatcherB, "transcript:recovered");
    const isolated = assert.rejects(
      waitForEvent(citizenB, "transcript:recovered", () => true, 150),
      /Timed out waiting/
    );
    mockTranscription.publishTranscript(
      createTranscript(roomB.sessionId, "dispatcher", "Provider recovered", "b-final-8")
    );
    assert.deepEqual(await recovery, {
      sessionId: roomB.sessionId, code: "AI_UNAVAILABLE", errorId: providerNotice.errorId
    });
    await isolated;

    await endRoom(roomB, dispatcherB);
    assert.ok(mockTranscription.cleanupCalls.includes(roomB.sessionId));
    assert.equal(detectionCalls.filter((item) => item.sessionId === roomA.sessionId).length, 1);
    assert.equal(detectionCalls.filter((item) => item.sessionId === roomB.sessionId).length, 8);

    const roomD = roomService.createRoom();
    roomIds.push(roomD.sessionId);
    const dispatcherD = await connectAndJoin(roomD, "dispatcher");
    const citizenD = await connectAndJoin(roomD, "citizen");
    dispatchers.set(roomD.sessionId, dispatcherD);
    await Promise.all([
      startAudio(dispatcherD, roomD.sessionId, "dispatcher"),
      startAudio(citizenD, roomD.sessionId, "citizen")
    ]);

    const activeAnalysisTranscript = createTranscript(
      roomD.sessionId,
      "dispatcher",
      "Hold analysis during room ending",
      "d-analysis-pending"
    );
    mockTranscription.publishTranscript(activeAnalysisTranscript);
    await waitForCondition(() => pendingAnalysisBySession.has(roomD.sessionId));

    const releaseDispatcherAudioClose = mockTranscription.holdNextClose(
      roomD.sessionId,
      "dispatcher"
    );
    const endingRequest = waitForEvent(
      dispatcherD,
      "room:end:request",
      (event) => event.sessionId === roomD.sessionId
    );
    const endStartedAt = Date.now();
    const endingResult = emitWithAck(dispatcherD, "room:end", undefined, 5000);
    await endingRequest;
    await waitForCondition(() => cancelledAnalysisSessions.has(roomD.sessionId));
    assert.equal(roomService.getPublicRoom(roomD.sessionId).status, "active");

    const lastTranscript = createTranscript(
      roomD.sessionId,
      "dispatcher",
      "Please point to the window.",
      "d-final-during-ending"
    );
    const lastTranscriptUpdate = waitForEvent(
      dispatcherD,
      "transcript:update",
      (event) => event.transcriptId === lastTranscript.transcriptId
    );
    mockTranscription.publishTranscript(lastTranscript);
    assert.equal((await lastTranscriptUpdate).text, lastTranscript.text);
    assert.ok(
      mockTranscription.getTranscriptHistory(roomD.sessionId)
        .some(({ transcriptId }) => transcriptId === lastTranscript.transcriptId)
    );
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(
      detectionCalls.filter(
        ({ sessionId, transcriptId }) =>
          sessionId === roomD.sessionId &&
          transcriptId === lastTranscript.transcriptId
      ).length,
      0
    );

    releaseDispatcherAudioClose();
    const endedRoomD = await endingResult;
    assert.equal(endedRoomD.room.status, "ended");
    assert.ok(Date.now() - endStartedAt < 1000);
    assert.equal(
      monitors.get(dispatcherD).count("instruction:update"),
      0
    );
    assert.ok(mockTranscription.cleanupCalls.includes(roomD.sessionId));

    const roomC = roomService.createRoom();
    roomIds.push(roomC.sessionId);
    const dispatcherC = await connectAndJoin(roomC, "dispatcher");
    const citizenC = await connectAndJoin(roomC, "citizen");
    await Promise.all([
      startAudio(dispatcherC, roomC.sessionId, "dispatcher"),
      startAudio(citizenC, roomC.sessionId, "citizen")
    ]);
    await waitForCondition(() => mockTranscription.sentAudio.length === sentBeforeFailure + 4);
    dispatcherC.disconnect();
    citizenC.disconnect();
    clients.delete(dispatcherC);
    clients.delete(citizenC);
    await waitForCondition(
      () => roomService.getPublicRoom(roomC.sessionId).status === "ended",
      2000
    );
    assert.ok(mockTranscription.cleanupCalls.includes(roomC.sessionId));
  } finally {
    if (releaseHeldDispatcherA) {
      releaseHeldDispatcherA();
    }
    for (const sessionId of roomIds) {
      try {
        if (roomService.getPublicRoom(sessionId).status !== "ended") {
          roomService.finishRoom(sessionId);
        }
        await coordinator.closeSession(sessionId, "test-cleanup");
        await endTranscriptionSession(sessionId);
      } catch (error) {
        if (error.code !== "ROOM_NOT_FOUND") {
          throw error;
        }
      }
    }
    for (const socket of clients) {
      socket.disconnect();
    }
    await new Promise((resolve) => io.close(resolve));
    bridge.dispose();
    restoreInstructionHandler();
    removeRoomListener();
    Object.assign(transcriptionService, originalMethods);
    for (const sessionId of roomIds) {
      instructionTtsService.cleanupSession(sessionId);
    }
  }
});
