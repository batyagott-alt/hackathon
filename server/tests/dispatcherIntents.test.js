"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { responseFormat, mediaForIntent } = require("../services/dispatcherIntents");
const { eligibleCatalog, recordSelection, transferSelection, resolveSelection } = require("../services/mediaSelection");
const { items } = require("../data/mediaCatalog.json");

test("the schema maps each action once and only to eligible approval-gated media", t => {
  const previous = process.env.VISUAL_PROTOTYPE_DEMO_MODE;
  t.after(() => {
    if (previous === undefined) delete process.env.VISUAL_PROTOTYPE_DEMO_MODE;
    else process.env.VISUAL_PROTOTYPE_DEMO_MODE = previous;
  });
  const vocabulary = responseFormat.json_schema.schema.properties.intent.enum;
  const intents = vocabulary.filter(key => !["OTHER", "NONE"].includes(key));
  assert.equal(intents.length, 28);
  assert.deepEqual(intents.map(mediaForIntent).sort(), items.map(i => i.id).sort());
  for (const key of ["OTHER", "NONE", "constructor", "cpr", null, ["WASH_HANDS"]]) {
    assert.equal(mediaForIntent(key), null);
  }

  process.env.VISUAL_PROTOTYPE_DEMO_MODE = "true";
  const catalog = eligibleCatalog();
  const bound = intents.map(intent => {
    const analysis = { status: "MATCH", text: "fixture" };
    const result = { ...analysis, sessionId: "test", instructionId: intent };
    recordSelection(analysis, intent, catalog);
    transferSelection(analysis, result);
    const media = resolveSelection(result, result);
    assert.equal(media?.mediaId, mediaForIntent(intent), intent);
    assert.equal(media.requiresDispatcherApproval, true);
    return result;
  });
  process.env.VISUAL_PROTOTYPE_DEMO_MODE = "false";
  for (const result of bound) {
    const media = resolveSelection(result, result);
    if (result.instructionId === "LOCATE_NEARBY_AED") {
      assert.equal(media.mediaUrl, "https://defi.co.il/");
    } else {
      assert.equal(media, null);
    }
  }
});
