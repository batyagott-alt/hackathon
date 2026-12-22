import { useCallback, useEffect, useState } from "react";
import {
  isCPRPrototypeVisual,
  isValidCPRMonitorState,
  requestCPRMonitorTimerReset,
  subscribeToCPRMonitorState
} from "../services/cprMonitorCallEvents.js";

export function useCallCPRMonitor({
  socket,
  sessionId,
  role,
  roomStatus,
  visual
}) {
  const instructionId = isCPRPrototypeVisual(visual)
    ? visual.instructionId
    : null;
  const active = Boolean(
    socket &&
    roomStatus === "active" &&
    ["dispatcher", "citizen"].includes(role) &&
    instructionId
  );
  const [snapshot, setSnapshot] = useState(null);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!active) return undefined;
    return subscribeToCPRMonitorState(socket, sessionId, instructionId, {
      onState: (state) => {
        setSnapshot({ sessionId, instructionId, state });
        setError("");
      },
      onError: setError
    });
  }, [active, instructionId, sessionId, socket]);

  const resetTimer = useCallback(() => {
    if (!active || role !== "dispatcher" || !socket) {
      setError("Only the dispatcher can reset an active CPR prototype monitor.");
      return;
    }
    setError("");
    requestCPRMonitorTimerReset(socket, instructionId, (response) => {
      if (
        !response?.ok ||
        response.sessionId !== sessionId ||
        response.instructionId !== instructionId ||
        !isValidCPRMonitorState(response.state, sessionId, instructionId) ||
        response.state === null
      ) {
        setError(response?.error?.message || "The CPR timer could not be reset.");
        return;
      }
      setSnapshot({ sessionId, instructionId, state: response.state });
    });
  }, [active, instructionId, role, sessionId, socket]);

  const state =
    active &&
    snapshot?.sessionId === sessionId &&
    snapshot.instructionId === instructionId
      ? snapshot.state
      : null;

  return { error, resetTimer, state };
}
