const express = require("express");
const { matchVisualInstruction } = require("../services/visualMatchingService");

const router = express.Router();
const MAX_ID_LENGTH = 128;
const MAX_TEXT_LENGTH = 500;

function createVisualMatchingRouter({
  matchVisualInstruction: matchInstruction = matchVisualInstruction
} = {}) {
  const router = express.Router();

  router.post("/", async (req, res) => {
    const { sessionId, instructionId, text } = req.body ?? {};

    if (
      typeof sessionId !== "string" ||
      sessionId.trim() === "" ||
      sessionId.length > MAX_ID_LENGTH ||
      typeof instructionId !== "string" ||
      instructionId.trim() === "" ||
      instructionId.length > MAX_ID_LENGTH ||
      typeof text !== "string" ||
      text.trim() === "" ||
      text.length > MAX_TEXT_LENGTH
    ) {
      return res.status(400).json({
        error: "יש לשלוח מזהי שיחה והנחיה תקינים וטקסט שאורכו עד 500 תווים.",
      });
    }

    try {
      const result = await matchInstruction({
        sessionId,
        instructionId,
        text,
      });
      if (
        result &&
        (result.requiresDispatcherApproval !== false ||
          result.medicalReviewStatus !== "not_medical_instruction")
      ) {
        return res.json(null);
      }
      return res.json(result);
    } catch (error) {
      console.error("Visual matching request failed:", error);
      return res.status(500).json({
        error: "שירות ההתאמה אינו זמין כרגע. נסו שוב בעוד רגע.",
      });
    }
  });

  return router;
}

module.exports = createVisualMatchingRouter();
module.exports.createVisualMatchingRouter = createVisualMatchingRouter;
