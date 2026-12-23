const CHUNK_BYTES = 3200;
const MAX_QUEUED_CHUNKS = 8;
const START_ACK_TIMEOUT_MS = 10000;
const END_ACK_TIMEOUT_MS = 8000;
const FLUSH_TIMEOUT_MS = 1500;

function acknowledgementError(response, event) {
  return new Error(
    response?.message ||
      response?.error?.message ||
      `${event} was rejected by the server.`
  );
}

export class AudioChunkStreamer {
  constructor({
    stream,
    socket,
    sessionId,
    speaker,
    muted,
    workletUrl,
    onStatus,
    onTransportNotice = () => {},
    onError,
    AudioContextClass,
    AudioWorkletNodeClass,
    maxQueuedChunks = MAX_QUEUED_CHUNKS,
    startAckTimeoutMs = START_ACK_TIMEOUT_MS,
    endAckTimeoutMs = END_ACK_TIMEOUT_MS,
    flushTimeoutMs = FLUSH_TIMEOUT_MS
  }) {
    this.stream = stream;
    this.socket = socket;
    this.sessionId = sessionId;
    this.speaker = speaker;
    this.muted = Boolean(muted);
    this.workletUrl = workletUrl;
    this.onStatus = onStatus;
    this.onTransportNotice = onTransportNotice;
    this.slow = false;
    this.retryNotice = "";
    this.handleConnection = (event) => {
      if (!this.streamId || event.streamId !== this.streamId || this.stopping) return;
      this.retryNotice = event.state === "reconnecting"
        ? `Reconnecting transcription (${event.attempt}/${event.limit})` : "";
      this.reportTransport();
    };
    this.onError = onError;
    this.AudioContextClass = AudioContextClass;
    this.AudioWorkletNodeClass = AudioWorkletNodeClass;
    this.maxQueuedChunks = maxQueuedChunks;
    this.startAckTimeoutMs = startAckTimeoutMs;
    this.endAckTimeoutMs = endAckTimeoutMs;
    this.flushTimeoutMs = flushTimeoutMs;
    this.context = null;
    this.sourceNode = null;
    this.workletNode = null;
    this.silenceGain = null;
    this.sequence = 0;
    this.streamId = null;
    this.started = false;
    this.startRequested = false;
    this.active = false;
    this.stopping = false;
    this.stopped = false;
    this.failed = false;
    this.serverCleanupRequired = false;
    this.connectionLost = false;
    this.stopPromise = null;
    this.releasePromise = null;
    this.chunkQueue = [];
    this.transport = null;
    this.transportBusy = false;
    this.idleWaiters = new Set();
    this.flushResolver = null;
    this.expectedWorkletSequence = 0;

    this.handleServerStop = (event) => {
      if (!this.streamId || event?.streamId !== this.streamId || this.stopped) return;
      this.started = false;
      this.serverCleanupRequired = false;
      this.active = false;
      this.chunkQueue.length = 0;
      // The server already closed this stream, so no local drain is needed.
      for (const waiter of [...this.idleWaiters]) waiter.resolve();
      this.flushResolver?.();
      if (!this.stopping) this.onStatus("Audio processing unavailable");
      void this.stop(false);
    };
    this.handleDisconnect = () => {
      this.connectionLost = true;
      this.chunkQueue.length = 0;
      this.transportBusy = false;
      this.rejectIdleWaiters(new Error("The audio connection was interrupted."));
      void this.stop(false);
    };
    this.handleDrain = () => {
      this.transportBusy = false;
      this.pumpQueue();
    };
    this.handleWorkletMessage = (event) => this.handleProcessorMessage(event.data);
  }

  async start() {
    if (this.active) {
      return true;
    }
    if (!this.socket.connected) {
      throw new Error("Audio streaming requires an authenticated Socket.IO connection.");
    }
    if (!Number.isSafeInteger(this.maxQueuedChunks) || this.maxQueuedChunks < 1) {
      throw new TypeError("maxQueuedChunks must be a positive integer.");
    }

    this.socket.on("disconnect", this.handleDisconnect);
    this.socket.on("audio:stopped", this.handleServerStop);
    this.socket.on("transcription:connection", this.handleConnection);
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
        if (!this.stopping && !this.stopped && this.context.state !== "running") {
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
      this.workletNode.port.onmessage = this.handleWorkletMessage;
      this.workletNode.port.onmessageerror = () => {
        this.fail(new Error("The audio processor could not transfer a PCM chunk."));
      };
      this.sourceNode = this.context.createMediaStreamSource(this.stream);
      this.silenceGain = this.context.createGain();
      this.silenceGain.gain.value = 0;

      this.assertCanStart();
      this.onStatus("Starting transcription stream...");
      this.startRequested = true;
      await this.emitWithAcknowledgement(
        "audio:start",
        { sessionId: this.sessionId, speaker: this.speaker },
        this.startAckTimeoutMs,
        (response) => {
          if (response?.ok) {
            this.started = true;
            this.streamId =
              typeof response.streamId === "string" && response.streamId.trim()
                ? response.streamId
                : null;
          }
        },
        (response) => {
          if (response?.ok && (this.stopped || this.stopping)) {
            void this.endServerStream().catch((error) => {
              this.serverCleanupRequired = true;
              this.onError(error.message || "The transcription stream could not be closed.");
            });
          }
        }
      );
      this.assertCanStart();

      this.attachTransport();
      this.active = true;
      this.sourceNode.connect(this.workletNode);
      this.workletNode.connect(this.silenceGain);
      this.silenceGain.connect(this.context.destination);
      this.onStatus(this.muted ? "Muted - sending silence" : "Sending audio to server");
      return true;
    } catch (error) {
      if (this.started && this.socket.connected) {
        await this.endServerStream().catch((endError) => {
          this.serverCleanupRequired = true;
          this.onError(endError.message || "The transcription stream could not be closed.");
        });
      }
      await this.releaseAudioGraph();
      this.stopped = true;
      this.socket.off("disconnect", this.handleDisconnect);
      this.socket.off("audio:stopped", this.handleServerStop);
      this.socket.off("transcription:connection", this.handleConnection);
      this.onStatus("Audio processing unavailable");
      throw error;
    }
  }

  assertCanStart() {
    if (this.stopped || this.stopping || this.connectionLost || !this.socket.connected) {
      throw new Error("Audio streaming stopped before it could start.");
    }
  }

  emitWithAcknowledgement(event, payload, timeoutMs, onSuccess, onLateResponse) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let timedOut = false;
      const timer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        settled = true;
        const error = new Error(`${event} acknowledgement timed out.`);
        error.code = "ACK_TIMEOUT";
        reject(error);
      }, timeoutMs);

      this.socket.emit(event, payload, (response) => {
        if (response?.ok) onSuccess?.(response);
        if (timedOut) {
          onLateResponse?.(response);
          return;
        }
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (!response?.ok) {
          reject(acknowledgementError(response, event));
          return;
        }
        resolve(response);
      });
    });
  }

  attachTransport() {
    const engine = this.socket.io?.engine;
    if (!engine || this.transport === engine) return;
    this.detachTransport();
    this.transport = engine;
    engine.on?.("drain", this.handleDrain);
  }

  detachTransport() {
    this.transport?.off?.("drain", this.handleDrain);
    this.transport = null;
    this.transportBusy = false;
  }

  isTransportWritable() {
    if (!this.socket.connected || this.connectionLost) return false;
    const transport = this.socket.io?.engine?.transport;
    return !transport || transport.writable !== false;
  }

  handleProcessorMessage(message) {
    if (!message) return;
    if (message.type === "flushed") {
      this.flushResolver?.();
      this.flushResolver = null;
      return;
    }
    if (message.type === "overflow") {
      this.fail(new Error("The audio transport queue is full; transcription was stopped."));
      return;
    }
    if (!this.active || this.stopped) return;

    const { sequence, audio } = message;
    if (
      !Number.isSafeInteger(sequence) ||
      sequence !== this.expectedWorkletSequence ||
      !(audio instanceof ArrayBuffer) ||
      audio.byteLength !== CHUNK_BYTES
    ) {
      this.fail(new Error("The audio processor produced an invalid or out-of-sequence PCM chunk."));
      return;
    }
    this.expectedWorkletSequence += 1;
    const chunk = {
      sequence,
      audio: this.muted ? new ArrayBuffer(CHUNK_BYTES) : audio
    };
    if (this.chunkQueue.length >= this.maxQueuedChunks) {
      this.fail(new Error("The audio transport queue is full; transcription was stopped."));
      return;
    }
    this.chunkQueue.push(chunk);
    this.workletNode.port.postMessage({ type: "chunk-consumed", sequence });
    this.pumpQueue();
  }

  reportTransport() {
    this.onTransportNotice(this.retryNotice || (this.slow ? "Slow connection — transcription delayed" : ""));
  }

  pumpQueue() {
    if (this.stopped || !this.active || !this.socket.connected) return;
    while (this.chunkQueue.length > 0 && this.isTransportWritable()) {
      const chunk = this.chunkQueue.shift();
      try {
        this.socket.emit("audio:chunk", {
          sessionId: this.sessionId,
          speaker: this.speaker,
          sequence: chunk.sequence,
          audio: chunk.audio
        });
      } catch (error) {
        this.chunkQueue.unshift(chunk);
        this.fail(error);
        return;
      }
      const transport = this.socket.io?.engine?.transport;
      if (transport && transport.writable === false) {
        this.transportBusy = true;
      }
    }
    // Three 100 ms chunks waiting in the browser. This only affects the UI.
    const slow = this.chunkQueue.length >= 3;
    if (slow !== this.slow) {
      this.slow = slow;
      this.reportTransport();
    }
    this.resolveIdleWaiters();
  }

  waitForQueueIdle(timeoutMs) {
    if (
      this.chunkQueue.length === 0 &&
      !this.transportBusy &&
      this.isTransportWritable()
    ) {
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        timer: null,
        resolve: () => {
          clearTimeout(waiter.timer);
          this.idleWaiters.delete(waiter);
          resolve();
        },
        reject: (error) => {
          clearTimeout(waiter.timer);
          this.idleWaiters.delete(waiter);
          reject(error);
        }
      };
      waiter.timer = setTimeout(() => {
        this.idleWaiters.delete(waiter);
        reject(new Error("The audio transport queue did not drain before timeout."));
      }, timeoutMs);
      this.idleWaiters.add(waiter);
    });
  }

  resolveIdleWaiters() {
    if (
      this.chunkQueue.length > 0 ||
      this.transportBusy ||
      !this.isTransportWritable()
    ) return;
    for (const waiter of [...this.idleWaiters]) waiter.resolve();
  }

  requestFlush() {
    if (!this.workletNode?.port) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.flushResolver = null;
        reject(new Error("Audio flush timed out; the final audio fragment may be incomplete."));
      }, this.flushTimeoutMs);
      this.flushResolver = () => {
        clearTimeout(timer);
        resolve();
      };
      this.workletNode.port.postMessage({ type: "flush" });
    });
  }

  async endServerStream() {
    if (!this.started || !this.socket.connected || this.connectionLost) return;
    await this.waitForQueueIdle(this.endAckTimeoutMs);
    if (!this.started || !this.socket.connected || this.connectionLost) return;
    await this.emitWithAcknowledgement(
      "audio:end",
      {
        sessionId: this.sessionId,
        speaker: this.speaker,
        ...(this.streamId ? { streamId: this.streamId } : {})
      },
      this.endAckTimeoutMs,
      () => {
        this.started = false;
        this.serverCleanupRequired = false;
      }
    );
  }

  async recoverServerStream() {
    if (!this.serverCleanupRequired) {
      return;
    }
    if (!this.socket.connected || this.connectionLost) {
      throw new Error("Cannot recover the transcription stream while disconnected.");
    }
    if (!this.streamId) {
      throw new Error("Cannot safely recover a transcription stream without its ID.");
    }

    await this.emitWithAcknowledgement(
      "audio:end",
      {
        sessionId: this.sessionId,
        speaker: this.speaker,
        streamId: this.streamId
      },
      this.endAckTimeoutMs
    );
    this.started = false;
    this.serverCleanupRequired = false;
  }

  fail(error) {
    if (this.failed || this.stopped) return;
    this.failed = true;
    this.stopping = true;
    this.active = true;
    this.chunkQueue.length = 0;
    this.onError(error?.message || String(error));
    this.onStatus("Audio processing unavailable");
    void this.stop(true);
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
    if (this.stopPromise) return this.stopPromise;
    this.stopping = true;
    this.stopPromise = this.finishStop(sendEnd);
    return this.stopPromise;
  }

  async finishStop(sendEnd) {
    if (sendEnd && this.started && !this.failed && this.active && this.socket.connected) {
      try {
        await this.requestFlush();
      } catch (error) {
        this.onError(error.message || "The final audio fragment could not be flushed.");
      }
    }

    if (sendEnd && this.started && this.socket.connected) {
      try {
        await this.endServerStream();
      } catch (error) {
        this.serverCleanupRequired = true;
        this.onError(error.message || "The transcription stream could not be stopped cleanly.");
      }
    }

    this.active = false;
    this.stopped = true;
    this.chunkQueue.length = 0;
    this.rejectIdleWaiters(new Error("Audio streaming stopped."));
    this.detachTransport();
    this.socket.off("disconnect", this.handleDisconnect);
    this.socket.off("audio:stopped", this.handleServerStop);
    this.socket.off("transcription:connection", this.handleConnection);
    this.onTransportNotice("");
    await this.releaseAudioGraph();
    this.onStatus("Audio transmission stopped");
  }

  rejectIdleWaiters(error) {
    for (const waiter of [...this.idleWaiters]) {
      clearTimeout(waiter.timer);
      this.idleWaiters.delete(waiter);
      waiter.reject(error);
    }
  }

  releaseAudioGraph() {
    if (this.releasePromise) return this.releasePromise;
    this.releasePromise = (async () => {
      if (this.workletNode) {
        this.workletNode.port.onmessage = null;
        this.workletNode.port.onmessageerror = null;
        this.workletNode.port.close?.();
        this.workletNode.disconnect();
      }
      this.sourceNode?.disconnect();
      this.silenceGain?.disconnect();
      if (this.context && this.context.state !== "closed") {
        this.context.onstatechange = null;
        await this.context.close().catch((error) => {
          this.onError(`Could not close the audio processor: ${error.message}`);
        });
      }
      this.onStatus("Audio transmission stopped");
    })();
    return this.releasePromise;
  }
}
