import { useEffect, useRef, useState } from "react";
import { createVisualControls, subscribeToVisualCallEvents } from "../services/visualCallEvents.js";

const initial = { content: null, displayedContent: null, mode: "controlled", heldCount: 0 };

export function useCallVisuals({ socket, sessionId, role, roomStatus }) {
  const [view, setView] = useState(initial);
  const controls = useRef(null);

  useEffect(() => {
    if (!socket || !sessionId) return;
    if (role === "citizen") {
      return subscribeToVisualCallEvents(socket, sessionId, role, {
        onDisplay: content => setView({ ...initial, content }),
        onClear: () => setView(initial)
      });
    }
    if (role !== "dispatcher") return;

    const controller = createVisualControls(socket, sessionId, setView);
    controls.current = controller;
    controller.refresh();
    return () => {
      controller.dispose();
      controls.current = null;
    };
  }, [role, sessionId, socket]);

  const instructionId = view.content?.instructionId;
  return {
    ...view,
    content: roomStatus === "active" ? view.content : null,
    displayedContent: roomStatus === "active" ? view.displayedContent : null,
    approve: () => controls.current?.approve(instructionId),
    cancel: () => controls.current?.cancel(instructionId),
    setVisualMode: mode => controls.current?.setVisualMode(mode),
    refresh: () => controls.current?.refresh()
  };
}
