const assert = require("node:assert/strict");
const http = require("node:http");
const { test } = require("node:test");
const express = require("express");
const { createVisualMatchingRouter } = require("../routes/visualMatchingRoute");

function postVisualMatch(port, text) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({
      sessionId: "route-test",
      instructionId: text,
      text
    });
    const request = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: "/api/visual-matching",
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body)
        }
      },
      (response) => {
        let responseBody = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => {
          responseBody += chunk;
        });
        response.on("end", () => resolve(JSON.parse(responseBody)));
      }
    );
    request.on("error", reject);
    request.end(body);
  });
}

test("standalone matching never returns medical or dispatcher-required visuals", async (t) => {
  const app = express();
  app.use(express.json());
  app.use(
    "/api/visual-matching",
    createVisualMatchingRouter({
      async matchVisualInstruction({ text }) {
        const requiresDispatcherApproval = text !== "legacy-demo";
        const medicalReviewStatus =
          text === "medical" ? "unreviewed_prototype" : "not_medical_instruction";
        return {
          sessionId: "route-test",
          instructionId: text,
          mediaId: text,
          mediaUrl: `/media/animations/${text}.svg`,
          mediaType: "animation",
          requiresDispatcherApproval,
          medicalReviewStatus,
          similarityScore: 0.9
        };
      }
    })
  );
  const server = http.createServer(app);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const port = server.address().port;
  assert.equal(await postVisualMatch(port, "medical"), null);
  assert.equal(await postVisualMatch(port, "open-door"), null);
  assert.equal(
    (await postVisualMatch(port, "legacy-demo")).mediaId,
    "legacy-demo"
  );
});
