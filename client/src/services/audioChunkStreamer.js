const CHUNK_BYTES = 3200;

export class AudioChunkStreamer {
  constructor({
    stream,
    socket,
    sessionId,
    speaker,
    muted,
    workletUrl,
    onStatus,
    onError,
    AudioContextClass,
    AudioWorkletNodeClass
  }) {
    this.stream = stream;
    this.socket = socket;
    this.sessionId = sessionId;
    this.speaker = speaker;
    this.muted = Boolean(muted);
    this.workletUrl = workletUrl;
    this.onStatus = onStatus;
    this.onError = onError;
    this.AudioContextClass = AudioContextClass;
    this.AudioWorkletNodeClass = AudioWorkletNodeClass;
    this.context = null;
    this.sourceNode = null;
    this.workletNode = null;
    this.silenceGain = null;
    this.sequence = 0;
    this.started = false;
    this.active = false;
    this.stopped = false;
    this.stopPromise = null;
    this.cancelStartHandshake = null;
  }

  async start() {
    if (this.active) {
      return true;
    }
    if (!this.socket.connected) {
      throw new Error("Audio streaming requires an authenticated Socket.IO connection.");
    }

    try {
      const AudioContextConstructor =
        this.AudioContextClass || globalThis.AudioContext;
      const AudioWorkletNodeConstructor =
        this.AudioWorkletNodeClass || globalThis.AudioWorkletNode;
      if (!AudioContextConstructor || !AudioWorkletNodeConstructor) {
        throw new Error("This browser does not support AudioWorklet.");
      }

      this.context = new AudioContextConstructor({ latencyHint: "interactive" });
      this.context.onstatechange = () => {
        if (!this.stopped && this.context.state !== "running") {
          console.warn("[STT] microphone processing", this.speaker, this.context.state);
        }
      };
      if (!this.context.audioWorklet) {
        throw new Error("This browser does not support AudioWorklet.");
      }
      await this.context.audioWorklet.addModule(this.workletUrl);
      this.assertCanStart();
      await this.context.resume();
      this.assertCanStart();
      if (this.context.state !== "running") {
        throw new Error("The audio processor is suspended. Interact with the page and retry.");
      }

      this.workletNode = new AudioWorkletNodeConstructor(
        this.context,
        "pcm16k-processor",
        {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          outputChannelCount: [1],
          processorOptions: { muted: this.muted }
        }
      );
      this.workletNode.port.onmessage = (event) => this.handleChunk(event.data);
      this.workletNode.port.onmessageerror = () => {
        this.onError("The audio processor could not transfer a PCM chunk.");
      };
      this.sourceNode = this.context.createMediaStreamSource(this.stream);
      this.silenceGain = this.context.createGain();
      this.silenceGain.gain.value = 0;

      this.assertCanStart();
      this.started = true;
      await this.openTranscriptionStream();
      this.assertCanStart();
      this.active = true;
      this.sourceNode.connect(this.workletNode);
      this.workletNode.connect(this.silenceGain);
      this.silenceGain.connect(this.context.destination);
      this.onStatus(this.muted ? "Muted - sending silence" : "Sending audio to server");
      return true;
    } catch (error) {
      if (error.code === "TRANSCRIPTION_START_REJECTED") {
        this.started = false;
      }
      const wasStopped = this.stopped || !this.socket.connected;
      await this.stop(this.started && this.socket.connected);
      if (wasStopped) {
        return false;
      }
      throw error;
    }
  }

  openTranscriptionStream() {
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.socket.off?.("disconnect", onDisconnect);
        this.cancelStartHandshake = null;
        if (error) reject(error);
        else resolve();
      };
      const onDisconnect = () => finish(new Error("Socket disconnected while starting audio."));
      const timer = setTimeout(
        () => finish(new Error("Timed out opening the transcription stream.")),
        10000
      );
      this.cancelStartHandshake = () => finish(new Error("Audio start was cancelled."));
      this.socket.on?.("disconnect", onDisconnect);
      try {
        this.socket.emit("audio:start", {
          sessionId: this.sessionId,
          speaker: this.speaker
        }, (response) => {
          if (response?.ok) {
            if (!this.stopped && response.streamId) {
              this.handleStreamStop = ({ streamId }) => {
                if (streamId === response.streamId) void this.stop(false);
              };
              this.socket.on?.("audio:stopped", this.handleStreamStop);
            }
            finish();
          } else {
            const error = new Error(response?.message || "The server rejected audio start.");
            error.code = "TRANSCRIPTION_START_REJECTED";
            finish(error);
          }
        });
      } catch (error) {
        finish(error);
      }
    });
  }

  assertCanStart() {
    if (this.stopped || !this.socket.connected) {
      throw new Error("Audio streaming stopped before it could start.");
    }
  }

  handleChunk(message) {
    if (!this.active || this.stopped || !this.socket.connected) {
      return;
    }
    if (
      !message ||
      message.sequence !== this.sequence ||
      !(message.audio instanceof ArrayBuffer) ||
      message.audio.byteLength !== CHUNK_BYTES
    ) {
      this.onError("The audio processor produced an invalid PCM chunk.");
      void this.stop(true);
      return;
    }

    const sequence = this.sequence;
    this.sequence += 1;
    const audio = this.muted ? new ArrayBuffer(CHUNK_BYTES) : message.audio;
    this.socket.emit("audio:chunk", {
      sessionId: this.sessionId,
      speaker: this.speaker,
      sequence,
      audio
    });
  }

  setMuted(muted) {
    this.muted = Boolean(muted);
    this.workletNode?.port.postMessage({
      type: "set-muted",
      muted: this.muted
    });
    if (this.active) {
      this.onStatus(this.muted ? "Muted - sending silence" : "Sending audio to server");
    }
  }

  stop(sendEnd = true) {
    if (this.stopPromise) {
      return this.stopPromise;
    }

    this.stopped = true;
    if (this.handleStreamStop) this.socket.off?.("audio:stopped", this.handleStreamStop);
    this.active = false;
    this.cancelStartHandshake?.();
    if (sendEnd && this.started && this.socket.connected) {
      this.socket.emit("audio:end", {
        sessionId: this.sessionId,
        speaker: this.speaker
      });
    }
    this.started = false;

    if (this.workletNode) {
      this.workletNode.port.onmessage = null;
      this.workletNode.port.onmessageerror = null;
      this.workletNode.port.close?.();
      this.workletNode.disconnect();
    }
    this.sourceNode?.disconnect();
    this.silenceGain?.disconnect();

    this.stopPromise = this.context
      ? this.context.close().catch((error) => {
        this.onError(`Could not close the audio processor: ${error.message}`);
      })
      : Promise.resolve();
    this.onStatus("Audio transmission stopped");
    return this.stopPromise;
  }
}
