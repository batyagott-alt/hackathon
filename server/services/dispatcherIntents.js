"use strict";

// Only the action names are sent to the classifier. Catalog eligibility is
// independent of recognizing an instruction (including in non-demo rooms).
const mediaByIntent = Object.freeze({
  LOCATE_NEARBY_AED: "aed-locator",
  START_CPR_OR_CHEST_COMPRESSIONS: "cpr",
  ASSESS_BREATHING: "check-breathing",
  CHECK_RESPONSIVENESS: "check-response",
  SIDE_RECOVERY_POSITION: "recovery-position",
  IDENTIFY_OR_BRING_AED_DEVICE: "aed",
  DIRECT_PRESSURE_ON_BLEEDING_WOUND: "bleeding",
  ABDOMINAL_THRUSTS: "choking",
  COOL_BURN_WITH_RUNNING_WATER: "burn-cooling",
  OPEN_DOOR_FOR_ACCESS: "open-door",
  MOVE_SELF_AWAY_FROM_DANGER: "move-to-safety",
  SEND_CURRENT_PHONE_LOCATION: "share-location",
  WAIT_FOR_FURTHER_DIRECTIONS: "wait-for-instruction",
  NOSEBLEED_POSE: "nosebleed",
  WRAPPED_COLD_PACK_ON_INTACT_SKIN: "wrapped-cold-pack",
  PUT_ON_PROTECTIVE_GLOVES: "put-on-gloves",
  DRESS_CLEAN_MINOR_WOUND_AFTER_BLEEDING_STOPS: "apply-minor-dressing",
  SIGNAL_APPROACHING_AMBULANCE: "guide-ambulance",
  PREPARE_MEDICAL_INFORMATION: "prepare-medical-info",
  CLEAR_SPACE_FOR_RESPONDERS: "make-space",
  WASH_HANDS: "wash-hands",
  SMILE_FOR_STROKE_CHECK: "stroke-smile",
  RAISE_BOTH_ARMS_FOR_STROKE_CHECK: "stroke-raise-arms",
  HEAD_TILT_CHIN_LIFT: "airway-head-tilt",
  COVER_COOLED_THERMAL_BURN: "burn-cover",
  SUPPORT_LEGS_FOR_FAINTNESS: "faintness-leg-support",
  COOL_WET_CLOTH_FOR_HEAT_EXHAUSTION: "heat-cool-cloth",
  STAY_STILL_FOR_POSSIBLE_SPINAL_INJURY: "spine-stay-still"
});

function mediaForIntent(intent) {
  return typeof intent === "string" && Object.hasOwn(mediaByIntent, intent)
    ? mediaByIntent[intent] : null;
}

function responsivenessMeaning(catalog) {
  const demo = catalog.find(item => item.id === mediaByIntent.CHECK_RESPONSIVENESS);
  if (demo?.demoOnly === true && demo.requiresDispatcherApproval === true &&
      demo.clinicalDeploymentAllowed === false && demo.medicalReviewStatus === "unreviewed_prototype") {
    return `CHECK_RESPONSIVENESS: ${demo.catalogDescription} Match only an explicit dispatcher request to demonstrate this adult mannequin responsiveness assessment, including paraphrases across languages. Never infer it from anatomy, symptoms, generic shoulder contact or pressure, or a request for real patient care. All negation and other exclusions still apply.`;
  }
  return "CHECK_RESPONSIVENESS covers a responsiveness check involving shoulder contact. The upper shoulder may be described as the trapezius region. Classify by purpose across languages. A body part alone, a symptom, or an instruction to squeeze, pinch or apply pressure is outside this visual; never select it for those actions.";
}

const responseFormat = {
  type: "json_schema",
  json_schema: {
    name: "dispatcher_instruction",
    strict: true,
    schema: {
      type: "object",
      additionalProperties: false,
      required: ["status", "text", "transcriptIds", "intent"],
      properties: {
        status: { type: "string", enum: ["MATCH", "NO_MATCH", "INCOMPLETE", "CANCELLED", "LOOKUP_QUESTION"] },
        text: { type: ["string", "null"] },
        transcriptIds: { type: "array", items: { type: "string" } },
        intent: { type: "string", enum: [...Object.keys(mediaByIntent), "OTHER", "NONE"] }
      }
    }
  }
};

module.exports = { mediaForIntent, responseFormat, responsivenessMeaning };
