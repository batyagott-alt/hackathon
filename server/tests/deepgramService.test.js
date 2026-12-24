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

test("English transcription and 150 ms endpointing ignore legacy environment overrides", t => {
  const saved = { ...process.env };
  t.after(() => {
    for (const key of [
      "DEEPGRAM_API_KEY",
      "DEEPGRAM_TRANSCRIPTION_LANGUAGE",
      "DEEPGRAM_ENDPOINTING_MS",
      "DEEPGRAM_LANGUAGE_HINTS_ENABLED"
    ]) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });
  process.env.DEEPGRAM_API_KEY = "mock";
  process.env.DEEPGRAM_TRANSCRIPTION_LANGUAGE = "multi";
  process.env.DEEPGRAM_ENDPOINTING_MS = "10";
  process.env.DEEPGRAM_LANGUAGE_HINTS_ENABLED = "true";
  for (const speaker of ["dispatcher", "citizen"]) {
    const socket = deepgramService.createTranscriptionConnection(
      `timing-${speaker}`,
      speaker,
      {},
      { languageHints: ["en", "fr", "he"] }
    );
    const query = new URL(socket.url).searchParams;
    assert.equal(query.get("language"), "en");
    assert.equal(query.get("endpointing"), "150");
    assert.equal(query.get("interim_results"), "true");
    assert.deepEqual(query.getAll("language_hint"), []);
    closeMockConnection(`timing-${speaker}`, speaker, socket);
  }
});

test("English streams use Nova-3 with keyterms only for the dispatcher", () => {
  const originalApiKey = process.env.DEEPGRAM_API_KEY;
  process.env.DEEPGRAM_API_KEY = "test-only-mock-key";
  try {
    const dispatcherSocket = deepgramService.createTranscriptionConnection(
      "english-dispatcher",
      "dispatcher",
      {},
      { languageHints: ["en", "fr", "he"] }
    );
    const citizenSocket = deepgramService.createTranscriptionConnection(
      "english-citizen",
      "citizen",
      {},
      { languageHints: ["he"] }
    );
    const expected = {
      model: "nova-3",
      language: "en",
      encoding: "linear16",
      sample_rate: "16000",
      channels: "1",
      interim_results: "true",
      smart_format: "true",
      endpointing: "150"
    };
    const dispatcherQuery = new URL(dispatcherSocket.url).searchParams;
    assert.deepEqual(dispatcherQuery.getAll("keyterm"), ["CPR", "AED", "defibrillator", "chest compressions", "Trapezius"]);
    dispatcherQuery.delete("keyterm");
    assert.deepEqual(Object.fromEntries(dispatcherQuery), expected);
    assert.deepEqual(
      Object.fromEntries(new URL(citizenSocket.url).searchParams),
      expected
    );
    closeMockConnection("english-dispatcher", "dispatcher", dispatcherSocket);
    closeMockConnection("english-citizen", "citizen", citizenSocket);
  } finally {
    if (originalApiKey === undefined) {
      delete process.env.DEEPGRAM_API_KEY;
    } else {
      process.env.DEEPGRAM_API_KEY = originalApiKey;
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
      { code: "AUDIO_BUFFER_FULL", message: /buffer is full/ }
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

test("English is retained when Deepgram omits language metadata", () => {
  const oldKey = process.env.DEEPGRAM_API_KEY;
  const oldLanguage = process.env.DEEPGRAM_TRANSCRIPTION_LANGUAGE;
  process.env.DEEPGRAM_API_KEY = "test-only-mock-key";
  process.env.DEEPGRAM_TRANSCRIPTION_LANGUAGE = "multi";
  try {
    const results = [];
    const socket = deepgramService.createTranscriptionConnection(
      "fixed-language", "dispatcher",
      { onTranscript: (result) => results.push(result) }
    );
    assert.equal(new URL(socket.url).searchParams.get("language"), "en");
    assert.equal(new URL(socket.url).searchParams.get("interim_results"), "true");
    socket.emit("message", Buffer.from(JSON.stringify({
      type: "Results", is_final: false, speech_final: false,
      channel: { alternatives: [{ transcript: "open the door", words: [] }] }
    })));
    assert.equal(results[0].isFinal, false);
    assert.equal(results[0].text, "open the door");
    socket.emit("message", Buffer.from(JSON.stringify({
      type: "Results", is_final: true, speech_final: true,
      channel: { alternatives: [{ transcript: "open the door", words: [] }] }
    })));
    assert.equal(results[0].language, "en");
    assert.equal(results[1].isFinal, true);
    assert.equal(results[1].language, "en");
    closeMockConnection("fixed-language", "dispatcher", socket);
  } finally {
    if (oldKey === undefined) delete process.env.DEEPGRAM_API_KEY;
    else process.env.DEEPGRAM_API_KEY = oldKey;
    if (oldLanguage === undefined) delete process.env.DEEPGRAM_TRANSCRIPTION_LANGUAGE;
    else process.env.DEEPGRAM_TRANSCRIPTION_LANGUAGE = oldLanguage;
  }
});
