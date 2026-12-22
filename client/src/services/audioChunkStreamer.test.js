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
      messages: [],
      postMessage: (message) => this.port.messages.push(message),
      close: () => {
        this.port.closed = true;
      }
    };
    context.workletNode = this;
  }
}

class FakeSocket {
  constructor() {
    this.connected = true;
    this.events = [];
    this.volatile = {
      emit: (event, payload) => this.events.push({ event, payload })
    };
  }

  emit(event, payload, callback) {
    this.events.push({ event, payload });
    if (event === "audio:start") callback?.({ ok: true, streamId: "current" });
  }
}

test("only a matching server stop halts transmission without echoing audio:end", async () => {
  const { socket, streamer } = createStreamer();
  const listeners = new Map();
  socket.on = (name, fn) => listeners.set(name, fn);
  socket.off = (name) => listeners.delete(name);
  await streamer.start();
  listeners.get("audio:stopped")({ streamId: "previous" });
  assert.equal(streamer.stopped, false);
  listeners.get("audio:stopped")({ streamId: "current" });
  await streamer.stopPromise;
  assert.equal(streamer.stopped, true);
  assert.equal(listeners.has("audio:stopped"), false);
  assert.equal(socket.events.some(({ event }) => event === "audio:end"), false);
});

function createStreamer({ muted = false } = {}) {
  const socket = new FakeSocket();
  const contextOptions = [];
  const statuses = [];
  const errors = [];
  const stream = { id: "local-microphone-stream" };
  const streamer = new AudioChunkStreamer({
    stream,
    socket,
    sessionId: "session-audio",
    speaker: "dispatcher",
    muted,
    workletUrl: "/worklets/pcm16k-processor.js",
    onStatus: (status) => statuses.push(status),
    onError: (error) => errors.push(error),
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

test("sends raw binary PCM in speaker-scoped chunks and closes without sending stale chunks", async () => {
  const { streamer, socket, statuses, contextOptions, stream } = createStreamer();
  await streamer.start();

  assert.equal(contextOptions[0].latencyHint, "interactive");
  assert.equal(streamer.sourceNode.stream, stream);
  assert.deepEqual(socket.events[0], {
    event: "audio:start",
    payload: { sessionId: "session-audio", speaker: "dispatcher" }
  });

  const emitChunk = streamer.workletNode.port.onmessage;
  emitChunk({ data: { sequence: 0, audio: new ArrayBuffer(3200) } });
  emitChunk({ data: { sequence: 1, audio: new ArrayBuffer(3200) } });
  assert.equal(socket.events[1].event, "audio:chunk");
  assert.equal(socket.events[1].payload.sequence, 0);
  assert.equal(socket.events[1].payload.speaker, "dispatcher");
  assert.ok(socket.events[1].payload.audio instanceof ArrayBuffer);
  assert.equal(socket.events[1].payload.audio.byteLength, 3200);
  assert.equal(socket.events[2].event, "audio:chunk");
  assert.equal(socket.events[2].payload.sequence, 1);
  assert.equal(streamer.workletNode.port.messages.length, 0);

  await streamer.stop();
  const eventsAfterStop = socket.events.length;
  emitChunk({ data: { sequence: 2, audio: new ArrayBuffer(3200) } });

  assert.equal(socket.events.length, eventsAfterStop);
  assert.equal(socket.events.at(-1).event, "audio:end");
  assert.equal(streamer.context.closed, true);
  assert.equal(streamer.sourceNode.disconnected, true);
  assert.equal(streamer.workletNode.disconnected, true);
  assert.equal(streamer.workletNode.port.closed, true);
  assert.ok(statuses.includes("Sending audio to server"));
});

test("sends all-zero PCM while muted and does not queue chunks when disconnected", async () => {
  const { streamer, socket } = createStreamer();
  await streamer.start();
  streamer.setMuted(true);

  const audio = new ArrayBuffer(3200);
  new DataView(audio).setInt16(0, 12345, true);
  streamer.workletNode.port.onmessage({ data: { sequence: 0, audio } });
  const packet = socket.events.at(-1).payload;
  assert.equal(packet.sequence, 0);
  assert.equal(packet.audio.byteLength, 3200);
  assert.ok(Array.from(new Uint8Array(packet.audio)).every((byte) => byte === 0));

  socket.connected = false;
  streamer.workletNode.port.onmessage({
    data: { sequence: 1, audio: new ArrayBuffer(3200) }
  });
  assert.equal(socket.events.filter((event) => event.event === "audio:chunk").length, 1);
  await streamer.stop(false);
  assert.equal(socket.events.at(-1).event, "audio:chunk");
});

test("waits for server acknowledgement before connecting the microphone graph", async () => {
  const { streamer, socket } = createStreamer();
  let acknowledge;
  socket.emit = (event, payload, callback) => {
    socket.events.push({ event, payload });
    if (event === "audio:start") acknowledge = callback;
  };
  const starting = streamer.start();
  while (!acknowledge) await new Promise((resolve) => setTimeout(resolve, 1));
  assert.equal(socket.events[0].event, "audio:start");
  assert.equal(streamer.active, false);
  assert.equal(streamer.sourceNode.connectedTo, undefined);
  acknowledge({ ok: true });
  assert.equal(await starting, true);
  assert.equal(streamer.active, true);
  await streamer.stop();
});

test("a rejected audio start closes the graph and reports the server error", async () => {
  const { streamer, socket } = createStreamer();
  socket.emit = (event, payload, callback) => {
    socket.events.push({ event, payload });
    if (event === "audio:start") callback({ ok: false, message: "Not authorized" });
  };
  await assert.rejects(streamer.start(), /Not authorized/);
  assert.equal(streamer.active, false);
  assert.equal(streamer.context.closed, true);
  assert.equal(socket.events.some(({ event }) => event === "audio:end"), false);
});
