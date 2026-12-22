"use strict";

const CPR_DEMO_VISUAL = Object.freeze({
  mediaId: "cpr",
  mediaType: "animation",
  mediaUrl: "/media/animations/cpr.svg",
  text: "CPR demonstration animation",
  requiresDispatcherApproval: true,
  medicalReviewStatus: "unreviewed_prototype",
  medicalReviewWarning: "UNVALIDATED PROTOTYPE MEDICAL VISUAL — NOT CLINICALLY VALIDATED. Demonstration only; not medical guidance."
});

function registerCprDemoSocket(io, socket, states) {
  const { sessionId, speaker, prototypeMode } = socket.data.liveAidParticipant;
  if (prototypeMode !== true) return;
  const room = `demo-visual:${sessionId}`;
  socket.join(room);

  const acknowledge = (callback, response) => {
    if (typeof callback === "function") callback(response);
  };
  const publishState = (state) => {
    io.to(room).emit("demo:cpr:state", { sessionId, state });
  };
  const requirePrototypeMode = (payload, callback) => {
    if (prototypeMode === true && payload?.prototypeMode === "cpr-demo-v1") {
      return true;
    }
    acknowledge(callback, {
      ok: false,
      message: "This action requires explicit CPR prototype mode."
    });
    return false;
  };
  const requireDispatcher = (payload, callback) => {
    if (!requirePrototypeMode(payload, callback)) return false;
    if (speaker === "dispatcher") return true;
    acknowledge(callback, {
      ok: false,
      message: "Only the dispatcher can control the CPR demo."
    });
    return false;
  };

  socket.on("demo:cpr:state:get", (payload, callback) => {
    if (!requirePrototypeMode(payload, callback)) return;
    if (payload?.sessionId !== sessionId) {
      acknowledge(callback, { ok: false, message: "The demo session did not match." });
      return;
    }
    acknowledge(callback, { ok: true, state: states.get(sessionId) || null });
  });

  socket.on("demo:cpr:display", (payload, callback) => {
    if (!requireDispatcher(payload, callback)) return;
    if (payload?.sessionId !== sessionId) {
      acknowledge(callback, { ok: false, message: "The demo session did not match." });
      return;
    }
    if (payload.dispatcherApproved !== true) {
      acknowledge(callback, {
        ok: false,
        message: "Dispatcher approval is required for the CPR prototype visual."
      });
      return;
    }

    const now = Date.now();
    const instanceId = (states.get(sessionId)?.instanceId || 0) + 1;
    const state = {
      sessionId,
      visual: CPR_DEMO_VISUAL,
      instanceId,
      timerStartedAt: now,
      beatStartedAt: now
    };
    states.set(sessionId, state);
    publishState(state);
    acknowledge(callback, { ok: true });
  });

  socket.on("demo:cpr:reset", (payload, callback) => {
    if (!requireDispatcher(payload, callback)) return;
    if (payload?.sessionId !== sessionId) {
      acknowledge(callback, { ok: false, message: "The demo session did not match." });
      return;
    }

    const current = states.get(sessionId);
    if (!current) {
      acknowledge(callback, { ok: false, message: "No CPR animation is active." });
      return;
    }
    const state = { ...current, timerStartedAt: Date.now() };
    states.set(sessionId, state);
    publishState(state);
    acknowledge(callback, { ok: true });
  });

  socket.on("demo:cpr:cancel", (payload, callback) => {
    if (!requireDispatcher(payload, callback)) return;
    if (payload?.sessionId !== sessionId) {
      acknowledge(callback, { ok: false, message: "The demo session did not match." });
      return;
    }
    states.delete(sessionId);
    publishState(null);
    acknowledge(callback, { ok: true });
  });

  socket.on("disconnect", () => {
    void io.in(room).fetchSockets().then((remainingSockets) => {
      const dispatcherConnected = remainingSockets.some(
        (remaining) => remaining.data.liveAidParticipant?.speaker === "dispatcher"
      );
      if (!dispatcherConnected && states.delete(sessionId)) {
        publishState(null);
      }
    }).catch((error) => {
      console.error("Could not clean up CPR demo state:", error.message);
    });
  });
}

module.exports = { registerCprDemoSocket };
