import { useCallback, useEffect, useRef, useState } from "react";

const serverUrl = (
  import.meta.env.VITE_SERVER_URL || "http://localhost:3000"
).replace(/\/$/, "");
const demoSessionId = "citizen-demo";

export function useVisualGuide() {
  const [input, setInput] = useState("");
  const [result, setResult] = useState({
    status: "idle",
    instruction: "",
    guide: null,
    error: "",
    requestId: 0,
  });
  const requestId = useRef(0);
  const activeRequest = useRef(null);

  const submitInstruction = useCallback(async (value) => {
    const instruction = value.trim();
    setInput(value);
    activeRequest.current?.abort();

    if (!instruction) {
      requestId.current += 1;
      setResult({
        status: "idle",
        instruction: "",
        guide: null,
        error: "",
        requestId: requestId.current,
      });
      return;
    }

    const currentRequestId = ++requestId.current;
    const controller = new AbortController();
    activeRequest.current = controller;
    setResult({
      status: "loading",
      instruction,
      guide: null,
      error: "",
      requestId: currentRequestId,
    });

    try {
      const response = await fetch(`${serverUrl}/api/visual-match`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: demoSessionId,
          instructionId: `demo-${currentRequestId}`,
          text: instruction,
        }),
        signal: controller.signal,
      });
      const payload = await response.json();

      if (!response.ok) {
        throw new Error(payload.error || "לא ניתן לקבל תוצאת התאמה.");
      }

      if (currentRequestId !== requestId.current) return;

      if (!payload) {
        setResult({
          status: "empty",
          instruction,
          guide: null,
          error: "",
          requestId: currentRequestId,
        });
      } else if (
        payload.sessionId !== demoSessionId ||
        payload.instructionId !== `demo-${currentRequestId}`
      ) {
        throw new Error("תוצאת ההתאמה אינה משויכת להנחיה הפעילה.");
      } else {
        setResult({
          status: "matched",
          instruction,
          guide: payload,
          error: "",
          requestId: currentRequestId,
        });
      }
    } catch (error) {
      if (error.name === "AbortError" || currentRequestId !== requestId.current) {
        return;
      }

      setResult({
        status: "error",
        instruction,
        guide: null,
        error: error.message || "אירעה שגיאה בחיבור לשירות ההתאמה.",
        requestId: currentRequestId,
      });
    } finally {
      if (currentRequestId === requestId.current) {
        activeRequest.current = null;
      }
    }
  }, []);

  useEffect(
    () => () => {
      requestId.current += 1;
      activeRequest.current?.abort();
    },
    [],
  );

  return {
    input,
    setInput,
    ...result,
    submitInstruction,
  };
}
