import assert from "node:assert/strict";
import test from "node:test";
import { subscribeToDispatcherLanguageProfile } from "./callLanguageProfile.js";

class FakeSocket {
  connected = false;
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

  dispatch(event) {
    for (const listener of this.listeners.get(event) || []) listener();
  }
}

test("dispatcher profile uses the existing socket and is reapplied after reconnect", () => {
  const socket = new FakeSocket();
  socket.connected = true;
  const profile = { primaryLanguage: "he", supportedLanguages: ["he", "en"] };
  const unsubscribe = subscribeToDispatcherLanguageProfile({
    socket,
    sessionId: "room-a",
    speaker: "dispatcher",
    profile
  });

  assert.equal(socket.emitted.length, 1);
  assert.equal(socket.emitted[0].event, "language:profile");
  assert.deepEqual(socket.emitted[0].args[0], { sessionId: "room-a", profile });

  socket.connected = false;
  socket.dispatch("connect");
  assert.equal(socket.emitted.length, 1);
  socket.connected = true;
  socket.dispatch("connect");
  assert.equal(socket.emitted.length, 2);

  unsubscribe();
  assert.equal(socket.listeners.size, 0);
});

test("citizen profile setup emits nothing and dispatcher errors are surfaced", () => {
  const citizenSocket = new FakeSocket();
  const citizenCleanup = subscribeToDispatcherLanguageProfile({
    socket: citizenSocket,
    sessionId: "room-a",
    speaker: "citizen",
    profile: { primaryLanguage: "en", supportedLanguages: ["en"] }
  });
  citizenSocket.connected = true;
  citizenSocket.dispatch("connect");
  assert.equal(citizenSocket.emitted.length, 0);
  citizenCleanup();

  const dispatcherSocket = new FakeSocket();
  const errors = [];
  const cleanup = subscribeToDispatcherLanguageProfile({
    socket: dispatcherSocket,
    sessionId: "room-a",
    speaker: "dispatcher",
    profile: { primaryLanguage: "en", supportedLanguages: ["en"] },
    onError: (message) => errors.push(message)
  });
  dispatcherSocket.connected = true;
  dispatcherSocket.dispatch("connect");
  dispatcherSocket.emitted[0].args[1]({ ok: false, message: "Profile rejected." });
  assert.deepEqual(errors, ["Profile rejected."]);
  cleanup();
});
