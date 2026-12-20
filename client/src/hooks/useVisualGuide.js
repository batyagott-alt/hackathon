import { useCallback, useEffect, useRef, useState } from "react";

const serverUrl = (
  import.meta.env.VITE_SERVER_URL || "http://localhost:3000"
).replace(/\/$/, "");
const demoSessionId = "citizen-demo";

const initialResult = {
  status: "idle",
  instruction: "",
  instructionId: null,
  recommendation: null,
  guide: null,
  error: "",
  requestId: 0,
};

function isValidRecommendation(value, sessionId, instructionId) {
  return (
    value &&
    value.sessionId === sessionId &&
    value.instructionId === instructionId &&
    typeof value.mediaId === "string" &&
    typeof value.mediaUrl === "string" &&
    value.mediaUrl.startsWith("/media/") &&
    ["animation", "video"].includes(value.mediaType) &&
    value.approved === false &&
    value.similarityScore === null &&
    ((value.demoAutoDisplay === true &&
      value.requiresOperatorApproval === false) ||
      (value.demoAutoDisplay !== true &&
        value.requiresOperatorApproval === true))
  );
}

export function useVisualGuide() {
  const [input, setInput] = useState("");
  const [result, setResult] = useState(initialResult);
  const resultRef = useRef(initialResult);
  const requestId = useRef(0);
  const activeRequest = useRef(null);
  const previousResult = useRef(null);

  const updateResult = useCallback((nextResult) => {
    resultRef.current = nextResult;
    setResult(nextResult);
  }, []);

  const submitInstruction = useCallback(
    async (value) => {
      const instruction = value.trim();
      setInput(value);
      activeRequest.current?.abort();

      if (!instruction) {
        requestId.current += 1;
        previousResult.current = null;
        updateResult({ ...initialResult, requestId: requestId.current });
        return;
      }

      const currentRequestId = ++requestId.current;
      const prior =
        resultRef.current.status === "loading"
          ? previousResult.current
          : resultRef.current;
      previousResult.current = prior;
      const controller = new AbortController();
      activeRequest.current = controller;
      updateResult({
        ...prior,
        status: "loading",
        instruction,
        guide: null,
        error: "",
        requestId: currentRequestId,
      });

      try {
        const response = await fetch(`${serverUrl}/api/demo/transcript`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            sessionId: demoSessionId,
            text: instruction,
            language: "auto",
          }),
          signal: controller.signal,
        });
        const payload = await response.json();

        if (!response.ok) {
          throw new Error(payload.error || "לא ניתן לנתח את ההנחיה.");
        }
        if (currentRequestId !== requestId.current) return;
        if (payload.sessionId !== demoSessionId) {
          throw new Error("תוצאת הניתוח אינה משויכת לשיחה הנוכחית.");
        }

        if (payload.status === "MATCH") {
          if (
            typeof payload.instructionId !== "string" ||
            payload.instructionId.trim() === ""
          ) {
            throw new Error("תוצאת הניתוח חסרה מזהה הנחיה תקף.");
          }
          const recommendation = payload.mediaRecommendation;
          if (recommendation === null) {
            updateResult({
              ...initialResult,
              status: "noMedia",
              instruction,
              instructionId: payload.instructionId,
              requestId: currentRequestId,
            });
          } else if (
            isValidRecommendation(
              recommendation,
              demoSessionId,
              payload.instructionId,
            )
          ) {
            const autoDisplay = recommendation.demoAutoDisplay === true;
            updateResult({
              ...initialResult,
              status: autoDisplay ? "demoDisplayed" : "pendingApproval",
              instruction,
              instructionId: payload.instructionId,
              recommendation,
              guide: autoDisplay ? recommendation : null,
              requestId: currentRequestId,
            });
          } else {
            throw new Error("התקבלה המלצת מדיה שאינה תקפה או משויכת להנחיה.");
          }
        } else if (
          payload.status === "CANCELLED" &&
          payload.instructionId === prior.instructionId
        ) {
          updateResult({
            ...initialResult,
            status: "cancelled",
            instruction,
            requestId: currentRequestId,
          });
        } else if (
          payload.status === "NO_MATCH" ||
          payload.status === "INCOMPLETE" ||
          payload.status === "CANCELLED"
        ) {
          if (prior.instructionId) {
            updateResult({ ...prior, requestId: currentRequestId });
          } else {
            updateResult({
              ...initialResult,
              status: payload.status === "NO_MATCH" ? "empty" : "incomplete",
              instruction,
              requestId: currentRequestId,
            });
          }
        } else {
          throw new Error("השרת החזיר מצב ניתוח לא מוכר.");
        }
      } catch (error) {
        if (
          error.name === "AbortError" ||
          currentRequestId !== requestId.current
        ) {
          return;
        }

        updateResult({
          ...initialResult,
          status: "error",
          instruction,
          instructionId: prior.instructionId,
          recommendation: prior.recommendation,
          error: error.message || "אירעה שגיאה בחיבור לשירות הניתוח.",
          requestId: currentRequestId,
        });
      } finally {
        if (currentRequestId === requestId.current) {
          activeRequest.current = null;
          previousResult.current = null;
        }
      }
    },
    [updateResult],
  );

  const approveRecommendation = useCallback(() => {
    const current = resultRef.current;
    if (
      current.status !== "pendingApproval" ||
      !current.recommendation ||
      current.recommendation.instructionId !== current.instructionId
    ) {
      return;
    }

    updateResult({
      ...current,
      status: "approved",
      guide: current.recommendation,
    });
  }, [updateResult]);

  const cancelInstruction = useCallback(() => {
    const current = resultRef.current;
    if (!current.instructionId) return;

    requestId.current += 1;
    activeRequest.current?.abort();
    const cancellationId = requestId.current;
    updateResult({
      ...initialResult,
      status: "cancelled",
      instruction: current.instruction,
      requestId: cancellationId,
    });

    return fetch(`${serverUrl}/api/demo/transcript`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "cancel",
        sessionId: demoSessionId,
        instructionId: current.instructionId,
      }),
    }).then(async (response) => {
      const payload = await response.json();
      if (
        !response.ok ||
        payload.status !== "CANCELLED" ||
        payload.instructionId !== current.instructionId
      ) {
        throw new Error(payload.error || "ביטול ההדגמה נכשל.");
      }
    }).catch((error) => {
      updateResult({
        ...initialResult,
        status: "error",
        instruction: current.instruction,
        error: error.message || "לא ניתן לבטל את ההמחשה.",
        requestId: cancellationId,
      });
    });
  }, [updateResult]);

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
    approveRecommendation,
    cancelInstruction,
  };
}
