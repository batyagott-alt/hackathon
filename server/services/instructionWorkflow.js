const roomService = require("./roomService");
const { cleanupSession, handleTranscript } = require("./transcriptHandler");
const { resolveSelection } = require("./mediaSelection");
const { createInstructionCoordinator } = require("./instructionCoordinator");

let socketServer;

const coordinator = createInstructionCoordinator({
  handleTranscript,
  cleanupTranscriptSession: cleanupSession,
  matchVisualInstruction: resolveSelection,
  allowAutomaticMode: process.env.VISUAL_DEMO_MODE === "true",
  allowUnreviewedMedicalPrototypes:
    process.env.VISUAL_PROTOTYPE_DEMO_MODE === "true",
  getRoomStatus(sessionId) {
    return roomService.getPublicRoom(sessionId).status;
  },
  async emitToRole(sessionId, role, event, payload, shouldDeliver = () => true) {
    if (!socketServer) {
      throw new Error("The Socket.IO server has not been attached.");
    }
    const started = performance.now();
    const sockets = await socketServer.in(sessionId).fetchSockets();
    let sent = false;
    for (const socket of sockets) {
      if (!shouldDeliver()) {
        break;
      }
      if (socket.data.participant?.role === role) {
        socket.emit(event, payload);
        sent = true;
      }
    }
    if (process.env.VISUAL_TRACE === "true" && event.startsWith("visual:")) {
      console.info("visual:delivery", { event, role, sent, ms: Math.round(performance.now() - started) });
    }
    return sent;
  }
});

module.exports = {
  ...coordinator,
  attachSocketServer(io) {
    socketServer = io;
  }
};
