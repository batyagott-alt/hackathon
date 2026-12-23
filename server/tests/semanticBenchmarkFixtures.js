const CATALOG = require("./fixtures/semanticBenchmarkCatalog.json");
const CASES = require("./fixtures/semanticBenchmarkCases.json");

function validateFixtures() {
  if (CATALOG.items.length !== 20) {
    throw new Error(`Expected 20 catalog items; received ${CATALOG.items.length}.`);
  }
  if (CASES.length !== 40) {
    throw new Error(`Expected 40 test cases; received ${CASES.length}.`);
  }

  const itemIds = new Set(CATALOG.items.map((item) => item.id));
  const testIds = new Set(CASES.map((testCase) => testCase.id));
  if (itemIds.size !== CATALOG.items.length || testIds.size !== CASES.length) {
    throw new Error("Benchmark catalog and case IDs must be unique.");
  }
  if (CASES.some((testCase) => !testCase.language || !testCase.text)) {
    throw new Error("Every benchmark case needs a language and input text.");
  }
  if (
    CASES.some(
      (testCase) =>
        testCase.expectedMediaId !== null &&
        !itemIds.has(testCase.expectedMediaId),
    )
  ) {
    throw new Error("A benchmark case refers to an unknown expected media ID.");
  }
}

module.exports = { CASES, CATALOG, validateFixtures };
