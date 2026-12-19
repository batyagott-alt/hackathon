const path = require("path");
require("dotenv").config({
  path: path.resolve(__dirname, "..", ".env"),
  quiet: true
});

const { addMessage, clearHistory } = require("../services/contextService");
const { detectInstruction } = require("../services/aiService");

async function main() {
  const sessionId = `instruction-demo-${Date.now()}`;

  try {
    addMessage(sessionId, {
      speaker: "caller",
      text: "I am standing near the entrance."
    });
    addMessage(sessionId, {
      speaker: "dispatcher",
      text: "Please point to the door."
    });

    const proposal = await detectInstruction(sessionId);
    console.log("Proposed media match:", JSON.stringify(proposal));
  } finally {
    clearHistory(sessionId);
  }
}

main().catch((error) => {
  console.error("Instruction detection integration test failed:", error.message);
  process.exitCode = 1;
});
