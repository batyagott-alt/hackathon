import { AudioChunkStreamer } from "./audioChunkStreamer.js";

const PEER_ROLE = {
  dispatcher: "citizen",
  citizen: "dispatcher"
};

function getMicrophoneError(error) {
  if (error?.name === "NotAllowedError" || error?.name === "PermissionDeniedError") {
    return "Microphone permission was denied. Allow microphone access and try again.";
  }
  if (error?.name === "NotFoundError" || error?.name === "DevicesNotFoundError") {
    return "No microphone was found. Connect a microphone and try again.";
  }
  if (error?.name === "NotReadableError" || error?.name === "TrackStartError") {
    return "The microphone is unavailable or already in use.";
  }
  return error?.message || "Could not access the microphone.";
}

export class VoiceCallSession {
  constructor({
    socket,
    sessionId,
    role,
    roomStatus,
    iceServers,
    audioWorkletUrl,
    onStatus,
    onAudioStatus,
    onTransportNotice = () => {},
    onError,
    onMicrophoneChange,
    onRemoteStream
  }) {
    this.socket = socket;
    this.sessionId = sessionId;
    this.role = role;
    this.peerRole = PEER_ROLE[role];
    this.polite = role === "citizen";
    this.onStatus = onStatus;
    this.onAudioStatus = onAudioStatus;
    this.onTransportNotice = onTransportNotice;
    this.onError = onError;
    this.onMicrophoneChange = onMicrophoneChange;
    this.onRemoteStream = onRemoteStream;
    this.peerConnection = new RTCPeerConnection({ iceServers });
    this.audioWorkletUrl = audioWorkletUrl;
    this.roomActive = roomStatus === "active";
    this.localStream = null;
    this.audioStreamer = null;
    this.audioStartPromise = null;
    this.audioRecoveryRequired = false;
    this.audioRecoveryStreamer = null;
    this.audioRetryPromise = null;
    this.microphonePromise = null;
    this.remoteStream = null;
    this.closed = false;
    this.ending = false;
    this.muted = false;
    this.makingOffer = false;
    this.needsNegotiation = false;
    this.negotiating = false;
    this.iceRestartRequested = false;
    this.ignoreOffer = false;
    this.isSettingRemoteAnswerPending = false;
    this.pendingCandidates = [];
    this.signalQueue = Promise.resolve();

    this.handleSignal = (signal) => {
      this.signalQueue = this.signalQueue
        .then(() => this.processSignal(signal))
        .catch((error) => this.reportError(error));
    };
    this.handleRoomUpdated = (room) => {
      if (room.sessionId !== this.sessionId) {
        return;
      }
      if (room.status === "ended") {
        this.stopAudioStreamer(false);
        this.setAudioStatus("Audio transmission ended");
        this.onStatus("Call ended");
        this.close();
        return;
      }

      this.roomActive = room.status === "active";
      if (!this.roomActive) {
        this.stopAudioStreamer(true);
        this.setAudioStatus(
          room.participants[this.peerRole]?.status === "disconnected"
            ? "Audio transmission paused - peer disconnected"
            : "Waiting for peer before sending audio"
        );
        const peerStatus = room.participants[this.peerRole]?.status;
        this.onStatus(peerStatus === "disconnected" ? "Peer disconnected" : "Waiting for peer");
      } else {
        if (this.localStream) {
          void this.startAudioStreamer();
        }
        if (this.needsNegotiation) {
          this.needsNegotiation = false;
          void this.negotiate();
        } else if (this.peerConnection.connectionState === "failed") {
          this.requestIceRestart();
        }
      }
    };
    this.handleEndRequest = (request) => {
      if (
        request?.sessionId !== this.sessionId ||
        this.closed ||
        this.ending
      ) {
        return;
      }

      this.ending = true;
      this.roomActive = false;
      void this.finishEndRequest();
    };
    this.handleSocketDisconnect = () => {
      this.stopAudioStreamer(false);
      this.setAudioStatus("Audio transmission paused - signaling disconnected");
      this.onStatus("Signaling disconnected");
    };

    this.peerConnection.onicecandidate = (event) => {
      if (event.candidate && !this.closed) {
        this.sendSignal({
          type: "ice-candidate",
          candidate: event.candidate.toJSON()
        });
      }
    };
    this.peerConnection.ontrack = (event) => {
      if (this.closed) {
        return;
      }
      if (event.streams && event.streams[0]) {
        this.remoteStream = event.streams[0];
      } else {
        this.remoteStream ||= new MediaStream();
        if (!this.remoteStream.getTracks().includes(event.track)) {
          this.remoteStream.addTrack(event.track);
        }
      }
      this.onRemoteStream(this.remoteStream);
    };
    this.peerConnection.onconnectionstatechange = () => {
      if (this.peerConnection.connectionState === "connected") {
        this.iceRestartRequested = false;
      }
      const statuses = {
        connected: "Voice connected",
        connecting: "Connecting voice...",
        disconnected: "Voice connection interrupted",
        failed: "Voice connection failed",
        closed: "Call ended"
      };
      this.onStatus(statuses[this.peerConnection.connectionState] || "Waiting for peer");
      if (this.peerConnection.connectionState === "failed") {
        this.requestIceRestart();
      }
    };
    this.peerConnection.onnegotiationneeded = () => {
      this.needsNegotiation = true;
      if (this.roomActive) {
        this.needsNegotiation = false;
        void this.negotiate();
      }
    };

    socket.on("webrtc:signal", this.handleSignal);
    socket.on("room:updated", this.handleRoomUpdated);
    socket.on("room:end:request", this.handleEndRequest);
    socket.on("disconnect", this.handleSocketDisconnect);
  }

  enableMicrophone() {
    if (this.closed || this.ending || this.localStream) {
      return Promise.resolve();
    }
    if (this.microphonePromise) {
      return this.microphonePromise;
    }

    if (
      typeof navigator === "undefined" ||
      !navigator.mediaDevices ||
      !navigator.mediaDevices.getUserMedia
    ) {
      this.onError("This browser does not support microphone access.");
      return Promise.resolve();
    }

    this.microphonePromise = this.requestMicrophone();
    return this.microphonePromise;
  }

  async requestMicrophone() {
    this.onError("");
    this.onStatus("Requesting microphone permission...");
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: true,
        video: false
      });

      if (this.closed) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }

      this.localStream = stream;
      stream.getAudioTracks().forEach((track) => {
        track.enabled = !this.muted;
        this.peerConnection.addTrack(track, stream);
      });
      this.onMicrophoneChange(true, this.muted);
      this.onStatus("Microphone enabled");
      if (this.roomActive) {
        void this.startAudioStreamer();
      }
    } catch (error) {
      this.onStatus("Microphone unavailable");
      this.onError(getMicrophoneError(error));
    } finally {
      this.microphonePromise = null;
    }
  }

  toggleMute() {
    if (!this.localStream || this.closed) {
      return this.muted;
    }

    this.muted = !this.muted;
    this.localStream.getAudioTracks().forEach((track) => {
      track.enabled = !this.muted;
    });
    this.audioStreamer?.setMuted(this.muted);
    this.onMicrophoneChange(true, this.muted);
    return this.muted;
  }

  async startAudioStreamer() {
    if (
      this.closed ||
      this.ending ||
      !this.roomActive ||
      !this.localStream ||
      !this.socket.connected ||
      this.audioStreamer ||
      this.audioStartPromise
    ) {
      return;
    }

    this.onTransportNotice("");
    const streamer = new AudioChunkStreamer({
      onTransportNotice: (notice) => {
        if (this.audioStreamer === streamer) this.onTransportNotice(notice);
      },
      stream: this.localStream,
      socket: this.socket,
      sessionId: this.sessionId,
      speaker: this.role,
      muted: this.muted,
      workletUrl: this.audioWorkletUrl,
      onStatus: (status) => {
        if (this.audioStreamer === streamer) {
          this.setAudioStatus(status);
        }
      },
      onError: (error) => {
        if (this.audioStreamer === streamer) {
          this.onError(error);
        }
      }
    });
    this.audioStreamer = streamer;
    const startPromise = streamer.start();
    this.audioStartPromise = startPromise;

    try {
      const started = await startPromise;
      if (
        started &&
        (this.closed || !this.roomActive || !this.socket.connected)
      ) {
        this.stopAudioStreamer(this.socket.connected);
      }
    } catch (error) {
      if (this.audioStreamer === streamer) {
        this.audioStreamer = null;
        this.audioRecoveryStreamer = streamer;
        this.setAudioStatus("Audio processing unavailable");
        this.reportError(error);
      }
    } finally {
      if (this.audioStartPromise === startPromise) {
        this.audioStartPromise = null;
      }
    }
  }

  retryAudioStreaming() {
    if (
      !this.audioRecoveryRequired ||
      this.closed ||
      this.ending ||
      !this.roomActive ||
      !this.localStream ||
      !this.socket.connected
    ) {
      return Promise.resolve();
    }
    if (this.audioRetryPromise) {
      return this.audioRetryPromise;
    }

    const retryPromise = this.recoverFailedAudioStream();
    this.audioRetryPromise = retryPromise;
    return retryPromise.finally(() => {
      if (this.audioRetryPromise === retryPromise) {
        this.audioRetryPromise = null;
      }
    });
  }

  async recoverFailedAudioStream() {
    const failedStreamer = this.audioRecoveryStreamer || this.audioStreamer;
    const pendingStart = this.audioStartPromise;
    this.audioStreamer = null;
    if (failedStreamer) {
      this.audioRecoveryStreamer = failedStreamer;
    }

    try {
      const stopPromise = failedStreamer
        ? failedStreamer.stop(this.socket.connected).catch((error) => {
            this.reportError(error);
          })
        : Promise.resolve();
      await Promise.all([
        Promise.resolve(pendingStart).catch(() => {}),
        stopPromise
      ]);
      if (failedStreamer?.serverCleanupRequired) {
        await failedStreamer.recoverServerStream();
      }
      if (this.audioRecoveryStreamer === failedStreamer) {
        this.audioRecoveryStreamer = null;
      }
      if (this.closed || this.ending) {
        return;
      }
      await this.startAudioStreamer();
    } catch (error) {
      this.setAudioStatus("Audio processing unavailable");
      this.reportError(error);
    }
  }

  stopAudioStreamer(sendEnd) {
    this.onTransportNotice("");
    const streamer = this.audioStreamer;
    if (!streamer) {
      return Promise.resolve();
    }
    this.audioStreamer = null;
    return streamer.stop(sendEnd).catch((error) => {
      this.reportError(error);
    });
  }

  async finishEndRequest() {
    await this.stopAudioStreamer(this.socket.connected);
    this.onAudioStatus("Audio transmission ended");
    this.onStatus("Ending call...");
    if (this.socket.connected) {
      this.socket.emit(
        "room:end:ready",
        { sessionId: this.sessionId },
        (response) => {
          if (!response?.ok) {
            this.reportError(
              new Error(response?.error?.message || "Could not confirm audio shutdown.")
            );
          }
        }
      );
    }
    this.close();
  }

  requestIceRestart() {
    if (
      this.closed ||
      this.iceRestartRequested ||
      typeof this.peerConnection.restartIce !== "function"
    ) {
      return;
    }

    this.iceRestartRequested = true;
    this.onStatus("Reconnecting voice...");
    try {
      this.peerConnection.restartIce();
    } catch (error) {
      this.iceRestartRequested = false;
      this.reportError(error);
    }
  }

  async negotiate() {
    if (this.closed || !this.roomActive || this.negotiating) {
      this.needsNegotiation ||= !this.closed;
      return;
    }

    this.negotiating = true;
    try {
      this.makingOffer = true;
      await this.peerConnection.setLocalDescription();
      const description = this.peerConnection.localDescription;
      if (description && (description.type === "offer" || description.type === "answer")) {
        this.sendSignal({
          type: description.type,
          description: description.toJSON()
        });
      }
    } catch (error) {
      this.reportError(error);
    } finally {
      this.makingOffer = false;
      this.negotiating = false;
      if (this.needsNegotiation && this.roomActive && !this.closed) {
        this.needsNegotiation = false;
        void this.negotiate();
      }
    }
  }

  async processSignal(signal) {
    if (this.closed || !signal || signal.from !== this.peerRole) {
      return;
    }

    if (signal.type === "ice-candidate") {
      if (this.ignoreOffer) {
        return;
      }
      const candidate = new RTCIceCandidate(signal.candidate);
      if (!this.peerConnection.remoteDescription) {
        this.pendingCandidates.push(candidate);
      } else {
        await this.peerConnection.addIceCandidate(candidate);
      }
      return;
    }

    if (
      (signal.type !== "offer" && signal.type !== "answer") ||
      !signal.description ||
      signal.description.type !== signal.type
    ) {
      this.reportError(new Error("Received an invalid signaling message."));
      return;
    }

    const readyForOffer =
      !this.makingOffer &&
      (this.peerConnection.signalingState === "stable" ||
        this.isSettingRemoteAnswerPending);
    const offerCollision = signal.type === "offer" && !readyForOffer;
    this.ignoreOffer = !this.polite && offerCollision;
    if (this.ignoreOffer) {
      this.pendingCandidates = [];
      return;
    }

    this.isSettingRemoteAnswerPending = signal.type === "answer";
    try {
      await this.peerConnection.setRemoteDescription(signal.description);
    } finally {
      this.isSettingRemoteAnswerPending = false;
    }

    this.ignoreOffer = false;
    await this.flushPendingCandidates();

    if (signal.type === "offer") {
      await this.peerConnection.setLocalDescription();
      const description = this.peerConnection.localDescription;
      if (description && description.type === "answer") {
        this.sendSignal({
          type: "answer",
          description: description.toJSON()
        });
      }
    }
  }

  async flushPendingCandidates() {
    const candidates = this.pendingCandidates;
    this.pendingCandidates = [];
    for (const candidate of candidates) {
      await this.peerConnection.addIceCandidate(candidate);
    }
  }

  sendSignal(signal) {
    if (this.closed) {
      return;
    }

    this.socket.emit("webrtc:signal", signal, (response) => {
      if (!response?.ok && !this.closed) {
        if (response?.error?.code === "ROOM_NOT_ACTIVE") {
          this.needsNegotiation = true;
          if (this.peerConnection.signalingState !== "stable") {
            this.peerConnection.setLocalDescription({ type: "rollback" })
              .catch((error) => this.reportError(error));
          }
          return;
        }
        this.reportError(new Error(response?.error?.message || "Could not send signaling data."));
      }
    });
  }

  reportError(error) {
    if (!this.closed) {
      this.onError(error.message || String(error));
    }
  }

  setAudioStatus(status) {
    const isRecovered =
      status === "Sending audio to server" ||
      status === "Muted - sending silence";
    if (status === "Audio processing unavailable") {
      this.audioRecoveryRequired = true;
    }
    if (
      this.audioRecoveryRequired &&
      !isRecovered &&
      status !== "Audio transmission ended" &&
      status !== "Audio processing unavailable"
    ) {
      return;
    }
    if (isRecovered) {
      this.audioRecoveryRequired = false;
    }
    this.onAudioStatus(status);
  }

  close() {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.stopAudioStreamer(this.socket.connected);
    this.socket.off("webrtc:signal", this.handleSignal);
    this.socket.off("room:updated", this.handleRoomUpdated);
    this.socket.off("room:end:request", this.handleEndRequest);
    this.socket.off("disconnect", this.handleSocketDisconnect);
    this.peerConnection.onicecandidate = null;
    this.peerConnection.ontrack = null;
    this.peerConnection.onconnectionstatechange = null;
    this.peerConnection.onnegotiationneeded = null;
    this.peerConnection.close();
    this.localStream?.getTracks().forEach((track) => track.stop());
    this.remoteStream?.getTracks().forEach((track) => track.stop());
    this.localStream = null;
    this.remoteStream = null;
  }
}
