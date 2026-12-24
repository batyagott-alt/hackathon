const assert = require("node:assert/strict");
const test = require("node:test");

const {
  createInstructionCoordinator
} = require("../services/instructionCoordinator");
const {
  registerVisualInstructionSocketHandlers
} = require("../socket/visualInstructionSocket");

function createDeferred() {
  let resolve;
  const promise = new Promise((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function createMatch(
  sessionId,
  instructionId,
  mediaId = `media-${instructionId}`,
  safety = {}
) {
  return {
    sessionId,
    instructionId,
    mediaId,
    mediaUrl: `/media/animations/${mediaId}.svg`,
    mediaType: "animation",
    similarityScore: 0.9,
    requiresDispatcherApproval: false,
    medicalReviewStatus: "not_medical_instruction",
    ...safety
  };
}

function createCoordinatorHarness({
  results,
  matcher,
  onMatchingError,
  allowAutomaticMode = false,
  allowUnreviewedMedicalPrototypes = false
} = {}) {
  const emissions = [];
  const cleanedSessions = [];
  const transcriptResults = [...(results || [])];
  let matchCount = 0;
  const activeSessions = new Set(["session-a"]);
  const coordinator = createInstructionCoordinator({
    async handleTranscript() {
      return transcriptResults.shift();
    },
    cleanupTranscriptSession(sessionId) {
      cleanedSessions.push(sessionId);
    },
    async matchVisualInstruction(input) {
      matchCount += 1;
      if (matcher) {
        return matcher(input);
      }
      return createMatch(input.sessionId, input.instructionId);
    },
    getRoomStatus(sessionId) {
      return activeSessions.has(sessionId) ? "active" : "ended";
    },
    allowAutomaticMode,
    allowUnreviewedMedicalPrototypes,
    emitToRole(sessionId, role, event, payload) {
      emissions.push({ sessionId, role, event, payload });
    },
    onMatchingError
  });

  return {
    activeSessions,
    coordinator,
    emissions,
    cleanedSessions,
    getMatchCount: () => matchCount
  };
}

function matchResult(instructionId, text = "Raise your hand.") {
  return {
    sessionId: "session-a",
    status: "MATCH",
    instructionId,
    transcriptIds: [`transcript-${instructionId}`],
    text
  };
}

function medicalPrototypeMetadata(medicalReviewStatus = "unreviewed_prototype") {
  return {
    requiresDispatcherApproval: true,
    requiresMedicalReview: true,
    medicalReviewStatus,
    demoOnly: true,
    approved: false,
    automaticClinicalSelectionAllowed: false,
    clinicalDeploymentAllowed: false
  };
}

test(
  "negation holds notify only the dispatcher and never invoke visual matching",
  async () => {
    const held = { status: "NO_MATCH", reason: "NEGATED_SOURCE" };
    const { coordinator, emissions, getMatchCount } = createCoordinatorHarness({
      results: [held, { status: "NO_MATCH" }, held]
    });
    for (let n = 0; n < 3; n++) {
      await coordinator.processTranscript({
        sessionId: "session-a",
        speaker: "dispatcher"
      });
    }
    assert.equal(getMatchCount(), 0);
    assert.deepEqual(
      emissions,
      Array(2).fill({
        sessionId: "session-a",
        role: "dispatcher",
        event: "instruction:held",
        payload: { sessionId: "session-a", reason: "NEGATED_SOURCE" }
      })
    );
  });

test("controlled mode is the default and approval is required before display", async () => {
  const harness = createCoordinatorHarness({
    results: [matchResult("instruction-1")]
  });
  const { coordinator, emissions } = harness;

  assert.equal(coordinator.getMode("session-a"), "controlled");
  const result = await coordinator.processTranscript({
    sessionId: "session-a",
    speaker: "dispatcher"
  });

  assert.equal(result.visualStatus, "pending");
  assert.deepEqual(
    emissions.map(({ role, event }) => ({ role, event })),
    [{ role: "dispatcher", event: "visual:proposal" }]
  );
  assert.equal(emissions[0].payload.text, "Raise your hand.");
  assert.equal(emissions[0].payload.mediaId, "media-instruction-1");

  await coordinator.approve("session-a", "instruction-1");
  assert.equal(emissions.at(-1).role, "citizen");
  assert.equal(emissions.at(-1).event, "visual:display");
  assert.equal(emissions.at(-1).payload.text, "Raise your hand.");

  await coordinator.cancelVisualization("session-a", "instruction-1");
  assert.deepEqual(
    emissions
      .filter(({ event }) => event === "visual:clear")
      .map(({ role, payload }) => ({ role, instructionId: payload.instructionId })),
    [
      { role: "citizen", instructionId: "instruction-1" },
      { role: "dispatcher", instructionId: "instruction-1" }
    ]
  );
  assert.equal(emissions.at(-2).event, "visual:clear");
  assert.equal(emissions.at(-1).event, "visual:cancelled");
  assert.equal(harness.getMatchCount(), 1);
});

test("automatic mode displays valid matches and changing to controlled hides them", async () => {
  const harness = createCoordinatorHarness({
    allowAutomaticMode: true,
    results: [matchResult("instruction-1")]
  });
  const { coordinator, emissions } = harness;

  await coordinator.setMode("session-a", "automatic");
  const result = await coordinator.processTranscript({
    sessionId: "session-a",
    speaker: "dispatcher"
  });
  assert.equal(result.visualStatus, "displayed");
  assert.deepEqual(
    emissions.map(({ role, event }) => ({ role, event })),
    [
      { role: "dispatcher", event: "visual:proposal" },
      { role: "citizen", event: "visual:display" }
    ]
  );
  assert.equal(emissions[0].payload.text, "Raise your hand.");

  await coordinator.setMode("session-a", "controlled");
  assert.equal(emissions.at(-2).event, "visual:clear");
  assert.equal(emissions.at(-1).event, "visual:proposal");
});

test("automatic mode requires explicit demo-server configuration", async () => {
  const harness = createCoordinatorHarness();

  await assert.rejects(
    harness.coordinator.setMode("session-a", "automatic"),
    { code: "AUTOMATIC_MODE_DISABLED" }
  );
  assert.equal(harness.coordinator.getMode("session-a"), "controlled");
});

test("dispatcher-required non-medical visuals stay available for approval in automatic mode", async () => {
  const harness = createCoordinatorHarness({
    allowAutomaticMode: true,
    results: [matchResult("instruction-open-door", "Open the door for the team.")],
    matcher: ({ sessionId, instructionId }) =>
      createMatch(sessionId, instructionId, "open-door", {
        requiresDispatcherApproval: true
      })
  });
  const { coordinator, emissions } = harness;

  await coordinator.setMode("session-a", "automatic");
  const result = await coordinator.processTranscript({
    sessionId: "session-a",
    speaker: "dispatcher"
  });

  assert.equal(result.visualStatus, "pending");
  assert.deepEqual(
    emissions.map(({ role, event }) => ({ role, event })),
    [{ role: "dispatcher", event: "visual:proposal" }]
  );
  await coordinator.approve("session-a", "instruction-open-door");
  assert.equal(emissions.at(-1).event, "visual:display");
  assert.equal(emissions.at(-1).payload.mediaId, "open-door");
  assert.equal(
    emissions.at(-1).payload.mediaUrl,
    "/media/animations/open-door.svg"
  );
});

test("AED locator matches as a secure link and remains dispatcher-approval gated", async () => {
  const harness = createCoordinatorHarness({
    results: [matchResult("instruction-aed", "Find an AED.")],
    matcher: ({ sessionId, instructionId }) => ({
      ...createMatch(sessionId, instructionId, "aed-locator", {
        requiresDispatcherApproval: true,
        medicalReviewStatus: "not_medical_instruction"
      }),
      mediaUrl: "https://defi.co.il/",
      mediaType: "link",
      linkDetails: { coverageLabel: "Israel only" }
    })
  });
  const { coordinator, emissions } = harness;

  const result = await coordinator.processTranscript({
    sessionId: "session-a",
    speaker: "dispatcher"
  });

  assert.equal(result.visualStatus, "pending");
  assert.equal(emissions.at(-1).role, "dispatcher");
  assert.equal(emissions.at(-1).event, "visual:proposal");
  assert.equal(emissions.at(-1).payload.mediaType, "link");
  assert.equal(emissions.at(-1).payload.requiresDispatcherApproval, true);
  assert.equal(
    emissions.some(({ event }) => event === "visual:display"),
    false
  );

  await coordinator.approve("session-a", "instruction-aed");
  assert.equal(emissions.at(-1).event, "visual:display");
  assert.equal(emissions.at(-1).payload.mediaUrl, "https://defi.co.il/");
  await coordinator.cancelVisualization("session-a", "instruction-aed");
  assert.equal(emissions.at(-2).event, "visual:clear");
  assert.equal(emissions.at(-1).event, "visual:cancelled");
});

test("external locator links cannot bypass dispatcher approval", async () => {
  const harness = createCoordinatorHarness({
    results: [matchResult("instruction-unapproved-link")],
    onMatchingError() {},
    matcher: ({ sessionId, instructionId }) =>
      createMatch(sessionId, instructionId, "external-link", {
        mediaUrl: "https://defi.co.il/",
        mediaType: "link",
        requiresDispatcherApproval: false
      })
  });
  const result = await harness.coordinator.processTranscript({
    sessionId: "session-a",
    speaker: "dispatcher"
  });

  assert.equal(result.visualStatus, "unavailable");
  assert.deepEqual(
    harness.emissions.map(({ event }) => event),
    ["visual:unavailable"]
  );
});

test("unreviewed medical prototypes are blocked unless designated and dispatcher-approved", async () => {
  const medicalMatch = ({ sessionId, instructionId }) =>
    createMatch(sessionId, instructionId, "cpr", {
      ...medicalPrototypeMetadata()
    });
  const blocked = createCoordinatorHarness({
    results: [matchResult("instruction-cpr")],
    matcher: medicalMatch
  });
  const blockedResult = await blocked.coordinator.processTranscript({
    sessionId: "session-a",
    speaker: "dispatcher"
  });
  assert.equal(blockedResult.visualStatus, "blocked");
  assert.equal(
    blocked.emissions.some(({ event }) =>
      ["visual:proposal", "visual:display"].includes(event)
    ),
    false
  );

  const prototype = createCoordinatorHarness({
    allowAutomaticMode: true,
    allowUnreviewedMedicalPrototypes: true,
    results: [matchResult("instruction-cpr")],
    matcher: medicalMatch
  });
  const prototypeResult = await prototype.coordinator.processTranscript({
    sessionId: "session-a",
    speaker: "dispatcher"
  });
  const proposal = prototype.emissions.find(
    ({ event }) => event === "visual:proposal"
  );
  assert.equal(prototypeResult.visualStatus, "pending");
  assert.match(proposal.payload.medicalReviewWarning, /not clinically validated/i);
  assert.equal(
    prototype.emissions.some(({ event }) => event === "visual:display"),
    false
  );
  await assert.rejects(
    prototype.coordinator.setMode("session-a", "automatic"),
    { code: "MEDICAL_PROTOTYPE_REQUIRES_CONTROLLED_MODE" }
  );
  await prototype.coordinator.approve("session-a", "instruction-cpr");
  assert.equal(prototype.emissions.at(-1).event, "visual:display");
  assert.equal(
    prototype.emissions.at(-1).payload.medicalReviewWarning,
    proposal.payload.medicalReviewWarning
  );

  const automatic = createCoordinatorHarness({
    allowAutomaticMode: true,
    allowUnreviewedMedicalPrototypes: true,
    results: [matchResult("instruction-auto-cpr")],
    matcher: medicalMatch
  });
  await automatic.coordinator.setMode("session-a", "automatic");
  const automaticResult = await automatic.coordinator.processTranscript({
    sessionId: "session-a",
    speaker: "dispatcher"
  });
  assert.equal(automaticResult.visualStatus, "blocked");
  assert.equal(
    automatic.emissions.some(({ event }) => event === "visual:display"),
    false
  );
});

test("approved CPR prototype monitor state is session-scoped, resettable, and cleared on cancellation", async () => {
  const harness = createCoordinatorHarness({
    allowUnreviewedMedicalPrototypes: true,
    results: [
      matchResult("instruction-cpr"),
      matchResult("instruction-cpr-end")
    ],
    matcher: ({ sessionId, instructionId }) =>
      createMatch(sessionId, instructionId, "cpr", {
        mediaUrl: "/media/animations/cpr.svg",
        ...medicalPrototypeMetadata()
      })
  });
  const { activeSessions, coordinator, emissions } = harness;
  activeSessions.add("session-b");

  const result = await coordinator.processTranscript({
    sessionId: "session-a",
    speaker: "dispatcher"
  });
  assert.equal(result.visualStatus, "pending");
  assert.equal(coordinator.getCPRMonitorState("session-a", "instruction-cpr"), null);
  assert.equal(
    emissions.some(({ event }) => event === "visual:cpr:monitor"),
    false
  );

  await coordinator.approve("session-a", "instruction-cpr");
  const monitorEvents = emissions.filter(({ event }) => event === "visual:cpr:monitor");
  assert.deepEqual(monitorEvents.map(({ role }) => role), ["dispatcher", "citizen"]);
  const initialState = monitorEvents[0].payload.state;
  assert.equal(initialState.sessionId, "session-a");
  assert.equal(initialState.instructionId, "instruction-cpr");
  assert.equal(
    coordinator.getCPRMonitorState("session-b", "instruction-cpr"),
    null
  );
  await assert.rejects(
    coordinator.resetCPRMonitorTimer("session-b", "instruction-cpr"),
    { code: "CPR_MONITOR_RESET_NOT_AVAILABLE" }
  );

  const resetState = await coordinator.resetCPRMonitorTimer(
    "session-a",
    "instruction-cpr"
  );
  assert.ok(resetState.timerStartedAt >= initialState.timerStartedAt);
  assert.equal(resetState.beatStartedAt, initialState.beatStartedAt);
  assert.deepEqual(emissions.at(-1).payload.state, resetState);

  await coordinator.cancelVisualization("session-a", "instruction-cpr");
  assert.equal(coordinator.getCPRMonitorState("session-a", "instruction-cpr"), null);
  const clearedMonitorEvents = emissions
    .filter(({ event, payload }) =>
      event === "visual:cpr:monitor" && payload.state === null
    );
  assert.deepEqual(clearedMonitorEvents.map(({ role }) => role), [
    "dispatcher",
    "citizen"
  ]);

  await coordinator.processTranscript({
    sessionId: "session-a",
    speaker: "dispatcher"
  });
  await coordinator.approve("session-a", "instruction-cpr-end");
  assert.ok(coordinator.getCPRMonitorState("session-a", "instruction-cpr-end"));
  await coordinator.closeSession("session-a", "call-ended");
  assert.equal(
    coordinator.getCPRMonitorState("session-a", "instruction-cpr-end"),
    null
  );
  const endCleared = emissions
    .filter(({ event, payload }) =>
      event === "visual:cpr:monitor" &&
      payload.instructionId === "instruction-cpr-end" &&
      payload.state === null
    );
  assert.deepEqual(endCleared.map(({ role }) => role), [
    "dispatcher",
    "citizen"
  ]);
});

test("reference-checked medical prototypes remain demo-only and approval-gated", async () => {
  const referenceCheckedMatch = ({ sessionId, instructionId }) =>
    createMatch(sessionId, instructionId, "stroke-smile", {
      ...medicalPrototypeMetadata("reference_checked_not_clinically_approved")
    });
  const prototype = createCoordinatorHarness({
    allowAutomaticMode: true,
    allowUnreviewedMedicalPrototypes: true,
    results: [matchResult("instruction-stroke-smile")],
    matcher: referenceCheckedMatch
  });

  const result = await prototype.coordinator.processTranscript({
    sessionId: "session-a",
    speaker: "dispatcher"
  });
  const proposal = prototype.emissions.find(
    ({ event }) => event === "visual:proposal"
  );
  assert.equal(result.visualStatus, "pending");
  assert.match(proposal.payload.medicalReviewWarning, /not clinically approved/i);
  assert.equal(
    prototype.emissions.some(({ event }) => event === "visual:display"),
    false
  );
  await assert.rejects(
    prototype.coordinator.setMode("session-a", "automatic"),
    { code: "MEDICAL_PROTOTYPE_REQUIRES_CONTROLLED_MODE" }
  );
  await prototype.coordinator.approve("session-a", "instruction-stroke-smile");
  assert.equal(prototype.emissions.at(-1).event, "visual:display");

  const unsafeMetadata = createCoordinatorHarness({
    allowUnreviewedMedicalPrototypes: true,
    results: [matchResult("instruction-unsafe-stroke")],
    matcher: ({ sessionId, instructionId }) =>
      createMatch(sessionId, instructionId, "stroke-smile", {
        ...medicalPrototypeMetadata("reference_checked_not_clinically_approved"),
        clinicalDeploymentAllowed: true
      })
  });
  const blocked = await unsafeMetadata.coordinator.processTranscript({
    sessionId: "session-a",
    speaker: "dispatcher"
  });
  assert.equal(blocked.visualStatus, "unavailable");
});

test("matches missing server safety metadata are never published", async () => {
  const harness = createCoordinatorHarness({
    results: [matchResult("instruction-unclassified")],
    onMatchingError() {},
    matcher: ({ sessionId, instructionId }) => ({
      ...createMatch(sessionId, instructionId),
      medicalReviewStatus: undefined
    })
  });
  const result = await harness.coordinator.processTranscript({
    sessionId: "session-a",
    speaker: "dispatcher"
  });

  assert.equal(result.visualStatus, "unavailable");
  assert.equal(
    harness.emissions.some(({ event }) =>
      ["visual:proposal", "visual:display"].includes(event)
    ),
    false
  );
});

test("late match results for a replaced instruction are discarded", async () => {
  const firstMatch = createDeferred();
  const firstStarted = createDeferred();
  const harness = createCoordinatorHarness({
    allowAutomaticMode: true,
    results: [matchResult("instruction-1"), matchResult("instruction-2")],
    matcher(input) {
      if (input.instructionId === "instruction-1") {
        firstStarted.resolve();
        return firstMatch.promise;
      }
      return createMatch(input.sessionId, input.instructionId);
    }
  });
  const { coordinator, emissions } = harness;
  await coordinator.setMode("session-a", "automatic");

  const first = coordinator.processTranscript({
    sessionId: "session-a",
    speaker: "dispatcher"
  });
  await firstStarted.promise;

  await coordinator.processTranscript({
    sessionId: "session-a",
    speaker: "dispatcher"
  });
  firstMatch.resolve(createMatch("session-a", "instruction-1"));
  const firstResult = await first;

  assert.equal(firstResult.visualStatus, "stale");
  assert.deepEqual(
    emissions
      .filter(({ event }) => event === "visual:display")
      .map(({ payload }) => payload.instructionId),
    ["instruction-2"]
  );
});

test("explicit cancellation clears a pending or displayed visual on both screens", async () => {
  for (const displayBeforeCancellation of [false, true]) {
    const harness = createCoordinatorHarness({
      results: [
        matchResult("instruction-to-cancel"),
        {
          sessionId: "session-a",
          status: "CANCELLED",
          instructionId: "instruction-to-cancel"
        }
      ]
    });
    const { coordinator, emissions } = harness;
    await coordinator.processTranscript({
      sessionId: "session-a",
      speaker: "dispatcher"
    });
    if (displayBeforeCancellation) {
      await coordinator.approve("session-a", "instruction-to-cancel");
    }

    const result = await coordinator.processTranscript({
      sessionId: "session-a",
      speaker: "dispatcher"
    });
    assert.equal(result.status, "CANCELLED");
    assert.deepEqual(
      emissions
        .filter(({ event }) => event === "visual:clear")
        .map(({ role, payload }) => ({
          role,
          instructionId: payload.instructionId
        })),
      [
        { role: "citizen", instructionId: "instruction-to-cancel" },
        { role: "dispatcher", instructionId: "instruction-to-cancel" }
      ]
    );
    await assert.rejects(
      coordinator.approve("session-a", "instruction-to-cancel"),
      { code: "VISUAL_APPROVAL_NOT_AVAILABLE" }
    );
  }
});

test("late visual match results cannot reappear after explicit cancellation", async () => {
  const pendingMatch = createDeferred();
  const matchStarted = createDeferred();
  const harness = createCoordinatorHarness({
    results: [
      matchResult("instruction-to-cancel"),
      {
        sessionId: "session-a",
        status: "CANCELLED",
        instructionId: "instruction-to-cancel"
      }
    ],
    matcher() {
      matchStarted.resolve();
      return pendingMatch.promise;
    }
  });
  const { coordinator, emissions } = harness;
  const matching = coordinator.processTranscript({
    sessionId: "session-a",
    speaker: "dispatcher"
  });
  await matchStarted.promise;

  await coordinator.processTranscript({
    sessionId: "session-a",
    speaker: "dispatcher"
  });
  pendingMatch.resolve(createMatch("session-a", "instruction-to-cancel"));

  const result = await matching;
  assert.equal(result.visualStatus, "stale");
  assert.equal(
    emissions.some(({ event }) =>
      ["visual:proposal", "visual:display"].includes(event)
    ),
    false
  );
  assert.deepEqual(
    emissions
      .filter(({ event }) => event === "visual:clear")
      .map(({ role }) => role),
    ["citizen", "dispatcher"]
  );
});

test("room cleanup invalidates an in-flight match and clears transcript state", async () => {
  const pendingMatch = createDeferred();
  const matchStarted = createDeferred();
  const harness = createCoordinatorHarness({
    allowAutomaticMode: true,
    results: [matchResult("instruction-1")],
    matcher() {
      matchStarted.resolve();
      return pendingMatch.promise;
    }
  });
  const { coordinator, emissions, cleanedSessions } = harness;

  await coordinator.setMode("session-a", "automatic");
  const processing = coordinator.processTranscript({
    sessionId: "session-a",
    speaker: "dispatcher"
  });
  await matchStarted.promise;
  await coordinator.closeSession("session-a", "room-ending");
  pendingMatch.resolve(createMatch("session-a", "instruction-1"));

  const result = await processing;
  assert.equal(result.visualStatus, "stale");
  assert.deepEqual(cleanedSessions, ["session-a"]);
  assert.equal(
    emissions.some(({ event }) => event === "visual:display"),
    false
  );
  assert.equal(emissions.at(-1).event, "visual:clear");
});

test("temporary disconnect clears visuals but preserves history and allows new instructions", async () => {
  const harness = createCoordinatorHarness({
    allowAutomaticMode: true,
    results: [
      matchResult("instruction-1"),
      matchResult("instruction-1"),
      matchResult("instruction-2")
    ]
  });
  const { activeSessions, coordinator, emissions, cleanedSessions } = harness;

  await coordinator.setMode("session-a", "automatic");
  await coordinator.processTranscript({
    sessionId: "session-a",
    speaker: "dispatcher"
  });
  assert.equal(emissions.at(-1).event, "visual:display");

  activeSessions.delete("session-a");
  await coordinator.disconnectSession("session-a");
  assert.equal(emissions.at(-2).event, "visual:clear");
  assert.equal(emissions.at(-1).event, "visual:cancelled");
  assert.deepEqual(cleanedSessions, []);

  activeSessions.add("session-a");
  const repeated = await coordinator.processTranscript({
    sessionId: "session-a",
    speaker: "dispatcher"
  });
  assert.equal(repeated.visualStatus, "not-restored");
  assert.equal(harness.getMatchCount(), 1);
  assert.equal(coordinator.getMode("session-a"), "automatic");

  await coordinator.processTranscript({
    sessionId: "session-a",
    speaker: "dispatcher"
  });
  assert.equal(harness.getMatchCount(), 2);
  assert.equal(emissions.at(-1).event, "visual:display");
  assert.equal(emissions.at(-1).payload.instructionId, "instruction-2");
  assert.deepEqual(cleanedSessions, []);
});

test("temporary disconnect invalidates a match still in flight", async () => {
  const pendingMatch = createDeferred();
  const matchStarted = createDeferred();
  const harness = createCoordinatorHarness({
    allowAutomaticMode: true,
    results: [matchResult("instruction-1")],
    matcher() {
      matchStarted.resolve();
      return pendingMatch.promise;
    }
  });
  const { activeSessions, coordinator, emissions, cleanedSessions } = harness;

  await coordinator.setMode("session-a", "automatic");
  const processing = coordinator.processTranscript({
    sessionId: "session-a",
    speaker: "dispatcher"
  });
  await matchStarted.promise;

  activeSessions.delete("session-a");
  await coordinator.disconnectSession("session-a");
  activeSessions.add("session-a");
  pendingMatch.resolve(createMatch("session-a", "instruction-1"));

  const result = await processing;
  assert.equal(result.visualStatus, "stale");
  assert.equal(
    emissions.some(({ event }) => event === "visual:display"),
    false
  );
  assert.deepEqual(cleanedSessions, []);
});

test("no match and model failures never display media or fail the call workflow", async () => {
  const errors = [];
  const noMatchHarness = createCoordinatorHarness({
    results: [matchResult("instruction-1")],
    matcher: async () => null
  });
  const noMatchResult = await noMatchHarness.coordinator.processTranscript({
    sessionId: "session-a",
    speaker: "dispatcher"
  });
  assert.equal(noMatchResult.visualStatus, "no-match");
  assert.equal(
    noMatchHarness.emissions.some(({ event }) => event === "visual:display"),
    false
  );

  const unavailableHarness = createCoordinatorHarness({
    results: [matchResult("instruction-2")],
    matcher: async () => {
      throw new Error("model unavailable");
    },
    onMatchingError(error) {
      errors.push(error.message);
    }
  });
  const unavailableResult = await unavailableHarness.coordinator.processTranscript({
    sessionId: "session-a",
    speaker: "dispatcher"
  });
  assert.equal(unavailableResult.visualStatus, "unavailable");
  assert.deepEqual(errors, ["model unavailable"]);
  assert.equal(
    unavailableHarness.emissions.some(({ event }) => event === "visual:display"),
    false
  );
});

test("reports AI provider failures generically to the dispatcher only", async () => {
  const emissions = [];
  const errors = [
    Object.assign(new Error("provider payload must not be exposed"), {
      name: "AIServiceError",
      code: "API_ERROR"
    }),
    Object.assign(new Error("provider timeout details must not be exposed"), {
      name: "AIServiceError",
      code: "TIMEOUT"
    })
  ];
  const coordinator = createInstructionCoordinator({
    async handleTranscript() {
      throw errors.shift();
    },
    cleanupTranscriptSession() {},
    async matchVisualInstruction() {
      throw new Error("Visual matching should not run after an AI failure.");
    },
    getRoomStatus() {
      return "active";
    },
    async emitToRole(sessionId, role, event, payload) {
      emissions.push({ sessionId, role, event, payload });
    }
  });

  for (const [index, code] of ["API_ERROR", "TIMEOUT"].entries()) {
    const result = await coordinator.processTranscript({
      sessionId: `provider-error-${index}`,
      speaker: "dispatcher"
    });
    assert.equal(result.status, "INCOMPLETE");
    assert.equal(result.reason, "AI_UNAVAILABLE");
    assert.equal(emissions[index].role, "dispatcher");
    assert.equal(emissions[index].event, "transcript:error");
    assert.equal(emissions[index].payload.code, "AI_UNAVAILABLE");
    assert.match(emissions[index].payload.message, /temporarily unavailable/i);
    assert.doesNotMatch(emissions[index].payload.message, /provider payload|timeout details/i);
  }

  assert.equal(emissions.length, 2);
  assert.equal(emissions.some(({ role }) => role === "citizen"), false);
});

test("cleans transcript analysis before waiting for visual cleanup notifications", async () => {
  let resolveMatch;
  let releaseVisualClear;
  const matchStarted = createDeferred();
  const visualClearStarted = createDeferred();
  const transcriptCleanup = [];
  const emissions = [];
  const matchResultValue = matchResult("instruction-ending");
  let holdFirstVisualClear = true;
  const coordinator = createInstructionCoordinator({
    async handleTranscript() {
      return matchResultValue;
    },
    cleanupTranscriptSession(sessionId) {
      transcriptCleanup.push(sessionId);
    },
    matchVisualInstruction() {
      matchStarted.resolve();
      return new Promise((resolve) => {
        resolveMatch = resolve;
      });
    },
    getRoomStatus() {
      return "active";
    },
    async emitToRole(_sessionId, role, event) {
      emissions.push({ role, event });
      if (event === "visual:clear" && holdFirstVisualClear) {
        holdFirstVisualClear = false;
        visualClearStarted.resolve();
        await new Promise((resolve) => {
          releaseVisualClear = resolve;
        });
      }
    }
  });

  const processing = coordinator.processTranscript({
    sessionId: "session-a",
    speaker: "dispatcher"
  });
  await matchStarted.promise;
  const closing = coordinator.closeSession("session-a", "room-ending");
  await visualClearStarted.promise;

  assert.deepEqual(transcriptCleanup, ["session-a"]);

  releaseVisualClear();
  resolveMatch(createMatch("session-a", "instruction-ending"));
  await Promise.all([closing, processing]);
  assert.deepEqual(
    emissions
      .filter(({ event }) => event === "visual:clear")
      .map(({ role }) => role),
    ["citizen", "dispatcher"]
  );
  assert.equal(
    emissions.some(({ event }) =>
      ["visual:proposal", "visual:display"].includes(event)
    ),
    false
  );
});

test("suppresses queued visual publication when termination starts before socket delivery", async () => {
  const proposalStarted = createDeferred();
  const emissions = [];
  let releaseProposal;
  const coordinator = createInstructionCoordinator({
    async handleTranscript() {
      return matchResult("instruction-ending");
    },
    cleanupTranscriptSession() {},
    async matchVisualInstruction({ sessionId, instructionId }) {
      return createMatch(sessionId, instructionId);
    },
    getRoomStatus() {
      return "active";
    },
    async emitToRole(sessionId, role, event, payload, shouldDeliver) {
      if (event === "visual:proposal") {
        proposalStarted.resolve();
        await new Promise((resolve) => {
          releaseProposal = resolve;
        });
      }
      if (shouldDeliver()) {
        emissions.push({ sessionId, role, event, payload });
      }
    }
  });

  const processing = coordinator.processTranscript({
    sessionId: "session-a",
    speaker: "dispatcher"
  });
  await proposalStarted.promise;
  const ending = coordinator.beginSessionEnding("session-a", "room-ending");

  releaseProposal();
  await Promise.all([processing, ending]);

  assert.equal(
    emissions.some(({ event }) =>
      ["visual:proposal", "visual:display"].includes(event)
    ),
    false
  );
  assert.ok(emissions.some(({ event }) => event === "visual:clear"));
});

test("rejects new transcript and visual control requests while the room is ending", async () => {
  const harness = createCoordinatorHarness({
    results: [matchResult("instruction-after-ending")]
  });
  const { coordinator } = harness;

  await coordinator.beginSessionEnding("session-a", "room-ending");

  await assert.rejects(
    coordinator.processTranscript({
      sessionId: "session-a",
      speaker: "dispatcher"
    }),
    { code: "ROOM_ENDING" }
  );
  await assert.rejects(
    coordinator.setMode("session-a", "controlled"),
    { code: "ROOM_ENDING" }
  );

  coordinator.completeSessionEnding("session-a");
  const result = await coordinator.processTranscript({
    sessionId: "session-a",
    speaker: "dispatcher"
  });
  assert.equal(result.status, "MATCH");
});

test("a cancelled instruction stays hidden while a new instruction can be matched", async () => {
  const harness = createCoordinatorHarness({
    results: [
      matchResult("instruction-1"),
      matchResult("instruction-1"),
      matchResult("instruction-2")
    ]
  });
  const { coordinator, emissions } = harness;

  await coordinator.processTranscript({
    sessionId: "session-a",
    speaker: "dispatcher"
  });
  await coordinator.cancelVisualization("session-a", "instruction-1");
  await coordinator.processTranscript({
    sessionId: "session-a",
    speaker: "dispatcher"
  });
  assert.equal(harness.getMatchCount(), 1);

  await coordinator.processTranscript({
    sessionId: "session-a",
    speaker: "dispatcher"
  });
  assert.equal(harness.getMatchCount(), 2);
  assert.equal(emissions.at(-1).payload.instructionId, "instruction-2");
});

function createSocket(id, participant) {
  const handlers = new Map();
  const emitted = [];
  return {
    id,
    data: participant ? { participant } : {},
    handlers,
    emitted,
    on(event, handler) {
      handlers.set(event, handler);
    },
    emit(event, payload) {
      emitted.push({ event, payload });
    },
    receive(event, ...args) {
      const handler = handlers.get(event);
      return handler ? handler(...args) : undefined;
    }
  };
}

test("visual socket controls require an authenticated dispatcher and accept no client transcripts", async () => {
  let onConnection;
  const calls = [];
  const io = {
    on(event, handler) {
      if (event === "connection") {
        onConnection = handler;
      }
    }
  };
  const coordinator = {
    getMode: () => "controlled",
    getCPRMonitorState: (sessionId, instructionId) => ({
      sessionId,
      instructionId,
      timerStartedAt: 100,
      beatStartedAt: 100
    }),
    setMode: async (sessionId, mode) => ({ sessionId, mode }),
    approve: async (sessionId, instructionId) => ({ sessionId, instructionId }),
    cancelVisualization: async (sessionId, instructionId) => ({
      sessionId,
      instructionId
    }),
    resetCPRMonitorTimer: async (sessionId, instructionId) => ({
      sessionId,
      instructionId,
      timerStartedAt: 200,
      beatStartedAt: 100
    }),
    closeSession(sessionId, reason) {
      calls.push({ sessionId, reason });
    },
    disconnectSession(sessionId) {
      calls.push({ sessionId, reason: "temporary-disconnect" });
    }
  };
  const roomService = {
    getPublicRoom: () => ({ status: "active" })
  };
  registerVisualInstructionSocketHandlers(io, roomService, coordinator);

  const dispatcher = createSocket("dispatcher", {
    sessionId: "session-a",
    role: "dispatcher"
  });
  const citizen = createSocket("citizen", {
    sessionId: "session-a",
    role: "citizen"
  });
  const unauthenticated = createSocket("unauthenticated");
  onConnection(dispatcher);
  onConnection(citizen);
  onConnection(unauthenticated);

  const dispatcherMode = await new Promise((resolve) => {
    dispatcher.receive("visual:mode:set", { mode: "automatic" }, resolve);
  });
  assert.deepEqual(dispatcherMode, {
    ok: true,
    sessionId: "session-a",
    mode: "automatic"
  });

  const citizenMode = await new Promise((resolve) => {
    citizen.receive("visual:mode:set", { mode: "automatic" }, resolve);
  });
  assert.equal(citizenMode.error.code, "DISPATCHER_REQUIRED");

  const unauthenticatedMode = await new Promise((resolve) => {
    unauthenticated.receive("visual:mode:set", { mode: "automatic" }, resolve);
  });
  assert.equal(unauthenticatedMode.error.code, "NOT_A_PARTICIPANT");

  const monitorState = await new Promise((resolve) => {
    citizen.receive(
      "visual:cpr:monitor:get",
      { instructionId: "instruction-1" },
      resolve
    );
  });
  assert.equal(monitorState.ok, true);
  assert.equal(monitorState.sessionId, "session-a");

  const citizenReset = await new Promise((resolve) => {
    citizen.receive(
      "visual:cpr:monitor:reset",
      { instructionId: "instruction-1" },
      resolve
    );
  });
  assert.equal(citizenReset.error.code, "DISPATCHER_REQUIRED");

  const dispatcherReset = await new Promise((resolve) => {
    dispatcher.receive(
      "visual:cpr:monitor:reset",
      { instructionId: "instruction-1" },
      resolve
    );
  });
  assert.equal(dispatcherReset.ok, true);
  assert.equal(dispatcherReset.state.timerStartedAt, 200);

  assert.equal(dispatcher.handlers.has("transcript"), false);
  assert.equal(dispatcher.handlers.has("transcript:event"), false);
  await dispatcher.receive("room:end");
  dispatcher.receive("disconnect");
  assert.deepEqual(calls, [
    { sessionId: "session-a", reason: "temporary-disconnect" }
  ]);
});

test("a cancellation without an instruction ID preserves the newer same-session visual", async () => {
  const emissions = [];
  const published = [];
  const results = [];
  const activeSessions = new Set(["session-a"]);
  const coordinator = createInstructionCoordinator({
    async handleTranscript() {
      return results.shift();
    },
    cleanupTranscriptSession() {},
    async matchVisualInstruction({ sessionId, instructionId }) {
      return createMatch(sessionId, instructionId);
    },
    getRoomStatus(sessionId) {
      return activeSessions.has(sessionId) ? "active" : "ended";
    },
    emitToRole(sessionId, role, event, payload) {
      emissions.push({ sessionId, role, event, payload });
    },
    onInstructionResult(result) {
      published.push(result);
    }
  });

  results.push(matchResult("older-instruction"));
  await coordinator.processTranscript({
    sessionId: "session-a",
    speaker: "dispatcher"
  });
  results.push(matchResult("newer-instruction"));
  const newer = await coordinator.processTranscript({
    sessionId: "session-a",
    speaker: "dispatcher"
  });
  assert.equal(newer.visualStatus, "pending");

  results.push({ sessionId: "session-a", status: "CANCELLED" });
  const cancellation = await coordinator.processTranscript({
    sessionId: "session-a",
    speaker: "dispatcher"
  });

  assert.equal(cancellation.status, "CANCELLED");
  assert.equal(cancellation.instructionId, undefined);
  assert.deepEqual(published.map(({ status }) => status), ["MATCH", "MATCH"]);
  assert.deepEqual(
    emissions
      .filter((entry) => entry.event === "visual:clear")
      .map((entry) => [entry.sessionId, entry.role, entry.payload.instructionId]),
    [
      ["session-a", "citizen", "older-instruction"],
      ["session-a", "dispatcher", "older-instruction"]
    ]
  );
  assert.equal(
    emissions.some((entry) => entry.event === "visual:cancelled"),
    false
  );
  await coordinator.approve("session-a", "newer-instruction");
  assert.equal(emissions.at(-1).event, "visual:display");
  assert.equal(emissions.at(-1).payload.instructionId, "newer-instruction");
  assert.equal(
    emissions.some(
      (entry) =>
        entry.event === "visual:clear" &&
        entry.payload.instructionId === "newer-instruction"
    ),
    false,
    "the cancellation without an ID cannot clear the current instruction"
  );
});

test("a cancellation clears only the pending proposal for its own instruction", async () => {
  const emissions = [];
  const results = [];
  const activeSessions = new Set(["session-a"]);
  const coordinator = createInstructionCoordinator({
    async handleTranscript() {
      return results.shift();
    },
    cleanupTranscriptSession() {},
    async matchVisualInstruction({ sessionId, instructionId }) {
      return createMatch(sessionId, instructionId);
    },
    getRoomStatus(sessionId) {
      return activeSessions.has(sessionId) ? "active" : "ended";
    },
    emitToRole(sessionId, role, event, payload) {
      emissions.push({ sessionId, role, event, payload });
    }
  });

  results.push(matchResult("instruction-1"));
  const pending = await coordinator.processTranscript({
    sessionId: "session-a",
    speaker: "dispatcher"
  });
  assert.equal(pending.visualStatus, "pending");

  results.push({
    sessionId: "session-a",
    status: "CANCELLED",
    instructionId: "instruction-1"
  });
  const cancellation = await coordinator.processTranscript({
    sessionId: "session-a",
    speaker: "dispatcher"
  });

  assert.equal(cancellation.status, "CANCELLED");
  assert.equal(cancellation.instructionId, "instruction-1");
  assert.deepEqual(
    emissions
      .filter((entry) => entry.event === "visual:clear")
      .map((entry) => [entry.role, entry.payload.instructionId]),
    [
      ["citizen", "instruction-1"],
      ["dispatcher", "instruction-1"]
    ]
  );
  await assert.rejects(
    coordinator.approve("session-a", "instruction-1"),
    (error) => error.code === "VISUAL_APPROVAL_NOT_AVAILABLE"
  );
});

test("a cancellation clears an approved visual for the same instruction only", async () => {
  const emissions = [];
  const results = [];
  const activeSessions = new Set(["session-a"]);
  const coordinator = createInstructionCoordinator({
    async handleTranscript() {
      return results.shift();
    },
    cleanupTranscriptSession() {},
    async matchVisualInstruction({ sessionId, instructionId }) {
      return createMatch(sessionId, instructionId);
    },
    getRoomStatus(sessionId) {
      return activeSessions.has(sessionId) ? "active" : "ended";
    },
    emitToRole(sessionId, role, event, payload) {
      emissions.push({ sessionId, role, event, payload });
    }
  });

  results.push(matchResult("instruction-1"));
  await coordinator.processTranscript({
    sessionId: "session-a",
    speaker: "dispatcher"
  });
  await coordinator.approve("session-a", "instruction-1");
  assert.equal(emissions.at(-1).event, "visual:display");

  results.push({
    sessionId: "session-a",
    status: "CANCELLED",
    instructionId: "instruction-1"
  });
  const cancellation = await coordinator.processTranscript({
    sessionId: "session-a",
    speaker: "dispatcher"
  });

  assert.equal(cancellation.status, "CANCELLED");
  assert.equal(cancellation.instructionId, "instruction-1");
  const clears = emissions.filter((entry) => entry.event === "visual:clear");
  assert.deepEqual(
    clears.map((entry) => [entry.role, entry.payload.instructionId]),
    [
      ["citizen", "instruction-1"],
      ["dispatcher", "instruction-1"]
    ]
  );
  assert.equal(clears[0].payload.reason, "instruction-cancelled");
  await assert.rejects(
    coordinator.cancelVisualization("session-a", "instruction-1"),
    (error) => error.code === "STALE_INSTRUCTION"
  );
});

test("local NO_MATCH and older provider success cannot clear a newer failure", async () => {
  const sessionId = "session-a";
  const local = { sessionId, status: "NO_MATCH" };
  const valid = { ...local };
  require("../services/validatedAnalysis").add(valid);
  const pending = createDeferred();
  const failure = { then(resolve, reject) { reject({ name: "AIServiceError" }); } };
  const { coordinator, emissions } = createCoordinatorHarness({
    results: [failure, local, pending.promise, failure, valid]
  });
  const run = () => coordinator.processTranscript({ sessionId });
  await run();
  await run();
  const older = run();
  await run();
  pending.resolve(valid);
  await older;
  await run();
  await new Promise(setImmediate);
  assert.deepEqual(emissions.map(item => item.event), [
    "transcript:error", "transcript:error", "transcript:recovered"
  ]);
  assert.notEqual(emissions[0].payload.errorId, emissions[1].payload.errorId);
  assert.deepEqual(emissions[2].payload, {
    sessionId, code: "AI_UNAVAILABLE", errorId: emissions[1].payload.errorId
  });
});

test("snapshot reconciliation is read-only, respects holds and cannot revive a cancelled visual", async () => {
  const sessionId = "session-a";
  const { coordinator, emissions } = createCoordinatorHarness({
    results: [matchResult("one"), matchResult("two")]
  });
  const read = () => coordinator.getVisualState(sessionId);
  await coordinator.processTranscript({ sessionId });
  assert.equal(read().canApprove, true);
  const approval = coordinator.approve(sessionId, "one");
  assert.equal(read().status, "displaying");
  assert.equal(read().canApprove, false);
  await approval;
  assert.equal(read().status, "displayed");
  await assert.rejects(coordinator.approve(sessionId, "one"), { code: "VISUAL_APPROVAL_NOT_AVAILABLE" });
  await coordinator.processTranscript({ sessionId });
  assert.equal(read().candidate.instructionId, "two");
  await assert.rejects(coordinator.approve(sessionId, "one"), { code: "VISUAL_APPROVAL_NOT_AVAILABLE" });
  coordinator.holdSplitNegation(sessionId);
  assert.equal(read().canApprove, false);
  await assert.rejects(coordinator.approve(sessionId, "two"), { code: "VISUAL_APPROVAL_NOT_AVAILABLE" });
  await coordinator.cancelVisualization(sessionId, "two");
  assert.equal(read().candidate, null);
  assert.equal(read().canApprove, false);
  assert.equal(emissions.filter(e => e.event === "visual:display").length, 1);
});

test("concurrent and repeated stops clear once and still validate the active ID", async () => {
  const sessionId = "session-a";
  const { coordinator, emissions } = createCoordinatorHarness({
    results: [matchResult("one"), matchResult("two")]
  });
  await coordinator.processTranscript({ sessionId });
  await coordinator.approve(sessionId, "one");
  const stop = () => coordinator.cancelVisualization(sessionId, "one");
  await Promise.all([stop(), stop()]);
  await stop();
  assert.equal(emissions.filter(e => e.event === "visual:cancelled").length, 1);
  assert.equal(emissions.filter(e => e.event === "visual:clear" && e.role === "citizen").length, 1);
  await coordinator.processTranscript({ sessionId });
  await assert.rejects(stop(), { code: "STALE_INSTRUCTION" });
  assert.equal(coordinator.getVisualState(sessionId).candidate.instructionId, "two");
});
