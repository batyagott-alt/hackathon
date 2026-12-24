
require("dotenv").config();

const express = require("express");
const cors = require("cors");
const http = require("http");
const { Server } = require("socket.io");

const createRoomRoutes = require("./routes/roomRoutes");
const visualMatchingRoute = require("./routes/visualMatchingRoute");
const { registerRoomSocketHandlers } = require("./socket/roomSocket");
const {
  registerVisualInstructionSocketHandlers
} = require("./socket/visualInstructionSocket");
const {
  registerTranscriptSocket,
  publishInstruction,
  cancelInstruction,
  endTranscriptionSession
} = require("./socket/transcriptSocket");
const roomService = require("./services/roomService");
const instructionCoordinator = require("./services/instructionWorkflow");
const { transcriptionService } = require("./services/transcriptionService");
const {
  createTranscriptInstructionBridge
} = require("./services/transcriptInstructionBridge");

const app = express();
const server = http.createServer(app);

const clientUrl = process.env.CLIENT_URL || "http://localhost:5173";

app.use(cors({ origin: clientUrl }));
app.use(express.json());

const io = new Server(server, {
  cors: {
    origin: clientUrl
  }
});

app.get("/api/health", (req, res) => {
  res.json({ status: "ok" });
});

app.use("/api/rooms", createRoomRoutes({ roomService, clientUrl }));
app.use("/api/visual-match", visualMatchingRoute);

instructionCoordinator.attachSocketServer(io);

const transcriptInstructionBridge = createTranscriptInstructionBridge({
  io,
  transcriptionService,
  instructionCoordinator,
  publishInstruction,
  cancelInstruction,
  endTranscriptionSession
});
const restoreInstructionResultHandler =
  instructionCoordinator.setInstructionResultHandler(
    transcriptInstructionBridge.onInstructionResult
  );

io.on("connection", (socket) => {
  console.log("Client connected:", socket.id);
});

const removeSessionCleanedListener = registerRoomSocketHandlers(io, roomService, {
  transcriptionService,
  waitForAudioEnd: transcriptInstructionBridge.waitForAudioEnd,
  onRoomEnding: (sessionId) =>
    transcriptInstructionBridge.beginSessionEnding(sessionId, "room-ending"),
  beforeRoomFinish: transcriptInstructionBridge.beforeRoomFinish,
  onRoomEnded: (sessionId) =>
    transcriptInstructionBridge.endSession(sessionId, "room-ended"),
  onSessionExpired: (sessionId) =>
    transcriptInstructionBridge.closeCoordinatorSession(sessionId),
  onInstructionCancelled: transcriptInstructionBridge.cancelVisualization,
  onAuthenticatedJoin({ socket, sessionId, role }) {
    socket.data.liveAidParticipant = {
      participantId: `${sessionId}:${role}`,
      sessionId,
      speaker: role
    };
    registerTranscriptSocket(io, socket);
    socket.data.liveAidTranscriptActive = true;
  }
});
registerVisualInstructionSocketHandlers(
  io,
  roomService,
  instructionCoordinator,
  { cancelInstruction }
);

server.once("close", () => {
  transcriptInstructionBridge.dispose();
  restoreInstructionResultHandler();
  removeSessionCleanedListener();
});

const PORT = process.env.PORT || 3000;

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
    if (process.env.VISUAL_TRACE === "true") {
      const { eligibleCatalog } = require("./services/mediaSelection");
      const ids = new Set(eligibleCatalog().map(item => item.id));
      console.info("visual:startup", {
        pid: process.pid, prototypeEnabled: process.env.VISUAL_PROTOTYPE_DEMO_MODE === "true",
        automaticAllowed: process.env.VISUAL_DEMO_MODE === "true",
        eligible: ids.size, cpr: ids.has("cpr"), handwashing: ids.has("wash-hands"),
        locator: ids.has("aed-locator")
      });
    }
  });
}

module.exports = { app, io, server };
