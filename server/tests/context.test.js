const test = require("node:test");
const assert = require("node:assert/strict");

const {
  addMessage,
  getHistory,
  clearHistory
} = require("../services/contextService");

test("addMessage stores messages in order and returns the history length", () => {
  const sessionId = "add-message-session";

  assert.equal(addMessage(sessionId, "first transcript"), 1);
  assert.equal(addMessage(sessionId, { speaker: "caller", text: "second transcript" }), 2);
  assert.deepEqual(getHistory(sessionId), [
    "first transcript",
    { speaker: "caller", text: "second transcript" }
  ]);
});

test("conversation histories are isolated by sessionId", () => {
  addMessage("session-one", "first session");
  addMessage("session-two", "second session");

  assert.deepEqual(getHistory("session-one"), ["first session"]);
  assert.deepEqual(getHistory("session-two"), ["second session"]);
});

test("conversation history preserves transcript provenance", () => {
  const sessionId = "transcript-provenance-session";
  const message = {
    speaker: "dispatcher",
    text: "Please raise your hand.",
    transcriptIds: ["transcript-1", "transcript-2"],
    segments: [
      { transcriptId: "transcript-1", text: "Please raise" },
      { transcriptId: "transcript-2", text: "your hand." }
    ]
  };

  addMessage(sessionId, message);

  assert.deepEqual(getHistory(sessionId), [message]);
});

test("getHistory returns an empty array for an unknown session and a separate array", () => {
  const history = getHistory("unknown-session");
  history.push("must not be stored");

  assert.deepEqual(getHistory("unknown-session"), []);
});

test("clearHistory removes only the requested session and reports whether it existed", () => {
  addMessage("session-to-clear", "temporary");
  addMessage("session-to-keep", "preserved");

  assert.equal(clearHistory("session-to-clear"), true);
  assert.equal(clearHistory("session-to-clear"), false);
  assert.deepEqual(getHistory("session-to-clear"), []);
  assert.deepEqual(getHistory("session-to-keep"), ["preserved"]);
});

test("history operations require a non-empty sessionId", () => {
  assert.throws(() => addMessage("", "message"), {
    name: "TypeError",
    message: "sessionId must be a non-empty string"
  });
  assert.throws(() => getHistory("  "), {
    name: "TypeError",
    message: "sessionId must be a non-empty string"
  });
  assert.throws(() => clearHistory(undefined), {
    name: "TypeError",
    message: "sessionId must be a non-empty string"
  });
});

test("addMessage requires a message", () => {
  assert.throws(() => addMessage("missing-message-session"), {
    name: "TypeError",
    message: "message is required"
  });
});
