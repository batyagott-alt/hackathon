import assert from "node:assert/strict";
import test from "node:test";
import { AudioChunkStreamer } from "./audioChunkStreamer.js";

class FakeNode {
  connect(node) {
    this.connectedTo = node;
  }

  disconnect() {
    this.disconnected = true;
  }
}

class FakeAudioContext {
  constructor(options) {
    this.options = options;
    this.state = "suspended";
    this.destination = {};
    this.audioWorklet = {
      addModule: async (url) => {
        this.moduleUrl = url;
      }
    };
  }

  async resume() {
    this.state = "running";
  }

  createMediaStreamSource(stream) {
    const source = new FakeNode();
    source.stream = stream;
    this.source = source;
    return source;
  }

  createGain() {
    const gain = new FakeNode();
    gain.gain = { value: 1 };
    this.gain = gain;
    return gain;
  }

  async close() {
    this.state = "closed";
    this.closed = true;
  }
}

class FakeAudioWorkletNode extends FakeNode {
  constructor(context, name, options) {
    super();
    this.context = context;
    this.name = name;
    this.options = options;
    this.port = {
      onmessage: null,
      onmessageerror: null,
      messages: [],
      postMessage: (message) => {
        this.port.messages.push(message);
        if (message.type === "flush") {
          queueMicrotask(() => this.port.onmessage?.({
            data: {
              sequence: context.nextSequence++,
              audio: new ArrayBuffer(3200)
            }
          }));
          queueMicrotask(() => queueMicrotask(() => this.port.onmessage?.({
            data: { type: "flushed" }
          })));
        }
      },
      close: () => {
        this.port.closed = true;
      }
    };
    context.nextSequence = 0;
    context.workletNode = this;
  }
}

class FakeEngine {
  constructor() {
    this.transport = { writable: true };
    this.listeners = new Map();
  }

  on(event, listener) {
    const listeners = this.listeners.get(event) || new Set();
    listeners.add(listener);
    this.listeners.set(event, listeners);
  }

  off(event, listener) {
    this.listeners.get(event)?.delete(listener);
  }

  drain() {
    this.transport.writable = true;
    for (const listener of this.listeners.get("drain") || []) listener();
  }
}

class FakeSocket {
  constructor({
    startResponse = { ok: true, streamId: "test-stream" },
    recoverResponse = { ok: true },
    autoBlockOnChunk = false
  } = {}) {
    this.connected = true;
    this.events = [];
    this.listeners = new Map();
    this.io = { engine: new FakeEngine() };
    this.startResponse = startResponse;
    this.recoverResponse = recoverResponse;
    this.autoBlockOnChunk = autoBlockOnChunk;
    this.startCallback = null;
  }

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

  emit(event, payload, callback) {
    this.events.push({ event, payload });
    if (event === "audio:start") {
      if (this.startResponse === "deferred") {
        this.startCallback = callback;
      } else {
        callback?.(this.startResponse);
      }
    } else if (event === "audio:end") {
      callback?.(this.recoverResponse);
    } else if (event === "audio:chunk" && this.autoBlockOnChunk) {
      this.io.engine.transport.writable = false;
    }
  }

  disconnect() {
    this.connected = false;
    for (const listener of this.listeners.get("disconnect") || []) listener();
  }

  reconnect() {
    this.connected = true;
    this.io.engine.drain();
  }
}

function createStreamer({
  onTransportNotice,
  socket = new FakeSocket(),
  sessionId = "session-audio",
  speaker = "dispatcher",
  muted = false,
  maxQueuedChunks = 8,
  startAckTimeoutMs = 10000,
  endAckTimeoutMs = 8000
} = {}) {
  const contextOptions = [];
  const statuses = [];
  const errors = [];
  const stream = { id: `local-microphone-${sessionId}-${speaker}` };
  const streamer = new AudioChunkStreamer({
    onTransportNotice,
    stream,
    socket,
    sessionId,
    speaker,
    muted,
    workletUrl: "/worklets/pcm16k-processor.js",
    onStatus: (status) => statuses.push(status),
    onError: (error) => errors.push(error),
    maxQueuedChunks,
    startAckTimeoutMs,
    endAckTimeoutMs,
    AudioContextClass: class extends FakeAudioContext {
      constructor(options) {
        super(options);
        contextOptions.push(options);
      }
    },
    AudioWorkletNodeClass: FakeAudioWorkletNode
  });

  return { streamer, socket, contextOptions, statuses, errors, stream };
}

function emitPcm(streamer, sequence, audio = new ArrayBuffer(3200)) {
  if (streamer.context) streamer.context.nextSequence = sequence + 1;
  streamer.workletNode.port.onmessage?.({
    data: { sequence, audio }
  });
}

test("delay and retry notices clear independently without losing queued PCM", async () => {
  const notices = [];
  const { streamer, socket } = createStreamer({ onTransportNotice: value => notices.push(value) });
  await streamer.start();
  const update = (state, streamId = "test-stream") => {
    for (const listener of socket.listeners.get("transcription:connection")) {
      listener({ state, streamId, attempt: 1, limit: 3 });
    }
  };
  update("reconnecting", "old");
  assert.deepEqual(notices, []);
  socket.io.engine.transport.writable = false;
  for (let n = 0; n < 3; n++) emitPcm(streamer, n);
  assert.match(notices.at(-1), /Slow connection/);
  update("reconnecting");
  socket.io.engine.drain();
  assert.match(notices.at(-1), /1\/3/);
  update("connected");
  assert.equal(notices.at(-1), "");
  assert.equal(socket.events.filter(e => e.event === "audio:chunk").length, 3);
  await streamer.stop(false);
  assert.equal(socket.listeners.get("transcription:connection")?.size ?? 0, 0);
});

test("only a matching server stop enables recovery and discards queued PCM without audio:end", async () => {
  const { streamer, socket, statuses } = createStreamer();
  await streamer.start();
  const listeners = socket.listeners.get("audio:stopped");
  for (const listener of listeners) listener({ streamId: "previous" });
  assert.equal(streamer.active, true);
  socket.io.engine.transport.writable = false;
  emitPcm(streamer, 0);
  for (const listener of listeners) listener({ streamId: "test-stream" });
  await streamer.stopPromise;
  socket.io.engine.drain();
  assert.ok(statuses.includes("Audio processing unavailable"));
  assert.equal(streamer.stopped, true);
  assert.equal(listeners.size, 0);
  assert.deepEqual(socket.events.map(({ event }) => event), ["audio:start"]);
});

test("a server close during local drain cancels the pending audio:end", async () => {
  const { streamer, socket } = createStreamer();
  await streamer.start();
  socket.io.engine.transport.writable = false;
  const ending = streamer.endServerStream();
  for (const listener of socket.listeners.get("audio:stopped")) listener({ streamId: "test-stream" });
  await ending;
  await streamer.stopPromise;
  assert.equal(streamer.serverCleanupRequired, false);
  assert.deepEqual(socket.events.map(({ event }) => event), ["audio:start"]);
});

test("waits for successful audio:start acknowledgement before sending PCM", async () => {
  const socket = new FakeSocket({ startResponse: "deferred" });
  const { streamer, statuses } = createStreamer({ socket });
  const startPromise = streamer.start();

  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.ok(statuses.includes("Starting transcription stream..."));
  assert.ok(!statuses.includes("Sending audio to server"));
  assert.equal(streamer.sourceNode.connectedTo, undefined);

  socket.startCallback({ ok: true, streamId: "test-stream" });
  await startPromise;
  assert.ok(statuses.includes("Sending audio to server"));
  assert.equal(streamer.sourceNode.connectedTo, streamer.workletNode);
  await streamer.stop(false);
});

test("surfaces audio:start rejection and timeout without reporting successful sending", async () => {
  const rejected = createStreamer({
    socket: new FakeSocket({
      startResponse: { ok: false, message: "Mock transcription unavailable." }
    })
  });
  await assert.rejects(rejected.streamer.start(), /Mock transcription unavailable/);
  assert.ok(!rejected.statuses.includes("Sending audio to server"));
  assert.ok(rejected.statuses.includes("Audio processing unavailable"));

  const timedOut = createStreamer({
    socket: new FakeSocket({ startResponse: "deferred" }),
    startAckTimeoutMs: 10
  });
  await assert.rejects(timedOut.streamer.start(), /audio:start acknowledgement timed out/);
  assert.ok(!timedOut.statuses.includes("Sending audio to server"));
  assert.ok(timedOut.statuses.includes("Audio processing unavailable"));
});

test("queues chunks while transport is busy and sends the complete sequence reliably", async () => {
  const { streamer, socket } = createStreamer({
    socket: new FakeSocket({ autoBlockOnChunk: true })
  });
  await streamer.start();

  emitPcm(streamer, 0);
  emitPcm(streamer, 1);
  emitPcm(streamer, 2);
  assert.deepEqual(
    socket.events.filter(({ event }) => event === "audio:chunk")
      .map(({ payload }) => payload.sequence),
    [0]
  );
  assert.equal(streamer.chunkQueue.length, 2);

  socket.io.engine.drain();
  socket.io.engine.drain();
  socket.io.engine.drain();
  assert.deepEqual(
    socket.events.filter(({ event }) => event === "audio:chunk")
      .map(({ payload }) => payload.sequence),
    [0, 1, 2]
  );
  assert.ok(socket.events.every(({ event }) => event !== "volatile:audio:chunk"));
  await streamer.stop(false);
});

test("stops a stream on a missing worklet sequence instead of sending a gap", async () => {
  const { streamer, socket, errors } = createStreamer();
  await streamer.start();
  emitPcm(streamer, 0);
  emitPcm(streamer, 2);
  await streamer.stopPromise;

  assert.deepEqual(
    socket.events.filter(({ event }) => event === "audio:chunk")
      .map(({ payload }) => payload.sequence),
    [0]
  );
  assert.ok(errors.some((error) => /out-of-sequence/.test(error)));
  assert.equal(socket.events.at(-1).event, "audio:end");
});

test("bounds the queue and closes rather than silently dropping a chunk", async () => {
  const socket = new FakeSocket();
  const { streamer, errors } = createStreamer({
    socket,
    maxQueuedChunks: 2,
    endAckTimeoutMs: 20
  });
  await streamer.start();
  socket.io.engine.transport.writable = false;
  emitPcm(streamer, 0);
  emitPcm(streamer, 1);
  emitPcm(streamer, 2);
  assert.ok(streamer.chunkQueue.length <= 2);
  assert.ok(errors.some((error) => /queue is full/.test(error)));

  socket.disconnect();
  await streamer.stopPromise;
});

test("recovers a server stream after audio:end cannot drain under backpressure", async () => {
  const socket = new FakeSocket({ autoBlockOnChunk: true });
  const { streamer, errors } = createStreamer({
    socket,
    endAckTimeoutMs: 5
  });
  await streamer.start();
  emitPcm(streamer, 0);
  assert.equal(streamer.transportBusy, true);

  streamer.fail(new Error("The audio transport queue is full."));
  await streamer.stopPromise;

  assert.equal(streamer.serverCleanupRequired, true);
  assert.equal(streamer.streamId, "test-stream");
  assert.ok(errors.some((error) => /queue did not drain/.test(error)));
  await streamer.recoverServerStream();
  assert.equal(streamer.serverCleanupRequired, false);
  assert.deepEqual(
    socket.events.filter(({ event }) => event === "audio:end"),
    [{
      event: "audio:end",
      payload: {
        sessionId: "session-audio",
        speaker: "dispatcher",
        streamId: "test-stream"
      }
    }]
  );
  await streamer.stop(false);
});

test("keeps cleanup required when the server does not confirm stream recovery", async () => {
  const { streamer } = createStreamer({
    socket: new FakeSocket({
      recoverResponse: { ok: false, message: "Recovery was rejected." }
    })
  });
  streamer.streamId = "test-stream";
  streamer.serverCleanupRequired = true;

  await assert.rejects(streamer.recoverServerStream(), /Recovery was rejected/);
  assert.equal(streamer.serverCleanupRequired, true);
});

test("disconnection discards queued audio and a new stream starts again at sequence zero", async () => {
  const socket = new FakeSocket({ autoBlockOnChunk: true });
  const first = createStreamer({ socket, sessionId: "room-reconnect" });
  await first.streamer.start();
  emitPcm(first.streamer, 0);
  emitPcm(first.streamer, 1);
  assert.equal(first.streamer.chunkQueue.length, 1);

  socket.disconnect();
  await first.streamer.stopPromise;
  assert.equal(first.streamer.chunkQueue.length, 0);
  socket.reconnect();

  const second = createStreamer({ socket, sessionId: "room-reconnect" });
  await second.streamer.start();
  emitPcm(second.streamer, 0);
  const chunks = socket.events.filter(({ event }) => event === "audio:chunk");
  assert.deepEqual(chunks.map(({ payload }) => payload.sequence), [0, 0]);
  assert.ok(chunks.every(({ payload }) => payload.sessionId === "room-reconnect"));
  await second.streamer.stop(false);
});

test("flushes the final PCM chunk before audio:end acknowledgement", async () => {
  const { streamer, socket } = createStreamer();
  await streamer.start();
  emitPcm(streamer, 0);
  await streamer.stop(true);

  const events = socket.events.map(({ event }) => event);
  assert.deepEqual(events, ["audio:start", "audio:chunk", "audio:chunk", "audio:end"]);
  assert.deepEqual(streamer.workletNode.port.messages.at(-1), {
    type: "chunk-consumed",
    sequence: 1
  });
});

test("two simultaneous streams keep room, speaker, sequence, and audio isolated", async () => {
  const dispatcher = createStreamer({
    sessionId: "room-one",
    speaker: "dispatcher"
  });
  const citizen = createStreamer({
    sessionId: "room-two",
    speaker: "citizen"
  });
  await Promise.all([dispatcher.streamer.start(), citizen.streamer.start()]);
  emitPcm(dispatcher.streamer, 0);
  emitPcm(citizen.streamer, 0);

  assert.deepEqual(
    dispatcher.socket.events.filter(({ event }) => event === "audio:chunk")
      .map(({ payload }) => [payload.sessionId, payload.speaker, payload.sequence]),
    [["room-one", "dispatcher", 0]]
  );
  assert.deepEqual(
    citizen.socket.events.filter(({ event }) => event === "audio:chunk")
      .map(({ payload }) => [payload.sessionId, payload.speaker, payload.sequence]),
    [["room-two", "citizen", 0]]
  );
  await Promise.all([
    dispatcher.streamer.stop(false),
    citizen.streamer.stop(false)
  ]);
});

test("sends raw binary PCM and closes without sending stale chunks after stop", async () => {
  const { streamer, socket, statuses, contextOptions, stream } = createStreamer();
  await streamer.start();

  assert.equal(contextOptions[0].latencyHint, "interactive");
  assert.equal(streamer.sourceNode.stream, stream);
  assert.deepEqual(socket.events[0], {
    event: "audio:start",
    payload: { sessionId: "session-audio", speaker: "dispatcher" }
  });

  emitPcm(streamer, 0);
  emitPcm(streamer, 1);
  const chunks = socket.events.filter(({ event }) => event === "audio:chunk");
  assert.equal(chunks[0].payload.sequence, 0);
  assert.equal(chunks[0].payload.speaker, "dispatcher");
  assert.ok(chunks[0].payload.audio instanceof ArrayBuffer);
  assert.equal(chunks[0].payload.audio.byteLength, 3200);
  assert.deepEqual(streamer.workletNode.port.messages[0], {
    type: "chunk-consumed",
    sequence: 0
  });

  await streamer.stop(true);
  const eventsAfterStop = socket.events.length;
  emitPcm(streamer, 2);

  assert.equal(socket.events.length, eventsAfterStop);
  assert.equal(socket.events.at(-1).event, "audio:end");
  assert.equal(streamer.context.closed, true);
  assert.equal(streamer.sourceNode.disconnected, true);
  assert.equal(streamer.workletNode.disconnected, true);
  assert.equal(streamer.workletNode.port.closed, true);
  assert.ok(statuses.includes("Sending audio to server"));
});

test("sends silence while muted and does not queue chunks when disconnected", async () => {
  const { streamer, socket } = createStreamer();
  await streamer.start();
  streamer.setMuted(true);

  const audio = new ArrayBuffer(3200);
  new DataView(audio).setInt16(0, 12345, true);
  emitPcm(streamer, 0, audio);
  const packet = socket.events.filter(({ event }) => event === "audio:chunk").at(-1).payload;
  assert.equal(packet.sequence, 0);
  assert.equal(packet.audio.byteLength, 3200);
  assert.ok(Array.from(new Uint8Array(packet.audio)).every((byte) => byte === 0));

  socket.disconnect();
  emitPcm(streamer, 1);
  assert.equal(socket.events.filter(({ event }) => event === "audio:chunk").length, 1);
  await streamer.stopPromise;
});
