import CallEnded from "./CallEnded.jsx";
import LiveAidLogo from "./LiveAidLogo.jsx";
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
  const { transcripts } = useTranscript({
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
  const text = latestDispatcherTranscript?.originalText
    || latestDispatcherTranscript?.text
    || "";
  const active = room?.status === "active";
  const ended = room?.status === "ended";
  const connected = Boolean(socket?.connected && active);

  useEffect(() => {
    if (active && callStartedAt.current === null) {
      callStartedAt.current = Date.now();
    }
    if (!active || callStartedAt.current === null) {
      return undefined;
    }

    const updateDuration = () => {
      setDurationMs(Date.now() - callStartedAt.current);
    };
    updateDuration();
    const timerId = window.setInterval(updateDuration, 1000);
    return () => window.clearInterval(timerId);
  }, [active, ended]);

  if (ended) {
    return <CallEnded duration={durationMs ? formatDuration(durationMs) : null} error={error} />;
  }

  const connectionLabel = connected
    ? "Live"
    : status === "Connection failed" || status === "Disconnected"
        ? "Connection lost"
        : "Connecting...";

  return (
    <main className="citizen-call" dir="ltr" lang="en">
      <header className="citizen-call__header">
        <div className="citizen-call__header-inner">
          <LiveAidLogo />
          <div className={`citizen-call__connection${connected ? " is-live" : ""}`}>
            <span className="citizen-call__connection-dot" aria-hidden="true" />
            <span role="status">{connectionLabel}</span>
            {connected && <time>{formatDuration(durationMs)}</time>}
          </div>
        </div>
      </header>

      <div className="citizen-call__content">
        <div className="citizen-call__body">
          <svg className="citizen-call__pulse" viewBox="0 0 200 76" preserveAspectRatio="none" aria-hidden="true">
            <path d="M0 38H58L65 25 76 72 88 4 97 45 103 38H200" />
            <path d="M0 38H58L65 25 76 72 88 4 97 45 103 38H200" className="pulse-tracer" pathLength="100" />
          </svg>
          <section className="citizen-call__sentence" aria-live="polite" aria-atomic="true">
            {text ? (
              <p dir="auto">{text}</p>
            ) : (
              <p className="citizen-call__waiting">
                {connectionLabel === "Connection lost"
                  ? connectionLabel
                  : connected ? "Dispatcher connected" : "Reaching your dispatcher"}
                <small>Keep your phone nearby.</small>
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
            ) : null}
          </section>
        </div>

        {socket && room ? (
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
            Waiting for call connection
          </div>
        )}
      </div>
    </main>
  );
}

export default CitizenCallScreen;
