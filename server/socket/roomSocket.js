function getErrorResponse(error) {
  if (error.code) {
    return { ok: false, error: { code: error.code, message: error.message } };
  }

  console.error("Room socket error:", error);
  return {
    ok: false,
    error: { code: "INTERNAL_ERROR", message: "An unexpected error occurred" }
  };
}

function validateSignal(payload) {
  if (!payload || typeof payload !== "object") {
    throw Object.assign(new Error("Invalid signaling message"), {
      code: "INVALID_SIGNAL"
    });
  }

  if (payload.type === "offer" || payload.type === "answer") {
    const description = payload.description;
    if (
      !description ||
      description.type !== payload.type ||
      typeof description.sdp !== "string" ||
      description.sdp.length === 0 ||
      description.sdp.length > 262144
    ) {
      throw Object.assign(new Error("Invalid session description"), {
        code: "INVALID_SIGNAL"
      });
    }

    return {
      type: payload.type,
      description: { type: description.type, sdp: description.sdp }
    };
  }

  if (payload.type === "ice-candidate") {
    const candidate = payload.candidate;
    if (
      !candidate ||
      typeof candidate !== "object" ||
      typeof candidate.candidate !== "string" ||
      candidate.candidate.length > 8192 ||
      (candidate.sdpMid !== null &&
        candidate.sdpMid !== undefined &&
        typeof candidate.sdpMid !== "string") ||
      (candidate.sdpMLineIndex !== null &&
        candidate.sdpMLineIndex !== undefined &&
        (!Number.isInteger(candidate.sdpMLineIndex) ||
          candidate.sdpMLineIndex < 0)) ||
      (candidate.usernameFragment !== null &&
        candidate.usernameFragment !== undefined &&
        typeof candidate.usernameFragment !== "string")
    ) {
      throw Object.assign(new Error("Invalid ICE candidate"), {
        code: "INVALID_SIGNAL"
      });
    }

    return {
      type: payload.type,
      candidate: {
        candidate: candidate.candidate,
        sdpMid: candidate.sdpMid ?? null,
        sdpMLineIndex: candidate.sdpMLineIndex ?? null,
        usernameFragment: candidate.usernameFragment ?? null
      }
    };
  }

  throw Object.assign(new Error("Unsupported signaling message"), {
    code: "INVALID_SIGNAL"
  });
}

function registerRoomSocketHandlers(io, roomService, options = {}) {
  const {
    endTimeoutMs = 5000,
    waitForAudioEnd = async () => ({ closed: false }),
    onRoomEnding = async () => {},
    beforeRoomFinish = async () => {},
    onRoomEnded = async () => {},
    onSessionExpired = async () => {},
    onAuthenticatedJoin = () => {},
    onInstructionCancelled = async () => {},
    transcriptionService
  } = options;
  const roles = ["dispatcher", "citizen"];
  const endings = new Map();
  const audioStreams = new Map();
  const roomParticipants = new Map();

  function getAudioStreams(sessionId) {
    let streams = audioStreams.get(sessionId);
    if (!streams) {
      streams = new Map();
      audioStreams.set(sessionId, streams);
    }
    return streams;
  }

  async function finishRoom(sessionId, reason, ending) {
    if (ending.finished || ending.finishing) {
      return;
    }

    ending.finishing = true;
    try {
      await beforeRoomFinish(sessionId);
    } catch (error) {
      console.error("Could not drain final transcripts:", error.message);
    }

    if (endings.get(sessionId) !== ending) {
      return;
    }

    ending.finished = true;
    clearTimeout(ending.timer);
    endings.delete(sessionId);

    const missingAudioEnd = [...ending.requiredAudioRoles].filter(
      (role) => !ending.audioEndedRoles.has(role)
    );
    const missingParticipants = ending.expectedRoles.filter(
      (role) => !ending.readyRoles.has(role)
    );
    const completion =
      missingAudioEnd.length === 0 && missingParticipants.length === 0
        ? "normal"
        : "incomplete";
    let endReason = "normal";
    if (completion === "incomplete") {
      endReason =
        ending.disconnectedRoles.size > 0
          ? "participant_disconnected"
          : reason;
    }
    const room = roomService.finishRoom(sessionId);
    const result = {
      ok: true,
      room,
      completion,
      reason: endReason,
      missingAudioEnd,
      missingParticipants
    };

    for (const participantSocket of ending.participantSockets.values()) {
      participantSocket.data.roomEndPending = true;
      participantSocket.data.roomEndResult = result;
    }

    audioStreams.delete(sessionId);
    roomParticipants.delete(sessionId);
    io.to(sessionId).emit("room:updated", room);
    for (const acknowledge of ending.acknowledgements) {
      acknowledge(result);
    }
    io.in(sessionId).disconnectSockets(true);

    try {
      await onRoomEnded(sessionId, result);
    } catch (error) {
      console.error("Room service cleanup failed:", error.message);
    }
  }

  function maybeFinishRoom(sessionId, reason) {
    const ending = endings.get(sessionId);
    if (!ending || ending.finished || ending.finishing) {
      return;
    }

    const allParticipantsReady = ending.expectedRoles.every((role) =>
      ending.readyRoles.has(role)
    );
    const allConnectedStreamsEnded = [...ending.requiredAudioRoles].every(
      (role) => ending.audioEndedRoles.has(role)
    );
    if (
      reason !== "timeout" &&
      (!allParticipantsReady || !allConnectedStreamsEnded)
    ) {
      return;
    }

    void finishRoom(sessionId, reason, ending).catch((error) => {
      console.error("Could not finish room:", error.message);
    });
  }

  const unsubscribeSessionCleaned = transcriptionService
    && typeof transcriptionService.on === "function"
    ? transcriptionService.on("session:cleaned", ({ sessionId }) => {
      try {
        const currentRoom = roomService.getPublicRoom(sessionId);
        if (currentRoom.status === "ended") {
          return;
        }
        const ending = endings.get(sessionId);
        if (ending) {
          clearTimeout(ending.timer);
          endings.delete(sessionId);
        }
        const room = roomService.finishRoom(sessionId);
        audioStreams.delete(sessionId);
        roomParticipants.delete(sessionId);
        io.to(sessionId).emit("room:updated", room);
        void Promise.resolve()
          .then(() => onSessionExpired(sessionId))
          .catch((error) => {
            console.error("Expired room cleanup failed:", error.message);
          });
      } catch (error) {
        if (error.code !== "ROOM_NOT_FOUND") {
          console.error("Could not end expired room:", error.message);
        }
      }
    })
    : () => {};

  io.on("connection", (socket) => {
    socket.use(([event, payload], next) => {
      const participant = socket.data.participant;
      const streams = participant && audioStreams.get(participant.sessionId);
      const stream = streams?.get(participant?.role);
      const ending = participant && endings.get(participant.sessionId);

      if (
        event === "audio:start" &&
        (ending || payload?.sessionId !== participant?.sessionId)
      ) {
        next(new Error("Audio streaming is not available for this room."));
        return;
      }

      if (
        event === "audio:chunk" &&
        (!participant ||
          ending ||
          payload?.sessionId !== participant.sessionId ||
          payload?.speaker !== participant.role ||
          !stream ||
          stream.socketId !== socket.id ||
          stream.ended ||
          stream.ending)
      ) {
        next(new Error("The audio stream is no longer active."));
        return;
      }

      next();
    });

    socket.on("room:join", async (payload, acknowledge) => {
      const respond = typeof acknowledge === "function" ? acknowledge : () => {};

      try {
        if (payload?.sessionId && endings.has(payload.sessionId)) {
          throw Object.assign(new Error("This call is ending"), {
            code: "ROOM_ENDING"
          });
        }
        const currentParticipant = socket.data.participant;
        if (
          currentParticipant &&
          (currentParticipant.sessionId !== (payload && payload.sessionId) ||
            currentParticipant.role !== (payload && payload.role))
        ) {
          throw Object.assign(new Error("A socket can only join one room and role"), {
            code: "SOCKET_ALREADY_JOINED"
          });
        }

        const room = roomService.connectParticipant({
          sessionId: payload && payload.sessionId,
          role: payload && payload.role,
          token: payload && payload.token,
          socketId: socket.id
        });

        await socket.join(room.sessionId);
        socket.data.participant = {
          sessionId: room.sessionId,
          role: payload.role
        };
        let participants = roomParticipants.get(room.sessionId);
        if (!participants) {
          participants = new Map();
          roomParticipants.set(room.sessionId, participants);
        }
        participants.set(payload.role, socket);
        try {
          await onAuthenticatedJoin({
            io,
            socket,
            sessionId: room.sessionId,
            role: payload.role
          });
        } catch (error) {
          console.error("Could not register authenticated room services:", error.message);
        }
        respond({ ok: true, room });
        io.to(room.sessionId).emit("room:updated", room);
      } catch (error) {
        respond(getErrorResponse(error));
      }
    });

    socket.on("room:end", (acknowledge) => {
      const respond = typeof acknowledge === "function" ? acknowledge : () => {};
      const participant = socket.data.participant;

      try {
        if (!participant) {
          throw Object.assign(new Error("Join a room before ending a call"), {
            code: "NOT_A_PARTICIPANT"
          });
        }

        const room = roomService.getPublicRoom(participant.sessionId);
        if (room.status === "ended") {
          respond({ ok: true, room, completion: "normal", alreadyEnded: true });
          return;
        }

        socket.data.roomEndPending = true;
        let ending = endings.get(participant.sessionId);
        if (!ending) {
          const expectedRoles = roles.filter(
            (role) => room.participants[role].status === "connected"
          );
          const streams = audioStreams.get(participant.sessionId);
          const requiredAudioRoles = new Set(
            [...(streams || new Map()).entries()]
              .filter(([, stream]) => stream.started && !stream.ended)
              .map(([role]) => role)
          );
          ending = {
            expectedRoles,
            requiredAudioRoles,
            readyRoles: new Set(),
            audioEndedRoles: new Set(
              [...(streams || new Map()).entries()]
                .filter(([, stream]) => stream.ended)
                .map(([role]) => role)
            ),
            disconnectedRoles: new Set(
              roles.filter((role) => !expectedRoles.includes(role))
            ),
            participantSockets: new Map(
              roomParticipants.get(participant.sessionId) || []
            ),
            acknowledgements: [],
            finished: false,
            finishing: false,
            timer: null
          };
          endings.set(participant.sessionId, ending);
          try {
            Promise.resolve(onRoomEnding(participant.sessionId)).catch((error) => {
              console.error("Could not begin room-ending cleanup:", error.message);
            });
          } catch (error) {
            console.error("Could not begin room-ending cleanup:", error.message);
          }
          ending.timer = setTimeout(
            () => maybeFinishRoom(participant.sessionId, "timeout"),
            endTimeoutMs
          );
          io.to(participant.sessionId).emit("room:end:request", {
            sessionId: participant.sessionId
          });
        }

        ending.acknowledgements.push(respond);
        maybeFinishRoom(participant.sessionId, "ready");
      } catch (error) {
        respond(getErrorResponse(error));
      }
    });

    socket.on("room:end:ready", (payload, acknowledge) => {
      const respond = typeof acknowledge === "function" ? acknowledge : () => {};
      const participant = socket.data.participant;
      const ending = participant && endings.get(participant.sessionId);
      if (
        !participant ||
        payload?.sessionId !== participant.sessionId ||
        !ending ||
        !ending.expectedRoles.includes(participant.role)
      ) {
        respond({
          ok: false,
          error: {
            code: "ROOM_NOT_ENDING",
            message: "There is no active call-ending request for this participant."
          }
        });
        return;
      }

      socket.data.roomEndPending = true;
      socket.data.roomEndReady = true;
      ending.readyRoles.add(participant.role);
      respond({ ok: true });
      maybeFinishRoom(participant.sessionId, "ready");
    });

    socket.on("audio:start", (payload) => {
      const participant = socket.data.participant;
      if (
        !participant ||
        payload?.sessionId !== participant.sessionId ||
        payload?.speaker !== participant.role ||
        endings.has(participant.sessionId) ||
        roomService.getPublicRoom(participant.sessionId).status !== "active"
      ) {
        return;
      }

      getAudioStreams(participant.sessionId).set(participant.role, {
        socketId: socket.id,
        started: true,
        ended: false,
        ending: false
      });
    });

    socket.on("audio:end", async (payload, acknowledge) => {
      const respond = typeof acknowledge === "function" ? acknowledge : () => {};
      const participant = socket.data.participant;
      const transcriptSocketActive = socket.data.liveAidTranscriptActive === true;
      if (
        !participant ||
        payload?.sessionId !== participant.sessionId ||
        payload?.speaker !== participant.role
      ) {
        if (!transcriptSocketActive) {
          respond({
            ok: false,
            error: {
              code: "NOT_A_PARTICIPANT",
              message: "Only an authenticated participant can end an audio stream."
            }
          });
        }
        return;
      }

      const stream = audioStreams
        .get(participant.sessionId)
        ?.get(participant.role);
      if (stream?.socketId === socket.id && stream.started) {
        stream.ending = true;
        if (!transcriptSocketActive) {
          stream.ended = true;
          const ending = endings.get(participant.sessionId);
          if (ending?.requiredAudioRoles.has(participant.role)) {
            ending.audioEndedRoles.add(participant.role);
          }
        } else {
          try {
            const drained = await waitForAudioEnd(
              participant.sessionId,
              participant.role
            );
            stream.ended = drained.closed === true;
            const ending = endings.get(participant.sessionId);
            if (
              ending?.requiredAudioRoles.has(participant.role) &&
              drained.closed === true &&
              drained.transcriptsProcessed !== false
            ) {
              ending.audioEndedRoles.add(participant.role);
            }
          } catch (error) {
            console.error("Could not drain an ending audio stream:", error.message);
          }
        }
      }

      if (!transcriptSocketActive) {
        respond({ ok: true });
      }
      maybeFinishRoom(participant.sessionId, "ready");
    });

    socket.on("instruction:cancelled", (payload) => {
      const participant = socket.data.participant;
      if (
        participant?.role === "dispatcher" &&
        payload?.sessionId === participant.sessionId &&
        typeof payload.instructionId === "string"
      ) {
        void Promise.resolve()
          .then(() =>
            onInstructionCancelled(participant.sessionId, payload.instructionId)
          )
          .catch((error) => {
            if (error.code !== "STALE_INSTRUCTION") {
              console.error("Could not cancel the visual instruction:", error.message);
            }
          });
      }
    });

    socket.on("webrtc:signal", (payload, acknowledge) => {
      const respond = typeof acknowledge === "function" ? acknowledge : () => {};
      const participant = socket.data.participant;

      try {
        if (!participant) {
          throw Object.assign(new Error("Join a room before sending signaling messages"), {
            code: "NOT_A_PARTICIPANT"
          });
        }

        if (endings.has(participant.sessionId)) {
          throw Object.assign(new Error("The call is ending"), {
            code: "ROOM_ENDING"
          });
        }

        const room = roomService.getPublicRoom(participant.sessionId);
        if (room.status !== "active") {
          throw Object.assign(new Error("Both participants must be connected to signal"), {
            code: "ROOM_NOT_ACTIVE"
          });
        }

        const signal = validateSignal(payload);
        socket.to(participant.sessionId).emit("webrtc:signal", {
          ...signal,
          from: participant.role
        });
        respond({ ok: true });
      } catch (error) {
        respond(getErrorResponse(error));
      }
    });

    socket.on("disconnect", () => {
      const participant = socket.data.participant;
      if (!participant) {
        return;
      }

      const ending = endings.get(participant.sessionId);
      if (ending && ending.expectedRoles.includes(participant.role)) {
        socket.data.roomEndPending = true;
        ending.disconnectedRoles.add(participant.role);
        ending.readyRoles.add(participant.role);
      }
      const participants = roomParticipants.get(participant.sessionId);
      if (participants?.get(participant.role) === socket) {
        participants.delete(participant.role);
        if (participants.size === 0) {
          roomParticipants.delete(participant.sessionId);
        }
      }
      const stream = audioStreams
        .get(participant.sessionId)
        ?.get(participant.role);
      if (stream?.socketId === socket.id) {
        stream.disconnected = true;
      }
      if (stream?.socketId === socket.id && !stream.ended) {
        stream.ending = true;
        void waitForAudioEnd(participant.sessionId, participant.role)
          .then((drained) => {
            const currentStream = audioStreams
              .get(participant.sessionId)
              ?.get(participant.role);
            const currentEnding = endings.get(participant.sessionId);
            if (currentStream !== stream) {
              return;
            }
            stream.ended = drained.closed === true;
            if (
              currentEnding?.requiredAudioRoles.has(participant.role) &&
              drained.closed === true &&
              drained.transcriptsProcessed !== false
            ) {
              currentEnding.audioEndedRoles.add(participant.role);
            }
            maybeFinishRoom(participant.sessionId, "ready");
          })
          .catch((error) => {
            console.error("Could not drain a disconnected audio stream:", error.message);
          });
      }

      const room = roomService.disconnectParticipant({
        sessionId: participant.sessionId,
        role: participant.role,
        socketId: socket.id
      });
      if (room) {
        io.to(room.sessionId).emit("room:updated", room);
      }
      maybeFinishRoom(participant.sessionId, "ready");
    });
  });

  return unsubscribeSessionCleaned;
}

module.exports = { registerRoomSocketHandlers, validateSignal };
