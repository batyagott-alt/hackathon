const { test } = require("node:test");
const assert = require("node:assert/strict");
const { wordErrors, evaluate } = require("../dev/compareEndpointing");

test("endpointing comparison counts deletions and ignores punctuation in both languages", () => {
  assert.equal(wordErrors("Do not open", "do open."), 1 / 3);
  assert.equal(wordErrors("אל תפתחי", "תפתחי!"), 0.5);
  assert.equal(wordErrors("אל תפתחי", "אל תפתחי."), 0);
});

test("a positive match inside a split negation fails even if cancelled later", async () => {
  for (const [language, parts] of [["en", ["Do not", "open the door"]], ["he", ["אל", "תפתחי את הדלת"]]]) {
    const segments = parts.map(text => ({ text, speechFinal: true }));
    const services = {
      handleTranscript: async ({ text }) => text === parts[1]
        ? { status: "MATCH", text } : { status: "INCOMPLETE" },
      cleanupSession() {},
      getBestVisualMatch: async () => ({ id: "open-door" })
    };
    assert.equal((await evaluate([...segments, {text: "cancel", speechFinal: true}], language, null,
      { ...services, handleTranscript: s => s.text === "cancel" ? { status: "CANCELLED" } : services.handleTranscript(s) })).passed, false);
    assert.equal((await evaluate([segments[1]], language, "open-door", services)).passed, true);
    assert.equal((await evaluate([], language, null, services)).passed, false);
  }
});
