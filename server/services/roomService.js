const { randomBytes, randomUUID, timingSafeEqual } = require("node:crypto");

const rooms = new Map();
const roles = ["dispatcher", "citizen"];

class RoomError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "RoomError";
    this.code = code;
  }
}

function getRoomOrThrow(sessionId) {
  const room = rooms.get(sessionId);
  if (!room) {
    throw new RoomError("ROOM_NOT_FOUND", "Room not found");
  }
  return room;
}

function getRoomStatus(room) {
  return roles.every((role) => room.participants[role].status === "connected")
    ? "active"
    : "waiting";
}

function hasValidToken(room, role, token) {
  const expectedToken = room.tokens[role];
  if (
    typeof token !== "string" ||
    token.length !== expectedToken.length
  ) {
    return false;
  }

  return timingSafeEqual(Buffer.from(token), Buffer.from(expectedToken));
}

function getPublicRoom(sessionId) {
  const room = getRoomOrThrow(sessionId);
  return {
    sessionId: room.sessionId,
    status: room.status,
    createdAt: room.createdAt,
    participants: {
      dispatcher: { status: room.participants.dispatcher.status },
      citizen: { status: room.participants.citizen.status }
    }
  };
}

function createRoom() {
  const sessionId = randomUUID();
  const room = {
    sessionId,
    createdAt: new Date().toISOString(),
    status: "waiting",
    tokens: {
      dispatcher: randomBytes(32).toString("hex"),
      citizen: randomBytes(32).toString("hex")
    },
    participants: {
      dispatcher: { status: "waiting", socketId: null },
      citizen: { status: "waiting", socketId: null }
    }
  };

  rooms.set(sessionId, room);
  return {
    sessionId,
    tokens: { ...room.tokens }
  };
}

function connectParticipant({ sessionId, role, token, socketId }) {
  if (!roles.includes(role)) {
    throw new RoomError("INVALID_ROLE", "Role must be dispatcher or citizen");
  }

  const room = getRoomOrThrow(sessionId);
  if (room.status === "ended") {
    throw new RoomError("ROOM_ENDED", "This call has ended");
  }
  if (!hasValidToken(room, role, token)) {
    throw new RoomError("INVALID_TOKEN", "Invalid join credentials");
  }
  if (
    roles.some(
      (otherRole) =>
        otherRole !== role &&
        room.participants[otherRole].status === "connected" &&
        room.participants[otherRole].socketId === socketId
    )
  ) {
    throw new RoomError("SOCKET_ALREADY_JOINED", "A socket can only join one role");
  }

  const participant = room.participants[role];
  if (participant.status === "connected" && participant.socketId !== socketId) {
    throw new RoomError("ROLE_ALREADY_CONNECTED", "This role is already connected");
  }

  participant.status = "connected";
  participant.socketId = socketId;
  room.status = getRoomStatus(room);
  return getPublicRoom(sessionId);
}

function disconnectParticipant({ sessionId, role, socketId }) {
  const room = rooms.get(sessionId);
  if (!room || room.status === "ended" || !roles.includes(role)) {
    return null;
  }

  const participant = room.participants[role];
  if (participant.socketId !== socketId) {
    return null;
  }

  participant.status = "disconnected";
  participant.socketId = null;
  room.status = getRoomStatus(room);
  return getPublicRoom(sessionId);
}

function endRoom({ sessionId, socketId }) {
  const room = getRoomOrThrow(sessionId);
  if (room.status === "ended") {
    throw new RoomError("ROOM_ENDED", "This call has already ended");
  }

  const isParticipant = roles.some(
    (role) =>
      room.participants[role].status === "connected" &&
      room.participants[role].socketId === socketId
  );
  if (!isParticipant) {
    throw new RoomError("NOT_A_PARTICIPANT", "Only a connected participant can end the call");
  }

  return finishRoom(sessionId);
}

function finishRoom(sessionId) {
  const room = getRoomOrThrow(sessionId);
  if (room.status === "ended") {
    return getPublicRoom(sessionId);
  }

  room.status = "ended";
  for (const role of roles) {
    room.participants[role].status = "ended";
    room.participants[role].socketId = null;
  }
  return getPublicRoom(sessionId);
}

module.exports = {
  RoomError,
  connectParticipant,
  createRoom,
  disconnectParticipant,
  endRoom,
  finishRoom,
  getPublicRoom
};
