"use strict";

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const Module = require("node:module");
const test = require("node:test");

const sockets = [];

class MockWebSocket extends EventEmitter {
  constructor(url, options) {
    super();
    this.url = url;
    this.options = options;
    this.readyState = MockWebSocket.OPEN;
    this.sentMessages = [];
    sockets.push(this);
  }

  send(data, options, callback) {
    this.sentMessages.push({ data, options });
    if (callback) {
      callback();
    }
  }

  terminate() {
    this.readyState = MockWebSocket.CLOSED;
    this.emit("close", 1006, Buffer.alloc(0));
  }
}

MockWebSocket.CONNECTING = 0;
MockWebSocket.OPEN = 1;
MockWebSocket.CLOSING = 2;
MockWebSocket.CLOSED = 3;

const originalLoad = Module._load;
Module._load = function loadWithMock(request, parent, isMain) {
  if (request === "ws") {
    return MockWebSocket;
  }
  return originalLoad.call(this, request, parent, isMain);
};

const deepgramService = require("../services/deepgramService");
Module._load = originalLoad;

function closeMockConnection(sessionId, speaker, socket) {
  assert.equal(deepgramService.closeTranscriptionConnection(sessionId, speaker), true);
  socket.emit("close", 1000, Buffer.alloc(0));
}

test("dispatcher language hints are repeated query parameters and citizen remains automatic", () => {
  const originalApiKey = process.env.DEEPGRAM_API_KEY;
  process.env.DEEPGRAM_API_KEY = "test-only-mock-key";
  try {
    const dispatcherSocket = deepgramService.createTranscriptionConnection(
      "mock-session",
      "dispatcher",
      {},
      { languageHints: ["en", "fr", "he"] }
    );
    const citizenSocket = deepgramService.createTranscriptionConnection(
      "mock-session",
      "citizen",
      {},
      { languageHints: ["he"] }
    );

    const dispatcherUrl = new URL(dispatcherSocket.url);
    const citizenUrl = new URL(citizenSocket.url);
    assert.equal(dispatcherUrl.searchParams.get("model"), "nova-3");
    assert.equal(dispatcherUrl.searchParams.get("language"), "multi");
    assert.deepEqual(dispatcherUrl.searchParams.getAll("language_hint"), ["en", "fr", "he"]);
    assert.equal(citizenUrl.searchParams.get("language"), "multi");
    assert.deepEqual(citizenUrl.searchParams.getAll("language_hint"), []);
    assert.notEqual(dispatcherSocket, citizenSocket);

    closeMockConnection("mock-session", "dispatcher", dispatcherSocket);
    closeMockConnection("mock-session", "citizen", citizenSocket);
    assert.deepEqual(dispatcherSocket.sentMessages, [{
      data: JSON.stringify({ type: "CloseStream" }),
      options: { binary: false }
    }]);
    assert.deepEqual(citizenSocket.sentMessages, [{
      data: JSON.stringify({ type: "CloseStream" }),
      options: { binary: false }
    }]);
  } finally {
    if (originalApiKey === undefined) {
      delete process.env.DEEPGRAM_API_KEY;
    } else {
      process.env.DEEPGRAM_API_KEY = originalApiKey;
    }
  }
});
