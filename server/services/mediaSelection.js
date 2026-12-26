const fs = require("node:fs");
const { isDeepStrictEqual } = require("node:util");
const {
  CATALOG_PATH, isValidCatalogItem, isCatalogMediaAvailable,
  isPrototypeDemoEnabled, hasNegation, isExcludedByDoNotMatch, createVisualMatchPayload
} = require("./visualMatchingService");

const { mediaForIntent } = require("./dispatcherIntents");

// Bind a choice to the exact validated result without exposing it on socket events.
const selections = new WeakMap();

function traceSelection(reason) {
  if (process.env.VISUAL_TRACE === "true") console.info("visual:selection", reason);
  return null;
}

function eligibleCatalog() {
  try {
    const { items } = JSON.parse(fs.readFileSync(CATALOG_PATH, "utf8"));
    const counts = new Map();
    for (const item of items) {
      counts.set(item?.id, (counts.get(item?.id) || 0) + 1);
    }
    return items.filter(item =>
      counts.get(item?.id) === 1 && isValidCatalogItem(item) &&
      item.id === item.id.trim() && (!item.demoOnly || isPrototypeDemoEnabled()) &&
      isCatalogMediaAvailable(item)
    );
  } catch {
    // Catalog failure must not prevent instruction detection or cancellation.
    traceSelection("catalog-read-failed");
    return [];
  }
}

function recordSelection(analysis, intent, catalog) {
  const id = mediaForIntent(intent);
  if (!id || analysis.status !== "MATCH") return;
  const item = catalog.find(entry => entry.id === id && entry.requiresDispatcherApproval === true);
  traceSelection(item ? "intent-eligible" : "intent-ineligible");
  if (item) selections.set(analysis, item);
}

function transferSelection(analysis, result) {
  const item = selections.get(analysis);
  if (!item || result.status !== "MATCH") return;
  // The handler reuses an active ID for the same wording with different punctuation.
  const wording = text => text.normalize("NFKC").trim().replace(/\s+/gu, " ")
    .replace(/[.!]+$/u, "").toLowerCase();
  if (wording(analysis.text) === wording(result.text)) selections.set(result, item);
  else traceSelection("transfer-mismatch");
}

function resolveSelection({ sessionId, instructionId, text }, result) {
  const selected = selections.get(result);
  if (!selected) return traceSelection("no-bound-selection");
  if (sessionId !== result.sessionId || instructionId !== result.instructionId ||
      text !== result.text) return traceSelection("instruction-mismatch");
  if (text.length > 500) return traceSelection("text-too-long");
  if (hasNegation(text)) return traceSelection("negation");

  const current = eligibleCatalog().find(item => item.id === selected.id);
  if (!current) return traceSelection("no-longer-eligible");
  if (!isDeepStrictEqual(current, selected)) return traceSelection("catalog-changed");
  if (isExcludedByDoNotMatch(current, text)) return traceSelection("catalog-exclusion");
  return createVisualMatchPayload(current, sessionId, instructionId);
}

module.exports = { eligibleCatalog, recordSelection, transferSelection, resolveSelection };
