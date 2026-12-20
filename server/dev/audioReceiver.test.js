const assert = require("node:assert/strict");
const test = require("node:test");
const { registerTemporaryAudioReceiver } = require("./audioReceiver");

function createSocket(io, participant) {
  const handlers = new Map();
  const socket = {
    data: { participant },
    on(event, handler) {
      handlers.set(event, handler);
    },
    receive(event, payload) {
      handlers.get(event)(payload);
    },
    disconnect() {
      handlers.get("disconnect")();
    }
  };
  io.connectionHandler(socket);
  return socket;
}

function createIo() {
  return {
    on(event, handler) {
      if (event === "connection") {
        this.connectionHandler = handler;
      }
    }
  };
}

test("temporary receiver validates two speaker streams and logs metadata only", () => {
  const io = createIo();
  const receiver = registerTemporaryAudioReceiver(io);
  const sessionId = `receiver-test-${Date.now()}`;
  const dispatcher = createSocket(io, { sessionId, role: "dispatcher" });
  const citizen = createSocket(io, { sessionId, role: "citizen" });
  const logs = [];
  const originalLog = console.log;
  console.log = (message) => logs.push(message);

  try {
    dispatcher.receive("audio:start", { sessionId, speaker: "dispatcher" });
    citizen.receive("audio:start", { sessionId, speaker: "citizen" });
    dispatcher.receive("audio:start", { sessionId, speaker: "citizen" });
    for (const [speakerSocket, speaker] of [
      [dispatcher, "dispatcher"],
      [citizen, "citizen"]
    ]) {
      speakerSocket.receive("audio:chunk", {
        sessionId,
        speaker,
        sequence: 0,
        audio: new ArrayBuffer(3200)
      });
      speakerSocket.receive("audio:chunk", {
        sessionId,
        speaker,
        sequence: 1,
        audio: new ArrayBuffer(3200)
      });
      speakerSocket.receive("audio:end", { sessionId, speaker });
    }
    assert.equal(logs.length, 0);
    for (const socket of [dispatcher, citizen]) {
      socket.data.roomEndPending = true;
      socket.data.roomEndResult = {
        completion: "normal",
        reason: "normal",
        missingAudioEnd: []
      };
    }
    dispatcher.disconnect();
  } finally {
    console.log = originalLog;
  }

  const report = JSON.parse(logs[0]);
  assert.equal(report.completion, "normal");
  assert.equal(report.reason, "normal");
  assert.equal(report.rejectedMessages, 1);
  for (const speaker of ["dispatcher", "citizen"]) {
    assert.equal(report.speakers[speaker].chunks, 2);
    assert.equal(report.speakers[speaker].bytes, 6400);
    assert.equal(report.speakers[speaker].firstSequence, 0);
    assert.equal(report.speakers[speaker].lastSequence, 1);
    assert.equal(report.speakers[speaker].sequenceContinuous, true);
    assert.equal(report.speakers[speaker].invalidChunkSizes, 0);
    assert.equal(report.speakers[speaker].ended, true);
  }
  assert.equal(logs.join("").includes("ArrayBuffer"), false);
  assert.equal(receiver.getRejectedMessageCount(), 1);
});

test("reports a missing audio end after an unexpected disconnect", () => {
  const io = createIo();
  registerTemporaryAudioReceiver(io);
  const sessionId = `receiver-disconnect-${Date.now()}`;
  const dispatcher = createSocket(io, { sessionId, role: "dispatcher" });
  const citizen = createSocket(io, { sessionId, role: "citizen" });
  const logs = [];
  const originalLog = console.log;
  console.log = (message) => logs.push(message);

  try {
    dispatcher.receive("audio:start", { sessionId, speaker: "dispatcher" });
    citizen.receive("audio:start", { sessionId, speaker: "citizen" });
    dispatcher.disconnect();
  } finally {
    console.log = originalLog;
  }

  const report = JSON.parse(logs[0]);
  assert.equal(report.completion, "incomplete");
  assert.equal(report.reason, "unexpected_disconnect");
  assert.deepEqual(report.missingAudioEnd, ["dispatcher", "citizen"]);
  assert.equal(report.speakers.dispatcher.disconnected, true);
  assert.equal(report.speakers.citizen.ended, false);
  assert.equal(logs.join("").includes("ArrayBuffer"), false);
});

test("reports a new pair of streams after reconnecting within the same session", () => {
  const io = createIo();
  registerTemporaryAudioReceiver(io);
  const sessionId = `receiver-reconnect-${Date.now()}`;
  const oldDispatcher = createSocket(io, { sessionId, role: "dispatcher" });
  const oldCitizen = createSocket(io, { sessionId, role: "citizen" });
  const logs = [];
  const originalLog = console.log;
  console.log = (message) => logs.push(message);

  function sendChunks(socket, speaker, sequences) {
    for (const sequence of sequences) {
      socket.receive("audio:chunk", {
        sessionId,
        speaker,
        sequence,
        audio: new ArrayBuffer(3200)
      });
    }
  }

  try {
    oldDispatcher.receive("audio:start", { sessionId, speaker: "dispatcher" });
    oldCitizen.receive("audio:start", { sessionId, speaker: "citizen" });
    sendChunks(oldDispatcher, "dispatcher", [0, 1, 2]);
    sendChunks(oldCitizen, "citizen", [0, 1]);
    oldCitizen.receive("audio:end", { sessionId, speaker: "citizen" });
    oldDispatcher.disconnect();
    oldCitizen.disconnect();

    assert.equal(logs.length, 1);
    const firstReport = JSON.parse(logs[0]);
    assert.equal(firstReport.completion, "incomplete");
    assert.equal(firstReport.reason, "unexpected_disconnect");

    const dispatcher = createSocket(io, { sessionId, role: "dispatcher" });
    const citizen = createSocket(io, { sessionId, role: "citizen" });
    dispatcher.receive("audio:start", { sessionId, speaker: "dispatcher" });
    citizen.receive("audio:start", { sessionId, speaker: "citizen" });
    sendChunks(dispatcher, "dispatcher", [0, 1]);
    sendChunks(citizen, "citizen", [0, 1]);
    dispatcher.receive("audio:end", { sessionId, speaker: "dispatcher" });
    citizen.receive("audio:end", { sessionId, speaker: "citizen" });
    for (const socket of [dispatcher, citizen]) {
      socket.data.roomEndPending = true;
      socket.data.roomEndResult = {
        completion: "normal",
        reason: "normal",
        missingAudioEnd: []
      };
    }
    dispatcher.disconnect();

    assert.equal(logs.length, 2);
    const secondReport = JSON.parse(logs[1]);
    assert.equal(secondReport.sessionId, sessionId);
    assert.equal(secondReport.completion, "normal");
    assert.equal(secondReport.reason, "normal");
    assert.deepEqual(secondReport.missingAudioEnd, []);
    for (const speaker of ["dispatcher", "citizen"]) {
      assert.equal(secondReport.speakers[speaker].chunks, 2);
      assert.equal(secondReport.speakers[speaker].bytes, 6400);
      assert.equal(secondReport.speakers[speaker].firstSequence, 0);
      assert.equal(secondReport.speakers[speaker].lastSequence, 1);
      assert.equal(secondReport.speakers[speaker].sequenceContinuous, true);
      assert.equal(secondReport.speakers[speaker].invalidChunkSizes, 0);
      assert.equal(secondReport.speakers[speaker].ended, true);
    }
    assert.equal(logs.join("").includes("ArrayBuffer"), false);
  } finally {
    console.log = originalLog;
  }
});

test("waits for the end handshake before reporting a disconnected participant", () => {
  const io = createIo();
  registerTemporaryAudioReceiver(io);
  const sessionId = `receiver-ending-disconnect-${Date.now()}`;
  const dispatcher = createSocket(io, { sessionId, role: "dispatcher" });
  const citizen = createSocket(io, { sessionId, role: "citizen" });
  const logs = [];
  const originalLog = console.log;
  console.log = (message) => logs.push(message);

  try {
    dispatcher.receive("audio:start", { sessionId, speaker: "dispatcher" });
    citizen.receive("audio:start", { sessionId, speaker: "citizen" });
    dispatcher.data.roomEndPending = true;
    dispatcher.disconnect();
    assert.equal(logs.length, 0);
    citizen.receive("audio:end", { sessionId, speaker: "citizen" });
    citizen.data.roomEndPending = true;
    citizen.data.roomEndResult = {
      completion: "incomplete",
      reason: "participant_disconnected",
      missingAudioEnd: ["dispatcher"]
    };
    citizen.disconnect();
  } finally {
    console.log = originalLog;
  }

  const report = JSON.parse(logs[0]);
  assert.equal(report.completion, "incomplete");
  assert.equal(report.reason, "participant_disconnected");
  assert.deepEqual(report.missingAudioEnd, ["dispatcher"]);
  assert.equal(report.speakers.citizen.ended, true);
});

test("reports a pending end when every participant disconnects before room confirmation", async () => {
  const io = createIo();
  registerTemporaryAudioReceiver(io, { disconnectReportDelayMs: 5 });
  const sessionId = `receiver-pending-disconnect-${Date.now()}`;
  const dispatcher = createSocket(io, { sessionId, role: "dispatcher" });
  const citizen = createSocket(io, { sessionId, role: "citizen" });
  const logs = [];
  const originalLog = console.log;
  console.log = (message) => logs.push(message);

  try {
    dispatcher.receive("audio:start", { sessionId, speaker: "dispatcher" });
    citizen.receive("audio:start", { sessionId, speaker: "citizen" });
    dispatcher.data.roomEndPending = true;
    citizen.data.roomEndPending = true;
    dispatcher.disconnect();
    citizen.disconnect();
    await new Promise((resolve) => setTimeout(resolve, 20));
  } finally {
    console.log = originalLog;
  }

  const report = JSON.parse(logs[0]);
  assert.equal(report.completion, "incomplete");
  assert.equal(report.reason, "room_end_disconnected");
  assert.deepEqual(report.missingAudioEnd, ["dispatcher", "citizen"]);
});
