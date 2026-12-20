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

test("language hints are opt-in and citizens remain in automatic detection mode", () => {
  const originalApiKey = process.env.DEEPGRAM_API_KEY;
  const originalHintsFlag = process.env.DEEPGRAM_LANGUAGE_HINTS_ENABLED;
  process.env.DEEPGRAM_API_KEY = "test-only-mock-key";
  delete process.env.DEEPGRAM_LANGUAGE_HINTS_ENABLED;
  try {
    const defaultDispatcherSocket = deepgramService.createTranscriptionConnection(
      "default-session",
      "dispatcher",
      {},
      { languageHints: ["en", "fr", "he"] }
    );
    assert.deepEqual(
      new URL(defaultDispatcherSocket.url).searchParams.getAll("language_hint"),
      []
    );

    process.env.DEEPGRAM_LANGUAGE_HINTS_ENABLED = "true";
    const hintedDispatcherSocket = deepgramService.createTranscriptionConnection(
      "opt-in-session",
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

    const dispatcherUrl = new URL(hintedDispatcherSocket.url);
    const citizenUrl = new URL(citizenSocket.url);
    assert.equal(dispatcherUrl.searchParams.get("model"), "nova-3");
    assert.equal(dispatcherUrl.searchParams.get("language"), "multi");
    assert.deepEqual(dispatcherUrl.searchParams.getAll("language_hint"), ["en", "fr", "he"]);
    assert.equal(citizenUrl.searchParams.get("language"), "multi");
    assert.deepEqual(citizenUrl.searchParams.getAll("language_hint"), []);

    closeMockConnection("default-session", "dispatcher", defaultDispatcherSocket);
    closeMockConnection("opt-in-session", "dispatcher", hintedDispatcherSocket);
    closeMockConnection("mock-session", "citizen", citizenSocket);
    assert.deepEqual(defaultDispatcherSocket.sentMessages, [{
      data: JSON.stringify({ type: "CloseStream" }),
      options: { binary: false }
    }]);
    assert.deepEqual(hintedDispatcherSocket.sentMessages, [{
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
    if (originalHintsFlag === undefined) {
      delete process.env.DEEPGRAM_LANGUAGE_HINTS_ENABLED;
    } else {
      process.env.DEEPGRAM_LANGUAGE_HINTS_ENABLED = originalHintsFlag;
    }
  }
});

test("connecting audio buffer holds three seconds and CloseStream follows the flush", () => {
  const originalApiKey = process.env.DEEPGRAM_API_KEY;
  process.env.DEEPGRAM_API_KEY = "test-only-mock-key";
  const received = [];
  const boundaries = [];
  const originalHintsFlag = process.env.DEEPGRAM_LANGUAGE_HINTS_ENABLED;
  delete process.env.DEEPGRAM_LANGUAGE_HINTS_ENABLED;
  try {
    const socket = deepgramService.createTranscriptionConnection(
      "buffered-close-session",
      "dispatcher",
      {
        onTranscript: (result) => received.push(result),
        onSpeechEnded: (result) => boundaries.push(result)
      }
    );
    socket.readyState = MockWebSocket.CONNECTING;
    for (let index = 0; index < 30; index += 1) {
      deepgramService.sendAudioChunk(
        "buffered-close-session",
        "dispatcher",
        Buffer.alloc(3200)
      );
    }
    assert.throws(
      () => deepgramService.sendAudioChunk(
        "buffered-close-session",
        "dispatcher",
        Buffer.alloc(1)
      ),
      /buffer is full/
    );

    assert.equal(
      deepgramService.closeTranscriptionConnection("buffered-close-session", "dispatcher"),
      true
    );
    assert.equal(
      deepgramService.closeTranscriptionConnection("buffered-close-session", "dispatcher"),
      false
    );
    socket.readyState = MockWebSocket.OPEN;
    socket.emit("open");

    assert.equal(socket.sentMessages.length, 31);
    assert.ok(socket.sentMessages.slice(0, 30).every((message) => message.options.binary));
    assert.deepEqual(socket.sentMessages[30], {
      data: JSON.stringify({ type: "CloseStream" }),
      options: { binary: false }
    });

    socket.emit("message", Buffer.from(JSON.stringify({
      type: "Results",
      is_final: true,
      speech_final: true,
      start: 0,
      duration: 1,
      channel: {
        alternatives: [{
          transcript: "Please help",
          confidence: 0.94,
          languages: ["en"]
        }]
      }
    })));
    assert.equal(received[0].text, "Please help");
    assert.equal(received[0].language, "en");
    assert.equal(received[0].speechFinal, true);
    assert.equal(boundaries.length, 1);
    socket.emit("close", 1000, Buffer.alloc(0));
    assert.equal(
      deepgramService.closeTranscriptionConnection("buffered-close-session", "dispatcher"),
      false
    );
  } finally {
    if (originalApiKey === undefined) {
      delete process.env.DEEPGRAM_API_KEY;
    } else {
      process.env.DEEPGRAM_API_KEY = originalApiKey;
    }
    if (originalHintsFlag === undefined) {
      delete process.env.DEEPGRAM_LANGUAGE_HINTS_ENABLED;
    } else {
      process.env.DEEPGRAM_LANGUAGE_HINTS_ENABLED = originalHintsFlag;
    }
  }
});
