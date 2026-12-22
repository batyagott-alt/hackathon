import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { StreamingPcmResampler } from "../../public/worklets/streamingPcmResampler.js";

const processorPath = fileURLToPath(
  new URL("../../public/worklets/pcm16kProcessor.js", import.meta.url)
);

function createProcessor() {
  let Processor;
  const messages = [];
  class MockAudioWorkletProcessor {
    constructor() {
      this.port = {
        onmessage: null,
        postMessage: (message) => messages.push(message)
      };
    }
  }
  const source = fs.readFileSync(processorPath, "utf8")
    .replace(/^import .*?;\r?\n/m, "");
  vm.runInNewContext(source, {
    AudioWorkletProcessor: MockAudioWorkletProcessor,
    sampleRate: 48000,
    StreamingPcmResampler,
    registerProcessor(name, registeredProcessor) {
      assert.equal(name, "pcm16k-processor");
      Processor = registeredProcessor;
    }
  });
  return { processor: new Processor({ processorOptions: {} }), messages };
}

function processSamples(processor, length) {
  processor.process(
    [[new Float32Array(length).fill(0.25)]],
    [[]]
  );
}

test("worklet retains ordered chunks while the main thread is consuming one", () => {
  const { processor, messages } = createProcessor();
  processSamples(processor, 28800);

  const chunks = messages.filter((message) => message.sequence !== undefined);
  assert.equal(chunks[0].sequence, 0);
  assert.deepEqual(
    Array.from(processor.pendingChunks, (chunk) => chunk.sequence),
    [1, 2, 3, 4]
  );
  assert.equal(messages.some((message) => message.type === "overflow"), false);

  processor.port.onmessage({ data: { type: "chunk-consumed", sequence: 0 } });
  const nextChunk = messages.filter((message) => message.sequence !== undefined).at(-1);
  assert.equal(nextChunk.sequence, 1);
});

test("worklet reports overflow instead of silently losing PCM beyond its bound", () => {
  const { processor, messages } = createProcessor();
  processSamples(processor, 57600);

  assert.equal(processor.pendingChunks.length, 8);
  assert.ok(messages.some((message) => message.type === "overflow"));
  const messageCount = messages.length;
  processor.port.onmessage({ data: { type: "chunk-consumed", sequence: 0 } });
  assert.equal(messages.length, messageCount);
});

test("worklet flush sends padded final PCM and signals completion after consumption", () => {
  const { processor, messages } = createProcessor();
  processSamples(processor, 500);
  processor.port.onmessage({ data: { type: "flush" } });

  const [chunk] = messages.filter((message) => message.sequence !== undefined);
  assert.equal(chunk.sequence, 0);
  assert.equal(chunk.audio.byteLength, 3200);
  assert.equal(messages.some((message) => message.type === "flushed"), false);

  processor.port.onmessage({ data: { type: "chunk-consumed", sequence: 0 } });
  assert.equal(messages.at(-1).type, "flushed");
});
