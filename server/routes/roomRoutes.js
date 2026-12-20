const express = require("express");

function createRoomRoutes({ roomService, clientUrl }) {
  const router = express.Router();

  router.post("/", (req, res) => {
    try {
      const room = roomService.createRoom();
      const joinUrl = new URL("/", clientUrl);
      joinUrl.searchParams.set("sessionId", room.sessionId);
      joinUrl.searchParams.set("role", "citizen");
      joinUrl.searchParams.set("token", room.tokens.citizen);

      res.status(201).json({
        sessionId: room.sessionId,
        dispatcherToken: room.tokens.dispatcher,
        citizenJoinUrl: joinUrl.toString(),
        room: roomService.getPublicRoom(room.sessionId)
      });
    } catch (error) {
      console.error("Failed to create room:", error);
      res.status(500).json({ error: "Failed to create room" });
    }
  });

  return router;
}

module.exports = createRoomRoutes;
