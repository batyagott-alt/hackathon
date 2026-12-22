"use strict";

const assert = require("node:assert/strict");
const http = require("node:http");
const test = require("node:test");
const { Server } = require("socket.io");
const { io: createClient } = require("../../client/node_modules/socket.io-client");
const { registerTranscriptSocket } = require("../socket/transcriptSocket");
const { transcriptionService } = require("../services/transcriptionService");

class NodeStub {
  connect() {}
  disconnect() {}
}

class ContextStub {
  constructor() {
    this.state = "running";
    this.destination = {};
    this.audioWorklet = { addModule: async () => {} };
  }
  async resume() {}
  async close() { this.state = "closed"; }
  createMediaStreamSource() { return new NodeStub(); }
  createGain() { return Object.assign(new NodeStub(), { gain: { value: 0 } }); }
}

class WorkletStub extends NodeStub {
  constructor() {
    super();
    this.port = {
      onmessage: null,
      close() {},
      postMessage(message) {
        if (message.type === "flush") {
          queueMicrotask(() => this.onmessage?.({ data: { type: "flushed" } }));
        }
      }
    };
  }
}

test("client opens the authenticated server stream before sending sequential PCM", async () => {
  const { AudioChunkStreamer } = await import("../../client/src/services/audioChunkStreamer.js");
  const original = {};
  const methods = ["subscribeTranscripts", "getTranscriptHistory", "startStream",
    "sendAudio", "endStream", "getSessionState", "cleanupSession"];
  for (const key of methods) original[key] = transcriptionService[key];
  const packets = [];
  let startCount = 0;
  let endCount = 0;
  let received;
  const receivedBoth = new Promise((resolve) => { received = resolve; });
  transcriptionService.subscribeTranscripts = () => () => {};
  transcriptionService.getTranscriptHistory = () => [];
  transcriptionService.getSessionState = () => ({});
  transcriptionService.startStream = async () => {
    startCount++;
    return { streamId: "test-stream" };
  };
  transcriptionService.sendAudio = (sessionId, speaker, audio) => {
    packets.push({ sessionId, speaker, audio });
    if (packets.length === 2) received();
  };
  transcriptionService.endStream = async () => { endCount++; return {}; };
  transcriptionService.cleanupSession = async () => [];
  const server = http.createServer();
  const io = new Server(server, { transports: ["websocket"] });
  let client;
  let streamer;
  let timer;
  try {
    io.on("connection", (socket) => {
      socket.data.liveAidParticipant = {
        participantId: "test-dispatcher", sessionId: "audio-transport-test", speaker: "dispatcher"
      };
      registerTranscriptSocket(io, socket);
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    client = createClient(`http://127.0.0.1:${server.address().port}`, {
      transports: ["websocket"], forceNew: true, reconnection: false
    });
    await new Promise((resolve, reject) => {
      client.once("connect", resolve);
      client.once("connect_error", reject);
    });
    const settings = await client.timeout(1500).emitWithAck("transcription:settings");
    assert.equal(settings.language, (process.env.DEEPGRAM_TRANSCRIPTION_LANGUAGE || "multi").trim());
    assert.equal(settings.hintsEnabled, settings.language === "multi" && process.env.DEEPGRAM_LANGUAGE_HINTS_ENABLED === "true");
    assert.ok(settings.codes.includes("he") && settings.codes.includes("en"));
    streamer = new AudioChunkStreamer({
      stream: {}, socket: client, sessionId: "audio-transport-test", speaker: "dispatcher",
      workletUrl: "/worklets/pcm16kProcessor.js", onStatus() {}, onError(error) {
        throw new Error(String(error));
      }, AudioContextClass: ContextStub, AudioWorkletNodeClass: WorkletStub
    });
    assert.equal(await streamer.start(), true);
    assert.equal(startCount, 1);
    for (let sequence = 0; sequence < 2; sequence++) {
      streamer.workletNode.port.onmessage({ data: { sequence, audio: new ArrayBuffer(3200) } });
    }
    await Promise.race([receivedBoth, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("Timed out waiting for PCM")), 2000);
    })]);
    assert.equal(packets.length, 2);
    assert.ok(packets.every((packet) => packet.audio.length === 3200));
    await streamer.stop();
    for (let n = 0; n < 100 && !endCount; n++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(endCount, 1);
  } finally {
    clearTimeout(timer);
    if (streamer) await streamer.stop(false);
    client?.disconnect();
    await new Promise((resolve) => io.close(resolve));
    Object.assign(transcriptionService, original);
  }
});

