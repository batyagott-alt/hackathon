"use strict";

const MAX_INSTRUCTIONS_PER_SESSION = 200;

function validateIdentity(sessionId, instructionId) {
  if (typeof sessionId !== "string" || sessionId.trim() === "") {
    throw new TypeError("sessionId must be a non-empty string.");
  }
  if (typeof instructionId !== "string" || instructionId.trim() === "") {
    throw new TypeError("instructionId must be a non-empty string.");
  }
}

function normalizeInstruction(instruction) {
  if (!instruction || typeof instruction !== "object" || Array.isArray(instruction)) {
    throw new TypeError("Instruction must be an object.");
  }
  validateIdentity(instruction.sessionId, instruction.instructionId);
  if (!Array.isArray(instruction.transcriptIds)) {
    throw new TypeError("Instruction transcriptIds must be an array.");
  }
  const transcriptIds = [];
  const seen = new Set();
  for (const transcriptId of instruction.transcriptIds) {
    if (typeof transcriptId !== "string" || transcriptId.trim() === "") {
      throw new TypeError("Every instruction transcriptId must be a non-empty string.");
    }
    if (!seen.has(transcriptId)) {
      seen.add(transcriptId);
      transcriptIds.push(transcriptId);
    }
  }
  if (transcriptIds.length === 0) {
    throw new TypeError("An instruction must reference at least one transcriptId.");
  }
  if (typeof instruction.text !== "string" || !/[\p{L}\p{N}]/u.test(instruction.text)) {
    throw new TypeError("Instruction text must contain meaningful text.");
  }
  const replacesInstructionId = instruction.replacesInstructionId == null
    ? null
    : instruction.replacesInstructionId;
  if (
    replacesInstructionId !== null
    && (typeof replacesInstructionId !== "string" || replacesInstructionId.trim() === "")
  ) {
    throw new TypeError("replacesInstructionId must be a non-empty string when provided.");
  }
  return {
    sessionId: instruction.sessionId,
    instructionId: instruction.instructionId,
    transcriptIds,
    text: instruction.text,
    replacesInstructionId
  };
}

function snapshot(record) {
  return {
    sessionId: record.sessionId,
    instructionId: record.instructionId,
    transcriptIds: [...record.transcriptIds],
    text: record.text,
    replacesInstructionId: record.replacesInstructionId,
    status: record.status
  };
}

function createInstructionRegistry() {
  const instructionsBySession = new Map();
  const activeInstructionBySession = new Map();

  function getSessionInstructions(sessionId, create = false) {
    let instructions = instructionsBySession.get(sessionId);
    if (!instructions && create) {
      instructions = new Map();
      instructionsBySession.set(sessionId, instructions);
    }
    return instructions;
  }

  function pruneInstructions(sessionId, instructions) {
    while (instructions.size > MAX_INSTRUCTIONS_PER_SESSION) {
      let removableId = null;
      for (const [instructionId, record] of instructions) {
        if (
          instructionId !== activeInstructionBySession.get(sessionId)
          && (record.status === "cancelled" || record.status === "superseded")
        ) {
          removableId = instructionId;
          break;
        }
      }
      if (removableId === null) return;
      instructions.delete(removableId);
    }
  }

  function getInstruction(sessionId, instructionId) {
    validateIdentity(sessionId, instructionId);
    const record = getSessionInstructions(sessionId)?.get(instructionId);
    return record ? snapshot(record) : null;
  }

  function isActive(sessionId, instructionId) {
    const record = getSessionInstructions(sessionId)?.get(instructionId);
    return Boolean(
      record
      && record.status !== "cancelled"
      && record.status !== "superseded"
      && activeInstructionBySession.get(sessionId) === instructionId
    );
  }

  function registerInstruction(input) {
    const normalized = normalizeInstruction(input);
    const instructions = getSessionInstructions(normalized.sessionId, true);
    const previous = instructions.get(normalized.instructionId);
    if (previous) {
      if (
        previous.status === "cancelled"
        && previous.text === ""
        && previous.transcriptIds.length === 0
      ) {
        return { ...snapshot(previous), replacedInstructionId: null };
      }
      const unchanged = previous.text === normalized.text
        && previous.replacesInstructionId === normalized.replacesInstructionId
        && previous.transcriptIds.length === normalized.transcriptIds.length
        && previous.transcriptIds.every(
          (transcriptId, index) => transcriptId === normalized.transcriptIds[index]
        );
      if (!unchanged) {
        const conflict = new Error("An instructionId cannot be reused with different content.");
        conflict.code = "INSTRUCTION_ID_CONFLICT";
        throw conflict;
      }
      return { ...snapshot(previous), replacedInstructionId: null };
    }

    const activeInstructionId = activeInstructionBySession.get(normalized.sessionId) || null;
    if (activeInstructionId && normalized.replacesInstructionId !== activeInstructionId) {
      const conflict = new Error(
        "A new instruction must identify the active instruction it replaces."
      );
      conflict.code = "INSTRUCTION_REPLACEMENT_REQUIRED";
      throw conflict;
    }
    if (!activeInstructionId && normalized.replacesInstructionId !== null) {
      const conflict = new Error("The instruction to replace is no longer active.");
      conflict.code = "INSTRUCTION_REPLACEMENT_CONFLICT";
      throw conflict;
    }

    let replacedInstructionId = null;
    if (activeInstructionId) {
      const activeRecord = instructions.get(activeInstructionId);
      if (activeRecord) {
        activeRecord.status = "superseded";
      }
      replacedInstructionId = activeInstructionId;
    }

    const record = {
      ...normalized,
      status: "active"
    };
    instructions.set(record.instructionId, record);
    activeInstructionBySession.set(normalized.sessionId, record.instructionId);
    pruneInstructions(normalized.sessionId, instructions);
    return { ...snapshot(record), replacedInstructionId };
  }

  function cancelInstruction(sessionId, instructionId) {
    validateIdentity(sessionId, instructionId);
    const instructions = getSessionInstructions(sessionId, true);
    let record = instructions.get(instructionId);
    if (!record) {
      record = {
        sessionId,
        instructionId,
        transcriptIds: [],
        text: "",
        replacesInstructionId: null,
        status: "cancelled"
      };
      instructions.set(instructionId, record);
      pruneInstructions(sessionId, instructions);
      return { status: "cancelled", alreadyCancelled: false };
    }
    if (record.status === "cancelled" || record.status === "superseded") {
      return { status: record.status, alreadyCancelled: true };
    }

    record.status = "cancelled";
    if (activeInstructionBySession.get(sessionId) === instructionId) {
      activeInstructionBySession.delete(sessionId);
    }
    pruneInstructions(sessionId, instructions);
    return { status: "cancelled", alreadyCancelled: false };
  }

  function cleanupSession(sessionId) {
    if (typeof sessionId !== "string" || sessionId.trim() === "") {
      throw new TypeError("sessionId must be a non-empty string.");
    }
    const instructions = getSessionInstructions(sessionId);
    let cancelled = 0;
    if (instructions) {
      for (const record of instructions.values()) {
        if (record.status !== "cancelled" && record.status !== "superseded") {
          cancelled += 1;
        }
        record.status = "cancelled";
      }
      instructionsBySession.delete(sessionId);
    }
    activeInstructionBySession.delete(sessionId);
    return cancelled;
  }

  return {
    registerInstruction,
    getInstruction,
    isActive,
    cancelInstruction,
    cleanupSession
  };
}

const instructionRegistry = createInstructionRegistry();

module.exports = {
  createInstructionRegistry,
  instructionRegistry
};
