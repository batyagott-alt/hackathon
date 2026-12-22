const CPR_PROTOTYPE_VISUAL = Object.freeze({
  mediaId: "cpr",
  mediaType: "animation",
  mediaUrl: "/media/animations/cpr.svg"
});

export function isCPRPrototypeVisual(media) {
  return media?.mediaId === CPR_PROTOTYPE_VISUAL.mediaId
    && media.mediaType === CPR_PROTOTYPE_VISUAL.mediaType
    && media.mediaUrl === CPR_PROTOTYPE_VISUAL.mediaUrl
    && media.requiresDispatcherApproval === true
    && media.medicalReviewStatus === "unreviewed_prototype"
    && typeof media.instructionId === "string"
    && media.instructionId.trim() !== "";
}

export function isValidCPRMonitorState(state, sessionId, instructionId) {
  return state === null || (
    state?.sessionId === sessionId
    && state.instructionId === instructionId
    && Number.isFinite(state.timerStartedAt)
    && Number.isFinite(state.beatStartedAt)
  );
}

export function subscribeToCPRMonitorState(
  socket,
  sessionId,
  instructionId,
  { onState, onError }
) {
  if (
    !socket ||
    typeof sessionId !== "string" ||
    typeof instructionId !== "string" ||
    typeof onState !== "function" ||
    typeof onError !== "function"
  ) {
    throw new TypeError("A socket, instruction identity, and monitor handlers are required.");
  }

  let active = true;
  const receiveState = (payload) => {
    if (!active || payload?.sessionId !== sessionId || payload.instructionId !== instructionId) {
      return;
    }
    if (!isValidCPRMonitorState(payload.state, sessionId, instructionId)) {
      onError("The CPR monitor state was invalid.");
      return;
    }
    onState(payload.state);
  };
  const handleDisconnect = () => {
    onState(null);
  };

  socket.on("visual:cpr:monitor", receiveState);
  socket.on("disconnect", handleDisconnect);
  socket.emit("visual:cpr:monitor:get", { instructionId }, (response) => {
    if (!active) return;
    if (
      !response?.ok ||
      response.sessionId !== sessionId ||
      response.instructionId !== instructionId ||
      !isValidCPRMonitorState(response.state, sessionId, instructionId)
    ) {
      onError(response?.error?.message || "The CPR monitor state could not be loaded.");
      return;
    }
    onState(response.state);
  });

  return () => {
    active = false;
    socket.off("visual:cpr:monitor", receiveState);
    socket.off("disconnect", handleDisconnect);
  };
}

export function requestCPRMonitorTimerReset(
  socket,
  instructionId,
  acknowledge
) {
  socket.emit(
    "visual:cpr:monitor:reset",
    { instructionId },
    acknowledge
  );
}
