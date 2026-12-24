import assert from "node:assert/strict";
import test from "node:test";
import {
  approveVisualInstruction,
  cancelVisualInstruction,
  changeVisualMode,
  createVisualControls,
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

test("dispatcher actions emit only the documented event names and payloads", t => {
  const socket = timedSocket(t);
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
        typeof args.at(-1) === "function"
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

function timedSocket(t) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const socket = new FakeSocket();
  socket.connected = true;
  // Socket.IO timeout emits use an error-first callback and retire the ack.
  socket.timeout = ms => ({
    emit(event, ...args) {
      const reply = args.pop();
      const timer = setTimeout(() => reply(new Error("timeout")), ms);
      socket.emit(event, ...args, response => {
        clearTimeout(timer);
        reply(null, response);
      });
    }
  });
  return socket;
}

test("a missing visual approval acknowledgement is bounded and never retried", t => {
  const socket = timedSocket(t);
  const responses = [];
  approveVisualInstruction(socket, "one", response => responses.push(response));
  t.mock.timers.tick(5000);
  assert.equal(responses.length, 1);
  assert.equal(responses[0].error.code, "ACK_TIMEOUT");
  assert.equal(socket.emitted.length, 1);
});

function dispatcher(t) {
  const socket = timedSocket(t);
  let state;
  const controls = createVisualControls(socket, "room", next => { state = next; });
  t.after(() => controls.dispose());
  const reply = event => {
    const last = socket.emitted.at(-1);
    assert.equal(last.event, event);
    return last.args.at(-1);
  };
  const sync = (id, status = "pending", patch = {}) => reply("visual:state:get")({
    ok: true, sessionId: "room", mode: "controlled",
    status: id ? status : "idle", candidate: id ? visualPayload("room", id) : null,
    canApprove: Boolean(id) && status === "pending", ...patch
  });
  const propose = id => {
    socket.dispatch("visual:proposal", visualPayload("room", id));
    sync(id);
  };
  const count = event => socket.emitted.filter(e => e.event === event).length;
  propose("a");
  return { socket, controls, reply, sync, propose, count, view: () => state };
}

test("lost approval ack reconciles a displayed visual without replay or late rollback", t => {
  const { controls, reply, sync, view, count } = dispatcher(t);
  controls.approve("a");
  controls.approve("a");
  const late = reply("visual:approve");
  t.mock.timers.tick(4000);
  assert.match(view().error, /confirmation/i);
  sync("a", "displayed");
  assert.equal(view().displayedContent.instructionId, "a");
  assert.equal(view().pendingAction, "");
  late({ ok: false });
  controls.approve("a");
  assert.equal(count("visual:approve"), 1);
  assert.equal(count("visual:state:get"), 2);
});

test("lost ack and unavailable state release pending UI with safe manual recovery", t => {
  const { controls, reply, sync, view, count } = dispatcher(t);
  controls.approve("a");
  t.mock.timers.tick(4000);
  t.mock.timers.tick(4000);
  assert.equal(view().pendingAction, "");
  assert.ok(view().needsRefresh);
  controls.approve("a");
  assert.equal(count("visual:approve"), 1);
  controls.refresh();
  sync("a");
  controls.approve("a");
  reply("visual:approve")({ ok: true, sessionId: "room", instructionId: "a" });
  sync("a", "displayed");
  assert.equal(view().displayedContent.instructionId, "a");
  assert.equal(view().error, "");
});

test("replacement supersedes delayed approvals and cancellation clears only its own target", t => {
  const { socket, controls, reply, propose, view, count } = dispatcher(t);
  controls.approve("a");
  const late = reply("visual:approve");
  propose("b");
  controls.approve("a");
  assert.equal(count("visual:approve"), 1);
  controls.cancel("b");
  late({ ok: true, sessionId: "room", instructionId: "a" });
  assert.equal(view().pendingAction, "cancel");
  socket.dispatch("visual:cancelled", { sessionId: "room", instructionId: "b" });
  t.mock.timers.tick(5000);
  assert.equal(view().content, null);
  assert.equal(view().pendingAction, "");
  controls.approve("b");
  assert.equal(count("visual:approve"), 1);
});

test("lost cancel ack reconciles idle and reconnect ignores stale snapshots", t => {
  const { socket, controls, reply, sync, view, count } = dispatcher(t);
  controls.cancel("a");
  t.mock.timers.tick(4000);
  sync(null);
  assert.equal(view().content, null);
  assert.equal(count("visual:cancel"), 1);
  controls.refresh();
  const stale = reply("visual:state:get");
  socket.connected = false;
  socket.dispatch("disconnect");
  socket.connected = true;
  socket.dispatch("room:updated", { sessionId: "room", status: "active" });
  sync("b", "displayed");
  stale({ ok: false });
  assert.equal(view().displayedContent.instructionId, "b");
  socket.dispatch("visual:clear", { sessionId: "room", instructionId: "b" });
  assert.equal(view().content, null);
});

test("missing mode ack uses server mode and never infers a display from automatic mode", t => {
  const { controls, sync, view, count } = dispatcher(t);
  controls.setVisualMode("automatic");
  assert.equal(view().mode, "controlled");
  t.mock.timers.tick(4000);
  sync("a", "pending", { mode: "automatic", canApprove: false });
  assert.equal(view().mode, "automatic");
  assert.equal(view().displayedContent, null);
  assert.equal(count("visual:mode:set"), 1);
  controls.approve("a");
  assert.equal(count("visual:approve"), 0);
});

test("held, foreign and in-flight snapshots cannot authorize an approval", t => {
  const { socket, controls, sync, view, count } = dispatcher(t);
  socket.dispatch("instruction:held", { sessionId: "room", reason: "NEGATED_SOURCE" });
  sync("a", "pending", { canApprove: false });
  controls.approve("a");
  controls.refresh();
  sync("a", "pending", { sessionId: "other" });
  controls.approve("a");
  assert.equal(view().needsRefresh, true);
  controls.refresh();
  sync("a", "displaying");
  t.mock.timers.tick(500);
  sync("a", "displaying");
  assert.equal(view().pendingAction, "");
  assert.equal(view().needsRefresh, true);
  controls.approve("a");
  assert.equal(count("visual:approve"), 0);
});

test("a late read after disposal cannot affect a new dispatcher or issue a retry", t => {
  const { controls, sync, count } = dispatcher(t);
  controls.refresh();
  sync("a", "displaying");
  controls.dispose();
  t.mock.timers.tick(5000);
  controls.approve("a");
  assert.equal(count("visual:state:get"), 2);
  assert.equal(count("visual:approve"), 0);
});

test("a dropped mode acknowledgement after a clear still reconciles controlled mode", t => {
  const { socket, controls, sync, view } = dispatcher(t);
  controls.refresh();
  sync("a", "displayed", { mode: "automatic" });
  controls.setVisualMode("controlled");
  socket.dispatch("visual:clear", {
    sessionId: "room", instructionId: "a", reason: "approval-required"
  });
  sync("a");
  t.mock.timers.tick(5000);
  assert.equal(view().mode, "controlled");
  assert.equal(view().canApprove, true);
  assert.equal(view().displayedContent, null);
});

test("lost approval and status allow only a scoped stop, without optimistic success", t => {
  const { controls, view, count, sync } = dispatcher(t);
  controls.approve("a");
  t.mock.timers.tick(4000);
  t.mock.timers.tick(4000);
  controls.approve("a");
  controls.setVisualMode("automatic");
  controls.cancel("old");
  assert.equal(count("visual:approve"), 1);
  assert.equal(count("visual:mode:set"), 0);
  assert.equal(count("visual:cancel"), 0);
  controls.cancel("a");
  controls.cancel("a");
  assert.equal(count("visual:cancel"), 1);
  t.mock.timers.tick(4000);
  t.mock.timers.tick(4000);
  assert.equal(view().content.instructionId, "a");
  assert.equal(view().needsRefresh, true);
  assert.equal(view().canApprove, false);
  assert.match(view().error, /unconfirmed/);
  controls.cancel("a");
  assert.equal(count("visual:cancel"), 2);
  t.mock.timers.tick(4000);
  sync(null);
  assert.equal(view().content, null);
});

test("stop supersedes an in-flight read and cannot clear a replacement", t => {
  const { controls, view, reply, sync, count, propose, socket } = dispatcher(t);
  controls.refresh();
  sync("a", "displayed");
  controls.refresh();
  const lateRead = reply("visual:state:get");
  controls.cancel("a");
  const lateStop = reply("visual:cancel");
  lateRead({ ok: false });
  assert.equal(view().pendingAction, "cancel");
  propose("b");
  lateStop({ ok: true, sessionId: "room", instructionId: "a" });
  socket.dispatch("visual:cancelled", { sessionId: "room", instructionId: "a" });
  controls.cancel("a");
  assert.equal(count("visual:cancel"), 1);
  assert.equal(view().content.instructionId, "b");
  assert.equal(view().canApprove, true);
});

test("a validated displaying snapshot replaces the stop target without enabling approval", t => {
  const { controls, view, sync, count, socket } = dispatcher(t);
  controls.refresh();
  sync("b", "displaying");
  controls.cancel("a");
  controls.approve("b");
  assert.equal(count("visual:cancel"), 0);
  assert.equal(count("visual:approve"), 0);
  controls.cancel("b");
  assert.deepEqual(socket.emitted.at(-1).args[0], { instructionId: "b" });
  t.mock.timers.tick(500);
  assert.equal(view().pendingAction, "cancel");
  assert.equal(count("visual:state:get"), 2);
});
