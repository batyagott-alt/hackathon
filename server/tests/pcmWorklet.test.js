"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const test = require("node:test");

function createProcessor() {
  let Processor;
  const source = fs.readFileSync(
    path.resolve(__dirname, "../../client/public/pcm-worklet.js"),
    "utf8"
  );
  class MockAudioWorkletProcessor {
    constructor() {
      this.messages = [];
      this.port = {
        onmessage: null,
        postMessage: (message) => this.messages.push(message)
      };
    }
  }
  vm.runInNewContext(source, {
    AudioWorkletProcessor: MockAudioWorkletProcessor,
    sampleRate: 48000,
    registerProcessor(name, registeredProcessor) {
      assert.equal(name, "pcm-resampler");
      Processor = registeredProcessor;
    }
  });
  return new Processor({
    processorOptions: { targetRate: 16000, chunkSamples: 1600 }
  });
}

function processBlocks(processor, samples, blockSize) {
  for (let offset = 0; offset < samples.length; offset += blockSize) {
    processor.process([[
      samples.slice(offset, Math.min(offset + blockSize, samples.length))
    ]]);
  }
  return processor.messages
    .filter((message) => message.type === "chunk")
    .map((message) => Buffer.from(message.audio));
}

test("AudioWorklet continuously resamples to one 100ms PCM16-LE chunk", () => {
  const samples = Float32Array.from(
    { length: 4800 },
    (_, index) => Math.sin((index / 48000) * Math.PI * 2 * 440) * 0.5
  );
  const oneBlock = processBlocks(createProcessor(), samples, samples.length);
  const callbackBlocks = processBlocks(createProcessor(), samples, 128);

  assert.equal(oneBlock.length, 1);
  assert.equal(oneBlock[0].length, 3200);
  assert.deepEqual(callbackBlocks, oneBlock);
});

test("AudioWorklet retains silent input as signed 16-bit little-endian PCM", () => {
  const samples = new Float32Array(4800);
  const [chunk] = processBlocks(createProcessor(), samples, 128);

  assert.equal(chunk.length, 3200);
  assert.ok(chunk.every((byte) => byte === 0));
});

test("AudioWorklet pads the last fragment and signals a completed flush", () => {
  const processor = createProcessor();
  processor.process([[new Float32Array(500).fill(0.5)]]);
  processor.port.onmessage({ data: { type: "flush" } });

  const chunkMessage = processor.messages.find((message) => message.type === "chunk");
  assert.ok(chunkMessage);
  const chunk = Buffer.from(chunkMessage.audio);
  assert.equal(chunk.length, 3200);
  assert.equal(chunk.readInt16LE(0), 16383);
  assert.ok(processor.messages.some((message) => message.type === "flushed"));
});
