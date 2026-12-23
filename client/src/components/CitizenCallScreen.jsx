import { useEffect, useMemo, useRef, useState } from "react";
import { useTranscript } from "../hooks/useTranscript.js";
import CitizenCallVisual from "./CitizenCallVisual.jsx";
import VoiceCall from "./VoiceCall.jsx";
import "./CitizenCallScreen.css";

function formatDuration(durationMs) {
  const totalSeconds = Math.floor(durationMs / 1000);
  const minutes = Math.floor(totalSeconds / 60).toString().padStart(2, "0");
  const seconds = (totalSeconds % 60).toString().padStart(2, "0");
  return `${minutes}:${seconds}`;
}

function CitizenCallScreen({
  socket,
  room,
  status,
  error,
  isEnding,
  onEndCall
}) {
  const { transcripts, translations, instructions } = useTranscript({
    socket,
    sessionId: room?.sessionId,
    speaker: "citizen"
  });
  const [durationMs, setDurationMs] = useState(0);
  const callStartedAt = useRef(null);
  const latestDispatcherTranscript = useMemo(() => (
    [...transcripts].reverse().find((transcript) => (
      transcript.speaker === "dispatcher"
        && (transcript.originalText || transcript.text)
    )) || null
  ), [transcripts]);
  const translation = latestDispatcherTranscript
    ? translations[latestDispatcherTranscript.transcriptId]
    : null;
  const instruction = instructions.find(item =>
    item.status !== "cancelled" && item.status !== "superseded" &&
    item.transcriptIds?.at(-1) === latestDispatcherTranscript?.transcriptId
  );
  const text = instruction?.translatedText || instruction?.text || translation?.translatedText
    || latestDispatcherTranscript?.originalText
    || latestDispatcherTranscript?.text
    || "";
  const active = room?.status === "active";
  const ended = room?.status === "ended";
  const connected = Boolean(socket?.connected && active);

  useEffect(() => {
    if (active && callStartedAt.current === null) {
      callStartedAt.current = Date.now();
    }
    if (callStartedAt.current === null) {
      return undefined;
    }

    const updateDuration = () => {
      setDurationMs(Date.now() - callStartedAt.current);
    };
    updateDuration();
    const timerId = window.setInterval(updateDuration, 1000);
    return () => window.clearInterval(timerId);
  }, [active, ended]);

  const connectionLabel = connected
    ? "Live connection"
    : ended
      ? "Call ended"
      : status === "Connection failed" || status === "Disconnected"
        ? "Connection lost"
        : "Waiting to connect";

  return (
    <main className="citizen-call" dir="ltr" lang="en">
      <header className="citizen-call__header">
        <div className="citizen-call__header-inner">
          <div className="citizen-call__brand" aria-label="LiveAid" dir="ltr">
            <span className="citizen-call__brand-icon" aria-hidden="true">
              <svg viewBox="0 0 32 32" fill="none">
                <path
                  d="M3.5 16h6l3.2-7.5 5.2 15 3.2-7.5h7.4"
                  stroke="currentColor"
                  strokeWidth="1.45"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </span>
            <span>liveaid.</span>
          </div>
          <div className={`citizen-call__connection${connected ? " is-live" : ""}`} role="status">
            <span className="citizen-call__connection-dot" aria-hidden="true" />
            {connectionLabel}
          </div>
        </div>
      </header>

      <div className="citizen-call__content">
        <div className="citizen-call__timer" aria-label="Call duration">
          <span className="citizen-call__timer-dot" aria-hidden="true" />
          <time dir="ltr">{formatDuration(durationMs)}</time>
        </div>

        <section className="citizen-call__sentence" aria-live="polite" aria-atomic="true">
          {text ? (
            <p dir="auto">{text}</p>
          ) : (
            <p className="citizen-call__waiting">
              Waiting for the dispatcher
            </p>
          )}
        </section>

        {error && (
          <p className="citizen-call__error" role="alert">
            {error}
          </p>
        )}

        <section className="citizen-call__visual" aria-label="Visual assistance">
          {socket && room ? (
            <CitizenCallVisual
              socket={socket}
              sessionId={room.sessionId}
              roomStatus={room.status}
              compact
            />
          ) : (
            <p className="citizen-call__visual-waiting" role="status">
              Connecting to your call…
            </p>
          )}
        </section>

        {socket && room && !ended ? (
          <VoiceCall
            socket={socket}
            sessionId={room.sessionId}
            role="citizen"
            roomStatus={room.status}
            variant="citizen"
            isEnding={isEnding}
            onEndCall={onEndCall}
          />
        ) : (
          <div className="citizen-call__ended" role="status">
            {ended
              ? "This call has ended"
              : "Waiting for call connection"}
          </div>
        )}
      </div>
    </main>
  );
}

export default CitizenCallScreen;
