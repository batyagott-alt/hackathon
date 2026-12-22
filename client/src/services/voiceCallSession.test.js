import assert from "node:assert/strict";
import test from "node:test";
import { VoiceCallSession } from "./voiceCallSession.js";

class FakePeerConnection {
  constructor() {
    this.signalingState = "stable";
    this.connectionState = "new";
    this.remoteDescription = null;
    this.localDescription = null;
    this.addedCandidates = [];
    this.closed = false;
    this.restartCalls = 0;
  }

  async setRemoteDescription(description) {
    this.remoteDescription = description;
    this.signalingState = description.type === "offer" ? "have-remote-offer" : "stable";
  }

  async setLocalDescription(description) {
    if (description?.type === "rollback") {
      this.localDescription = null;
      this.signalingState = "stable";
      return;
    }

    const type = description?.type ||
      (this.signalingState === "have-remote-offer" ? "answer" : "offer");
    this.localDescription = {
      type,
      sdp: `local-${type}`,
      toJSON() {
        return { type: this.type, sdp: this.sdp };
      }
    };
    this.signalingState = type === "offer" ? "have-local-offer" : "stable";
  }

  async addIceCandidate(candidate) {
    this.addedCandidates.push(candidate);
  }

  addTrack() {}

  restartIce() {
    this.restartCalls += 1;
  }

  close() {
    this.closed = true;
    this.connectionState = "closed";
  }
}

class FakeSocket {
  constructor({ recoverResponse = { ok: true } } = {}) {
    this.listeners = new Map();
    this.sentSignals = [];
    this.connected = true;
    this.recoverResponse = recoverResponse;
  }

  on(event, handler) {
    this.listeners.set(event, handler);
  }

  off(event, handler) {
    if (this.listeners.get(event) === handler) {
      this.listeners.delete(event);
    }
  }

  emit(event, payload, acknowledge) {
    this.sentSignals.push({ event, payload });
    if (event === "audio:start") {
      const startCount = this.sentSignals.filter(
        (sent) => sent.event === "audio:start"
      ).length;
      acknowledge?.({ ok: true, streamId: `test-stream-${startCount}` });
    } else if (event === "audio:end") {
      acknowledge?.(this.recoverResponse);
    } else {
      acknowledge?.({ ok: true });
    }
  }
}

class FakeAudioNode {
  connect() {}

  disconnect() {}
}

class FakeAudioContext {
  constructor() {
    this.state = "suspended";
    this.destination = {};
    this.audioWorklet = { addModule: async () => {} };
  }

  async resume() {
    this.state = "running";
  }

  createMediaStreamSource() {
    return new FakeAudioNode();
  }

  createGain() {
    return Object.assign(new FakeAudioNode(), { gain: { value: 1 } });
  }

  async close() {
    this.state = "closed";
  }
}

class FakeAudioWorkletNode extends FakeAudioNode {
  constructor() {
    super();
    this.port = {
      onmessage: null,
      onmessageerror: null,
      postMessage() {},
      close() {}
    };
  }
}

function installWebRtcGlobals() {
  const previousPeerConnection = Object.getOwnPropertyDescriptor(globalThis, "RTCPeerConnection");
  const previousIceCandidate = Object.getOwnPropertyDescriptor(globalThis, "RTCIceCandidate");
  Object.defineProperty(globalThis, "RTCPeerConnection", {
    configurable: true,
    value: FakePeerConnection
  });
  Object.defineProperty(globalThis, "RTCIceCandidate", {
    configurable: true,
    value: class {
      constructor(candidate) {
        Object.assign(this, candidate);
      }
    }
  });

  return () => {
    if (previousPeerConnection) {
      Object.defineProperty(globalThis, "RTCPeerConnection", previousPeerConnection);
    } else {
      delete globalThis.RTCPeerConnection;
    }
    if (previousIceCandidate) {
      Object.defineProperty(globalThis, "RTCIceCandidate", previousIceCandidate);
    } else {
      delete globalThis.RTCIceCandidate;
    }
  };
}

function installAudioGlobals() {
  const previousAudioContext = Object.getOwnPropertyDescriptor(globalThis, "AudioContext");
  const previousAudioWorkletNode = Object.getOwnPropertyDescriptor(globalThis, "AudioWorkletNode");
  Object.defineProperty(globalThis, "AudioContext", {
    configurable: true,
    value: FakeAudioContext
  });
  Object.defineProperty(globalThis, "AudioWorkletNode", {
    configurable: true,
    value: FakeAudioWorkletNode
  });

  return () => {
    if (previousAudioContext) {
      Object.defineProperty(globalThis, "AudioContext", previousAudioContext);
    } else {
      delete globalThis.AudioContext;
    }
    if (previousAudioWorkletNode) {
      Object.defineProperty(globalThis, "AudioWorkletNode", previousAudioWorkletNode);
    } else {
      delete globalThis.AudioWorkletNode;
    }
  };
}

test("queues ICE candidates until the matching remote description is installed", async () => {
  const restore = installWebRtcGlobals();
  try {
    const socket = new FakeSocket();
    const session = new VoiceCallSession({
      socket,
      sessionId: "session-1",
      role: "dispatcher",
      roomStatus: "active",
      iceServers: [],
      onStatus() {},
      onAudioStatus() {},
      onError(message) {
        throw new Error(message);
      },
      onMicrophoneChange() {},
      onRemoteStream() {}
    });
    const candidate = {
      candidate: "candidate:1",
      sdpMid: "audio",
      sdpMLineIndex: 0,
      usernameFragment: "ufrag"
    };

    await session.processSignal({
      type: "ice-candidate",
      candidate,
      from: "citizen"
    });
    assert.equal(session.pendingCandidates.length, 1);
    assert.equal(session.peerConnection.addedCandidates.length, 0);

    await session.processSignal({
      type: "offer",
      description: { type: "offer", sdp: "remote-offer" },
      from: "citizen"
    });

    assert.equal(session.peerConnection.addedCandidates.length, 1);
    assert.equal(session.peerConnection.remoteDescription.type, "offer");
    assert.equal(socket.sentSignals[0].payload.type, "answer");
    session.close();
    assert.equal(session.peerConnection.closed, true);
    assert.equal(socket.listeners.size, 0);
  } finally {
    restore();
  }
});

test("the impolite peer ignores a colliding offer and its candidates", async () => {
  const restore = installWebRtcGlobals();
  try {
    const session = new VoiceCallSession({
      socket: new FakeSocket(),
      sessionId: "session-2",
      role: "dispatcher",
      roomStatus: "active",
      iceServers: [],
      onStatus() {},
      onAudioStatus() {},
      onError(message) {
        throw new Error(message);
      },
      onMicrophoneChange() {},
      onRemoteStream() {}
    });
    session.peerConnection.signalingState = "have-local-offer";
    session.makingOffer = true;

    await session.processSignal({
      type: "offer",
      description: { type: "offer", sdp: "colliding-offer" },
      from: "citizen"
    });
    await session.processSignal({
      type: "ice-candidate",
      candidate: { candidate: "candidate:collision" },
      from: "citizen"
    });

    assert.equal(session.ignoreOffer, true);
    assert.equal(session.peerConnection.remoteDescription, null);
    assert.equal(session.peerConnection.addedCandidates.length, 0);
    session.close();
  } finally {
    restore();
  }
});

test("holds negotiation until both room participants are connected", async () => {
  const restore = installWebRtcGlobals();
  try {
    const socket = new FakeSocket();
    const session = new VoiceCallSession({
      socket,
      sessionId: "session-3",
      role: "dispatcher",
      roomStatus: "waiting",
      iceServers: [],
      onStatus() {},
      onAudioStatus() {},
      onError(message) {
        throw new Error(message);
      },
      onMicrophoneChange() {},
      onRemoteStream() {}
    });

    session.peerConnection.onnegotiationneeded();
    await Promise.resolve();
    assert.equal(session.needsNegotiation, true);
    assert.equal(socket.sentSignals.length, 0);

    socket.listeners.get("room:updated")({
      sessionId: "session-3",
      status: "active",
      participants: {
        dispatcher: { status: "connected" },
        citizen: { status: "connected" }
      }
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(session.needsNegotiation, false);
    assert.equal(socket.sentSignals[0].payload.type, "offer");
    session.close();
  } finally {
    restore();
  }
});

test("requests microphone access only when enabled and stops tracks when closed", async () => {
  const restore = installWebRtcGlobals();
  const previousNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  let permissionRequests = 0;
  let trackStopped = false;
  const track = { enabled: true, stop() { trackStopped = true; } };
  const stream = {
    getAudioTracks() {
      return [track];
    },
    getTracks() {
      return [track];
    }
  };
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      mediaDevices: {
        async getUserMedia(constraints) {
          permissionRequests += 1;
          assert.deepEqual(constraints, { audio: true, video: false });
          return stream;
        }
      }
    }
  });

  try {
    const session = new VoiceCallSession({
      socket: new FakeSocket(),
      sessionId: "session-4",
      role: "dispatcher",
      roomStatus: "active",
      iceServers: [],
      onStatus() {},
      onAudioStatus() {},
      onError() {},
      onMicrophoneChange() {},
      onRemoteStream() {}
    });

    assert.equal(permissionRequests, 0);
    await session.enableMicrophone();
    assert.equal(permissionRequests, 1);
    assert.equal(track.enabled, true);

    session.toggleMute();
    assert.equal(track.enabled, false);
    session.toggleMute();
    assert.equal(track.enabled, true);
    session.close();
    assert.equal(trackStopped, true);
  } finally {
    restore();
    if (previousNavigator) {
      Object.defineProperty(globalThis, "navigator", previousNavigator);
    } else {
      delete globalThis.navigator;
    }
  }
});

test("stops the local audio stream before acknowledging a room end request", async () => {
  const restore = installWebRtcGlobals();
  try {
    const socket = new FakeSocket();
    const session = new VoiceCallSession({
      socket,
      sessionId: "session-ending",
      role: "dispatcher",
      roomStatus: "active",
      iceServers: [],
      onStatus() {},
      onAudioStatus() {},
      onError(message) {
        throw new Error(message);
      },
      onMicrophoneChange() {},
      onRemoteStream() {}
    });
    const events = [];
    session.audioStreamer = {
      async stop(sendEnd) {
        events.push({ event: "audio:end", sendEnd });
      }
    };

    socket.listeners.get("room:end:request")({ sessionId: "session-ending" });
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.deepEqual(events, [{ event: "audio:end", sendEnd: true }]);
    assert.deepEqual(socket.sentSignals[0], {
      event: "room:end:ready",
      payload: { sessionId: "session-ending" }
    });
    assert.equal(session.closed, true);
    assert.equal(session.peerConnection.closed, true);
  } finally {
    restore();
  }
});

test("restarts ICE once when the peer connection fails", () => {
  const restore = installWebRtcGlobals();
  try {
    const session = new VoiceCallSession({
      socket: new FakeSocket(),
      sessionId: "session-5",
      role: "dispatcher",
      roomStatus: "active",
      iceServers: [],
      onStatus() {},
      onAudioStatus() {},
      onError() {},
      onMicrophoneChange() {},
      onRemoteStream() {}
    });

    session.peerConnection.connectionState = "failed";
    session.peerConnection.onconnectionstatechange();
    session.peerConnection.onconnectionstatechange();
    assert.equal(session.peerConnection.restartCalls, 1);
    session.peerConnection.connectionState = "connected";
    session.peerConnection.onconnectionstatechange();
    assert.equal(session.iceRestartRequested, false);
    session.close();
  } finally {
    restore();
  }
});

test("reports a denied microphone permission without enabling audio", async () => {
  const restore = installWebRtcGlobals();
  const previousNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  let microphoneError = "";
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      mediaDevices: {
        async getUserMedia() {
          throw Object.assign(new Error("Permission denied"), {
            name: "NotAllowedError"
          });
        }
      }
    }
  });
  try {
    const session = new VoiceCallSession({
      socket: new FakeSocket(),
      sessionId: "session-6",
      role: "dispatcher",
      roomStatus: "active",
      iceServers: [],
      onStatus() {},
      onAudioStatus() {},
      onError(message) {
        microphoneError = message;
      },
      onMicrophoneChange() {},
      onRemoteStream() {}
    });

    await session.enableMicrophone();
    assert.match(microphoneError, /permission was denied/i);
    assert.equal(session.localStream, null);
    session.close();
  } finally {
    restore();
    if (previousNavigator) {
      Object.defineProperty(globalThis, "navigator", previousNavigator);
    } else {
      delete globalThis.navigator;
    }
  }
});

test("retries overflow with a fresh stream and ignores stale stream callbacks", async () => {
  const restoreWebRtc = installWebRtcGlobals();
  const restoreAudio = installAudioGlobals();
  try {
    const socket = new FakeSocket({
      recoverResponse: { ok: false, message: "Recovery was not confirmed." }
    });
    const audioStatuses = [];
    const errors = [];
    const session = new VoiceCallSession({
      socket,
      sessionId: "session-audio-retry",
      role: "dispatcher",
      roomStatus: "active",
      iceServers: [],
      audioWorkletUrl: "/worklets/pcm16k-processor.js",
      onStatus() {},
      onAudioStatus(status) {
        audioStatuses.push(status);
      },
      onError(error) {
        errors.push(error);
      },
      onMicrophoneChange() {},
      onRemoteStream() {}
    });
    session.localStream = { getTracks: () => [] };
    session.muted = true;

    await session.startAudioStreamer();
    const failedStreamer = session.audioStreamer;
    failedStreamer.endAckTimeoutMs = 5;
    failedStreamer.transportBusy = true;
    failedStreamer.fail(new Error("Audio transport queue is full."));
    await failedStreamer.stopPromise;

    assert.equal(audioStatuses.at(-1), "Audio processing unavailable");
    assert.ok(errors.includes("Audio transport queue is full."));
    assert.equal(failedStreamer.serverCleanupRequired, true);

    await session.retryAudioStreaming();
    assert.equal(audioStatuses.at(-1), "Audio processing unavailable");
    assert.equal(
      socket.sentSignals.filter(({ event }) => event === "audio:start").length,
      1
    );
    assert.equal(
      socket.sentSignals.filter(({ event }) => event === "audio:end").length,
      1
    );
    assert.ok(errors.includes("Recovery was not confirmed."));

    const originalEmit = socket.emit.bind(socket);
    let startCalls = 1;
    let retryStartAck;
    socket.recoverResponse = { ok: true };
    socket.emit = (event, payload, acknowledge) => {
      if (event === "audio:start" && ++startCalls === 2) {
        socket.sentSignals.push({ event, payload });
        retryStartAck = acknowledge;
        return;
      }
      originalEmit(event, payload, acknowledge);
    };

    const retryPromise = session.retryAudioStreaming();
    for (let attempt = 0; attempt < 10 && !retryStartAck; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    assert.equal(typeof retryStartAck, "function");
    assert.equal(audioStatuses.at(-1), "Audio processing unavailable");
    assert.notEqual(session.audioStreamer, failedStreamer);

    failedStreamer.onStatus("Sending audio to server");
    failedStreamer.onError("stale stream error");
    assert.equal(audioStatuses.at(-1), "Audio processing unavailable");
    assert.equal(errors.includes("stale stream error"), false);

    retryStartAck({ ok: true });
    await retryPromise;
    assert.equal(audioStatuses.at(-1), "Muted - sending silence");

    failedStreamer.onStatus("Audio processing unavailable");
    assert.equal(audioStatuses.at(-1), "Muted - sending silence");

    session.audioStreamer.workletNode.port.onmessage({
      data: { sequence: 0, audio: new ArrayBuffer(3200) }
    });
    const chunks = socket.sentSignals.filter(({ event }) => event === "audio:chunk");
    assert.deepEqual(chunks.map(({ payload }) => payload.sequence), [0]);
    assert.equal(
      socket.sentSignals.filter(({ event }) => event === "audio:start").length,
      2
    );
    assert.deepEqual(
      socket.sentSignals
        .filter(({ event }) => ["audio:start", "audio:end"].includes(event))
        .map(({ event }) => event),
      ["audio:start", "audio:end", "audio:end", "audio:start"]
    );

    await session.stopAudioStreamer(false);
    session.close();
  } finally {
    restoreAudio();
    restoreWebRtc();
  }
});
