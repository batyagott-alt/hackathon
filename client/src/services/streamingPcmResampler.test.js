import assert from "node:assert/strict";
import test from "node:test";
import {
  encodePcm16LE,
  StreamingPcmResampler
} from "../../public/worklets/streamingPcmResampler.js";

function createSignal(sampleRate, duration, frequency, amplitude = 0.8) {
  const length = Math.floor(sampleRate * duration);
  const samples = new Float32Array(length);
  for (let index = 0; index < length; index += 1) {
    samples[index] = amplitude * Math.sin(2 * Math.PI * frequency * index / sampleRate);
  }
  return samples;
}

function resampleInBlocks(input, inputSampleRate, blockSize) {
  const chunks = [];
  const resampler = new StreamingPcmResampler({
    inputSampleRate,
    onChunk: (chunk) => chunks.push(chunk)
  });

  for (let offset = 0; offset < input.length; offset += blockSize) {
    resampler.process([input.subarray(offset, Math.min(offset + blockSize, input.length))]);
  }
  return chunks;
}

function decodePcm16LE(buffer) {
  const view = new DataView(buffer);
  const samples = new Int16Array(buffer.byteLength / 2);
  for (let index = 0; index < samples.length; index += 1) {
    samples[index] = view.getInt16(index * 2, true);
  }
  return samples;
}

test("encodes clipped signed 16-bit samples as little-endian PCM", () => {
  const buffer = encodePcm16LE(new Float32Array([-1, -0.5, 0, 0.5, 1, 2]));
  const view = new DataView(buffer);

  assert.equal(buffer.byteLength, 12);
  assert.deepEqual(
    Array.from({ length: 6 }, (_, index) => view.getInt16(index * 2, true)),
    [-32768, -16384, 0, 16384, 32767, 32767]
  );
});

for (const sampleRate of [44100, 48000]) {
  test(`produces exact 100ms PCM chunks from ${sampleRate}Hz audio`, () => {
    const inputLength = Math.ceil(0.305 * sampleRate) + 512;
    const input = createSignal(sampleRate, inputLength / sampleRate, 440);
    const chunks = resampleInBlocks(input, sampleRate, 128);

    assert.equal(chunks.length, 3);
    for (const chunk of chunks) {
      assert.equal(chunk.byteLength, 3200);
    }
  });
}

test("keeps resampling output continuous across different render block sizes", () => {
  const sampleRate = 44100;
  const input = createSignal(sampleRate, 0.35, 1000);
  const realtimeChunks = resampleInBlocks(input, sampleRate, 128);
  const largeBlockChunks = resampleInBlocks(input, sampleRate, 997);

  assert.ok(realtimeChunks.length >= 2);
  assert.equal(realtimeChunks.length, largeBlockChunks.length);
  for (let index = 0; index < realtimeChunks.length; index += 1) {
    assert.deepEqual(
      new Uint8Array(realtimeChunks[index]),
      new Uint8Array(largeBlockChunks[index])
    );
  }
});

test("attenuates frequencies above the 16kHz output Nyquist limit", () => {
  const inputRate = 48000;
  const chunks = resampleInBlocks(
    createSignal(inputRate, 0.4, 10000),
    inputRate,
    128
  );
  const samples = chunks
    .slice(1, -1)
    .flatMap((chunk) => Array.from(decodePcm16LE(chunk)));
  const rms = Math.sqrt(samples.reduce((sum, sample) => sum + sample ** 2, 0) / samples.length);

  assert.ok(rms < 1200, `Expected alias rejection, got RMS ${rms}`);
});

test("downmixes stereo input to mono", () => {
  const sampleRate = 48000;
  const frameCount = Math.floor(sampleRate * 0.3);
  const left = new Float32Array(frameCount).fill(0.2);
  const right = new Float32Array(frameCount).fill(0.6);
  const chunks = [];
  const resampler = new StreamingPcmResampler({
    inputSampleRate: sampleRate,
    onChunk: (chunk) => chunks.push(chunk)
  });
  resampler.process([left, right]);

  const middleSamples = decodePcm16LE(chunks[1]);
  const mean = middleSamples.reduce((sum, sample) => sum + sample, 0) /
    middleSamples.length;
  assert.ok(Math.abs(mean - 13107) < 20);
});

test("emits silence while muted and discards a partial pre-mute chunk", () => {
  const chunks = [];
  const resampler = new StreamingPcmResampler({
    inputSampleRate: 48000,
    onChunk: (chunk) => chunks.push(chunk)
  });

  resampler.process([createSignal(48000, 0.06, 440)]);
  assert.equal(chunks.length, 0);
  resampler.setMuted(true);
  resampler.process([createSignal(48000, 0.24, 440)]);

  assert.ok(chunks.length >= 2);
  for (const chunk of chunks) {
    assert.equal(chunk.byteLength, 3200);
    assert.ok(decodePcm16LE(chunk).every((sample) => sample === 0));
  }
});

test("flush emits the final padded PCM chunk once and rejects later input", () => {
  const chunks = [];
  const input = createSignal(48000, 0.15, 440);
  const resampler = new StreamingPcmResampler({
    inputSampleRate: 48000,
    onChunk: (chunk) => chunks.push(chunk)
  });

  resampler.process([input]);
  assert.equal(chunks.length, 1);
  assert.equal(resampler.flush(), true);
  assert.equal(chunks.length, 2);
  assert.ok(chunks.every((chunk) => chunk.byteLength === 3200));
  assert.ok(resampler.flush() === false);
  resampler.process([input]);
  assert.equal(chunks.length, 2);
});

test("flush does not create audio for an empty stream", () => {
  const chunks = [];
  const resampler = new StreamingPcmResampler({
    inputSampleRate: 48000,
    onChunk: (chunk) => chunks.push(chunk)
  });

  assert.equal(resampler.flush(), false);
  assert.deepEqual(chunks, []);
});
