import { useState } from "react";

export function useVisualGuide() {
  const [input, setInput] = useState("");
  const [instruction, setInstruction] = useState("");

  // Standalone text cannot establish a dispatcher session or authorize media.
  function submitInstruction(value) {
    setInput(value);
    setInstruction(value.trim());
  }

  return {
    input,
    setInput,
    instruction,
    submitInstruction,
    status: instruction ? "error" : "idle",
    error: instruction ? "המחשות זמינות רק בשיחה פעילה לאחר אישור המוקדן." : "",
    guide: null,
  };
}
