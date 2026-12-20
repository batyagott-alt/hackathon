import { StreamingPcmResampler } from "./streamingPcmResampler.js";

class Pcm16kProcessor extends globalThis.AudioWorkletProcessor {
  constructor(options) {
    super();
    this.sequence = 0;
    this.resampler = new StreamingPcmResampler({
      inputSampleRate: globalThis.sampleRate,
      outputSampleRate: 16000,
      chunkSamples: 1600,
      onChunk: (audio) => {
        if (this.awaitingMainThread) {
          return;
        }
        const sequence = this.sequence;
        this.sequence += 1;
        this.awaitingMainThread = true;
        this.pendingSequence = sequence;
        this.port.postMessage({ sequence, audio }, [audio]);
      }
    });
    this.awaitingMainThread = false;
    this.pendingSequence = null;
    this.resampler.setMuted(Boolean(options.processorOptions?.muted));
    this.port.onmessage = (event) => {
      if (event.data?.type === "set-muted") {
        this.resampler.setMuted(event.data.muted);
      } else if (
        event.data?.type === "chunk-consumed" &&
        event.data.sequence === this.pendingSequence
      ) {
        this.awaitingMainThread = false;
        this.pendingSequence = null;
      }
    };
  }

  process(inputs, outputs) {
    for (const output of outputs[0] || []) {
      output.fill(0);
    }
    this.resampler.process(inputs[0]);
    return true;
  }
}

globalThis.registerProcessor("pcm16k-processor", Pcm16kProcessor);
