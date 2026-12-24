const fs = require("node:fs");
const { isDeepStrictEqual } = require("node:util");
const {
  CATALOG_PATH, getCatalogFeatures, isValidCatalogItem, isCatalogMediaAvailable,
  isPrototypeDemoEnabled, hasNegation, isExcludedByDoNotMatch, createVisualMatchPayload
} = require("./visualMatchingService");

// Bind a choice to the exact validated result without exposing it on socket events.
const selections = new WeakMap();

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
    return [];
  }
}

function describeMedia(item) {
  const { id, doNotMatch, doNotUseFor, adultOnly } = item;
  return { id, ...getCatalogFeatures(item), doNotMatch, doNotUseFor, adultOnly };
}

function recordSelection(analysis, mediaId, catalog) {
  const item = catalog.find(entry => entry.id === mediaId);
  if (item && analysis.status === "MATCH") selections.set(analysis, item);
}

function transferSelection(analysis, result) {
  const item = selections.get(analysis);
  if (item && result.status === "MATCH" && result.text === analysis.text) {
    selections.set(result, item);
  }
}

function resolveSelection({ sessionId, instructionId, text }, result) {
  const selected = selections.get(result);
  if (!selected || sessionId !== result.sessionId || instructionId !== result.instructionId ||
      text !== result.text || text.length > 500 || hasNegation(text)) return null;

  const current = eligibleCatalog().find(item => item.id === selected.id);
  if (!isDeepStrictEqual(current, selected) || isExcludedByDoNotMatch(current, text)) return null;
  return createVisualMatchPayload(current, sessionId, instructionId);
}

module.exports = { eligibleCatalog, describeMedia, recordSelection, transferSelection, resolveSelection };
