const path = require("path");
require("dotenv").config({
  path: path.resolve(__dirname, "..", ".env"),
  quiet: true
});

const MODELS_URL = "https://api.prod.adaptionlabs.ai/api/v1/models?type=hosted";

function printModelsTable(models) {
  if (models.length === 0) {
    console.log("No hosted models are available for this API key.");
    return;
  }

  const headers = ["Model ID", "Display name"];
  const rows = models.map((model) => [
    model.id,
    typeof model.display_name === "string" && model.display_name
      ? model.display_name
      : "-"
  ]);
  const widths = headers.map((header, index) =>
    Math.max(header.length, ...rows.map((row) => row[index].length))
  );
  const border = `+${widths.map((width) => "-".repeat(width + 2)).join("+")}+`;
  const formatRow = (row) =>
    `| ${row.map((cell, index) => cell.padEnd(widths[index])).join(" | ")} |`;

  console.log(border);
  console.log(formatRow(headers));
  console.log(border);
  for (const row of rows) {
    console.log(formatRow(row));
  }
  console.log(border);
}

async function listHostedModels() {
  const apiKey = process.env.ADAPTION_API_KEY;
  if (typeof apiKey !== "string" || apiKey.trim() === "") {
    throw new Error("ADAPTION_API_KEY is not configured in server/.env");
  }

  const response = await fetch(MODELS_URL, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      Accept: "application/json"
    }
  });

  if (!response.ok) {
    throw new Error(
      `Adaption model-list request failed with HTTP ${response.status}. Check the endpoint and API key permissions.`
    );
  }

  let result;
  try {
    result = await response.json();
  } catch {
    throw new Error("Adaption returned an invalid JSON response.");
  }

  if (
    !result ||
    typeof result !== "object" ||
    !Array.isArray(result.data) ||
    !result.data.every(
      (model) =>
        model &&
        typeof model.id === "string" &&
        model.id.trim() !== ""
    )
  ) {
    throw new Error("Adaption returned an unexpected model-list response.");
  }

  printModelsTable(result.data);
}

if (require.main === module) {
  listHostedModels().catch((error) => {
    console.error(`Unable to list Adaption models: ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = { listHostedModels };
