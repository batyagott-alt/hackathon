const { randomUUID } = require("node:crypto");
const express = require("express");
const {
  cleanupSession,
  handleTranscript
} = require("../services/transcriptHandler");
const { loadMediaCatalog } = require("../services/mediaCatalogService");

const router = express.Router();
const MAX_ID_LENGTH = 128;
const MAX_TEXT_LENGTH = 500;

router.post("/", async (req, res) => {
  const { action, instructionId, sessionId, text, language = "en" } = req.body ?? {};

  if (action === "cancel") {
    if (
      typeof sessionId !== "string" ||
      sessionId.trim() === "" ||
      sessionId.length > MAX_ID_LENGTH ||
      typeof instructionId !== "string" ||
      instructionId.trim() === "" ||
      instructionId.length > MAX_ID_LENGTH
    ) {
      return res.status(400).json({ error: "יש לשלוח מזהי שיחה והנחיה תקינים." });
    }

    cleanupSession(sessionId);
    return res.json({ sessionId, instructionId, status: "CANCELLED" });
  }

  if (
    typeof sessionId !== "string" ||
    sessionId.trim() === "" ||
    sessionId.length > MAX_ID_LENGTH ||
    typeof text !== "string" ||
    text.trim() === "" ||
    text.length > MAX_TEXT_LENGTH ||
    typeof language !== "string" ||
    language.trim() === "" ||
    language.length > 32
  ) {
    return res.status(400).json({
      error: "יש לשלוח מזהה שיחה, שפה וטקסט תקינים שאורכו עד 500 תווים."
    });
  }

  try {
    const result = await handleTranscript({
      sessionId,
      transcriptId: randomUUID(),
      speaker: "dispatcher",
      text,
      language,
      isFinal: true,
      speechFinal: true,
      confidence: null,
      timestamp: Date.now()
    });
    const recommendation = result.mediaRecommendation;
    if (recommendation) {
      const catalogItem = loadMediaCatalog().items.find(
        (item) => item.id === recommendation.mediaId
      );
      if (
        catalogItem &&
        catalogItem.medicalReviewStatus !== "unreviewed_prototype" &&
        (catalogItem.isDemo === true ||
          catalogItem.medicalReviewStatus === "not_medical_instruction")
      ) {
        result.mediaRecommendation = {
          ...recommendation,
          demoAutoDisplay: true,
          requiresOperatorApproval: false
        };
      }
    }
    return res.json(result);
  } catch (error) {
    console.error(
      "Demo transcript analysis failed:",
      error.code || error.name,
      error.message
    );
    const statusCode = error.code === "RATE_LIMITED" ? 429 : 500;
    return res.status(statusCode).json({
      error: "ניתוח ההנחיה אינו זמין כרגע.",
      code: error.code || "INTERNAL_ERROR"
    });
  }
});

module.exports = router;
