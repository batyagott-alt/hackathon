"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { createInstructionCoordinator } = require("../services/instructionCoordinator");
const { handleTranscript, cleanupSession } = require("../services/transcriptHandler");
const { resolveSelection } = require("../services/mediaSelection");

test("grounded CPR and locator proposals require approval before rendering", async t => {
  const { subscribeToVisualCallEvents } = await import("../../client/src/services/visualCallEvents.js");
  const { createServer } = await import("../../client/node_modules/vite/dist/node/index.js");
  const vite = await createServer({
    root: require("node:path").resolve(__dirname, "../../client"),
    configFile: false, server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true }, appType: "custom"
  });
  t.after(() => vite.close());
  const { default: Guide } = await vite.ssrLoadModule("/src/components/VisualGuide.jsx");
  const { createElement } = require("../../client/node_modules/react");
  const { renderToStaticMarkup } = require("../../client/node_modules/react-dom/server");
  process.env.ADAPTION_API_KEY = "fixture";
  process.env.ADAPTION_MODEL = "fixture";
  const cpr = "START_CPR_OR_CHEST_COMPRESSIONS";
  const locate = "LOCATE_NEARBY_AED";
  const cases = [
    ["Start CPR.", "cpr", cpr],
    ["Begin CPR.", "cpr", cpr],
    ["Start chest compressions.", "cpr", cpr],
    ["Find a defibrillator.", "aed-locator", locate],
    ["Search for a defibrillator.", "aed-locator", locate],
    ["Search defibrillator", "aed-locator", locate],
    ["Do not search defibrillator.", null],
    ["Locate the nearest AED.", "aed-locator", locate],
    ["Do not start CPR.", null],
    ["Do not find a defibrillator.", null],
    ["Find an AED.", "aed-locator", locate],
    ["Start CPR.", null, cpr, false]
  ];
  for (const [index, [text, expected, intent = "NONE", demo = true]] of cases.entries()) {
    process.env.VISUAL_PROTOTYPE_DEMO_MODE = String(demo);
    const sessionId = "fixture-" + index;
    const transcriptId = "t" + index;
    const sockets = { dispatcher: new EventEmitter(), citizen: new EventEmitter() };
    let proposal, display, requestText;
    subscribeToVisualCallEvents(sockets.dispatcher, sessionId, "dispatcher", {
      onProposal: value => { proposal = value; }
    });
    subscribeToVisualCallEvents(sockets.citizen, sessionId, "citizen", {
      onDisplay: value => { display = value; }
    });
    global.fetch = async (_, options) => {
      requestText = JSON.parse(JSON.parse(options.body).messages[1].content).conversation.at(-1).text;
      const result = text.startsWith("Do not")
        ? { status: "NO_MATCH", text: null, transcriptIds: [], intent: "NONE" }
        : { status: "MATCH", text, transcriptIds: [transcriptId], intent };
      return Response.json({ choices: [{ message: { content: JSON.stringify(result) } }] });
    };
    const coordinator = createInstructionCoordinator({
      handleTranscript, cleanupTranscriptSession: cleanupSession,
      matchVisualInstruction: resolveSelection, getRoomStatus: () => "active",
      allowUnreviewedMedicalPrototypes: demo,
      emitToRole: (_, role, event, payload, deliver) =>
        deliver() && sockets[role].emit(event, payload)
    });
    const start = performance.now();
    const result = await coordinator.processTranscript({
      sessionId, transcriptId, speaker: "dispatcher", text, language: "en",
      isFinal: true, speechFinal: true, confidence: null, timestamp: Date.now()
    });
    const pending = performance.now();
    assert.equal(requestText, text);
    assert.equal(display, undefined);
    assert.equal(proposal?.mediaId ?? null, expected, text);
    if (expected) {
      assert.equal(result.visualStatus, "pending");
      assert.equal(proposal.requiresDispatcherApproval, true);
      await coordinator.approve(sessionId, proposal.instructionId);
      const approved = performance.now();
      assert.equal(display.mediaId, expected);
      const html = renderToStaticMarkup(createElement(Guide, { media: display }));
      assert.ok(html.includes(expected === "cpr" ? 'src="/media/animations/cpr.svg"' : 'href="https://defi.co.il/"'));
      assert.ok(html.includes(expected === "cpr" ? "Unreviewed prototype" : "Open AED locator"));
      t.diagnostic([text, "proposal/approve/render ms", ...[pending-start, approved-pending, performance.now()-approved].map(n => n.toFixed(2))].join(" "));
    }
    cleanupSession(sessionId);
  }
});

test("a repeated active instruction can recover a missing visual without repeating audio publication", async t => {
  process.env.ADAPTION_API_KEY = "fixture";
  process.env.ADAPTION_MODEL = "fixture";
  process.env.VISUAL_PROTOTYPE_DEMO_MODE = "true";
  const sessionId = "repeat";
  t.after(() => cleanupSession(sessionId));
  let publications = 0;
  const events = [];
  const coordinator = createInstructionCoordinator({
    handleTranscript, cleanupTranscriptSession: cleanupSession,
    matchVisualInstruction: resolveSelection, getRoomStatus: () => "active",
    allowUnreviewedMedicalPrototypes: true,
    onInstructionResult: () => { publications++; },
    emitToRole: (_, role, event, payload) => { events.push({ role, event, payload }); }
  });
  const samples = ["Start tpr star cpr", "Start. Start CPR. You know that?", "Start CPR."];
  const statuses = [];
  for (const [i, text] of samples.entries()) {
    const transcriptId = "t" + i;
    global.fetch = async () => {
      const result = i === 0
        ? { status: "NO_MATCH", text: null, transcriptIds: [], intent: "NONE" }
        : { status: "MATCH", text: "Start CPR.", transcriptIds: [transcriptId], intent: i === 1 ? "OTHER" : "START_CPR_OR_CHEST_COMPRESSIONS" };
      return Response.json({ choices: [{ message: { content: JSON.stringify(result) } }] });
    };
    const result = await coordinator.processTranscript({
      sessionId, transcriptId, speaker: "dispatcher", text, language: "en",
      isFinal: true, speechFinal: true, confidence: [0.94, 0.79, 0.97][i], timestamp: Date.now()
    });
    statuses.push(result.visualStatus ?? result.status);
  }
  assert.deepEqual(statuses, ["NO_MATCH", "no-match", "pending"]);
  assert.equal(publications, 1);
  assert.equal(events.at(-1).event, "visual:proposal");
  assert.equal(events.at(-1).payload.mediaId, "cpr");
  assert.equal(events.at(-1).role, "dispatcher");
  assert.ok(!events.some(entry => entry.event === "visual:display"));
});
