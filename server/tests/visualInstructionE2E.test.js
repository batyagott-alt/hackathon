const assert = require("node:assert/strict");
const http = require("node:http");
const { test } = require("node:test");
const express = require("express");
const { Server } = require("socket.io");
const { io: ioClient } = require("../../client/node_modules/socket.io-client");

const createRoomRoutes = require("../routes/roomRoutes");
const roomService = require("../services/roomService");
const { getHistory } = require("../services/contextService");
const {
  cleanupSession,
  handleTranscript
} = require("../services/transcriptHandler");
const { createInstructionCoordinator } = require("../services/instructionCoordinator");
const { registerRoomSocketHandlers } = require("../socket/roomSocket");
const {
  registerVisualInstructionSocketHandlers
} = require("../socket/visualInstructionSocket");

const AI_URL = "https://api.prod.adaptionlabs.ai/api/v1/chat/completions";

function postRoom(port) {
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: "/api/rooms",
        method: "POST"
      },
      (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => {
          body += chunk;
        });
        response.on("end", () => {
          if (response.statusCode !== 201) {
            reject(new Error(`Room creation failed with HTTP ${response.statusCode}`));
            return;
          }
          resolve(JSON.parse(body));
        });
      }
    );
    request.on("error", reject);
    request.end();
  });
}

function connectTestSocket(url) {
  return new Promise((resolve, reject) => {
    const socket = ioClient(url, {
      forceNew: true,
      reconnection: false,
      timeout: 3000,
      transports: ["websocket"]
    });
    const timeout = setTimeout(() => {
      socket.disconnect();
      reject(new Error("Timed out connecting the Socket.IO test client."));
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

function emitWithAck(socket, event, payload) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      reject(new Error(`Timed out waiting for ${event} acknowledgement.`));
    }, 3000);
    const acknowledge = (response) => {
      clearTimeout(timeout);
      resolve(response);
    };
    if (payload === undefined) {
      socket.emit(event, acknowledge);
    } else {
      socket.emit(event, payload, acknowledge);
    }
  });
}

function waitForEvent(socket, event, predicate = () => true) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      socket.off(event, listener);
      reject(new Error(`Timed out waiting for Socket.IO event ${event}.`));
    }, 3000);
    const listener = (payload) => {
      if (!predicate(payload)) {
        return;
      }
      clearTimeout(timeout);
      socket.off(event, listener);
      resolve(payload);
    };
    socket.on(event, listener);
  });
}

function monitorSocket(socket) {
  const events = [];
  socket.onAny((event, ...args) => {
    events.push({ event, payload: args[0] });
  });
  return {
    count(event, predicate = () => true) {
      return events.filter(
        (entry) => entry.event === event && predicate(entry.payload)
      ).length;
    },
    events
  };
}

let transcriptSequence = 0;

function createTranscript(sessionId, text, speaker = "dispatcher") {
  const sequence = ++transcriptSequence;
  return {
    sessionId,
    transcriptId: `visual-e2e-${sequence}`,
    speaker,
    text,
    language: "en",
    isFinal: true,
    speechFinal: true,
    confidence: 0.98,
    timestamp: sequence
  };
}

async function join(socket, room, role) {
  const result = await emitWithAck(socket, "room:join", {
    sessionId: room.sessionId,
    role,
    token: room[`${role}Token`]
  });
  assert.equal(result.ok, true);
  return result.room;
}

function mockAIResponse(options) {
  const request = JSON.parse(options.body);
  const userMessage = request.messages.find((message) => message.role === "user");
  const conversation = JSON.parse(userMessage.content).conversation;
  const dispatcherMessages = conversation.filter(
    (message) => message.speaker === "dispatcher"
  );
  const latest = dispatcherMessages.at(-1);
  const sourceIds = latest.segments.map((segment) => segment.transcriptId);
  const result = {
    status: "MATCH",
    text: latest.text,
    transcriptIds: sourceIds
  };

  return {
    conversation,
    response: {
      ok: true,
      status: 200,
      headers: { get: () => null },
      async json() {
        return {
          choices: [{ message: { content: JSON.stringify(result) } }]
        };
      }
    }
  };
}

test("end-to-end visual instruction flow uses mocked AI and real Socket.IO clients", {
  timeout: 15000
}, async (t) => {
  const previousEnvironment = {
    ADAPTION_API_KEY: process.env.ADAPTION_API_KEY,
    ADAPTION_MODEL: process.env.ADAPTION_MODEL,
    ADAPTION_TIMEOUT_MS: process.env.ADAPTION_TIMEOUT_MS
  };
  process.env.ADAPTION_API_KEY = "visual-e2e-test-key";
  process.env.ADAPTION_MODEL = "visual-e2e-test-model";
  process.env.ADAPTION_TIMEOUT_MS = "1000";

  const app = express();
  app.use(express.json());
  app.use(
    "/api/rooms",
    createRoomRoutes({
      roomService,
      clientUrl: "http://localhost:5173"
    })
  );
  const server = http.createServer(app);
  const io = new Server(server, { cors: { origin: "*" } });
  const sessionIds = new Set();
  const sockets = new Set();
  const aiRequests = [];
  const matchRequests = [];
  const matchingErrors = [];
  const coordinator = createInstructionCoordinator({
    handleTranscript,
    cleanupTranscriptSession: cleanupSession,
    getRoomStatus(sessionId) {
      return roomService.getPublicRoom(sessionId).status;
    },
    allowAutomaticMode: true,
    async matchVisualInstruction({ sessionId, instructionId, text }) {
      matchRequests.push({ sessionId, instructionId, text });
      if (text === "Trigger a visual matching failure.") {
        throw new Error("mock visual model unavailable");
      }
      const mediaId = `media-${matchRequests.length}`;
      return {
        sessionId,
        instructionId,
        mediaId,
        mediaUrl: `/media/animations/${mediaId}.svg`,
        mediaType: "animation",
        requiresDispatcherApproval: false,
        medicalReviewStatus: "not_medical_instruction",
        similarityScore: 0.94
      };
    },
    async emitToRole(sessionId, role, event, payload) {
      const roomSockets = await io.in(sessionId).fetchSockets();
      for (const socket of roomSockets) {
        if (socket.data.participant?.role === role) {
          socket.emit(event, payload);
        }
      }
    },
    onMatchingError(error) {
      matchingErrors.push(error.message);
    }
  });

  registerRoomSocketHandlers(io, roomService, {
    endTimeoutMs: 30,
    onRoomEnded: (sessionId) => coordinator.closeSession(sessionId, "room-ending")
  });
  registerVisualInstructionSocketHandlers(io, roomService, coordinator);

  t.after(async () => {
    for (const sessionId of sessionIds) {
      try {
        if (roomService.getPublicRoom(sessionId).status !== "ended") {
          roomService.finishRoom(sessionId);
        }
        await coordinator.closeSession(sessionId, "test-cleanup");
      } catch (error) {
        if (error.code !== "ROOM_NOT_FOUND") {
          throw error;
        }
      }
    }
    for (const socket of sockets) {
      socket.disconnect();
    }
    await new Promise((resolve) => io.close(resolve));
    for (const [key, value] of Object.entries(previousEnvironment)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });

  t.mock.method(global, "fetch", async (url, options) => {
    assert.equal(url, AI_URL);
    const mocked = mockAIResponse(options);
    aiRequests.push(mocked.conversation);
    return mocked.response;
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = server.address().port;
  const url = `http://127.0.0.1:${port}`;

  async function createCall() {
    const createdRoom = await postRoom(port);
    const citizenToken = new URL(createdRoom.citizenJoinUrl).searchParams.get(
      "token"
    );
    const room = { ...createdRoom, citizenToken };
    sessionIds.add(room.sessionId);
    const dispatcher = await connectTestSocket(url);
    const citizen = await connectTestSocket(url);
    sockets.add(dispatcher);
    sockets.add(citizen);
    const dispatcherEvents = monitorSocket(dispatcher);
    const citizenEvents = monitorSocket(citizen);
    await join(dispatcher, room, "dispatcher");
    const activeRoom = await join(citizen, room, "citizen");
    assert.equal(activeRoom.status, "active");
    return {
      room,
      dispatcher,
      citizen,
      dispatcherEvents,
      citizenEvents
    };
  }

  const firstCall = await createCall();
  const { room: roomA, dispatcher: dispatcherA, citizen: citizenA } = firstCall;
  const { dispatcherEvents: dispatcherAEvents, citizenEvents: citizenAEvents } =
    firstCall;

  const defaultMode = await emitWithAck(dispatcherA, "visual:mode:get");
  assert.deepEqual(defaultMode, {
    ok: true,
    sessionId: roomA.sessionId,
    mode: "controlled"
  });

  const controlledProposalPromise = waitForEvent(
    dispatcherA,
    "visual:proposal",
    (payload) => payload.sessionId === roomA.sessionId
  );
  const firstTranscript = createTranscript(
    roomA.sessionId,
    "Please raise your hand."
  );
  const firstResult = await coordinator.processTranscript(firstTranscript);
  const controlledProposal = await controlledProposalPromise;
  assert.equal(firstResult.status, "MATCH");
  assert.equal(controlledProposal.text, firstTranscript.text);
  assert.equal(controlledProposal.sessionId, roomA.sessionId);
  assert.equal(
    citizenAEvents.count("visual:display"),
    0,
    "controlled visuals must remain hidden before approval"
  );

  const forbiddenState = await emitWithAck(citizenA, "visual:state:get");
  assert.equal(forbiddenState.error.code, "DISPATCHER_REQUIRED");
  const pending = await emitWithAck(dispatcherA, "visual:state:get");
  assert.equal(pending.canApprove, true);
  assert.equal(pending.candidate.instructionId, controlledProposal.instructionId);

  const citizenApproval = await emitWithAck(citizenA, "visual:approve", {
    instructionId: controlledProposal.instructionId
  });
  assert.equal(citizenApproval.ok, false);
  assert.equal(citizenApproval.error.code, "DISPATCHER_REQUIRED");

  const firstDisplayPromise = waitForEvent(
    citizenA,
    "visual:display",
    (payload) => payload.instructionId === controlledProposal.instructionId
  );
  const firstApproval = await emitWithAck(dispatcherA, "visual:approve", {
    instructionId: controlledProposal.instructionId
  });
  const firstDisplay = await firstDisplayPromise;
  assert.equal(firstApproval.status, "displayed");
  assert.equal(firstDisplay.mediaId, controlledProposal.mediaId);

  const snapshot = await emitWithAck(dispatcherA, "visual:state:get");
  assert.equal(snapshot.status, "displayed");
  assert.equal(snapshot.canApprove, false);
  assert.equal(snapshot.candidate.instructionId, firstDisplay.instructionId);
  assert.equal(citizenAEvents.count("visual:display"), 1);

  const automaticMode = await emitWithAck(dispatcherA, "visual:mode:set", {
    mode: "automatic"
  });
  assert.equal(automaticMode.ok, true);
  assert.equal(automaticMode.mode, "automatic");

  const automaticProposalBPromise = waitForEvent(
    dispatcherA,
    "visual:proposal",
    (payload) =>
      payload.sessionId === roomA.sessionId &&
      payload.text === "Turn to your left."
  );
  const automaticDisplayBPromise = waitForEvent(
    citizenA,
    "visual:display",
    (payload) => payload.text === "Turn to your left."
  );
  await coordinator.processTranscript(
    createTranscript(roomA.sessionId, "Turn to your left.")
  );
  const automaticProposalB = await automaticProposalBPromise;
  const automaticDisplayB = await automaticDisplayBPromise;
  assert.equal(automaticProposalB.instructionId, automaticDisplayB.instructionId);

  const clearBPromise = waitForEvent(
    citizenA,
    "visual:clear",
    (payload) => payload.instructionId === automaticDisplayB.instructionId
  );
  const automaticProposalCPromise = waitForEvent(
    dispatcherA,
    "visual:proposal",
    (payload) =>
      payload.sessionId === roomA.sessionId &&
      payload.text === "Point to the door."
  );
  const automaticDisplayCPromise = waitForEvent(
    citizenA,
    "visual:display",
    (payload) => payload.text === "Point to the door."
  );
  await coordinator.processTranscript(
    createTranscript(roomA.sessionId, "Point to the door.")
  );
  await clearBPromise;
  const automaticProposalC = await automaticProposalCPromise;
  const automaticDisplayC = await automaticDisplayCPromise;
  assert.equal(automaticProposalC.instructionId, automaticDisplayC.instructionId);
  assert.notEqual(automaticDisplayB.mediaId, automaticDisplayC.mediaId);

  const clearCPromise = waitForEvent(
    citizenA,
    "visual:clear",
    (payload) => payload.instructionId === automaticDisplayC.instructionId
  );
  const cancelledPromise = waitForEvent(
    dispatcherA,
    "visual:cancelled",
    (payload) => payload.instructionId === automaticDisplayC.instructionId
  );
  const cancellation = await emitWithAck(dispatcherA, "visual:cancel", {
    instructionId: automaticDisplayC.instructionId
  });
  await clearCPromise;
  await cancelledPromise;
  assert.equal(cancellation.status, "cancelled");

  const secondCall = await createCall();
  const { room: roomB, dispatcher: dispatcherB, citizen: citizenB } = secondCall;
  const { dispatcherEvents: dispatcherBEvents, citizenEvents: citizenBEvents } =
    secondCall;
  const roomBProposalPromise = waitForEvent(
    dispatcherB,
    "visual:proposal",
    (payload) => payload.sessionId === roomB.sessionId
  );
  const roomBResult = await coordinator.processTranscript(
    createTranscript(roomB.sessionId, "Sit on the chair.")
  );
  const roomBProposal = await roomBProposalPromise;
  assert.equal(roomBResult.status, "MATCH");
  assert.equal(roomBProposal.sessionId, roomB.sessionId);
  assert.equal(dispatcherAEvents.count("visual:proposal", (payload) =>
    payload.instructionId === roomBProposal.instructionId
  ), 0);
  assert.equal(citizenAEvents.count("visual:display", (payload) =>
    payload.instructionId === roomBProposal.instructionId
  ), 0);
  assert.equal(citizenBEvents.count("visual:display"), 0);
  assert.equal(getHistory(roomB.sessionId).some((message) =>
    message.text === "Please raise your hand."
  ), false);

  const roomBApprovalPromise = waitForEvent(
    citizenB,
    "visual:display",
    (payload) => payload.instructionId === roomBProposal.instructionId
  );
  await emitWithAck(dispatcherB, "visual:approve", {
    instructionId: roomBProposal.instructionId
  });
  await roomBApprovalPromise;

  const activeVisualBeforeDisconnectPromise = waitForEvent(
    citizenA,
    "visual:display",
    (payload) => payload.text === "Move toward the window."
  );
  const activeVisualProposalPromise = waitForEvent(
    dispatcherA,
    "visual:proposal",
    (payload) => payload.text === "Move toward the window."
  );
  await coordinator.processTranscript(
    createTranscript(roomA.sessionId, "Move toward the window.")
  );
  const activeVisualBeforeDisconnect = await activeVisualBeforeDisconnectPromise;
  await activeVisualProposalPromise;
  const displayCountBeforeDisconnect = citizenAEvents.count("visual:display");

  const disconnectClearPromise = waitForEvent(
    citizenA,
    "visual:clear",
    (payload) =>
      payload.reason === "participant-disconnected" &&
      payload.instructionId === activeVisualBeforeDisconnect.instructionId
  );
  const roomAWaitingPromise = waitForEvent(
    citizenA,
    "room:updated",
    (payload) => payload.status === "waiting"
  );
  dispatcherA.disconnect();
  await disconnectClearPromise;
  await roomAWaitingPromise;

  const reconnectedDispatcher = await connectTestSocket(url);
  sockets.add(reconnectedDispatcher);
  const reconnectedDispatcherEvents = monitorSocket(reconnectedDispatcher);
  const rejoinedRoom = await join(reconnectedDispatcher, roomA, "dispatcher");
  assert.equal(rejoinedRoom.status, "active");
  const reconnectedMode = await emitWithAck(
    reconnectedDispatcher,
    "visual:mode:get"
  );
  assert.equal(reconnectedMode.mode, "automatic");
  assert.equal((await emitWithAck(reconnectedDispatcher, "visual:state:get")).candidate, null);
  assert.equal(citizenAEvents.count("visual:display"), displayCountBeforeDisconnect);

  const afterReconnectProposalPromise = waitForEvent(
    reconnectedDispatcher,
    "visual:proposal",
    (payload) => payload.text === "Wave with one hand."
  );
  const afterReconnectDisplayPromise = waitForEvent(
    citizenA,
    "visual:display",
    (payload) => payload.text === "Wave with one hand."
  );
  await coordinator.processTranscript(
    createTranscript(roomA.sessionId, "Wave with one hand.")
  );
  const afterReconnectProposal = await afterReconnectProposalPromise;
  const afterReconnectDisplay = await afterReconnectDisplayPromise;
  assert.equal(afterReconnectProposal.instructionId, afterReconnectDisplay.instructionId);
  const latestAIConversation = aiRequests.at(-1);
  assert.ok(latestAIConversation.some((message) =>
    message.text === "Please raise your hand."
  ));
  assert.ok(latestAIConversation.some((message) =>
    message.text === "Wave with one hand."
  ));

  // Simulate an approval whose result never reaches the dispatcher. The
  // read-only snapshot must confirm it without a second citizen display.
  assert.equal(reconnectedDispatcherEvents.count("visual:proposal"), 1);
  const reapproval = waitForEvent(reconnectedDispatcher, "visual:proposal",
    payload => payload.instructionId === afterReconnectProposal.instructionId);
  await emitWithAck(reconnectedDispatcher, "visual:mode:set", { mode: "controlled" });
  await reapproval;
  const beforeDisplay = citizenAEvents.count("visual:display");
  const approvedDisplay = waitForEvent(citizenA, "visual:display",
    payload => payload.instructionId === afterReconnectProposal.instructionId);
  reconnectedDispatcher.emit("visual:approve", { instructionId: afterReconnectProposal.instructionId });
  await approvedDisplay;
  const recovered = await emitWithAck(reconnectedDispatcher, "visual:state:get");
  assert.equal(recovered.status, "displayed");
  assert.equal(recovered.canApprove, false);
  assert.equal(citizenAEvents.count("visual:display"), beforeDisplay + 1);

  const requestCountBeforeClientInjection = aiRequests.length;
  reconnectedDispatcher.emit("transcript:event", {
    sessionId: roomA.sessionId,
    speaker: "dispatcher",
    text: "Client-injected instruction"
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(aiRequests.length, requestCountBeforeClientInjection);

  const unavailablePromise = waitForEvent(
    reconnectedDispatcher,
    "visual:unavailable",
    (payload) => payload.sessionId === roomA.sessionId
  );
  const failureResult = await coordinator.processTranscript(
    createTranscript(roomA.sessionId, "Trigger a visual matching failure.")
  );
  await unavailablePromise;
  assert.equal(failureResult.visualStatus, "unavailable");
  assert.deepEqual(matchingErrors, ["mock visual model unavailable"]);
  assert.equal(roomService.getPublicRoom(roomA.sessionId).status, "active");
  assert.equal(reconnectedDispatcher.connected, true);
  assert.equal(citizenA.connected, true);

  const relayedSignalPromise = waitForEvent(
    citizenA,
    "webrtc:signal",
    (payload) => payload.from === "dispatcher"
  );
  const relayedSignalAck = await emitWithAck(
    reconnectedDispatcher,
    "webrtc:signal",
    {
      type: "offer",
      description: { type: "offer", sdp: "test-sdp" }
    }
  );
  assert.equal(relayedSignalAck.ok, true);
  await relayedSignalPromise;

  const endRoomA = await emitWithAck(reconnectedDispatcher, "room:end");
  assert.equal(endRoomA.ok, true);
  assert.equal(endRoomA.room.status, "ended");
  assert.deepEqual(getHistory(roomA.sessionId), []);
  await assert.rejects(
    coordinator.processTranscript(
      createTranscript(roomA.sessionId, "This should not be processed.")
    ),
    { code: "ROOM_ENDED" }
  );

  const endRoomB = await emitWithAck(dispatcherB, "room:end");
  assert.equal(endRoomB.ok, true);
  assert.equal(endRoomB.room.status, "ended");
  assert.deepEqual(getHistory(roomB.sessionId), []);
  assert.equal(reconnectedDispatcherEvents.count("visual:proposal"), 2);
  assert.ok(matchRequests.some(({ sessionId }) => sessionId === roomB.sessionId));
});
