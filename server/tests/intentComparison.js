"use strict";

// Opt in with node --env-file=.env tests/intentComparison.js <preserved-server-directory>
// Synthetic inputs only. One classification per case per version, no live rooms.
const path = require("node:path");
const cases = [
  ["aed-typo", "Look up the closest defibrilator around here.", "aed-locator"],
  ["access-he", "פתחו בבקשה את דלת הכניסה לצוות שלנו.", "open-door"],
  ["abbreviation", "Go ahead with C P R now.", "cpr"],
  ["hygiene", "Give both your hands a good wash please.", "wash-hands"],
  ["signal-he", "תסמנו לאמבולנס המתקרב איפה לעצור.", "guide-ambulance"],
  ["location", "Send me a pin showing where you are right now.", "share-location"],
  ["ppe-typo", "Slip those exam glovs on.", "put-on-gloves"],
  ["context-he", "תביאו אותו לכאן.", "aed", "מצאתי את הדפיברילטור בלובי."],
  ["space", "Clear a little room so our crew can get through.", "make-space"],
  ["question", "Have you already pulled on those gloves?", null],
  ["negation-he", "אל תתחילו עכשיו בעיסויי חזה.", null],
  ["hypothetical", "If I were to ask you to open the entrance, would you be able to?", null],
  ["unrelated", "The elevator was serviced last Tuesday.", null],
  ["ambiguous", "Do that thing with it.", null],
  ["prohibition", "Don't look for the nearest A E D.", null],
  ["unsupported", "Write the apartment number on paper.", null, null, "MATCH"]
];

async function compare() {
  if (!process.argv[2] || !process.env.ADAPTION_API_KEY) throw Error("Provide baseline and API configuration");
  process.env.VISUAL_PROTOTYPE_DEMO_MODE = "true";
  const versions = [path.resolve(process.argv[2]), path.resolve(__dirname, "..")].map(root => ({
    ...require(path.join(root, "services/transcriptHandler")),
    ...require(path.join(root, "services/mediaSelection"))
  }));
  const rows = [];
  const offset = Number(process.argv[3] || 0);
  for (const [i, [name, text, expected, prior, status = expected ? "MATCH" : "NO_MATCH"]] of cases.entries()) {
    for (const v of i % 2 ? [1, 0] : [0, 1]) {
      if (2 * i + (v === i % 2 ? 0 : 1) < offset) continue;
      const api = versions[v];
      const sessionId = "comparison-" + i;
      const submit = (speaker, words) => api.handleTranscript({
        sessionId, speaker, text: words, transcriptId: speaker + i, timestamp: Date.now(),
        language: name.endsWith("-he") ? "he" : "en", confidence: null, isFinal: true, speechFinal: true
      });
      if (prior) await submit("citizen", prior);
      const start = performance.now();
      let actual = null, outcome;
      try {
        const result = await submit("dispatcher", text);
        outcome = result.status;
        if (outcome === "MATCH") actual = api.resolveSelection(result, result)?.mediaId ?? null;
      } catch (e) {
        outcome = e.code || e.name;
        if (e.status) outcome += "-" + e.status;
      } finally { api.cleanupSession(sessionId); }
      const row = { name, v, outcome, actual, correct: actual === expected && outcome === status,
        wrongVisual: Boolean(actual && actual !== expected), ms: Math.round(performance.now() - start) };
      rows.push(row);
      console.log(JSON.stringify(row));
      if (/^API_ERROR|RATE_LIMITED|CONFIGURATION_ERROR/.test(outcome)) {
        throw Error("Provider rejected request. Resume after cooldown at offset " + (offset + rows.length - 1));
      }
      await new Promise(resolve => setTimeout(resolve, 1500));
    }
  }
  if (offset) return;
  for (const v of [0, 1]) {
    const r = rows.filter(x => x.v === v);
    const ms = r.map(x => x.ms).sort((a,b) => a-b);
    console.log({ v, correct: r.filter(x => x.correct).length, wrongVisuals: r.filter(x => x.wrongVisual).length,
      median: (ms[7]+ms[8])/2, mean: ms.reduce((a,b)=>a+b)/ms.length });
  }
}

if (require.main === module) compare().catch(e => { console.error(e.message); process.exitCode = 1; });
