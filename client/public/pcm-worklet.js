/* global AudioWorkletProcessor, sampleRate, registerProcessor */

class PcmResamplerProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const processorOptions = options.processorOptions || {};
    this.targetRate = processorOptions.targetRate || 16000;
    this.chunkSamples = processorOptions.chunkSamples || 1600;
    this.pendingInput = new Float32Array(0);
    this.readPosition = 0;
    this.pendingOutput = [];
    this.isFlushed = false;
    this.port.onmessage = ({ data }) => {
      if (data && data.type === "flush") {
        this.isFlushed = true;
        if (this.pendingOutput.length > 0) {
          while (this.pendingOutput.length < this.chunkSamples) {
            this.pendingOutput.push(0);
          }
          this.emitChunk();
        }
        this.port.postMessage({ type: "flushed" });
      }
    };
  }

  emitChunk() {
    const pcm = new ArrayBuffer(this.chunkSamples * 2);
    const view = new DataView(pcm);
    for (let index = 0; index < this.chunkSamples; index += 1) {
      view.setInt16(index * 2, this.pendingOutput[index], true);
    }
    this.port.postMessage({ type: "chunk", audio: pcm }, [pcm]);
    this.pendingOutput = [];
  }

  process(inputs) {
    if (this.isFlushed) {
      return true;
    }
    const channel = inputs[0] && inputs[0][0];
    if (!channel || channel.length === 0) {
      return true;
    }

    const merged = new Float32Array(this.pendingInput.length + channel.length);
    merged.set(this.pendingInput);
    merged.set(channel, this.pendingInput.length);
    const step = sampleRate / this.targetRate;
    const output = [];
    while (this.readPosition + 1 < merged.length) {
      const left = Math.floor(this.readPosition);
      const fraction = this.readPosition - left;
      output.push(merged[left] + (merged[left + 1] - merged[left]) * fraction);
      this.readPosition += step;
    }

    const consumed = Math.min(
      Math.floor(this.readPosition),
      Math.max(0, merged.length - 1)
    );
    this.pendingInput = merged.slice(consumed);
    this.readPosition -= consumed;

    for (const sample of output) {
      const clipped = Math.max(-1, Math.min(1, sample));
      this.pendingOutput.push(clipped < 0 ? clipped * 32768 : clipped * 32767);
      if (this.pendingOutput.length === this.chunkSamples) {
        this.emitChunk();
      }
    }

    return true;
  }
}

registerProcessor("pcm-resampler", PcmResamplerProcessor);
