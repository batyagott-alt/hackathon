const assert = require("node:assert/strict");
const test = require("node:test");
const roomService = require("../services/roomService");

test("creates uniquely identified rooms with separate participant credentials", () => {
  const firstRoom = roomService.createRoom();
  const secondRoom = roomService.createRoom();

  assert.notEqual(firstRoom.sessionId, secondRoom.sessionId);
  assert.notEqual(firstRoom.tokens.dispatcher, firstRoom.tokens.citizen);
  assert.equal(roomService.getPublicRoom(firstRoom.sessionId).status, "waiting");
});

test("authenticates both roles and rejects an additional connection for a role", () => {
  const room = roomService.createRoom();

  roomService.connectParticipant({
    sessionId: room.sessionId,
    role: "dispatcher",
    token: room.tokens.dispatcher,
    socketId: "dispatcher-socket"
  });

  assert.throws(
    () =>
      roomService.connectParticipant({
        sessionId: room.sessionId,
        role: "citizen",
        token: room.tokens.dispatcher,
        socketId: "forged-socket"
      }),
    { code: "INVALID_TOKEN" }
  );

  roomService.connectParticipant({
    sessionId: room.sessionId,
    role: "citizen",
    token: room.tokens.citizen,
    socketId: "citizen-socket"
  });
  assert.equal(roomService.getPublicRoom(room.sessionId).status, "active");

  assert.throws(
    () =>
      roomService.connectParticipant({
        sessionId: room.sessionId,
        role: "citizen",
        token: room.tokens.citizen,
        socketId: "third-socket"
      }),
    { code: "ROLE_ALREADY_CONNECTED" }
  );

  assert.throws(
    () =>
      roomService.connectParticipant({
        sessionId: room.sessionId,
        role: "dispatcher",
        token: room.tokens.dispatcher,
        socketId: "citizen-socket"
      }),
    { code: "SOCKET_ALREADY_JOINED" }
  );
});

test("tracks disconnects, permits the same role to reconnect, and ends the call", () => {
  const room = roomService.createRoom();
  const dispatcher = {
    sessionId: room.sessionId,
    role: "dispatcher",
    token: room.tokens.dispatcher,
    socketId: "dispatcher-socket"
  };

  roomService.connectParticipant(dispatcher);
  roomService.disconnectParticipant(dispatcher);
  assert.equal(
    roomService.getPublicRoom(room.sessionId).participants.dispatcher.status,
    "disconnected"
  );

  roomService.connectParticipant({ ...dispatcher, socketId: "dispatcher-reconnected" });
  const endedRoom = roomService.endRoom({
    sessionId: room.sessionId,
    socketId: "dispatcher-reconnected"
  });
  assert.equal(endedRoom.status, "ended");
  assert.equal(endedRoom.participants.dispatcher.status, "ended");

  assert.throws(
    () =>
      roomService.connectParticipant({
        sessionId: room.sessionId,
        role: "citizen",
        token: room.tokens.citizen,
        socketId: "late-citizen"
      }),
    { code: "ROOM_ENDED" }
  );
});
