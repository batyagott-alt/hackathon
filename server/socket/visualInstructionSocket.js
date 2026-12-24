function createSocketError(code, message) {
  return { ok: false, error: { code, message } };
}

function getDispatcherParticipant(socket, roomService) {
  const participant = socket.data.participant;
  if (!participant) {
    return { error: createSocketError("NOT_A_PARTICIPANT", "Join a room first.") };
  }
  if (participant.role !== "dispatcher") {
    return {
      error: createSocketError(
        "DISPATCHER_REQUIRED",
        "Only the authenticated dispatcher can control visualizations."
      )
    };
  }

  try {
    const room = roomService.getPublicRoom(participant.sessionId);
    if (room.status === "ended") {
      return { error: createSocketError("ROOM_ENDED", "This call has ended.") };
    }
  } catch (error) {
    return {
      error: createSocketError(
        error.code || "ROOM_NOT_FOUND",
        error.message || "Room not found."
      )
    };
  }

  return { participant };
}

function registerVisualInstructionSocketHandlers(
  io,
  roomService,
  coordinator,
  { cancelInstruction } = {}
) {
  io.on("connection", (socket) => {
    socket.on("visual:state:get", (acknowledge) => {
      if (typeof acknowledge !== "function") return;
      const { participant, error } = getDispatcherParticipant(socket, roomService);
      if (error) return acknowledge(error);
      let state;
      try {
        state = coordinator.getVisualState(participant.sessionId);
      } catch (requestError) {
        return acknowledge(createSocketError(
          requestError.code || "INTERNAL_ERROR", "Could not read visual state."
        ));
      }
      acknowledge({ ok: true, ...state });
    });

    socket.on("visual:mode:get", (acknowledge) => {
      const respond = typeof acknowledge === "function" ? acknowledge : () => {};
      const { participant, error } = getDispatcherParticipant(socket, roomService);
      if (error) {
        respond(error);
        return;
      }

      respond({
        ok: true,
        sessionId: participant.sessionId,
        mode: coordinator.getMode(participant.sessionId)
      });
    });

    socket.on("visual:mode:set", async (payload, acknowledge) => {
      const respond = typeof acknowledge === "function" ? acknowledge : () => {};
      const { participant, error } = getDispatcherParticipant(socket, roomService);
      if (error) {
        respond(error);
        return;
      }

      try {
        const result = await coordinator.setMode(
          participant.sessionId,
          payload?.mode
        );
        respond({ ok: true, ...result });
      } catch (requestError) {
        respond(
          createSocketError(
            requestError.code || "INTERNAL_ERROR",
            requestError.message || "Could not change the visual mode."
          )
        );
      }
    });

    socket.on("visual:approve", async (payload, acknowledge) => {
      const respond = typeof acknowledge === "function" ? acknowledge : () => {};
      const { participant, error } = getDispatcherParticipant(socket, roomService);
      if (error) {
        respond(error);
        return;
      }

      try {
        const result = await coordinator.approve(
          participant.sessionId,
          payload?.instructionId
        );
        respond({ ok: true, ...result });
      } catch (requestError) {
        respond(
          createSocketError(
            requestError.code || "INTERNAL_ERROR",
            requestError.message || "Could not approve the visualization."
          )
        );
      }
    });

    socket.on("visual:cancel", async (payload, acknowledge) => {
      const respond = typeof acknowledge === "function" ? acknowledge : () => {};
      const { participant, error } = getDispatcherParticipant(socket, roomService);
      if (error) {
        respond(error);
        return;
      }

      try {
        const result = await coordinator.cancelVisualization(
          participant.sessionId,
          payload?.instructionId
        );
        if (typeof cancelInstruction === "function") {
          cancelInstruction(io, {
            sessionId: participant.sessionId,
            instructionId: payload?.instructionId
          });
        }
        respond({ ok: true, ...result });
      } catch (requestError) {
        respond(
          createSocketError(
            requestError.code || "INTERNAL_ERROR",
            requestError.message || "Could not cancel the visualization."
          )
        );
      }
    });

    socket.on("visual:cpr:monitor:get", (payload, acknowledge) => {
      const respond = typeof acknowledge === "function" ? acknowledge : () => {};
      const participant = socket.data.participant;
      if (!participant) {
        respond(createSocketError("NOT_A_PARTICIPANT", "Join a room first."));
        return;
      }
      if (typeof payload?.instructionId !== "string" || payload.instructionId.trim() === "") {
        respond(createSocketError("INVALID_INSTRUCTION", "A valid instruction ID is required."));
        return;
      }

      try {
        const state = coordinator.getCPRMonitorState(
          participant.sessionId,
          payload.instructionId
        );
        respond({
          ok: true,
          sessionId: participant.sessionId,
          instructionId: payload.instructionId,
          state
        });
      } catch (requestError) {
        respond(
          createSocketError(
            requestError.code || "INTERNAL_ERROR",
            requestError.message || "Could not load the CPR monitor state."
          )
        );
      }
    });

    socket.on("visual:cpr:monitor:reset", async (payload, acknowledge) => {
      const respond = typeof acknowledge === "function" ? acknowledge : () => {};
      const { participant, error } = getDispatcherParticipant(socket, roomService);
      if (error) {
        respond(error);
        return;
      }
      if (typeof payload?.instructionId !== "string" || payload.instructionId.trim() === "") {
        respond(createSocketError("INVALID_INSTRUCTION", "A valid instruction ID is required."));
        return;
      }

      try {
        const state = await coordinator.resetCPRMonitorTimer(
          participant.sessionId,
          payload.instructionId
        );
        respond({
          ok: true,
          sessionId: participant.sessionId,
          instructionId: payload.instructionId,
          state
        });
      } catch (requestError) {
        respond(
          createSocketError(
            requestError.code || "INTERNAL_ERROR",
            requestError.message || "Could not reset the CPR monitor timer."
          )
        );
      }
    });

    socket.on("disconnect", () => {
      const participant = socket.data.participant;
      if (participant) {
        coordinator.disconnectSession(participant.sessionId);
      }
    });
  });
}

module.exports = { registerVisualInstructionSocketHandlers };
