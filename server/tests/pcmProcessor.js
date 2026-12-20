"use strict";

const TARGET_SAMPLE_RATE = 16000;
const SAMPLES_PER_CHUNK = 1600;
const BYTES_PER_SAMPLE = 2;
const CHUNK_BYTES = SAMPLES_PER_CHUNK * BYTES_PER_SAMPLE;
const FILTER_RADIUS = 24;
const INPUT_HISTORY_SIZE = 128;

class PcmResamplerProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.sourceSamplesPerOutput = sampleRate / TARGET_SAMPLE_RATE;
    this.cutoffFrequency = 0.5 * Math.min(1, TARGET_SAMPLE_RATE / sampleRate) * 0.94;
    this.inputSampleIndex = 0;
    this.nextOutputPosition = 0;
    this.inputHistory = new Float32Array(INPUT_HISTORY_SIZE);
    this.chunk = new Uint8Array(CHUNK_BYTES);
    this.chunkView = new DataView(this.chunk.buffer);
    this.chunkSampleCount = 0;

    this.port.onmessage = (event) => {
      if (event.data && event.data.type === "flush") {
        this.flushPartialChunk();
        this.port.postMessage({ type: "flush-complete" });
      }
    };
  }

  process(inputs, outputs) {
    const outputChannels = outputs[0] || [];
    for (const channel of outputChannels) {
      channel.fill(0);
    }

    const inputChannels = inputs[0];
    if (!inputChannels || inputChannels.length === 0) {
      return true;
    }

    const frameCount = inputChannels[0].length;
    for (let frame = 0; frame < frameCount; frame += 1) {
      let sum = 0;
      for (const channel of inputChannels) {
        sum += channel[frame] || 0;
      }
      this.processInputSample(sum / inputChannels.length);
    }

    return true;
  }

  processInputSample(currentSample) {
    const currentIndex = this.inputSampleIndex;
    this.inputHistory[currentIndex % INPUT_HISTORY_SIZE] = currentSample;
    this.inputSampleIndex += 1;

    while (Math.floor(this.nextOutputPosition) + FILTER_RADIUS <= currentIndex) {
      this.writePcmSample(this.resampleAt(this.nextOutputPosition, currentIndex));
      this.nextOutputPosition += this.sourceSamplesPerOutput;
    }
  }

  resampleAt(position, latestInputIndex) {
    const center = Math.floor(position);
    let weightedSample = 0;
    let weightSum = 0;

    for (let index = center - FILTER_RADIUS + 1; index <= center + FILTER_RADIUS; index += 1) {
      const distance = position - index;
      const normalizedDistance = distance / FILTER_RADIUS;
      if (Math.abs(normalizedDistance) >= 1) {
        continue;
      }

      const window = 0.42
        + 0.5 * Math.cos(Math.PI * normalizedDistance)
        + 0.08 * Math.cos(2 * Math.PI * normalizedDistance);
      const scaledDistance = 2 * this.cutoffFrequency * distance;
      const sinc = scaledDistance === 0
        ? 1
        : Math.sin(Math.PI * scaledDistance) / (Math.PI * scaledDistance);
      const weight = 2 * this.cutoffFrequency * sinc * window;
      weightedSample += this.inputSampleAt(index, latestInputIndex) * weight;
      weightSum += weight;
    }

    return weightSum === 0 ? 0 : weightedSample / weightSum;
  }

  inputSampleAt(index, latestInputIndex) {
    if (
      index < 0
      || index > latestInputIndex
      || latestInputIndex - index >= INPUT_HISTORY_SIZE
    ) {
      return 0;
    }
    return this.inputHistory[index % INPUT_HISTORY_SIZE];
  }

  writePcmSample(sample) {
    const boundedSample = Math.max(-1, Math.min(1, Number.isFinite(sample) ? sample : 0));
    const pcmValue = boundedSample < 0
      ? Math.round(boundedSample * 32768)
      : Math.round(boundedSample * 32767);
    this.chunkView.setInt16(this.chunkSampleCount * BYTES_PER_SAMPLE, pcmValue, true);
    this.chunkSampleCount += 1;

    if (this.chunkSampleCount === SAMPLES_PER_CHUNK) {
      this.postChunk();
    }
  }

  postChunk() {
    const audio = this.chunk.buffer;
    this.port.postMessage({ type: "pcm", audio }, [audio]);
    this.chunk = new Uint8Array(CHUNK_BYTES);
    this.chunkView = new DataView(this.chunk.buffer);
    this.chunkSampleCount = 0;
  }

  flushPartialChunk() {
    if (this.inputSampleIndex === 0) {
      return;
    }

    const lastRealInputIndex = this.inputSampleIndex - 1;
    let syntheticInputIndex = this.inputSampleIndex;
    while (this.nextOutputPosition <= lastRealInputIndex) {
      const rightEdge = Math.floor(this.nextOutputPosition) + FILTER_RADIUS;
      while (syntheticInputIndex <= rightEdge) {
        this.inputHistory[syntheticInputIndex % INPUT_HISTORY_SIZE] = 0;
        syntheticInputIndex += 1;
      }

      this.writePcmSample(this.resampleAt(this.nextOutputPosition, syntheticInputIndex - 1));
      this.nextOutputPosition += this.sourceSamplesPerOutput;
    }

    if (this.chunkSampleCount === 0) {
      return;
    }
    while (this.chunkSampleCount < SAMPLES_PER_CHUNK) {
      this.writePcmSample(0);
    }
  }
}

registerProcessor("pcm-resampler", PcmResamplerProcessor);
