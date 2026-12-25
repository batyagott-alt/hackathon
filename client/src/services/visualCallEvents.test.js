import assert from "node:assert/strict";
import test from "node:test";
import {
  approveVisualInstruction,
  cancelVisualInstruction,
  changeVisualMode,
  requestVisualMode,
  subscribeToVisualCallEvents
} from "./visualCallEvents.js";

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
    if (listeners?.size === 0) {
      this.listeners.delete(event);
    }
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

function visualPayload(sessionId, instructionId, mediaId = `media-${instructionId}`) {
  return {
    sessionId,
    instructionId,
    text: `Instruction ${instructionId}`,
    mediaId,
    mediaUrl: `/media/animations/${mediaId}.svg`,
    mediaType: "animation",
    similarityScore: 0.9
  };
}

test("only the same room's dispatcher receives each negation hold, without clearing visuals", () => {
  const socket = new FakeSocket();
  const seen = [];
  const subscribe = role => subscribeToVisualCallEvents(socket, "a", role, {
    onHeld: () => seen.push(role), onClear: () => assert.fail("unexpected visual clear")
  });
  const unsubscribe = subscribe("dispatcher");
  const leave = subscribe("citizen");
  const send = sessionId => socket.dispatch("instruction:held", { sessionId, reason: "NEGATED_SOURCE" });
  send("b");
  send("a");
  send("a");
  unsubscribe();
  send("a");
  leave();
  assert.deepEqual(seen, ["dispatcher", "dispatcher"]);
});

test("citizen events are room-scoped, replace visuals, and ignore stale clears", () => {
  const socket = new FakeSocket();
  const displays = [];
  const clears = [];
  let roomActiveCount = 0;
  const unsubscribe = subscribeToVisualCallEvents(
    socket,
    "room-a",
    "citizen",
    {
      onDisplay: (payload) => displays.push(payload),
      onClear: (payload) => clears.push(payload),
      onRoomActive: () => roomActiveCount += 1
    }
  );

  socket.dispatch("visual:display", visualPayload("room-b", "wrong-room"));
  socket.dispatch("visual:display", {
    ...visualPayload("room-a", "invalid"),
    text: ""
  });
  socket.dispatch("visual:display", visualPayload("room-a", "instruction-1"));
  socket.dispatch("visual:display", visualPayload("room-a", "instruction-2"));
  socket.dispatch("visual:clear", {
    sessionId: "room-a",
    instructionId: "instruction-1",
    reason: "instruction-replaced"
  });
  assert.equal(clears.length, 0);

  socket.dispatch("visual:clear", {
    sessionId: "room-a",
    instructionId: "instruction-2",
    reason: "operator-cancelled"
  });
  socket.dispatch("room:updated", { sessionId: "room-b", status: "active" });
  socket.dispatch("room:updated", { sessionId: "room-a", status: "active" });

  assert.deepEqual(displays.map(({ instructionId }) => instructionId), [
    "instruction-1",
    "instruction-2"
  ]);
  assert.equal(clears.length, 1);
  assert.equal(roomActiveCount, 1);

  socket.dispatch("visual:display", visualPayload("room-a", "instruction-3"));
  socket.dispatch("room:updated", { sessionId: "room-a", status: "waiting" });
  assert.equal(clears.at(-1).reason, "waiting");

  socket.dispatch("visual:display", visualPayload("room-a", "instruction-4"));
  socket.dispatch("disconnect");
  assert.equal(clears.at(-1).reason, "disconnected");

  unsubscribe();
  assert.equal(socket.listeners.size, 0);
});

test("dispatcher proposals are room-scoped and cancellation matches the active instruction", () => {
  const socket = new FakeSocket();
  const proposals = [];
  const clears = [];
  const unsubscribe = subscribeToVisualCallEvents(
    socket,
    "room-a",
    "dispatcher",
    {
      onProposal: (payload) => proposals.push(payload),
      onClear: (payload) => clears.push(payload)
    }
  );

  socket.dispatch("visual:proposal", visualPayload("room-b", "foreign"));
  socket.dispatch("visual:proposal", visualPayload("room-a", "instruction-1"));
  socket.dispatch("visual:proposal", visualPayload("room-a", "instruction-2"));
  socket.dispatch("visual:cancelled", {
    sessionId: "room-a",
    instructionId: "instruction-1"
  });
  assert.equal(clears.length, 0);

  socket.dispatch("visual:cancelled", {
    sessionId: "room-a",
    instructionId: "instruction-2",
    reason: "operator-cancelled"
  });
  assert.equal(clears.length, 1);

  socket.dispatch("visual:proposal", visualPayload("room-a", "instruction-3"));
  socket.dispatch("visual:no-match", {
    sessionId: "room-b",
    instructionId: "instruction-4"
  });
  assert.equal(clears.length, 1);
  socket.dispatch("visual:no-match", {
    sessionId: "room-a",
    instructionId: "instruction-4"
  });
  assert.equal(clears.length, 1);
  socket.dispatch("visual:no-match", {
    sessionId: "room-a",
    instructionId: "instruction-3"
  });
  assert.equal(clears.at(-1).reason, "visual:no-match");

  socket.dispatch("visual:proposal", visualPayload("room-a", "instruction-5"));
  socket.dispatch("visual:unavailable", {
    sessionId: "room-a",
    instructionId: "instruction-6"
  });
  assert.equal(clears.at(-1).reason, "visual:no-match");
  socket.dispatch("visual:unavailable", {
    sessionId: "room-a",
    instructionId: "instruction-5"
  });
  assert.equal(clears.at(-1).reason, "visual:unavailable");

  const clearFor = "instruction-7";
  socket.dispatch("visual:proposal", visualPayload("room-a", clearFor));
  socket.dispatch("visual:clear", {
    sessionId: "room-a",
    instructionId: "instruction-6",
    reason: "instruction-replaced"
  });
  assert.equal(clears.at(-1).reason, "visual:unavailable");
  socket.dispatch("visual:clear", {
    sessionId: "room-a",
    instructionId: clearFor,
    reason: "operator-cancelled"
  });
  assert.equal(clears.at(-1).reason, "operator-cancelled");
  assert.deepEqual(proposals.map(({ instructionId }) => instructionId), [
    "instruction-1",
    "instruction-2",
    "instruction-3",
    "instruction-5",
    "instruction-7"
  ]);

  unsubscribe();
  assert.equal(socket.listeners.size, 0);
});

test("citizen accepts secure locator links as visual displays", () => {
  const socket = new FakeSocket();
  const displays = [];
  const unsubscribe = subscribeToVisualCallEvents(
    socket,
    "room-a",
    "citizen",
    { onDisplay: (payload) => displays.push(payload) }
  );

  socket.dispatch("visual:display", {
    ...visualPayload("room-a", "aed-locator"),
    mediaUrl: "https://defi.co.il/",
    mediaType: "link",
    requiresDispatcherApproval: true,
    linkDetails: { providerName: "Defi", coverageLabel: "Israel only" }
  });
  socket.dispatch("visual:display", {
    ...visualPayload("room-a", "insecure-locator"),
    mediaUrl: "http://example.test/",
    mediaType: "link",
    requiresDispatcherApproval: true
  });
  socket.dispatch("visual:display", {
    ...visualPayload("room-a", "automatic-locator"),
    mediaUrl: "https://defi.co.il/",
    mediaType: "link",
    requiresDispatcherApproval: false
  });

  assert.deepEqual(displays.map(({ mediaId }) => mediaId), ["media-aed-locator"]);
  assert.deepEqual(displays[0].linkDetails, {
    providerName: "Defi",
    coverageLabel: "Israel only"
  });
  unsubscribe();
});

test("dispatcher actions emit only the documented event names and payloads", () => {
  const socket = new FakeSocket();
  const acknowledge = () => {};

  requestVisualMode(socket, acknowledge);
  changeVisualMode(socket, "automatic", acknowledge);
  approveVisualInstruction(socket, "instruction-1", acknowledge);
  cancelVisualInstruction(socket, "instruction-1", acknowledge);

  assert.deepEqual(
    socket.emitted.map(({ event, args }) => ({
      event,
      payload: typeof args[0] === "function" ? undefined : args[0],
      acknowledge:
        args.at(-1) === acknowledge
    })),
    [
      { event: "visual:mode:get", payload: undefined, acknowledge: true },
      {
        event: "visual:mode:set",
        payload: { mode: "automatic" },
        acknowledge: true
      },
      {
        event: "visual:approve",
        payload: { instructionId: "instruction-1" },
        acknowledge: true
      },
      {
        event: "visual:cancel",
        payload: { instructionId: "instruction-1" },
        acknowledge: true
      }
    ]
  );
});

test("dispatcher can retire an older display independently of the pending proposal", () => {
  const socket = new FakeSocket();
  const cleared = [];
  subscribeToVisualCallEvents(socket, "a", "dispatcher", {
    onDisplayClear: id => cleared.push(["display", id]),
    onClear: payload => cleared.push(["proposal", payload.instructionId])
  });
  socket.dispatch("visual:proposal", visualPayload("a", "new"));
  socket.dispatch("visual:clear", { sessionId: "a", instructionId: "old" });
  socket.dispatch("visual:clear", { sessionId: "a", instructionId: "new" });
  assert.deepEqual(cleared, [["display", "old"], ["proposal", "new"]]);
});
