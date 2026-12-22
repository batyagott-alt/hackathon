export function encodePcm16LE(samples) {
  const buffer = new ArrayBuffer(samples.length * 2);
  const view = new DataView(buffer);

  for (let index = 0; index < samples.length; index += 1) {
    const sample = Math.max(-1, Math.min(1, samples[index]));
    const pcmSample = sample < 0
      ? Math.round(sample * 32768)
      : Math.round(sample * 32767);
    view.setInt16(index * 2, pcmSample, true);
  }

  return buffer;
}

export class StreamingPcmResampler {
  constructor({
    inputSampleRate,
    outputSampleRate = 16000,
    chunkSamples = 1600,
    onChunk
  }) {
    if (
      !Number.isFinite(inputSampleRate) ||
      inputSampleRate <= 0 ||
      !Number.isFinite(outputSampleRate) ||
      outputSampleRate <= 0 ||
      !Number.isInteger(chunkSamples) ||
      chunkSamples <= 0 ||
      typeof onChunk !== "function"
    ) {
      throw new Error("Invalid streaming PCM resampler configuration.");
    }

    this.inputSampleRate = inputSampleRate;
    this.outputSampleRate = outputSampleRate;
    this.chunkSamples = chunkSamples;
    this.onChunk = onChunk;
    this.filterRadius = 128;
    this.phaseCount = 512;
    this.cutoff = Math.min(outputSampleRate * 0.45, inputSampleRate * 0.45) /
      inputSampleRate;
    this.phaseKernels = this.createPhaseKernels();
    this.samples = new Float32Array(8192);
    this.bufferOffset = 0;
    this.bufferLength = 0;
    this.bufferStartIndex = 0;
    this.totalInputSamples = 0;
    this.totalOutputSamples = 0;
    this.outputSampleLimit = null;
    this.nextOutputPosition = 0;
    this.chunk = new Float32Array(chunkSamples);
    this.chunkOffset = 0;
    this.muted = false;
    this.flushed = false;
  }

  createPhaseKernels() {
    const kernels = new Array(this.phaseCount);
    const tapCount = this.filterRadius * 2 + 1;

    for (let phaseIndex = 0; phaseIndex < this.phaseCount; phaseIndex += 1) {
      const fraction = phaseIndex / this.phaseCount;
      const kernel = new Float32Array(tapCount);
      let coefficientSum = 0;

      for (let tapIndex = 0; tapIndex < tapCount; tapIndex += 1) {
        const offset = tapIndex - this.filterRadius;
        const distance = offset - fraction;
        const normalizedDistance = Math.abs(distance) / this.filterRadius;
        if (normalizedDistance > 1) {
          continue;
        }

        const window = 0.42 +
          0.5 * Math.cos(Math.PI * normalizedDistance) +
          0.08 * Math.cos(2 * Math.PI * normalizedDistance);
        const argument = 2 * this.cutoff * distance;
        const sinc = Math.abs(argument) < 1e-12
          ? 1
          : Math.sin(Math.PI * argument) / (Math.PI * argument);
        const coefficient = 2 * this.cutoff * sinc * window;
        kernel[tapIndex] = coefficient;
        coefficientSum += coefficient;
      }

      for (let tapIndex = 0; tapIndex < tapCount; tapIndex += 1) {
        kernel[tapIndex] /= coefficientSum;
      }
      kernels[phaseIndex] = kernel;
    }

    return kernels;
  }

  setMuted(muted) {
    this.muted = Boolean(muted);
    if (this.muted) {
      this.chunk.fill(0);
      this.chunkOffset = 0;
      this.samples.fill(0, this.bufferOffset, this.bufferOffset + this.bufferLength);
    }
  }

  process(channels) {
    if (
      this.flushed ||
      !channels ||
      channels.length === 0 ||
      channels[0].length === 0
    ) {
      return;
    }

    const frameCount = channels[0].length;
    this.ensureCapacity(frameCount);
    const writeOffset = this.bufferOffset + this.bufferLength;

    for (let frame = 0; frame < frameCount; frame += 1) {
      let sample = 0;
      if (!this.muted) {
        for (const channel of channels) {
          sample += channel[frame] || 0;
        }
        sample /= channels.length;
      }
      this.samples[writeOffset + frame] = sample;
    }

    this.bufferLength += frameCount;
    this.totalInputSamples += frameCount;
    this.generateOutput();
    this.discardOldSamples();
  }

  flush() {
    if (this.flushed) {
      return false;
    }
    this.flushed = true;
    this.outputSampleLimit = Math.round(
      this.totalInputSamples * this.outputSampleRate / this.inputSampleRate
    );
    if (this.outputSampleLimit === 0) {
      return false;
    }

    const paddingLength = this.filterRadius + 1;
    this.ensureCapacity(paddingLength);
    this.samples.fill(
      0,
      this.bufferOffset + this.bufferLength,
      this.bufferOffset + this.bufferLength + paddingLength
    );
    this.bufferLength += paddingLength;
    this.totalInputSamples += paddingLength;
    this.generateOutput();
    this.discardOldSamples();

    if (this.chunkOffset > 0) {
      this.chunk.fill(0, this.chunkOffset);
      this.onChunk(encodePcm16LE(this.chunk));
      this.chunkOffset = 0;
    }
    return true;
  }

  ensureCapacity(additionalSamples) {
    const requiredLength = this.bufferOffset + this.bufferLength + additionalSamples;
    if (requiredLength <= this.samples.length) {
      return;
    }

    const retained = this.samples.subarray(
      this.bufferOffset,
      this.bufferOffset + this.bufferLength
    );
    let capacity = this.samples.length;
    while (capacity < retained.length + additionalSamples) {
      capacity *= 2;
    }

    this.samples = new Float32Array(capacity);
    this.samples.set(retained);
    this.bufferOffset = 0;
  }

  generateOutput() {
    const step = this.inputSampleRate / this.outputSampleRate;
    const tapCount = this.filterRadius * 2 + 1;

    while (
      this.outputSampleLimit === null ||
      this.totalOutputSamples < this.outputSampleLimit
    ) {
      const positionFloor = Math.floor(this.nextOutputPosition);
      let phaseIndex = Math.round(
        (this.nextOutputPosition - positionFloor) * this.phaseCount
      );
      let centerIndex = positionFloor;
      if (phaseIndex === this.phaseCount) {
        phaseIndex = 0;
        centerIndex += 1;
      }
      if (centerIndex + this.filterRadius >= this.totalInputSamples) {
        break;
      }

      const kernel = this.phaseKernels[phaseIndex];
      let sample = 0;
      for (let tapIndex = 0; tapIndex < tapCount; tapIndex += 1) {
        const inputIndex = centerIndex + tapIndex - this.filterRadius;
        if (
          inputIndex >= this.bufferStartIndex &&
          inputIndex < this.totalInputSamples
        ) {
          const sampleIndex = this.bufferOffset + inputIndex - this.bufferStartIndex;
          sample += this.samples[sampleIndex] * kernel[tapIndex];
        }
      }

      this.chunk[this.chunkOffset] = sample;
      this.chunkOffset += 1;
      this.totalOutputSamples += 1;
      this.nextOutputPosition += step;
      if (this.chunkOffset === this.chunkSamples) {
        this.onChunk(encodePcm16LE(this.chunk));
        this.chunkOffset = 0;
      }
    }
  }

  discardOldSamples() {
    const earliestNeeded = Math.max(
      0,
      Math.floor(this.nextOutputPosition) - this.filterRadius - 1
    );
    const discardCount = Math.min(
      this.bufferLength,
      Math.max(0, earliestNeeded - this.bufferStartIndex)
    );
    this.bufferOffset += discardCount;
    this.bufferLength -= discardCount;
    this.bufferStartIndex += discardCount;

    if (this.bufferOffset > this.samples.length / 2) {
      this.samples.copyWithin(
        0,
        this.bufferOffset,
        this.bufferOffset + this.bufferLength
      );
      this.bufferOffset = 0;
    }
  }
}
