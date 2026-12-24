"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { createInstructionRegistry } = require("../services/instructionRegistry");

function instruction(sessionId, instructionId, transcriptIds = ["transcript-7"]) {
  return {
    sessionId,
    instructionId,
    transcriptIds,
    text: "Move to the safe entrance."
  };
}

test("instruction association preserves only Developer 3 transcriptIds", () => {
  const service = createInstructionRegistry();
  const payload = instruction("association-session", "instruction-a", ["transcript-7"]);
  const registered = service.registerInstruction(payload);
  const repeated = service.registerInstruction(payload);

  assert.deepEqual(registered.transcriptIds, ["transcript-7"]);
  assert.deepEqual(repeated.transcriptIds, ["transcript-7"]);
  assert.equal(repeated.instructionId, "instruction-a");
});

test("instructions require explicit replacement and never infer order from IDs", () => {
  const service = createInstructionRegistry();
  service.registerInstruction(instruction("replacement-session", "z-instruction"));

  assert.throws(
    () => service.registerInstruction(instruction("replacement-session", "a-instruction")),
    { code: "INSTRUCTION_REPLACEMENT_REQUIRED" }
  );
  assert.throws(
    () => service.registerInstruction({
      ...instruction("replacement-session", "a-instruction"),
      replacesInstructionId: "not-current"
    }),
    { code: "INSTRUCTION_REPLACEMENT_REQUIRED" }
  );
  assert.equal(service.isActive("replacement-session", "z-instruction"), true);
});

test("early cancellation survives late registration and stays in its room", () => {
  const registry = createInstructionRegistry();
  registry.cancelInstruction("a", "id");
  assert.equal(registry.registerInstruction(instruction("a", "id")).status, "cancelled");
  assert.equal(registry.registerInstruction(instruction("b", "id")).status, "active");
});
