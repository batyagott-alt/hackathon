import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import {
  CPR_DEMO_BEAT_INTERVAL_MS,
  CPR_DEMO_VISUAL,
  formatCPRTime,
  getCPRElapsedMs,
  isCPRAnimation,
  startCPRDemoMetronome
} from "./cprMonitorState.js";

const require = createRequire(import.meta.url);
const { registerCprDemoSocket } = require("../../../server/tests/cprDemoSocket.js");

class FakeSocket {
  constructor(speaker) {
    this.data = { liveAidParticipant: { sessionId: "demo-session", speaker } };
    this.handlers = new Map();
    this.rooms = new Set();
    this.connected = true;
  }

  on(event, handler) {
    this.handlers.set(event, handler);
  }

  join(room) {
    this.rooms.add(room);
  }

  dispatch(event, ...args) {
    return this.handlers.get(event)?.(...args);
  }
}

class FakeAudioContext {
  state = "running";
  currentTime = 3;
  destination = {};
  beeps = 0;
  closeCount = 0;
  failBeep = false;

  createOscillator() {
    if (this.failBeep) throw new Error("Audio scheduling failed.");
    this.beeps += 1;
    return {
      frequency: { setValueAtTime() {} },
      connect() {},
      start() {},
      stop() {}
    };
  }

  createGain() {
    return {
      gain: {
        setValueAtTime() {},
        exponentialRampToValueAtTime() {}
      },
      connect() {}
    };
  }

  async close() {
    this.closeCount += 1;
    this.state = "closed";
  }
}

test("CPR demo synchronizes both views, preserves beats on reset, and cleans up on cancellation", async () => {
  let intervalCallback;
  let activeInterval = false;
  let now = 0;
  let schedulerError;
  const audioContext = new FakeAudioContext();
  const dispatcher = new FakeSocket("dispatcher");
  const citizen = new FakeSocket("citizen");
  const sockets = [dispatcher, citizen];
  const states = new Map();
  const dispatcherUpdates = [];
  const citizenUpdates = [];
  const room = "demo-visual:demo-session";
  const io = {
    to: (targetRoom) => ({
      emit: (event, payload) => {
        for (const socket of sockets) {
          if (targetRoom === room && socket.rooms.has(room)) {
            socket.dispatch(event, payload);
          }
        }
      }
    }),
    in: (targetRoom) => ({
      fetchSockets: async () => sockets.filter(
        (socket) => socket.rooms.has(targetRoom) && socket.connected
      )
    })
  };

  dispatcher.on("demo:cpr:state", (payload) => dispatcherUpdates.push(payload.state));
  citizen.on("demo:cpr:state", (payload) => citizenUpdates.push(payload.state));
  registerCprDemoSocket(io, dispatcher, states);
  registerCprDemoSocket(io, citizen, states);

  assert.equal(isCPRAnimation(CPR_DEMO_VISUAL), true);
  assert.equal(isCPRAnimation({
    mediaId: "aed-locator",
    mediaType: "link",
    mediaUrl: "https://defi.co.il/"
  }), false);
  assert.equal(isCPRAnimation({
    mediaId: "another-animation",
    mediaType: "animation",
    mediaUrl: "/media/animations/other.svg"
  }), false);

  let response;
  dispatcher.dispatch("demo:cpr:display", { sessionId: "demo-session" }, (ack) => {
    response = ack;
  });
  assert.equal(response.ok, true);
  const displayedState = dispatcherUpdates.at(-1);
  assert.ok(displayedState);
  assert.deepEqual(citizenUpdates.at(-1), displayedState);
  assert.equal(isCPRAnimation(displayedState.visual), true);
  now = displayedState.beatStartedAt;

  const cleanup = startCPRDemoMetronome({
    audioContext,
    beatStartedAt: displayedState.beatStartedAt,
    intervalMs: CPR_DEMO_BEAT_INTERVAL_MS,
    now: () => now,
    onError: (error) => { schedulerError = error; },
    setIntervalFn: (callback) => {
      intervalCallback = callback;
      activeInterval = true;
      return 1;
    },
    clearIntervalFn: () => { activeInterval = false; }
  });

  now = displayedState.beatStartedAt + CPR_DEMO_BEAT_INTERVAL_MS;
  intervalCallback();
  assert.equal(audioContext.beeps, 1);
  assert.equal(activeInterval, true);

  dispatcher.dispatch("demo:cpr:reset", { sessionId: "demo-session" }, (ack) => {
    response = ack;
  });
  assert.equal(response.ok, true);
  const resetState = dispatcherUpdates.at(-1);
  assert.deepEqual(citizenUpdates.at(-1), resetState);
  assert.ok(resetState.timerStartedAt >= displayedState.timerStartedAt);
  assert.equal(resetState.beatStartedAt, displayedState.beatStartedAt);
  assert.equal(resetState.instanceId, displayedState.instanceId);
  assert.equal(formatCPRTime(getCPRElapsedMs(resetState.timerStartedAt, resetState.timerStartedAt)), "00:00");
  assert.equal(formatCPRTime(getCPRElapsedMs(resetState.timerStartedAt, resetState.timerStartedAt + 60000)), "01:00");
  assert.equal(audioContext.state, "running");

  now = displayedState.beatStartedAt + CPR_DEMO_BEAT_INTERVAL_MS * 2;
  intervalCallback();
  assert.equal(audioContext.beeps, 2);

  audioContext.failBeep = true;
  now += CPR_DEMO_BEAT_INTERVAL_MS;
  intervalCallback();
  assert.equal(schedulerError?.message, "Audio scheduling failed.");
  assert.equal(activeInterval, false);

  dispatcher.dispatch("demo:cpr:cancel", { sessionId: "demo-session" }, (ack) => {
    response = ack;
  });
  assert.equal(response.ok, true);
  assert.equal(states.has("demo-session"), false);
  assert.equal(dispatcherUpdates.at(-1), null);
  assert.equal(citizenUpdates.at(-1), null);

  await cleanup();
  assert.equal(activeInterval, false);
  assert.equal(audioContext.closeCount, 1);
  assert.equal(audioContext.state, "closed");
});
