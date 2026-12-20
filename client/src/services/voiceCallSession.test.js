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
  constructor() {
    this.listeners = new Map();
    this.sentSignals = [];
    this.connected = true;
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
    acknowledge?.({ ok: true });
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
