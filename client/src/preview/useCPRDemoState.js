import { useCallback, useEffect, useState } from "react";
import { CPR_DEMO_MODE } from "../services/cprMonitorState.js";

function isValidCPRDemoState(state, sessionId) {
  return state === null || (
    state?.sessionId === sessionId &&
    state.visual?.mediaId === "cpr" &&
    state.visual?.mediaType === "animation" &&
    state.visual?.mediaUrl === "/media/animations/cpr.svg" &&
    state.visual?.requiresDispatcherApproval === true &&
    state.visual?.medicalReviewStatus === "unreviewed_prototype" &&
    typeof state.visual?.medicalReviewWarning === "string" &&
    state.visual.medicalReviewWarning.trim() !== "" &&
    Number.isFinite(state.timerStartedAt) &&
    Number.isFinite(state.beatStartedAt) &&
    Number.isFinite(state.instanceId)
  );
}

export function useCPRDemoState(socket, speaker, sessionId) {
  const [state, setState] = useState(null);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!socket) return undefined;

    const handleState = (payload) => {
      if (payload?.sessionId !== sessionId) return;
      if (!isValidCPRDemoState(payload.state, sessionId)) {
        setError("The CPR demo state was invalid.");
        return;
      }
      setState(payload.state);
      setError("");
    };
    const requestState = () => {
      socket.emit("demo:cpr:state:get", {
        sessionId,
        prototypeMode: CPR_DEMO_MODE
      }, (response) => {
        if (!response?.ok || !isValidCPRDemoState(response.state, sessionId)) {
          setError(response?.message || "The CPR demo state could not be loaded.");
          return;
        }
        setState(response.state);
        setError("");
      });
    };

    socket.on("demo:cpr:state", handleState);
    socket.on("connect", requestState);
    if (socket.connected) requestState();

    return () => {
      socket.off("demo:cpr:state", handleState);
      socket.off("connect", requestState);
      setState(null);
    };
  }, [sessionId, socket]);

  const sendCommand = useCallback((eventName, fallbackMessage, approved = false) => {
    if (speaker !== "dispatcher") {
      setError("Only the dispatcher can control the CPR demo.");
      return;
    }
    if (!socket?.connected) {
      setError("The demo connection is not available.");
      return;
    }

    setError("");
    socket.emit(eventName, {
      sessionId,
      prototypeMode: CPR_DEMO_MODE,
      ...(approved ? { dispatcherApproved: true } : {})
    }, (response) => {
      if (!response?.ok) {
        setError(response?.message || fallbackMessage);
      }
    });
  }, [sessionId, socket, speaker]);

  const showCPRAnimation = useCallback(() => {
    sendCommand(
      "demo:cpr:display",
      "The CPR animation could not be displayed.",
      true
    );
  }, [sendCommand]);
  const resetTimer = useCallback(() => {
    sendCommand("demo:cpr:reset", "The CPR timer could not be reset.");
  }, [sendCommand]);
  const stopCPRAnimation = useCallback(() => {
    sendCommand("demo:cpr:cancel", "The CPR animation could not be stopped.");
  }, [sendCommand]);

  return { state, error, showCPRAnimation, resetTimer, stopCPRAnimation };
}
