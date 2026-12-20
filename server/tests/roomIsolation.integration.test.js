const assert = require("node:assert/strict");
const http = require("node:http");
const test = require("node:test");
const { Server } = require("socket.io");
const { io: ioClient } = require("../../client/node_modules/socket.io-client");

const roomService = require("../services/roomService");
const { registerRoomSocketHandlers } = require("../socket/roomSocket");

function emitWithAck(socket, event, payload) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`Timed out waiting for ${event} acknowledgement.`)),
      2000
    );
    const acknowledge = (response) => {
      clearTimeout(timer);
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
    const timer = setTimeout(() => {
      socket.off(event, listener);
      reject(new Error(`Timed out waiting for ${event}.`));
    }, 2000);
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

function waitUntil(predicate, message) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + 2000;
    const check = () => {
      if (predicate()) {
        resolve();
      } else if (Date.now() >= deadline) {
        reject(new Error(message));
      } else {
        setTimeout(check, 5);
      }
    };
    check();
  });
}

function join(socket, room, role) {
  return emitWithAck(socket, "room:join", {
    sessionId: room.sessionId,
    role,
    token: room.tokens[role]
  });
}

function sendAudioChunk(socket, sessionId, speaker, sequence) {
  socket.emit("audio:chunk", {
    sessionId,
    speaker,
    sequence,
    audio: new ArrayBuffer(3200)
  });
}

function respondToRoomEnd(socket, sessionId) {
  const listener = (payload) => {
    if (payload.sessionId !== sessionId) {
      return;
    }
    socket.off("room:end:request", listener);
    socket.emit("room:end:ready", { sessionId });
  };
  socket.on("room:end:request", listener);
}

test("isolates signaling, audio, call ending, and disconnect across two rooms", {
  timeout: 10000
}, async (t) => {
  const server = http.createServer();
  const io = new Server(server);
  const clients = [];
  const receivedAudioChunks = [];

  registerRoomSocketHandlers(io, roomService, { endTimeoutMs: 1000 });
  io.on("connection", (socket) => {
    socket.onAny((event, payload) => {
      if (event === "audio:chunk") {
        receivedAudioChunks.push({
          sessionId: socket.data.participant?.sessionId,
          speaker: socket.data.participant?.role,
          payloadSessionId: payload.sessionId,
          payloadSpeaker: payload.speaker,
          byteLength: payload.audio?.byteLength,
          sequence: payload.sequence
        });
      }
    });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });

  t.after(async () => {
    for (const client of clients) {
      client.disconnect();
    }
    await new Promise((resolve) => io.close(resolve));
  });

  const address = server.address();
  const url = `http://127.0.0.1:${address.port}`;
  const rooms = [roomService.createRoom(), roomService.createRoom()];
  async function connect(role, room) {
    const socket = ioClient(url, {
      forceNew: true,
      reconnection: false,
      timeout: 2000,
      transports: ["websocket"]
    });
    clients.push(socket);
    await new Promise((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("connect_error", reject);
    });
    const joined = await join(socket, room, role);
    assert.equal(joined.ok, true);
    return socket;
  }

  const [dispatcherA, citizenA, dispatcherB, citizenB] = await Promise.all([
    connect("dispatcher", rooms[0]),
    connect("citizen", rooms[0]),
    connect("dispatcher", rooms[1]),
    connect("citizen", rooms[1])
  ]);
  const [roomA, roomB] = rooms;
  assert.equal(roomService.getPublicRoom(roomA.sessionId).status, "active");
  assert.equal(roomService.getPublicRoom(roomB.sessionId).status, "active");

  const signals = new Map(
    clients.map((socket) => {
      const received = [];
      socket.on("webrtc:signal", (payload) => received.push(payload));
      return [socket, received];
    })
  );
  const offer = {
    type: "offer",
    description: { type: "offer", sdp: "room-a-offer" }
  };
  const answer = {
    type: "answer",
    description: { type: "answer", sdp: "room-b-answer" }
  };
  const offerReceived = waitForEvent(
    citizenA,
    "webrtc:signal",
    (payload) => payload.description?.sdp === offer.description.sdp
  );
  const answerReceived = waitForEvent(
    dispatcherB,
    "webrtc:signal",
    (payload) => payload.description?.sdp === answer.description.sdp
  );
  assert.deepEqual(await emitWithAck(dispatcherA, "webrtc:signal", offer), {
    ok: true
  });
  assert.deepEqual(await emitWithAck(citizenB, "webrtc:signal", answer), {
    ok: true
  });
  assert.equal((await offerReceived).from, "dispatcher");
  assert.equal((await answerReceived).from, "citizen");
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(signals.get(dispatcherA), []);
  assert.equal(signals.get(citizenA).length, 1);
  assert.equal(signals.get(dispatcherB).length, 1);
  assert.deepEqual(signals.get(citizenB), []);
  assert.equal(signals.get(citizenA)[0].description.sdp, "room-a-offer");
  assert.equal(signals.get(dispatcherB)[0].description.sdp, "room-b-answer");

  for (const [socket, room, speaker] of [
    [dispatcherA, roomA, "dispatcher"],
    [citizenA, roomA, "citizen"],
    [dispatcherB, roomB, "dispatcher"],
    [citizenB, roomB, "citizen"]
  ]) {
    socket.emit("audio:start", { sessionId: room.sessionId, speaker });
  }
  sendAudioChunk(dispatcherA, roomA.sessionId, "dispatcher", 0);
  sendAudioChunk(dispatcherA, roomA.sessionId, "dispatcher", 1);
  sendAudioChunk(citizenA, roomA.sessionId, "citizen", 0);
  sendAudioChunk(dispatcherB, roomB.sessionId, "dispatcher", 0);
  sendAudioChunk(citizenB, roomB.sessionId, "citizen", 0);
  sendAudioChunk(citizenB, roomB.sessionId, "citizen", 1);
  const flushSignal = {
    type: "ice-candidate",
    candidate: {
      candidate: "candidate:audio-flush",
      sdpMid: "0",
      sdpMLineIndex: 0
    }
  };
  for (const socket of [dispatcherA, citizenA, dispatcherB, citizenB]) {
    assert.deepEqual(
      await emitWithAck(socket, "webrtc:signal", flushSignal),
      { ok: true }
    );
  }
  await emitWithAck(citizenA, "audio:end", {
    sessionId: roomA.sessionId,
    speaker: "citizen"
  });

  dispatcherA.disconnect();
  await waitUntil(
    () => roomService.getPublicRoom(roomA.sessionId).status === "waiting",
    "Room A did not update after its dispatcher disconnected."
  );
  assert.equal(receivedAudioChunks.length, 6);
  for (const chunk of receivedAudioChunks) {
    assert.equal(chunk.sessionId, chunk.payloadSessionId);
    assert.equal(chunk.speaker, chunk.payloadSpeaker);
    assert.equal(chunk.byteLength, 3200);
  }
  assert.equal(
    receivedAudioChunks.filter(
      (chunk) =>
        chunk.sessionId === roomA.sessionId && chunk.speaker === "dispatcher"
    ).length,
    2
  );
  assert.equal(
    receivedAudioChunks.filter(
      (chunk) =>
        chunk.sessionId === roomA.sessionId && chunk.speaker === "citizen"
    ).length,
    1
  );
  assert.equal(
    receivedAudioChunks.filter(
      (chunk) =>
        chunk.sessionId === roomB.sessionId && chunk.speaker === "dispatcher"
    ).length,
    1
  );
  assert.equal(
    receivedAudioChunks.filter(
      (chunk) =>
        chunk.sessionId === roomB.sessionId && chunk.speaker === "citizen"
    ).length,
    2
  );
  assert.equal(roomService.getPublicRoom(roomB.sessionId).status, "active");
  assert.equal(dispatcherB.connected, true);
  assert.equal(citizenB.connected, true);

  respondToRoomEnd(citizenA, roomA.sessionId);
  const endedA = await emitWithAck(citizenA, "room:end");
  assert.equal(endedA.ok, true);
  assert.equal(endedA.room.status, "ended");
  assert.equal(roomService.getPublicRoom(roomB.sessionId).status, "active");
  assert.equal(dispatcherB.connected, true);
  assert.equal(citizenB.connected, true);

  const afterEndSignal = waitForEvent(
    citizenB,
    "webrtc:signal",
    (payload) => payload.description?.sdp === "room-b-after-room-a-ended"
  );
  const continuedSignal = {
    type: "offer",
    description: { type: "offer", sdp: "room-b-after-room-a-ended" }
  };
  assert.deepEqual(
    await emitWithAck(dispatcherB, "webrtc:signal", continuedSignal),
    { ok: true }
  );
  await afterEndSignal;
  sendAudioChunk(dispatcherB, roomB.sessionId, "dispatcher", 1);
  sendAudioChunk(citizenB, roomB.sessionId, "citizen", 2);
  await emitWithAck(dispatcherB, "audio:end", {
    sessionId: roomB.sessionId,
    speaker: "dispatcher"
  });
  await emitWithAck(citizenB, "audio:end", {
    sessionId: roomB.sessionId,
    speaker: "citizen"
  });

  respondToRoomEnd(dispatcherB, roomB.sessionId);
  respondToRoomEnd(citizenB, roomB.sessionId);
  const endedB = await emitWithAck(dispatcherB, "room:end");
  assert.equal(endedB.ok, true);
  assert.equal(endedB.room.status, "ended");

  assert.equal(
    receivedAudioChunks.filter(
      (chunk) =>
        chunk.sessionId === roomB.sessionId && chunk.speaker === "dispatcher"
    ).length,
    2
  );
  assert.equal(
    receivedAudioChunks.filter(
      (chunk) =>
        chunk.sessionId === roomB.sessionId && chunk.speaker === "citizen"
    ).length,
    3
  );
});
