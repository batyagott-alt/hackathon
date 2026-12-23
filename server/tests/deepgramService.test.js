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

test("idle keepalive is text, transient close preserves pending audio, intentional close stops timers", (t) => {
  t.mock.timers.enable({ apis: ["Date", "setInterval"] });
  const key = process.env.DEEPGRAM_API_KEY;
  process.env.DEEPGRAM_API_KEY = "test-only-mock-key";
  t.after(() => {
    if (key === undefined) delete process.env.DEEPGRAM_API_KEY;
    else process.env.DEEPGRAM_API_KEY = key;
  });
  const first = deepgramService.createTranscriptionConnection("idle", "citizen", {});
  first.emit("open");
  t.mock.timers.tick(3000);
  assert.deepEqual(first.sentMessages, [{ data: '{"type":"KeepAlive"}', options: { binary: false } }]);
  const pcm = Buffer.from([1, 2]);
  first.readyState = MockWebSocket.CLOSING;
  deepgramService.sendAudioChunk("idle", "citizen", pcm);
  first.emit("close", 1011, Buffer.from("NET-0001"));
  const second = sockets.at(-1);
  assert.notEqual(second, first);
  second.emit("open");
  assert.deepEqual(second.sentMessages.map(m => m.data), [pcm]);
  t.mock.timers.tick(2000);
  deepgramService.sendAudioChunk("idle", "citizen", pcm);
  t.mock.timers.tick(1000);
  assert.equal(second.sentMessages.length, 2);
  closeMockConnection("idle", "citizen", second);
  t.mock.timers.tick(6000);
  assert.equal(second.sentMessages.length, 3);
  assert.equal(sockets.at(-1), second);
});

test("connection resets preserve queued PCM and stop after three retries", (t) => {
  const oldKey = process.env.DEEPGRAM_API_KEY;
  process.env.DEEPGRAM_API_KEY = "test-only-mock-key";
  t.after(() => {
    if (oldKey === undefined) delete process.env.DEEPGRAM_API_KEY;
    else process.env.DEEPGRAM_API_KEY = oldKey;
  });
  const errors = [];
  const closed = [];
  const states = [];
  const first = deepgramService.createTranscriptionConnection("retry", "citizen", {
    onConnectionState: state => states.push(state),
    onTranscript() {},
    onError: error => errors.push(error),
    onClose: details => closed.push(details)
  });
  first.readyState = MockWebSocket.CONNECTING;
  const pcm = Buffer.from([1, 2]);
  deepgramService.sendAudioChunk("retry", "citizen", pcm);
  function reset(socket) {
    socket.emit("error", Object.assign(new Error("reset"), { code: "ECONNRESET" }));
    socket.terminate();
  }
  reset(first);
  const second = sockets.at(-1);
  second.emit("open");
  assert.deepEqual(second.sentMessages.map(message => message.data), [pcm]);
  reset(second);
  reset(sockets.at(-1));
  assert.equal(errors.length, 0);
  assert.equal(closed.length, 0);
  assert.deepEqual(states.map(s => s.attempt || s.state), [1, "connected", 2, 3]);
  reset(sockets.at(-1));
  assert.equal(errors.length, 1);
  assert.equal(closed.length, 1);
});

test("endpointing defaults to 10, accepts millisecond overrides and rejects invalid input", t => {
  const saved = { ...process.env };
  t.after(() => {
    for (const key of ["DEEPGRAM_API_KEY", "DEEPGRAM_ENDPOINTING_MS"]) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });
  process.env.DEEPGRAM_API_KEY = "mock";
  delete process.env.DEEPGRAM_ENDPOINTING_MS;
  const open = () => deepgramService.createTranscriptionConnection("timing", "dispatcher", {});
  for (const value of [undefined, "150", "300"]) {
    if (value) process.env.DEEPGRAM_ENDPOINTING_MS = value;
    const socket = open();
    const query = new URL(socket.url).searchParams;
    assert.equal(query.get("endpointing"), value || "10");
    assert.equal(query.get("interim_results"), "true");
    closeMockConnection("timing", "dispatcher", socket);
  }
  for (const value of ["", "-1", "0", "1.5", "10ms", "9007199254740992"]) {
    process.env.DEEPGRAM_ENDPOINTING_MS = value;
    assert.throws(open, /DEEPGRAM_ENDPOINTING_MS/);
  }
});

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
    assert.deepEqual(Object.fromEntries(new URL(defaultDispatcherSocket.url).searchParams), {
      model: "nova-3",
      language: "multi",
      encoding: "linear16",
      sample_rate: "16000",
      channels: "1",
      interim_results: "true",
      smart_format: "true",
      endpointing: "10"
    });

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

test("fixed language is retained when Deepgram omits language metadata", () => {
  const oldKey = process.env.DEEPGRAM_API_KEY;
  const oldLanguage = process.env.DEEPGRAM_TRANSCRIPTION_LANGUAGE;
  process.env.DEEPGRAM_API_KEY = "test-only-mock-key";
  process.env.DEEPGRAM_TRANSCRIPTION_LANGUAGE = "he";
  try {
    const results = [];
    const socket = deepgramService.createTranscriptionConnection(
      "fixed-language", "dispatcher",
      { onTranscript: (result) => results.push(result) }
    );
    assert.equal(new URL(socket.url).searchParams.get("language"), "he");
    assert.equal(new URL(socket.url).searchParams.get("interim_results"), "true");
    socket.emit("message", Buffer.from(JSON.stringify({
      type: "Results", is_final: false, speech_final: false,
      channel: { alternatives: [{ transcript: "של", words: [] }] }
    })));
    assert.equal(results[0].isFinal, false);
    assert.equal(results[0].text, "של");
    socket.emit("message", Buffer.from(JSON.stringify({
      type: "Results", is_final: true, speech_final: true,
      channel: { alternatives: [{ transcript: "שלום", words: [] }] }
    })));
    assert.equal(results[0].language, "he");
    assert.equal(results[1].isFinal, true);
    assert.equal(results[1].language, "he");
    closeMockConnection("fixed-language", "dispatcher", socket);
  } finally {
    if (oldKey === undefined) delete process.env.DEEPGRAM_API_KEY;
    else process.env.DEEPGRAM_API_KEY = oldKey;
    if (oldLanguage === undefined) delete process.env.DEEPGRAM_TRANSCRIPTION_LANGUAGE;
    else process.env.DEEPGRAM_TRANSCRIPTION_LANGUAGE = oldLanguage;
  }
});
