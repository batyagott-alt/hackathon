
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
const roomService = require("./services/roomService");
const instructionCoordinator = require("./services/instructionWorkflow");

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

io.on("connection", (socket) => {
  console.log("Client connected:", socket.id);
});

registerRoomSocketHandlers(io, roomService);
registerVisualInstructionSocketHandlers(io, roomService, instructionCoordinator);

const PORT = process.env.PORT || 3000;

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
  });
}

module.exports = { app, io, server };
