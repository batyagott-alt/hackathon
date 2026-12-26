import { useCallback, useEffect, useRef, useState } from "react";
import {
  approveVisualInstruction,
  cancelVisualInstruction,
  changeVisualMode,
  requestVisualMode,
  subscribeToVisualCallEvents
} from "../services/visualCallEvents.js";

const modes = new Set(["automatic", "controlled"]);

export function useCallVisuals({ socket, sessionId, role, roomStatus }) {
  const [content, setContent] = useState(null);
  const [displayedContent, setDisplayedContent] = useState(null);
  const [mode, setModeState] = useState("controlled");
  const [approvedInstructionId, setApprovedInstructionId] = useState(null);
  const [pendingAction, setPendingAction] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [heldCount, setHeldCount] = useState(0);
  const contentRef = useRef(null);
  const modeRef = useRef("controlled");
  const confirmedModeRef = useRef(null);
  const sessionIdRef = useRef(sessionId);

  const updateContent = useCallback((nextContent) => {
    contentRef.current = nextContent;
    setContent(nextContent);
    if (!nextContent) {
      setApprovedInstructionId(null);
    }
  }, []);

  const updateMode = useCallback((nextMode) => {
    if (!modes.has(nextMode)) {
      return;
    }
    modeRef.current = nextMode;
    setModeState(nextMode);
  }, []);

  const refreshMode = useCallback(() => {
    if (role !== "dispatcher" || !socket) {
      return;
    }
    requestVisualMode(socket, (response) => {
      if (
        sessionIdRef.current !== sessionId ||
        !response?.ok ||
        response.sessionId !== sessionId ||
        !modes.has(response.mode)
      ) {
        if (sessionIdRef.current === sessionId && response?.ok === false) {
          setError(response.error?.message || "The visual display mode could not be loaded.");
        }
        return;
      }
      updateMode(response.mode);
      confirmedModeRef.current = response.mode;
      if (
        response.mode === "automatic" &&
        contentRef.current?.requiresDispatcherApproval !== true
      ) {
        setDisplayedContent(contentRef.current);
      }
    });
  }, [role, sessionId, socket, updateMode]);

  useEffect(() => {
    sessionIdRef.current = sessionId;
    if (!socket || !sessionId || !["dispatcher", "citizen"].includes(role)) {
      return undefined;
    }

    const unsubscribe = subscribeToVisualCallEvents(socket, sessionId, role, {
      onHeld: () => setHeldCount(count => count + 1),
      onProposal: (nextContent) => {
        setHeldCount(0);
        updateContent(nextContent);
        setApprovedInstructionId(null);
        if (confirmedModeRef.current === "automatic" && nextContent.requiresDispatcherApproval !== true) {
          setDisplayedContent(nextContent);
        }
        setNotice("");
      },
      onDisplay: updateContent,
      onDisplayClear: instructionId => {
        setDisplayedContent(current => !instructionId || current?.instructionId === instructionId ? null : current);
      },
      onClear: (payload) => {
        setHeldCount(0);
        updateContent(null);
        setDisplayedContent(current =>
          payload?.instructionId && current?.instructionId !== payload.instructionId ? current : null
        );
        setPendingAction("");
        setNotice(
          payload?.reason === "visual:no-match"
            ? "No visual matched the latest instruction."
            : payload?.reason === "visual:unavailable"
              ? "Visual matching is unavailable. The call can continue normally."
              : ""
        );
      },
      onRoomActive: refreshMode,
      onDisconnect: () => setPendingAction("")
    });

    if (role === "dispatcher") {
      refreshMode();
    }

    return unsubscribe;
  }, [refreshMode, role, sessionId, socket, updateContent, updateMode]);

  const setVisualMode = useCallback((nextMode) => {
    if (role !== "dispatcher" || !socket || !modes.has(nextMode)) {
      return;
    }

    setError("");
    setPendingAction("mode");
    updateMode(nextMode);
    changeVisualMode(socket, nextMode, (response) => {
      if (sessionIdRef.current !== sessionId) {
        return;
      }
      setPendingAction("");
      if (
        !response?.ok ||
        response.sessionId !== sessionId ||
        !modes.has(response.mode)
      ) {
        setError(response?.error?.message || "The visual display mode could not be changed.");
        refreshMode();
        return;
      }
      updateMode(response.mode);
      confirmedModeRef.current = response.mode;
      if (response.mode === "controlled") {
        setDisplayedContent(null);
      } else if (
        contentRef.current?.requiresDispatcherApproval !== true
      ) {
        setDisplayedContent(contentRef.current);
      }
    });
  }, [refreshMode, role, sessionId, socket, updateMode]);

  const approve = useCallback(() => {
    const instructionId = contentRef.current?.instructionId;
    if (role !== "dispatcher" || !socket || !instructionId) {
      return;
    }

    setError("");
    setPendingAction("approve");
    approveVisualInstruction(socket, instructionId, (response) => {
      if (sessionIdRef.current !== sessionId) {
        return;
      }
      setPendingAction("");
      if (
        !response?.ok ||
        response.sessionId !== sessionId ||
        response.instructionId !== instructionId
      ) {
        setError(response?.error?.message || "The visual could not be approved.");
        return;
      }
      if (contentRef.current?.instructionId === instructionId) {
        setApprovedInstructionId(instructionId);
        setDisplayedContent(contentRef.current);
      }
    });
  }, [role, sessionId, socket]);

  const cancel = useCallback((instructionId = contentRef.current?.instructionId) => {
    if (role !== "dispatcher" || !socket || !instructionId) {
      return;
    }

    setError("");
    setPendingAction("cancel");
    cancelVisualInstruction(socket, instructionId, (response) => {
      if (sessionIdRef.current !== sessionId) {
        return;
      }
      setPendingAction("");
      if (
        !response?.ok ||
        response.sessionId !== sessionId ||
        response.instructionId !== instructionId
      ) {
        if (
          response?.error?.code === "STALE_INSTRUCTION" &&
          contentRef.current?.instructionId === instructionId
        ) {
          updateContent(null);
          setDisplayedContent(current => current?.instructionId === instructionId ? null : current);
          setNotice("");
        }
        setError(response?.error?.message || "The visual could not be stopped.");
        return;
      }
      if (contentRef.current?.instructionId === instructionId) updateContent(null);
      setDisplayedContent(current => current?.instructionId === instructionId ? null : current);
    });
  }, [role, sessionId, socket, updateContent]);

  return {
    approve,
    approvedInstructionId,
    cancel,
    content: roomStatus === "active" ? content : null,
    displayedContent: roomStatus === "active" ? displayedContent : null,
    error,
    mode,
    notice,
    heldCount,
    pendingAction,
    setVisualMode
  };
}
