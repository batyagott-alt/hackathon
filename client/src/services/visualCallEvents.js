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
    getCurrentId,
    onProposal = () => {},
    onHeld = () => {},
    onDisplay = () => {},
    onClear = () => {},
    onRoomActive = () => {},
    onDisconnect = () => {}
  } = {}
) {
  if (!socket || !sessionId || !["dispatcher", "citizen"].includes(role)) {
    return () => {};
  }

  let activeInstructionId = null;
  const currentId = () => getCurrentId ? getCurrentId() : activeInstructionId;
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
        payload.instructionId === currentId()
      ) {
        clear(payload);
      }
    });

    subscribe("visual:clear", (payload) => {
      if (
        payload?.sessionId === sessionId &&
        typeof payload.instructionId === "string" &&
        payload.instructionId === currentId()
      ) {
        clear(payload);
      }
    });

    for (const event of ["visual:no-match", "visual:unavailable"]) {
      subscribe(event, (payload) => {
        if (
          payload?.sessionId === sessionId &&
          payload.instructionId === currentId()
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
          payload.instructionId === currentId())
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

function send(socket, event, args, acknowledge) {
  // Socket.IO also retires its internal acknowledgement on timeout.
  socket.timeout(4000).emit(event, ...args, (error, response) => {
    acknowledge(error ? { ok: false, error: { code: "ACK_TIMEOUT" } } : response);
  });
}

export function requestVisualMode(socket, acknowledge) {
  send(socket, "visual:mode:get", [], acknowledge);
}

export function changeVisualMode(socket, mode, acknowledge) {
  send(socket, "visual:mode:set", [{ mode }], acknowledge);
}

export function approveVisualInstruction(socket, instructionId, acknowledge) {
  send(socket, "visual:approve", [{ instructionId }], acknowledge);
}

export function cancelVisualInstruction(socket, instructionId, acknowledge) {
  send(socket, "visual:cancel", [{ instructionId }], acknowledge);
}

const missingAck = "Confirmation missing. Checking visual status.";
const modes = new Set(["automatic", "controlled"]);

function validSnapshot(snapshot, sessionId) {
  if (!snapshot?.ok || snapshot.sessionId !== sessionId || !modes.has(snapshot.mode)) return false;
  if (snapshot.status === "idle") return snapshot.candidate === null && !snapshot.canApprove;
  return ["pending", "displaying", "displayed"].includes(snapshot.status) &&
    isVisualPayload(snapshot.candidate, sessionId);
}

// One controller per mounted dispatcher. Only the current generation may
// commit state, including when a replacement arrives before an old ack.
export function createVisualControls(socket, sessionId, publish) {
  let generation = 0;
  let disposed = false;
  let state = { mode: "controlled", content: null, displayedContent: null, heldCount: 0 };
  const update = patch => {
    state = { ...state, ...patch };
    publish(state);
  };

  function refresh(error = "", recheck = true) {
    if (disposed || !socket.connected) return;
    const request = ++generation;
    update({ pendingAction: "sync", canApprove: false, needsRefresh: false, error });
    send(socket, "visual:state:get", [], snapshot => {
      if (request !== generation || disposed || !socket.connected) return;
      const valid = validSnapshot(snapshot, sessionId);
      if (!valid || snapshot.status === "displaying") {
        if (valid) update({ content: snapshot.candidate, displayedContent: null });
        // A display can still be in flight. Do not guess or replay a mutation.
        if (recheck && valid) {
          setTimeout(() => {
            if (request === generation) refresh(error, false);
          }, 500);
          return;
        }
        update({
          pendingAction: "", needsRefresh: true, displayedContent: null,
          error: "Visual status is unconfirmed. Refresh to verify the current display."
        });
        return;
      }
      const { candidate, mode, status, canApprove } = snapshot;
      update({
        mode, content: candidate,
        displayedContent: status === "displayed" ? candidate : null,
        canApprove: status === "pending" && canApprove === true &&
          (mode === "controlled" || candidate.requiresDispatcherApproval === true),
        pendingAction: "", needsRefresh: false,
        heldCount: canApprove ? 0 : state.heldCount,
        error: error === missingAck ? "Confirmation missing. Visual status refreshed from the server." : error
      });
    });
  }

  function act(action, value, emit) {
    if (disposed || !socket.connected || state.pendingAction === "cancel") return;
    // A scoped stop may supersede an outstanding read or approval, never the reverse.
    if (action !== "cancel" && (state.pendingAction || state.needsRefresh)) return;
    if (action === "mode") {
      if (!modes.has(value) || value === state.mode) return;
    } else if (!value || value !== state.content?.instructionId ||
               (action === "approve" && !state.canApprove)) return;

    const request = ++generation;
    update({ pendingAction: action, canApprove: false, error: "", notice: "" });
    emit(socket, value, response => {
      if (disposed || request !== generation || !socket.connected) return;
      const confirmed = response?.ok && response.sessionId === sessionId &&
        (action === "mode" ? response.mode === value : response.instructionId === value);
      const message = response?.error?.message || missingAck;
      refresh(confirmed ? "" : message);
    });
  }

  const unsubscribe = subscribeToVisualCallEvents(socket, sessionId, "dispatcher", {
    getCurrentId: () => state.content?.instructionId,
    onProposal(content) {
      update({ content, displayedContent: null, heldCount: 0, notice: "", canApprove: false });
      refresh();
    },
    onHeld() {
      update({ heldCount: state.heldCount + 1, canApprove: false });
      refresh();
    },
    onClear(payload) {
      const changingMode = state.pendingAction === "mode";
      generation++;
      update({
        content: null, displayedContent: null, heldCount: 0, canApprove: false,
        pendingAction: "", error: "", needsRefresh: false,
        notice: payload.reason === "visual:no-match"
          ? "No visual matched the latest instruction."
          : payload.reason === "visual:unavailable"
            ? "Visual matching is unavailable. The call can continue normally." : ""
      });
      if (changingMode && payload.reason === "approval-required") refresh();
    },
    onRoomActive: () => refresh()
  });

  return {
    refresh: () => refresh(),
    approve: id => act("approve", id, approveVisualInstruction),
    cancel: id => act("cancel", id, cancelVisualInstruction),
    setVisualMode: mode => act("mode", mode, changeVisualMode),
    dispose() {
      disposed = true;
      generation++;
      unsubscribe();
    }
  };
}
