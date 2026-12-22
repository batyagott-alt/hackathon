import { StreamingPcmResampler } from "./streamingPcmResampler.js";

const MAX_PENDING_CHUNKS = 8;

class Pcm16kProcessor extends globalThis.AudioWorkletProcessor {
  constructor(options) {
    super();
    this.sequence = 0;
    this.pendingChunks = [];
    this.awaitingMainThread = false;
    this.pendingSequence = null;
    this.flushRequested = false;
    this.failed = false;
    this.resampler = new StreamingPcmResampler({
      inputSampleRate: globalThis.sampleRate,
      outputSampleRate: 16000,
      chunkSamples: 1600,
      onChunk: (audio) => {
        if (this.failed) {
          return;
        }
        const chunk = { sequence: this.sequence++, audio };
        if (this.awaitingMainThread || this.pendingChunks.length > 0) {
          if (this.pendingChunks.length >= MAX_PENDING_CHUNKS) {
            this.failed = true;
            this.port.postMessage({ type: "overflow" });
            return;
          }
          this.pendingChunks.push(chunk);
          return;
        }
        this.sendChunk(chunk);
      }
    });
    this.resampler.setMuted(Boolean(options.processorOptions?.muted));
    this.port.onmessage = (event) => {
      if (this.failed) {
        return;
      }
      if (event.data?.type === "set-muted") {
        this.resampler.setMuted(event.data.muted);
      } else if (
        event.data?.type === "chunk-consumed" &&
        event.data.sequence === this.pendingSequence
      ) {
        this.awaitingMainThread = false;
        this.pendingSequence = null;
        const nextChunk = this.pendingChunks.shift();
        if (nextChunk) {
          this.sendChunk(nextChunk);
        } else if (this.flushRequested) {
          this.port.postMessage({ type: "flushed" });
        }
      } else if (event.data?.type === "flush" && !this.flushRequested) {
        this.flushRequested = true;
        this.resampler.flush();
        if (!this.awaitingMainThread && this.pendingChunks.length === 0) {
          this.port.postMessage({ type: "flushed" });
        }
      }
    };
  }

  sendChunk(chunk) {
    this.awaitingMainThread = true;
    this.pendingSequence = chunk.sequence;
    this.port.postMessage(chunk, [chunk.audio]);
  }

  process(inputs, outputs) {
    for (const output of outputs[0] || []) {
      output.fill(0);
    }
    if (!this.flushRequested && !this.failed) {
      this.resampler.process(inputs[0]);
    }
    return true;
  }
}

globalThis.registerProcessor("pcm16k-processor", Pcm16kProcessor);
