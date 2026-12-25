function isValidHttpsUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password;
  } catch {
    return false;
  }
}

function isVisualPayload(payload, sessionId) {
  const isSupportedMediaType =
    ["animation", "video"].includes(payload?.mediaType) ||
    (payload?.mediaType === "link" && isValidHttpsUrl(payload.mediaUrl));
  const isApprovalGatedLink =
    payload?.mediaType !== "link" ||
    payload.requiresDispatcherApproval === true;
  return Boolean(
    payload &&
      payload.sessionId === sessionId &&
      typeof payload.instructionId === "string" &&
      payload.instructionId.trim() !== "" &&
      typeof payload.text === "string" &&
      payload.text.trim() !== "" &&
      typeof payload.mediaId === "string" &&
      payload.mediaId.trim() !== "" &&
      typeof payload.mediaUrl === "string" &&
      payload.mediaUrl.trim() !== "" &&
      isSupportedMediaType &&
      isApprovalGatedLink
  );
}

export function subscribeToVisualCallEvents(
  socket,
  sessionId,
  role,
  {
    onProposal = () => {},
    onHeld = () => {},
    onDisplay = () => {},
    onClear = () => {},
    onDisplayClear = () => {},
    onRoomActive = () => {},
    onDisconnect = () => {}
  } = {}
) {
  if (!socket || !sessionId || !["dispatcher", "citizen"].includes(role)) {
    return () => {};
  }

  let activeInstructionId = null;
  const listeners = [];
  const subscribe = (event, listener) => {
    socket.on(event, listener);
    listeners.push([event, listener]);
  };
  const clear = (payload) => {
    activeInstructionId = null;
    onClear(payload);
  };

  if (role === "dispatcher") {
    subscribe("instruction:held", payload => {
      if (payload?.sessionId === sessionId && payload.reason === "NEGATED_SOURCE") onHeld();
    });
    subscribe("visual:proposal", (payload) => {
      if (!isVisualPayload(payload, sessionId)) {
        return;
      }
      activeInstructionId = payload.instructionId;
      onProposal(payload);
    });

    subscribe("visual:cancelled", (payload) => {
      if (
        payload?.sessionId === sessionId &&
        payload.instructionId === activeInstructionId
      ) {
        clear(payload);
      }
    });

    subscribe("visual:clear", (payload) => {
      if (
        payload?.sessionId === sessionId &&
        typeof payload.instructionId === "string"
      ) {
        if (payload.instructionId === activeInstructionId) clear(payload);
        else onDisplayClear(payload.instructionId);
      }
    });

    for (const event of ["visual:no-match", "visual:unavailable"]) {
      subscribe(event, (payload) => {
        if (
          payload?.sessionId === sessionId &&
          typeof payload.instructionId === "string" && payload.instructionId.trim() &&
          (!activeInstructionId || payload.instructionId === activeInstructionId)
        ) {
          clear({ ...payload, reason: event });
        }
      });
    }
  } else {
    subscribe("visual:display", (payload) => {
      if (!isVisualPayload(payload, sessionId)) {
        return;
      }
      activeInstructionId = payload.instructionId;
      onDisplay(payload);
    });

    subscribe("visual:clear", (payload) => {
      if (
        payload?.sessionId === sessionId &&
        (payload.instructionId === null ||
          payload.instructionId === activeInstructionId)
      ) {
        clear(payload);
      }
    });
  }

  subscribe("disconnect", () => {
    clear({ sessionId, reason: "disconnected" });
    onDisconnect();
  });

  subscribe("room:updated", (payload) => {
    if (payload?.sessionId !== sessionId) {
      return;
    }
    if (payload.status === "active") {
      onRoomActive();
    } else {
      if (role === "dispatcher") onDisplayClear(null);
      clear({
        sessionId,
        instructionId: activeInstructionId,
        reason: payload.status
      });
    }
  });

  return () => {
    for (const [event, listener] of listeners) {
      socket.off(event, listener);
    }
  };
}

export function requestVisualMode(socket, acknowledge) {
  socket.emit("visual:mode:get", acknowledge);
}

export function changeVisualMode(socket, mode, acknowledge) {
  socket.emit("visual:mode:set", { mode }, acknowledge);
}

export function approveVisualInstruction(socket, instructionId, acknowledge) {
  socket.emit("visual:approve", { instructionId }, acknowledge);
}

export function cancelVisualInstruction(socket, instructionId, acknowledge) {
  socket.emit("visual:cancel", { instructionId }, acknowledge);
}
