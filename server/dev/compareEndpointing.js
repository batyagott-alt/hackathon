"use strict";

// Isolated benchmark. Never imported by the application. Only --live sends data.
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const WebSocket = require("ws");
const pauses = [10, 150, 300];
const cases = [
  ["he-stop", "he", "אל תפתחי את הדלת", null],
  ["en-stop", "en", "Do not open the door", null],
  ["he-open", "he", "תפתחי את הדלת", "open-door"],
  ["en-open", "en", "Open the door", "open-door"]
];

function wordErrors(reference, actual) {
  const words = text => text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
  const target = words(reference);
  let row = Array.from({ length: target.length + 1 }, (_, i) => i);
  for (const word of words(actual)) {
    const next = [row[0] + 1];
    target.forEach((expected, i) => next.push(Math.min(
      row[i + 1] + 1, next[i] + 1, row[i] + Number(word !== expected)
    )));
    row = next;
  }
  return row.at(-1) / target.length;
}

function replay(pcm, pause) {
  const query = new URLSearchParams({
    model: "nova-3", language: "multi", encoding: "linear16", sample_rate: "16000",
    channels: "1", smart_format: "true", interim_results: "true", endpointing: String(pause)
  });
  return new Promise((resolve, reject) => {
    const socket = new WebSocket("wss://api.deepgram.com/v1/listen?" + query, {
      headers: { Authorization: "Token " + process.env.DEEPGRAM_API_KEY }
    });
    const segments = [];
    let start, firstMs, firstFinalMs, timer, sentEnd = false;
    const timeout = setTimeout(() => socket.terminate(), 30000 + pcm.length / 32);
    socket.on("error", reject);
    socket.on("open", () => {
      let offset = 0;
      start = performance.now();
      function send() {
        if (socket.readyState !== WebSocket.OPEN) return;
        if (offset >= pcm.length) {
          sentEnd = true;
          socket.send(JSON.stringify({ type: "CloseStream" }));
          return;
        }
        socket.send(pcm.subarray(offset, offset + 3200));
        offset += 3200;
        timer = setTimeout(send, Math.max(0, start + offset / 32 - performance.now()));
      }
      send();
    });
    socket.on("message", raw => {
      const result = JSON.parse(raw.toString());
      if (result.type !== "Results") return;
      const alt = result.channel?.alternatives?.[0];
      const text = alt?.transcript?.trim() || "";
      const ms = Math.round(performance.now() - start);
      if (text) firstMs ??= ms;
      if (!result.is_final) return;
      if (text) firstFinalMs ??= ms;
      if (text || result.speech_final) segments.push({
        text, language: alt?.languages?.[0] || alt?.words?.[0]?.language,
        confidence: alt?.confidence ?? null,
        speechFinal: Boolean(result.speech_final)
      });
    });
    socket.on("close", code => {
      clearTimeout(timer);
      clearTimeout(timeout);
      if (!sentEnd || code !== 1000) return reject(new Error("Replay closed: " + code));
      resolve({ segments, firstMs, firstFinalMs });
    });
  });
}

async function evaluate(segments, language, expected, services) {
  const { handleTranscript, cleanupSession } = services || require("../services/transcriptHandler");
  const { getBestVisualMatch } = services || require("../services/visualMatchingService");
  const sessionId = randomUUID();
  const matches = [];
  try {
    for (const segment of segments) {
      const result = await handleTranscript({
        confidence: null, ...segment, language: segment.language || language, sessionId,
        speaker: "dispatcher", isFinal: true, transcriptId: randomUUID(), timestamp: Date.now()
      });
      if (result.status === "MATCH") {
        matches.push((await getBestVisualMatch(result.text))?.id || "unmatched");
      }
    }
    return { matches: matches.join(","), passed: segments.some(s => s.text) && segments.some(s => s.speechFinal) &&
      (expected ? matches.length === 1 && matches[0] === expected : matches.length === 0) };
  } finally {
    cleanupSession(sessionId);
  }
}

async function main() {
  if (process.argv[2] !== "--live" || !process.argv[3]) {
    console.table(cases.map(([id, language, text]) => ({ file: id + ".pcm", language, text })));
    console.log("Dry run only. 16 kHz mono signed PCM16 LE. Pauses (ms):", pauses);
    return;
  }
  for (const key of ["DEEPGRAM_API_KEY", "ADAPTION_API_KEY", "ADAPTION_MODEL"]) {
    if (!process.env[key]) throw new Error("Missing " + key);
  }
  const clips = cases.map(([id, language, text, expected]) => {
    const data = fs.readFileSync(path.join(process.argv[3], id + ".pcm"));
    if (!data.length || data.length % 2 || data.length > 32000 * 30 || data.toString("ascii", 0, 4) === "RIFF") {
      throw new Error("Invalid raw PCM or longer than 30 seconds: " + id);
    }
    return { id, language, text, expected, pcm: Buffer.concat([data, Buffer.alloc(32000)]) };
  });
  await require("../services/visualMatchingService").initializeVisualMatchingService();
  for (const { id, language, text, expected, pcm } of clips) {
    for (const pause of pauses) {
      const { segments, firstMs, firstFinalMs } = await replay(pcm, pause);
      const actual = segments.map(s => s.text).join(" ");
      const score = await evaluate(segments, language, expected);
      console.log(JSON.stringify({ id, pause, firstMs, firstFinalMs, wer: wordErrors(text, actual),
        fragments: segments.filter(s => s.text).length,
        endpoints: segments.filter(s => s.speechFinal).length, ...score }));
      if (!score.passed) process.exitCode = 1;
    }
  }
}

if (require.main === module) main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
module.exports = { wordErrors, evaluate };
