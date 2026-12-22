const assert = require("node:assert/strict");
const test = require("node:test");
const roomService = require("../services/roomService");
const { registerRoomSocketHandlers } = require("../socket/roomSocket");

function createSocket(id) {
  const handlers = new Map();
  const middleware = [];
  const signalsSent = [];

  return {
    id,
    data: {},
    connected: true,
    handlers,
    signalsSent,
    on(event, handler) {
      handlers.set(event, handler);
    },
    use(handler) {
      middleware.push(handler);
    },
    async join() {},
    receive(event, ...args) {
      let blocked = false;
      for (const handler of middleware) {
        handler([event, ...args], (error) => {
          blocked ||= Boolean(error);
        });
      }
      if (blocked) {
        return false;
      }
      const handler = handlers.get(event);
      if (handler) {
        return handler(...args);
      }
      return true;
    },
    disconnect() {
      if (!this.connected) {
        return;
      }
      this.connected = false;
      this.receive("disconnect");
    },
    to(room) {
      return {
        emit(event, payload) {
          signalsSent.push({ room, event, payload });
        }
      };
    }
  };
}

function createSocketHarness(options) {
  let onConnection;
  const sockets = [];
  const emitted = [];
  let disconnectCount = 0;
  const io = {
    on(event, handler) {
      if (event === "connection") onConnection = handler;
    },
    to(room) {
      return {
        emit(event, payload) {
          emitted.push({ room, event, payload });
          for (const socket of sockets) {
            if (socket.data.participant?.sessionId === room) {
              socket.receive(event, payload);
            }
          }
        }
      };
    },
    in(room) {
      return {
        disconnectSockets() {
          disconnectCount += 1;
          for (const socket of sockets) {
            if (socket.data.participant?.sessionId === room) {
              socket.disconnect();
            }
          }
        }
      };
    }
  };
  registerRoomSocketHandlers(io, roomService, options);
  return {
    connect(socket) {
      sockets.push(socket);
      onConnection(socket);
    },
    emitted,
    getDisconnectCount() {
      return disconnectCount;
    }
  };
}

function emitWithAck(socket, event, payload) {
  return new Promise((resolve) => {
    socket.receive(event, payload, resolve);
  });
}

function emitRoomEnd(socket) {
  return new Promise((resolve) => {
    socket.receive("room:end", resolve);
  });
}

async function joinBothParticipants(harness, room) {
  const dispatcher = createSocket("dispatcher-socket");
  const citizen = createSocket("citizen-socket");
  harness.connect(dispatcher);
  harness.connect(citizen);

  await emitWithAck(dispatcher, "room:join", {
    sessionId: room.sessionId,
    role: "dispatcher",
    token: room.tokens.dispatcher
  });
  await emitWithAck(citizen, "room:join", {
    sessionId: room.sessionId,
    role: "citizen",
    token: room.tokens.citizen
  });
  return { dispatcher, citizen };
}

test("relays signaling only from authenticated participants in an active room", async () => {
  const room = roomService.createRoom();
  const harness = createSocketHarness();
  const dispatcher = createSocket("dispatcher-socket");
  const citizen = createSocket("citizen-socket");
  harness.connect(dispatcher);
  harness.connect(citizen);

  const unauthorized = await emitWithAck(dispatcher, "webrtc:signal", {
    type: "offer",
    description: { type: "offer", sdp: "test-sdp" }
  });
  assert.equal(unauthorized.error.code, "NOT_A_PARTICIPANT");

  await emitWithAck(dispatcher, "room:join", {
    sessionId: room.sessionId,
    role: "dispatcher",
    token: room.tokens.dispatcher
  });
  await emitWithAck(citizen, "room:join", {
    sessionId: room.sessionId,
    role: "citizen",
    token: room.tokens.citizen
  });

  const invalidCandidate = await emitWithAck(dispatcher, "webrtc:signal", {
    type: "ice-candidate",
    candidate: { candidate: "candidate:1", sdpMLineIndex: -1 }
  });
  assert.equal(invalidCandidate.error.code, "INVALID_SIGNAL");

  const offer = {
    type: "offer",
    description: { type: "offer", sdp: "test-sdp" }
  };
  const accepted = await emitWithAck(dispatcher, "webrtc:signal", offer);

  assert.deepEqual(accepted, { ok: true });
  assert.deepEqual(dispatcher.signalsSent, [{
    room: room.sessionId,
    event: "webrtc:signal",
    payload: { ...offer, from: "dispatcher" }
  }]);
  assert.deepEqual(citizen.signalsSent, []);
});

test("waits for both audio ends and ready acknowledgements before disconnecting", async () => {
  const room = roomService.createRoom();
  const harness = createSocketHarness();
  const { dispatcher, citizen } = await joinBothParticipants(harness, room);
  for (const [socket, speaker] of [
    [dispatcher, "dispatcher"],
    [citizen, "citizen"]
  ]) {
    socket.receive("audio:start", { sessionId: room.sessionId, speaker });
  }

  const ending = emitRoomEnd(dispatcher);
  const duplicateEnding = emitRoomEnd(citizen);
  assert.equal(harness.emitted.filter(({ event }) => event === "room:end:request").length, 1);
  assert.equal(harness.getDisconnectCount(), 0);
  assert.equal(
    dispatcher.receive("audio:chunk", {
      sessionId: room.sessionId,
      speaker: "dispatcher",
      sequence: 0,
      audio: new ArrayBuffer(3200)
    }),
    false
  );

  for (const [socket, speaker] of [
    [dispatcher, "dispatcher"],
    [citizen, "citizen"]
  ]) {
    socket.receive("room:end:request", { sessionId: room.sessionId });
    await emitWithAck(socket, "audio:end", {
      sessionId: room.sessionId,
      speaker
    });
    await emitWithAck(socket, "room:end:ready", { sessionId: room.sessionId });
  }

  const [result, duplicateResult] = await Promise.all([ending, duplicateEnding]);
  assert.equal(result.ok, true);
  assert.equal(duplicateResult.ok, true);
  assert.equal(result.completion, "normal");
  assert.deepEqual(result.missingAudioEnd, []);
  assert.equal(result.room.status, "ended");
  assert.equal(dispatcher.data.roomEndResult.completion, "normal");
  assert.equal(citizen.data.roomEndResult.completion, "normal");
  assert.equal(harness.getDisconnectCount(), 1);
  assert.equal(
    dispatcher.receive("audio:chunk", {
      sessionId: room.sessionId,
      speaker: "dispatcher",
      sequence: 0,
      audio: new ArrayBuffer(3200)
    }),
    false
  );
});

test("finishes once when a participant disconnects without audio:end", async () => {
  const room = roomService.createRoom();
  const harness = createSocketHarness({ endTimeoutMs: 100 });
  const { dispatcher, citizen } = await joinBothParticipants(harness, room);
  for (const [socket, speaker] of [
    [dispatcher, "dispatcher"],
    [citizen, "citizen"]
  ]) {
    socket.receive("audio:start", { sessionId: room.sessionId, speaker });
  }

  const ending = emitRoomEnd(dispatcher);
  dispatcher.receive("room:end:request", { sessionId: room.sessionId });
  await emitWithAck(dispatcher, "audio:end", {
    sessionId: room.sessionId,
    speaker: "dispatcher"
  });
  await emitWithAck(dispatcher, "room:end:ready", { sessionId: room.sessionId });
  citizen.disconnect();

  const result = await ending;
  assert.equal(result.ok, true);
  assert.equal(result.completion, "incomplete");
  assert.equal(result.reason, "participant_disconnected");
  assert.deepEqual(result.missingAudioEnd, ["citizen"]);
  assert.equal(result.room.status, "ended");
  assert.equal(citizen.data.roomEndResult.completion, "incomplete");
  assert.equal(citizen.data.roomEndResult.reason, "participant_disconnected");
  assert.equal(harness.getDisconnectCount(), 1);
});

test("uses a bounded timeout to clean up when acknowledgements never arrive", async () => {
  const room = roomService.createRoom();
  const harness = createSocketHarness({ endTimeoutMs: 15 });
  const { dispatcher, citizen } = await joinBothParticipants(harness, room);
  dispatcher.receive("audio:start", {
    sessionId: room.sessionId,
    speaker: "dispatcher"
  });
  citizen.receive("audio:start", {
    sessionId: room.sessionId,
    speaker: "citizen"
  });

  const result = await emitRoomEnd(dispatcher);
  assert.equal(result.ok, true);
  assert.equal(result.completion, "incomplete");
  assert.equal(result.reason, "timeout");
  assert.deepEqual(result.missingAudioEnd, ["dispatcher", "citizen"]);
  assert.deepEqual(result.missingParticipants, ["dispatcher", "citizen"]);
  assert.equal(result.room.status, "ended");
  assert.equal(harness.getDisconnectCount(), 1);
});

test("signals call termination before audio and room cleanup begins", async () => {
  const room = roomService.createRoom();
  const terminationSignals = [];
  const harness = createSocketHarness({
    onRoomEnding(sessionId) {
      terminationSignals.push({
        sessionId,
        roomStatus: roomService.getPublicRoom(sessionId).status
      });
    }
  });
  const { dispatcher, citizen } = await joinBothParticipants(harness, room);

  const ending = emitRoomEnd(dispatcher);
  assert.deepEqual(terminationSignals, [{
    sessionId: room.sessionId,
    roomStatus: "active"
  }]);
  assert.equal(
    harness.emitted.filter(({ event }) => event === "room:end:request").length,
    1
  );

  await emitWithAck(dispatcher, "room:end:ready", { sessionId: room.sessionId });
  await emitWithAck(citizen, "room:end:ready", { sessionId: room.sessionId });
  const result = await ending;

  assert.equal(result.ok, true);
  assert.equal(result.room.status, "ended");
  assert.equal(terminationSignals.length, 1);
});
