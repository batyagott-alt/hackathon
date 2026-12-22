import assert from "node:assert/strict";
import test from "node:test";
import {
  isCPRPrototypeVisual,
  requestCPRMonitorTimerReset,
  subscribeToCPRMonitorState
} from "./cprMonitorCallEvents.js";

class FakeSocket {
  listeners = new Map();
  emitted = [];

  on(event, listener) {
    const listeners = this.listeners.get(event) || new Set();
    listeners.add(listener);
    this.listeners.set(event, listeners);
  }

  off(event, listener) {
    const listeners = this.listeners.get(event);
    listeners?.delete(listener);
    if (listeners?.size === 0) this.listeners.delete(event);
  }

  emit(event, ...args) {
    this.emitted.push({ event, args });
  }

  dispatch(event, payload) {
    for (const listener of this.listeners.get(event) || []) {
      listener(payload);
    }
  }
}

test("approved CPR monitor events are session-scoped and clear on cancellation", () => {
  const socket = new FakeSocket();
  const states = [];
  const errors = [];
  const visual = {
    sessionId: "room-a",
    instructionId: "instruction-cpr",
    mediaId: "cpr",
    mediaType: "animation",
    mediaUrl: "/media/animations/cpr.svg",
    requiresDispatcherApproval: true,
    medicalReviewStatus: "unreviewed_prototype"
  };
  const initialState = {
    sessionId: "room-a",
    instructionId: "instruction-cpr",
    timerStartedAt: 100,
    beatStartedAt: 100
  };

  assert.equal(isCPRPrototypeVisual(visual), true);
  assert.equal(isCPRPrototypeVisual({
    ...visual,
    requiresDispatcherApproval: false
  }), false);
  assert.equal(isCPRPrototypeVisual({
    ...visual,
    medicalReviewStatus: "not_medical_instruction"
  }), false);

  const unsubscribe = subscribeToCPRMonitorState(
    socket,
    "room-a",
    "instruction-cpr",
    {
      onState: (state) => states.push(state),
      onError: (message) => errors.push(message)
    }
  );
  const stateRequest = socket.emitted[0];
  assert.equal(stateRequest.event, "visual:cpr:monitor:get");
  assert.deepEqual(stateRequest.args[0], { instructionId: "instruction-cpr" });
  stateRequest.args[1]({
    ok: true,
    sessionId: "room-a",
    instructionId: "instruction-cpr",
    state: initialState
  });
  socket.dispatch("visual:cpr:monitor", {
    sessionId: "room-b",
    instructionId: "instruction-cpr",
    state: { ...initialState, sessionId: "room-b" }
  });
  socket.dispatch("visual:cpr:monitor", {
    sessionId: "room-a",
    instructionId: "stale-instruction",
    state: initialState
  });
  socket.dispatch("visual:cpr:monitor", {
    sessionId: "room-a",
    instructionId: "instruction-cpr",
    state: { ...initialState, timerStartedAt: 200 }
  });
  socket.dispatch("visual:cpr:monitor", {
    sessionId: "room-a",
    instructionId: "instruction-cpr",
    state: null,
    reason: "operator-cancelled"
  });

  assert.deepEqual(states, [
    initialState,
    { ...initialState, timerStartedAt: 200 },
    null
  ]);
  assert.deepEqual(errors, []);

  let resetAck;
  requestCPRMonitorTimerReset(
    socket,
    "instruction-cpr",
    (response) => { resetAck = response; }
  );
  const resetRequest = socket.emitted.at(-1);
  assert.equal(resetRequest.event, "visual:cpr:monitor:reset");
  assert.deepEqual(resetRequest.args[0], { instructionId: "instruction-cpr" });
  resetRequest.args[1]({ ok: true, instructionId: "instruction-cpr" });
  assert.deepEqual(resetAck, { ok: true, instructionId: "instruction-cpr" });

  unsubscribe();
  assert.equal(socket.listeners.size, 0);
});
