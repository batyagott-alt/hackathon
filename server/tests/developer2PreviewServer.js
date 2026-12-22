"use strict";

const http = require("node:http");
const path = require("node:path");
const express = require("express");
const { Server } = require("socket.io");
const dotenv = require("dotenv");
const { transcriptionService } = require("../services/transcriptionService");
const { registerTranscriptSocket } = require("../socket/transcriptSocket");
const { registerCprDemoSocket } = require("./cprDemoSocket");

const HOST = "127.0.0.1";
const PORT = 3002;
const CLIENT_BUILD = path.resolve(__dirname, "../../client/dist");
const ENV_FILE = path.resolve(__dirname, "../.env");
const SPEAKERS = new Set(["dispatcher", "citizen"]);
function startPreviewServer() {
  dotenv.config({ path: ENV_FILE, quiet: true });

  const app = express();
  app.get("/health", (request, response) => response.json({ status: "ok" }));
  app.get("/", (request, response) => response.redirect("/developer2-preview.html"));
  app.use(express.static(CLIENT_BUILD, { index: false }));

  const httpServer = http.createServer(app);
  const io = new Server(httpServer, {
    serveClient: false,
    cors: { origin: `http://${HOST}:${PORT}` }
  });
  const cprDemoStates = new Map();

  io.use((socket, next) => {
    const sessionId = socket.handshake.query.sessionId;
    const speaker = socket.handshake.query.speaker;
    if (
      typeof sessionId !== "string"
      || sessionId.trim() === ""
      || !SPEAKERS.has(speaker)
    ) {
      next(new Error("A preview session and valid speaker role are required."));
      return;
    }

    socket.data.liveAidParticipant = {
      participantId: `local-preview:${sessionId}:${speaker}`,
      sessionId,
      speaker,
      prototypeMode: socket.handshake.query.prototypeMode === "cpr-demo-v1"
    };
    next();
  });

  io.on("connection", (socket) => {
    registerTranscriptSocket(io, socket);
    registerCprDemoSocket(io, socket, cprDemoStates);
  });

  httpServer.listen(PORT, HOST, () => {
    console.log(`LiveAid developer preview is available at http://${HOST}:${PORT}`);
  });

  let shuttingDown = false;
  async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      cprDemoStates.clear();
      await transcriptionService.closeAll();
      await new Promise((resolve) => io.close(resolve));
      console.log(`LiveAid developer preview stopped (${signal}).`);
    } catch (error) {
      console.error("Preview shutdown failed:", error.message);
      process.exitCode = 1;
    }
  }

  return {
    app,
    io,
    httpServer,
    shutdown
  };
}

if (require.main === module) {
  const preview = startPreviewServer();
  process.once("SIGINT", () => { void preview.shutdown("SIGINT"); });
  process.once("SIGTERM", () => { void preview.shutdown("SIGTERM"); });
  preview.httpServer.on("error", (error) => {
    console.error("Preview server failed:", error.message);
    process.exitCode = 1;
  });
}

module.exports = { registerCprDemoSocket, startPreviewServer };
