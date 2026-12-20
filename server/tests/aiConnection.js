const path = require("node:path");
require("dotenv").config({ path: path.resolve(__dirname, "..", ".env"), quiet: true });

const { sendToAI } = require("../services/aiService");

async function main() {
  const answer = await sendToAI([
    {
      role: "user",
      content: "Hello. Answer briefly in English: What is the capital of France?"
    }
  ]);

  if (answer.trim() === "") {
    throw new Error("Adaption API returned an empty answer");
  }

  console.log("Connection successful. Model response:", answer);
}

main().catch((error) => {
  console.error("Connection test failed:", error.message);
  process.exitCode = 1;
});
