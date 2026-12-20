require("dotenv").config();

const { io, server } = require("../server.js");

const ROLE_NAMES = ["dispatcher", "citizen"];
const CHUNK_BYTES = 3200;
const sessions = new Map();
let rejectedMessages = 0;

function getSession(sessionId) {
  let session = sessions.get(sessionId);
  if (!session) {
    session = {
      speakers: { dispatcher: [], citizen: [] },
      summaryPrinted: false,
      disconnectTimer: null
    };
    sessions.set(sessionId, session);
  }
  return session;
}

function getAudioByteLength(audio) {
  if (audio instanceof ArrayBuffer || ArrayBuffer.isView(audio)) {
    return audio.byteLength;
  }
  return null;
}

function getAuthenticatedSpeaker(socket, payload) {
  const participant = socket.data.participant;
  if (
    !participant ||
    !payload ||
    participant.sessionId !== payload.sessionId ||
    participant.role !== payload.speaker ||
    !ROLE_NAMES.includes(payload.speaker)
  ) {
    rejectedMessages += 1;
    return null;
  }
  return payload.speaker;
}

function summarizeSession(sessionId, session, reason, serverResult) {
  const summary = { sessionId, reason, completion: "normal", missingAudioEnd: [], speakers: {} };
  for (const speaker of ROLE_NAMES) {
    const stream = session.speakers[speaker].at(-1);
    if (stream && !stream.ended) {
      summary.missingAudioEnd.push(speaker);
    }

    summary.speakers[speaker] = {
      streamStarted: Boolean(stream),
      ended: stream?.ended ?? false,
      disconnected: stream?.disconnected ?? false,
      chunks: stream?.chunks ?? 0,
      bytes: stream?.bytes ?? 0,
      firstSequence: stream?.firstSequence ?? null,
      lastSequence: stream?.lastSequence ?? null,
      sequenceContinuous: stream
        ? stream.chunks > 0 &&
          stream.firstSequence === 0 &&
          stream.sequenceErrors === 0 &&
          stream.lastSequence === stream.chunks - 1
        : null,
      invalidChunkSizes: stream?.invalidChunkSizes ?? 0
    };
  }
  if (
    summary.missingAudioEnd.length > 0 ||
    reason === "unexpected_disconnect" ||
    reason === "room_end_disconnected" ||
    serverResult?.completion === "incomplete"
  ) {
    summary.completion = "incomplete";
  }

  if (serverResult) {
    summary.missingAudioEnd = [
      ...new Set([
        ...summary.missingAudioEnd,
        ...(serverResult.missingAudioEnd || [])
      ])
    ];
    summary.reason = serverResult.reason;
  }
  return summary;
}

function printReport(sessionId, session, reason, serverResult) {
  if (session.summaryPrinted) {
    return;
  }

  session.summaryPrinted = true;
  clearTimeout(session.disconnectTimer);
  console.log(
    JSON.stringify({
      ...summarizeSession(sessionId, session, reason, serverResult),
      rejectedMessages
    })
  );
}

function registerTemporaryAudioReceiver(
  ioInstance,
  { disconnectReportDelayMs = 6000 } = {}
) {
  ioInstance.on("connection", (socket) => {
    socket.on("audio:start", (payload) => {
      const speaker = getAuthenticatedSpeaker(socket, payload);
      if (!speaker) {
        return;
      }

      const session = getSession(payload.sessionId);
      if (session.summaryPrinted) {
        session.speakers = { dispatcher: [], citizen: [] };
        session.summaryPrinted = false;
      }
      clearTimeout(session.disconnectTimer);
      session.disconnectTimer = null;
      session.speakers[speaker].push({
        chunks: 0,
        bytes: 0,
        firstSequence: null,
        lastSequence: null,
        nextSequence: 0,
        sequenceErrors: 0,
        invalidChunkSizes: 0,
        ended: false,
        disconnected: false
      });
    });

    socket.on("audio:chunk", (payload) => {
      const speaker = getAuthenticatedSpeaker(socket, payload);
      if (!speaker || !Number.isInteger(payload.sequence)) {
        rejectedMessages += 1;
        return;
      }

      const session = sessions.get(payload.sessionId);
      const stream = session?.speakers[speaker].at(-1);
      const byteLength = getAudioByteLength(payload.audio);
      if (!stream || stream.ended || byteLength === null) {
        rejectedMessages += 1;
        return;
      }

      if (payload.sequence !== stream.nextSequence) {
        stream.sequenceErrors += 1;
      }
      if (stream.firstSequence === null) {
        stream.firstSequence = payload.sequence;
      }
      stream.lastSequence = payload.sequence;
      stream.nextSequence = payload.sequence + 1;
      stream.chunks += 1;
      stream.bytes += byteLength;
      if (byteLength !== CHUNK_BYTES) {
        stream.invalidChunkSizes += 1;
      }
    });

    socket.on("audio:end", (payload) => {
      const speaker = getAuthenticatedSpeaker(socket, payload);
      if (!speaker) {
        return;
      }

      const session = sessions.get(payload.sessionId);
      const stream = session?.speakers[speaker].at(-1);
      if (!stream || stream.ended) {
        rejectedMessages += 1;
        return;
      }

      stream.ended = true;
    });

    socket.on("disconnect", () => {
      const participant = socket.data.participant;
      if (!participant) {
        return;
      }

      const serverResult = socket.data.roomEndResult;
      let session = sessions.get(participant.sessionId);
      if (!session && (serverResult || socket.data.roomEndPending)) {
        session = getSession(participant.sessionId);
      }
      const stream = session?.speakers[participant.role].at(-1);
      if (!session || session.summaryPrinted) {
        return;
      }

      if (stream && !stream.ended) {
        stream.disconnected = true;
      }
      if (serverResult) {
        printReport(
          participant.sessionId,
          session,
          serverResult.reason,
          serverResult
        );
      } else if (socket.data.roomEndPending) {
        session.disconnectTimer ||= setTimeout(
          () =>
            printReport(
              participant.sessionId,
              session,
              "room_end_disconnected"
            ),
          disconnectReportDelayMs
        );
        session.disconnectTimer.unref?.();
      } else {
        printReport(participant.sessionId, session, "unexpected_disconnect");
      }
    });
  });

  return {
    getRejectedMessageCount() {
      return rejectedMessages;
    }
  };
}

if (require.main === module) {
  registerTemporaryAudioReceiver(io);
  const port = process.env.PORT || 3000;
  server.listen(port, () => {
    console.log(`Temporary audio receiver listening on http://localhost:${port}`);
    console.log("It checks stream metadata only and never stores or logs audio content.");
  });
}

module.exports = { registerTemporaryAudioReceiver };
