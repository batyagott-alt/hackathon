const validatedAnalysis = require("./validatedAnalysis");
const { randomUUID } = require("node:crypto");
const VALID_MODES = new Set(["automatic", "controlled"]);
const MEDICAL_PROTOTYPE_REVIEW_STATUSES = new Set([
  "unreviewed_prototype",
  "reference_checked_not_clinically_approved"
]);
const CPR_PROTOTYPE_VISUAL = Object.freeze({
  mediaId: "cpr",
  mediaType: "animation",
  mediaUrl: "/media/animations/cpr.svg"
});
const AI_PROVIDER_ERROR_NAMES = new Set([
  "AIServiceError",
  "InvalidAIResponseError"
]);

function isCPRPrototypeVisual(media) {
  return media?.mediaId === CPR_PROTOTYPE_VISUAL.mediaId &&
    media.mediaType === CPR_PROTOTYPE_VISUAL.mediaType &&
    media.mediaUrl === CPR_PROTOTYPE_VISUAL.mediaUrl &&
    media.requiresDispatcherApproval === true &&
    media.medicalReviewStatus === "unreviewed_prototype";
}

function isValidHttpsUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password;
  } catch {
    return false;
  }
}

function createInstructionCoordinator({
  handleTranscript,
  cleanupTranscriptSession,
  matchVisualInstruction,
  getRoomStatus,
  emitToRole,
  allowAutomaticMode = false,
  allowUnreviewedMedicalPrototypes = false,
  onMatchingError = (error) => console.error("Visual instruction matching failed:", error),
  onInstructionResult = () => {},
  onInstructionResultError = (error) => console.error("Instruction publication failed:", error)
}) {
  for (const [name, dependency] of Object.entries({
    handleTranscript,
    cleanupTranscriptSession,
    matchVisualInstruction,
    getRoomStatus,
    emitToRole
  })) {
    if (typeof dependency !== "function") {
      throw new TypeError(`${name} must be a function.`);
    }
  }

  const sessions = new Map();
  const cprMonitorStates = new Map();
  const notificationQueues = new Map();
  const endingSessions = new Set();
  let instructionResultHandler = onInstructionResult;

  if (typeof instructionResultHandler !== "function") {
    throw new TypeError("onInstructionResult must be a function.");
  }
  if (typeof onInstructionResultError !== "function") {
    throw new TypeError("onInstructionResultError must be a function.");
  }

  function setInstructionResultHandler(handler) {
    if (typeof handler !== "function") {
      throw new TypeError("Instruction result handler must be a function.");
    }
    const previousHandler = instructionResultHandler;
    instructionResultHandler = handler;
    return () => {
      if (instructionResultHandler === handler) {
        instructionResultHandler = previousHandler;
      }
    };
  }

  function getSession(sessionId) {
    let session = sessions.get(sessionId);
    if (!session) {
      session = {
        mode: "controlled",
        activeInstructionId: null,
        negationHold: null,
        instructionText: "",
        lifecycleRevision: 0,
        aiErrorId: null,
        incompleteWarning: false,
        matchRevision: 0,
        matchStatus: "idle",
        displayed: null,
        candidate: null
      };
      sessions.set(sessionId, session);
    }
    return session;
  }

  function assertSessionId(sessionId) {
    if (
      typeof sessionId !== "string" ||
      sessionId.trim() === "" ||
      sessionId.length > 128
    ) {
      throw Object.assign(new TypeError("sessionId must be a valid session ID."), {
        code: "INVALID_SESSION"
      });
    }
  }

  function assertSessionCanReceiveTranscript(sessionId) {
    if (endingSessions.has(sessionId)) {
      throw Object.assign(new Error("This call is ending."), {
        code: "ROOM_ENDING"
      });
    }

    const status = getRoomStatus(sessionId);
    if (status !== "active") {
      throw Object.assign(new Error("Transcripts are accepted only in an active call."), {
        code: status === "ended" ? "ROOM_ENDED" : "ROOM_NOT_ACTIVE"
      });
    }
  }

  function assertSessionCanBeControlled(sessionId) {
    if (endingSessions.has(sessionId)) {
      throw Object.assign(new Error("This call is ending."), {
        code: "ROOM_ENDING"
      });
    }

    const status = getRoomStatus(sessionId);
    if (status === "ended") {
      throw Object.assign(new Error("This call has ended."), {
        code: "ROOM_ENDED"
      });
    }
  }

  async function notify(sessionId, role, event, payload, options = {}) {
    const shouldDeliver = () =>
      (options.allowDuringEnding || !endingSessions.has(sessionId)) &&
      (!options.shouldDeliver || options.shouldDeliver());
    if (!shouldDeliver()) {
      return false;
    }

    const previous = notificationQueues.get(sessionId) || Promise.resolve();
    const delivery = previous
      .catch(() => {})
      .then(() => {
        if (!shouldDeliver()) {
          return false;
        }
        return emitToRole(sessionId, role, event, payload, shouldDeliver);
      })
      .catch((error) => {
        onMatchingError(error, { sessionId, event, role });
        return false;
      });
    notificationQueues.set(sessionId, delivery);
    const sent = await delivery;
    return sent === undefined ? shouldDeliver() : sent !== false;
  }

  async function clearCitizenVisualization(sessionId, instructionId, reason) {
    const session = sessions.get(sessionId);
    if (session?.displayed?.instructionId === instructionId) session.displayed = null;
    const monitorState = cprMonitorStates.get(sessionId);
    if (monitorState && (!instructionId || monitorState.instructionId === instructionId)) {
      cprMonitorStates.delete(sessionId);
      for (const role of ["dispatcher", "citizen"]) {
        await notify(sessionId, role, "visual:cpr:monitor", {
          sessionId,
          instructionId: monitorState.instructionId,
          state: null,
          reason
        }, {
          allowDuringEnding: true
        });
      }
    }
    for (const role of ["citizen", "dispatcher"]) {
      await notify(sessionId, role, "visual:clear", {
        sessionId,
        instructionId,
        reason
      }, {
        allowDuringEnding: true
      });
    }
  }

  function isCurrentMatch(
    sessionId,
    session,
    instructionId,
    revision,
    lifecycleRevision
  ) {
    return (
      sessions.get(sessionId) === session &&
      session.activeInstructionId === instructionId &&
      session.lifecycleRevision === lifecycleRevision &&
      session.matchRevision === revision &&
      session.matchStatus === "matching" &&
      getRoomStatus(sessionId) === "active"
    );
  }

  function isValidMatch(match, sessionId, instructionId) {
    const isSupportedMediaType =
      ["animation", "video"].includes(match?.mediaType) ||
      (match?.mediaType === "link" && isValidHttpsUrl(match.mediaUrl));
    return Boolean(
      match &&
        match.sessionId === sessionId &&
        match.instructionId === instructionId &&
        typeof match.mediaId === "string" &&
        match.mediaId.trim() !== "" &&
        typeof match.mediaUrl === "string" &&
        match.mediaUrl.trim() !== "" &&
        isSupportedMediaType &&
        (match.mediaType !== "link" ||
          match.requiresDispatcherApproval === true) &&
        typeof match.requiresDispatcherApproval === "boolean" &&
        [
          ...MEDICAL_PROTOTYPE_REVIEW_STATUSES,
          "not_medical_instruction"
        ].includes(
          match.medicalReviewStatus
        ) &&
        (!MEDICAL_PROTOTYPE_REVIEW_STATUSES.has(match.medicalReviewStatus) ||
          (
            match.requiresDispatcherApproval === true &&
            match.requiresMedicalReview === true &&
            match.demoOnly === true &&
            match.automaticClinicalSelectionAllowed === false &&
            match.clinicalDeploymentAllowed === false &&
            match.approved === false
          )) &&
        (match.similarityScore === null ||
          (typeof match.similarityScore === "number" &&
            Number.isFinite(match.similarityScore)))
    );
  }

  // An opaque per-prefix token keeps a delayed resolution from releasing a
  // newer hold. It is never included in a transcript or socket payload.
  function holdSplitNegation(sessionId) {
    const session = getSession(sessionId);
    const hold = { instructionId: session.activeInstructionId };
    session.negationHold = hold;
    return hold;
  }

  async function displayCandidate(sessionId, session, candidate) {
    const delivered = await notify(sessionId, "citizen", "visual:display", candidate, {
      shouldDeliver: () => sessions.get(sessionId) === session &&
        session.candidate === candidate && session.matchStatus === "displaying" &&
        !session.negationHold
    });
    if (sessions.get(sessionId) !== session || session.candidate !== candidate ||
        session.matchStatus !== "displaying") return false;
    session.matchStatus = delivered ? "displayed" : "pending";
    if (delivered) {
      const previous = session.displayed;
      session.displayed = candidate;
      // Retire the previous timer and preview only after successful delivery.
      if (previous && previous.instructionId !== candidate.instructionId) {
        await clearCitizenVisualization(sessionId, previous.instructionId, "visual-replaced");
      }
    }
    return delivered;
  }

  async function publishCandidate(sessionId, session) {
    const candidate = session.candidate;
    if (!candidate || candidate.instructionId !== session.activeInstructionId) {
      return;
    }

    if (
      session.mode === "automatic" &&
      !session.negationHold &&
      !candidate.requiresDispatcherApproval
    ) {
      session.matchStatus = "displaying";
      await notify(sessionId, "dispatcher", "visual:proposal", candidate);
      await displayCandidate(sessionId, session, candidate);
      return;
    }

    session.matchStatus = "pending";
    await notify(sessionId, "dispatcher", "visual:proposal", candidate);
  }

  async function processTranscript(transcript, resolvingHold) {
    assertSessionId(transcript && transcript.sessionId);
    assertSessionCanReceiveTranscript(transcript.sessionId);

    const { sessionId } = transcript;
    const session = getSession(sessionId);
    const lifecycleRevision = session.lifecycleRevision;
    const previousErrorId = session.aiErrorId;
    const holdAtStart = session.negationHold;
    if (resolvingHold && resolvingHold !== holdAtStart) {
      return { sessionId, status: "STALE" };
    }
    let result;
    try {
      result = await handleTranscript(transcript, () => session.displayed);
    } catch (error) {
      if (
        (resolvingHold && resolvingHold !== session.negationHold) ||
        sessions.get(sessionId) !== session ||
        session.lifecycleRevision !== lifecycleRevision ||
        getRoomStatus(sessionId) !== "active"
      ) {
        return { sessionId, status: "STALE" };
      }

      if (
        !AI_PROVIDER_ERROR_NAMES.has(error?.name) ||
        error?.code === "REQUEST_ABORTED" ||
        error?.code === "STALE_CONTEXT"
      ) {
        throw error;
      }

      const errorId = randomUUID();
      session.aiErrorId = errorId;
      await notify(
        sessionId,
        "dispatcher",
        "transcript:error",
        {
          sessionId,
          code: "AI_UNAVAILABLE",
          errorId,
          message:
            "Instruction analysis is temporarily unavailable. Please repeat the instruction."
        },
        {
          shouldDeliver: () =>
            sessions.get(sessionId) === session &&
            session.lifecycleRevision === lifecycleRevision &&
            getRoomStatus(sessionId) === "active"
        }
      );
      return { sessionId, status: "INCOMPLETE", reason: "AI_UNAVAILABLE" };
    }

    if (
      sessions.get(sessionId) !== session ||
      session.lifecycleRevision !== lifecycleRevision
    ) {
      return { sessionId, status: "STALE" };
    }

    const cancelsHeldId = result.status === "CANCELLED" && validatedAnalysis.has(result) &&
      result.sessionId === sessionId && result.instructionId &&
      result.instructionId === resolvingHold?.instructionId &&
      result.instructionId === session.activeInstructionId;
    if (getRoomStatus(sessionId) !== "active" ||
        (resolvingHold && resolvingHold !== session.negationHold && !cancelsHeldId)) {
      return { sessionId, status: "STALE" };
    }

    if (
      result.status === "INCOMPLETE" &&
      result.reason === "ANALYSIS_INCOMPLETE"
    ) {
      session.incompleteWarning = true;
      await notify(sessionId, "dispatcher", "transcript:error", {
        sessionId,
        code: "INSTRUCTION_ANALYSIS_INCOMPLETE",
        message:
          "Could not confirm the instruction. Please repeat the instruction."
      });
      return result;
    }

    if (session.incompleteWarning && validatedAnalysis.has(result) &&
        result.sessionId === sessionId && ["MATCH", "CANCELLED"].includes(result.status)) {
      session.incompleteWarning = false;
      void notify(sessionId, "dispatcher", "transcript:recovered", {
        sessionId, code: "INSTRUCTION_ANALYSIS_INCOMPLETE"
      });
    }
    if (
      previousErrorId && session.aiErrorId === previousErrorId &&
      result.sessionId === sessionId && validatedAnalysis.has(result) &&
      ["MATCH", "NO_MATCH", "CANCELLED"].includes(result.status) &&
      (result.status !== "CANCELLED" || !result.instructionId ||
        result.instructionId === session.activeInstructionId)
    ) {
      session.aiErrorId = null;
      // Queue in order without yielding before cancellation or match state changes.
      void notify(sessionId, "dispatcher", "transcript:recovered", {
        sessionId, code: "AI_UNAVAILABLE", errorId: previousErrorId
      }, {
        shouldDeliver: () => sessions.get(sessionId) === session &&
          session.lifecycleRevision === lifecycleRevision &&
          !session.aiErrorId && getRoomStatus(sessionId) === "active"
      });
    }

    if (result.clearDisplayedId && result.clearDisplayedId === session.displayed?.instructionId &&
        result.sessionId === sessionId && validatedAnalysis.has(result) &&
        !(result.status === "CANCELLED" && result.instructionId === result.clearDisplayedId)) {
      if (session.activeInstructionId === result.clearDisplayedId) {
        session.candidate = null;
        session.matchStatus = "no-match";
      }
      const clearing = clearCitizenVisualization(sessionId, result.clearDisplayedId, "visual-no-longer-relevant");
      if (result.status === "NO_MATCH") await clearing;
    }

    // The handler converts a grounded targeted NO_MATCH into CANCELLED.
    // Only the associated validated unrelated prohibition may unlock this ID.
    if (resolvingHold && resolvingHold.instructionId === session.activeInstructionId &&
        result.sessionId === sessionId && validatedAnalysis.has(result) &&
        result.status === "NO_MATCH" && result.unrelatedNegation === true) {
      session.negationHold = null;
      if (session.mode === "automatic" && session.matchStatus === "pending" &&
          session.candidate?.requiresDispatcherApproval === false) {
        await publishCandidate(sessionId, session);
      }
    }

    if (result.status === "CANCELLED") {
      const cancelledId = result.instructionId;
      if (typeof cancelledId !== "string" || cancelledId.trim() === "") {
        return result;
      }
      if (cancelledId !== session.activeInstructionId) {
        return { sessionId, status: "STALE" };
      }

      session.matchRevision += 1;
      if (session.negationHold === holdAtStart) session.negationHold = null;
      session.activeInstructionId = null;
      session.instructionText = "";
      session.matchStatus = "idle";
      session.candidate = null;
      try {
        await instructionResultHandler(result);
      } catch (error) {
        onInstructionResultError(error, { sessionId, result });
      }
      await clearCitizenVisualization(sessionId, cancelledId, "instruction-cancelled");
      return result;
    }

    if (
      result.status !== "MATCH" ||
      typeof result.instructionId !== "string" ||
      typeof result.text !== "string" ||
      result.text.trim() === ""
    ) {
      if (result.status === "NO_MATCH" && result.reason === "NEGATED_SOURCE") {
        await notify(sessionId, "dispatcher", "instruction:held", {
          sessionId, reason: result.reason
        });
      }
      return result;
    }

    const retryMissingVisual = session.activeInstructionId === result.instructionId &&
      session.matchStatus === "no-match";
    if (session.activeInstructionId === result.instructionId) {
      if (session.matchStatus === "disconnected") {
        return { ...result, visualStatus: "not-restored" };
      }
      if (!retryMissingVisual && session.matchStatus !== "unavailable") {
        return result;
      }
    } else {
      const previousInstructionId = session.activeInstructionId;
      if (session.negationHold === holdAtStart) {
        session.negationHold = null;
      } else if (session.negationHold) {
        // The preceding instruction finished analysis after the prefix arrived.
        session.negationHold.instructionId = result.instructionId;
      }
      session.matchRevision += 1;
      session.activeInstructionId = result.instructionId;
      session.instructionText = result.text;
      session.matchStatus = "matching";
      session.candidate = null;

      if (previousInstructionId && previousInstructionId !== session.displayed?.instructionId &&
          previousInstructionId !== result.clearDisplayedId) {
        await clearCitizenVisualization(
          sessionId,
          previousInstructionId,
          "instruction-replaced"
        );
      }
    }

    if (
      sessions.get(sessionId) !== session ||
      session.lifecycleRevision !== lifecycleRevision ||
      getRoomStatus(sessionId) !== "active"
    ) {
      return { ...result, visualStatus: "stale" };
    }

    const revision = ++session.matchRevision;
    session.matchStatus = "matching";
    const instructionId = result.instructionId;
    try {
      if (!retryMissingVisual) await instructionResultHandler(result);
    } catch (error) {
      onInstructionResultError(error, { sessionId, result });
    }

    let match;
    const matchingStarted = performance.now();
    try {
      match = await matchVisualInstruction({
        sessionId,
        instructionId,
        text: result.text
      }, result);
      if (process.env.VISUAL_TRACE === "true") console.info("visual:catalog", {
        matched: Boolean(match), ms: Math.round(performance.now() - matchingStarted)
      });
    } catch (error) {
      onMatchingError(error, { sessionId, instructionId });
      if (
        isCurrentMatch(
          sessionId,
          session,
          instructionId,
          revision,
          lifecycleRevision
        )
      ) {
        session.matchStatus = "unavailable";
        await notify(sessionId, "dispatcher", "visual:unavailable", {
          sessionId,
          instructionId
        });
      }
      return { ...result, visualStatus: "unavailable" };
    }

    if (
      !isCurrentMatch(
        sessionId,
        session,
        instructionId,
        revision,
        lifecycleRevision
      )
    ) {
      return { ...result, visualStatus: "stale" };
    }

    if (match === null) {
      session.matchStatus = "no-match";
      await notify(sessionId, "dispatcher", "visual:no-match", {
        sessionId,
        instructionId
      });
      return { ...result, visualStatus: "no-match" };
    }

    if (!isValidMatch(match, sessionId, instructionId)) {
      const error = new TypeError("Visual matching returned an invalid result.");
      onMatchingError(error, { sessionId, instructionId });
      session.matchStatus = "unavailable";
      await notify(sessionId, "dispatcher", "visual:unavailable", {
        sessionId,
        instructionId
      });
      return { ...result, visualStatus: "unavailable" };
    }

    if (
      MEDICAL_PROTOTYPE_REVIEW_STATUSES.has(match.medicalReviewStatus) &&
      (match.requiresDispatcherApproval !== true ||
        match.requiresMedicalReview !== true ||
        match.demoOnly !== true ||
        match.automaticClinicalSelectionAllowed !== false ||
        match.clinicalDeploymentAllowed !== false ||
        match.approved !== false ||
        !allowUnreviewedMedicalPrototypes ||
        session.mode === "automatic")
    ) {
      if (process.env.VISUAL_TRACE === "true") console.info("visual:blocked", {
        prototypeEnabled: allowUnreviewedMedicalPrototypes, automatic: session.mode === "automatic"
      });
      session.matchStatus = "no-match";
      await notify(sessionId, "dispatcher", "visual:no-match", {
        sessionId,
        instructionId,
        reason: "medical-prototype-not-allowed"
      });
      return { ...result, visualStatus: "blocked" };
    }

    session.candidate = {
      ...match,
      ...(MEDICAL_PROTOTYPE_REVIEW_STATUSES.has(match.medicalReviewStatus)
        ? {
            medicalReviewWarning:
              match.medicalReviewStatus === "unreviewed_prototype"
                ? "Unreviewed prototype medical visual. Not clinically validated; for demonstration only. Follow dispatcher instructions, not this animation alone."
                : "Reference checked, but not clinically approved. For demonstration only. Follow dispatcher instructions, not this animation alone."
          }
        : {}),
      text: result.text
    };
    await publishCandidate(sessionId, session);
    return { ...result, visualStatus: session.matchStatus };
  }

  async function setMode(sessionId, mode) {
    assertSessionId(sessionId);
    assertSessionCanBeControlled(sessionId);
    if (!VALID_MODES.has(mode)) {
      throw Object.assign(new TypeError("mode must be automatic or controlled."), {
        code: "INVALID_VISUAL_MODE"
      });
    }
    if (mode === "automatic" && !allowAutomaticMode) {
      throw Object.assign(
        new Error("Automatic visual mode is available only in demo deployments."),
        { code: "AUTOMATIC_MODE_DISABLED" }
      );
    }

    const session = getSession(sessionId);
    if (mode === "automatic" && session.negationHold && session.activeInstructionId) {
      throw Object.assign(new Error("Resolve the pending prohibition before automatic display."),
        { code: "VISUAL_APPROVAL_NOT_AVAILABLE" });
    }
    if (
      mode === "automatic" &&
      [session.candidate, session.displayed].some(item =>
        MEDICAL_PROTOTYPE_REVIEW_STATUSES.has(item?.medicalReviewStatus))
    ) {
      throw Object.assign(
        new Error("Unreviewed medical prototypes require controlled mode."),
        { code: "MEDICAL_PROTOTYPE_REQUIRES_CONTROLLED_MODE" }
      );
    }
    if (session.mode === mode) {
      return { sessionId, mode };
    }

    session.mode = mode;
    if (mode === "controlled" && session.displayed &&
        session.displayed.instructionId !== session.activeInstructionId) {
      await clearCitizenVisualization(sessionId, session.displayed.instructionId, "approval-required");
    }
    if (mode === "automatic" && session.matchStatus === "pending") {
      await publishCandidate(sessionId, session);
    } else if (mode === "controlled" && ["displaying", "displayed"].includes(session.matchStatus)) {
      const instructionId = session.activeInstructionId;
      const candidate = session.candidate;
      session.matchStatus = "pending";
      await clearCitizenVisualization(sessionId, instructionId, "approval-required");
      if (
        sessions.get(sessionId) === session &&
        session.activeInstructionId === instructionId &&
        session.candidate === candidate &&
        session.mode === "controlled" &&
        session.matchStatus === "pending"
      ) {
        await notify(sessionId, "dispatcher", "visual:proposal", candidate);
      }
    }

    return { sessionId, mode };
  }

  async function approve(sessionId, instructionId) {
    assertSessionId(sessionId);
    assertSessionCanBeControlled(sessionId);
    const session = getSession(sessionId);
    if (
      (session.mode !== "controlled" &&
        session.candidate?.requiresDispatcherApproval !== true) ||
      session.activeInstructionId !== instructionId ||
      session.negationHold ||
      session.matchStatus !== "pending" ||
      !session.candidate
    ) {
      throw Object.assign(new Error("There is no matching visualization awaiting approval."), {
        code: "VISUAL_APPROVAL_NOT_AVAILABLE"
      });
    }

    const candidate = session.candidate;
    session.matchStatus = "displaying";
    if (isCPRPrototypeVisual(session.candidate) && allowUnreviewedMedicalPrototypes) {
      const startedAt = Date.now();
      cprMonitorStates.set(sessionId, {
        sessionId,
        instructionId,
        timerStartedAt: startedAt,
        beatStartedAt: startedAt
      });
    }
    const monitorState = cprMonitorStates.get(sessionId);
    if (monitorState?.instructionId === instructionId) {
      for (const role of ["dispatcher", "citizen"]) {
        await notify(sessionId, role, "visual:cpr:monitor", {
          sessionId,
          instructionId,
          state: monitorState
        });
      }
    }
    if (!await displayCandidate(sessionId, session, candidate)) {
      if (monitorState?.instructionId === instructionId && cprMonitorStates.get(sessionId) === monitorState &&
          session.candidate === candidate && session.matchStatus === "pending") {
        await cancelVisualization(sessionId, instructionId);
      }
      throw Object.assign(new Error("The visualization could not be displayed."), {
        code: "VISUAL_APPROVAL_NOT_AVAILABLE"
      });
    }
    return { sessionId, instructionId, status: "displayed" };
  }

  function getCPRMonitorState(sessionId, instructionId) {
    assertSessionId(sessionId);
    if (getRoomStatus(sessionId) !== "active") {
      return null;
    }
    const session = sessions.get(sessionId);
    const monitorState = cprMonitorStates.get(sessionId);
    if (
      !session ||
      session.mode !== "controlled" ||
      session.displayed?.instructionId !== instructionId ||
      !isCPRPrototypeVisual(session.displayed) ||
      monitorState?.instructionId !== instructionId
    ) {
      return null;
    }
    return { ...monitorState };
  }

  async function resetCPRMonitorTimer(sessionId, instructionId) {
    assertSessionId(sessionId);
    assertSessionCanBeControlled(sessionId);
    const session = sessions.get(sessionId);
    const monitorState = cprMonitorStates.get(sessionId);
    if (
      getRoomStatus(sessionId) !== "active" ||
      !session ||
      session.mode !== "controlled" ||
      session.displayed?.instructionId !== instructionId ||
      !isCPRPrototypeVisual(session.displayed) ||
      monitorState?.instructionId !== instructionId
    ) {
      throw Object.assign(
        new Error("The approved CPR prototype monitor is not active."),
        { code: "CPR_MONITOR_RESET_NOT_AVAILABLE" }
      );
    }

    const nextState = { ...monitorState, timerStartedAt: Date.now() };
    cprMonitorStates.set(sessionId, nextState);
    for (const role of ["dispatcher", "citizen"]) {
      await notify(sessionId, role, "visual:cpr:monitor", {
        sessionId,
        instructionId,
        state: nextState
      });
    }
    return { ...nextState };
  }

  async function cancelVisualization(sessionId, instructionId) {
    assertSessionId(sessionId);
    assertSessionCanBeControlled(sessionId);
    const session = getSession(sessionId);
    if (instructionId && instructionId === session.displayed?.instructionId &&
        instructionId !== session.activeInstructionId) {
      await clearCitizenVisualization(sessionId, instructionId, "operator-cancelled");
      return { sessionId, instructionId, status: "cancelled" };
    }
    if (
      typeof instructionId !== "string" ||
      instructionId !== session.activeInstructionId
    ) {
      throw Object.assign(new Error("The instruction is no longer active."), {
        code: "STALE_INSTRUCTION"
      });
    }

    session.matchRevision += 1;
    session.matchStatus = "cancelled";
    session.candidate = null;
    await clearCitizenVisualization(sessionId, instructionId, "operator-cancelled");
    await notify(sessionId, "dispatcher", "visual:cancelled", {
      sessionId,
      instructionId
    });
    return { sessionId, instructionId, status: "cancelled" };
  }

  function getMode(sessionId) {
    assertSessionId(sessionId);
    return getSession(sessionId).mode;
  }

  async function closeSession(sessionId, reason) {
    assertSessionId(sessionId);
    const session = sessions.get(sessionId);
    sessions.delete(sessionId);
    cleanupTranscriptSession(sessionId);

    if (session) {
      session.matchRevision += 1;
      if (session.displayed && session.displayed.instructionId !== session.activeInstructionId) {
        await clearCitizenVisualization(sessionId, session.displayed.instructionId, reason);
      }
      if (session.activeInstructionId) {
        await clearCitizenVisualization(
          sessionId,
          session.activeInstructionId,
          reason
        );
      }
    }

    await (notificationQueues.get(sessionId) || Promise.resolve());
    notificationQueues.delete(sessionId);
  }

  async function beginSessionEnding(sessionId, reason = "room-ending") {
    assertSessionId(sessionId);
    endingSessions.add(sessionId);
    await closeSession(sessionId, reason);
  }

  function completeSessionEnding(sessionId) {
    assertSessionId(sessionId);
    endingSessions.delete(sessionId);
  }

  async function disconnectSession(sessionId) {
    assertSessionId(sessionId);
    const session = sessions.get(sessionId);
    if (!session) {
      return;
    }

    session.lifecycleRevision += 1;
    session.matchRevision += 1;
    const instructionId = session.activeInstructionId;
    const previousStatus = session.matchStatus;
    session.candidate = null;
    session.matchStatus = instructionId ? "disconnected" : "idle";

    if (session.displayed && session.displayed.instructionId !== instructionId) {
      await clearCitizenVisualization(sessionId, session.displayed.instructionId, "participant-disconnected");
    }
    if (instructionId) {
      await clearCitizenVisualization(
        sessionId,
        instructionId,
        "participant-disconnected"
      );
      if (["matching", "pending", "displaying", "displayed"].includes(previousStatus)) {
        await notify(sessionId, "dispatcher", "visual:cancelled", {
          sessionId,
          instructionId,
          reason: "participant-disconnected"
        });
      }
    }
  }

  return {
    approve,
    beginSessionEnding,
    cancelVisualization,
    closeSession,
    completeSessionEnding,
    disconnectSession,
    getMode,
    getCPRMonitorState,
    holdSplitNegation,
    processTranscript,
    resetCPRMonitorTimer,
    setInstructionResultHandler,
    setMode
  };
}

module.exports = { createInstructionCoordinator };
