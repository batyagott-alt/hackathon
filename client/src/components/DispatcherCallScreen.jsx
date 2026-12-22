import { useEffect, useRef, useState } from "react";
import CallTranscriptPanels from "./CallTranscriptPanels.jsx";
import DispatcherVisualPanel from "./DispatcherVisualPanel.jsx";
import VoiceCall from "./VoiceCall.jsx";
import "./DispatcherCallScreen.css";

function formatDuration(durationMs) {
  const totalSeconds = Math.floor(durationMs / 1000);
  const minutes = Math.floor(totalSeconds / 60).toString().padStart(2, "0");
  const seconds = (totalSeconds % 60).toString().padStart(2, "0");
  return `${minutes}:${seconds}`;
}

function DispatcherCallScreen({
  socket,
  room,
  status,
  error,
  isEnding,
  joinUrl,
  onEndCall
}) {
  const [durationMs, setDurationMs] = useState(0);
  const callStartedAt = useRef(null);
  const active = room?.status === "active";
  const ended = room?.status === "ended";
  const connected = Boolean(socket?.connected && active);

  useEffect(() => {
    if (active && callStartedAt.current === null) {
      callStartedAt.current = Date.now();
    }
    if (callStartedAt.current === null) return undefined;

    const updateDuration = () => setDurationMs(Date.now() - callStartedAt.current);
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
    <main className="dispatcher-call">
      <header className="dispatcher-call__header">
        <div className="dispatcher-call__header-inner">
          <div className="dispatcher-call__brand" aria-label="LiveAid" dir="ltr">
            <span className="dispatcher-call__brand-icon" aria-hidden="true">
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
          {joinUrl && (
            <label className="dispatcher-call__invite" htmlFor="citizen-link">
              <span>Citizen invite link</span>
              <input
                id="citizen-link"
                readOnly
                value={joinUrl}
                onFocus={(event) => event.target.select()}
              />
            </label>
          )}
          <div className="dispatcher-call__metrics">
            <div className={`dispatcher-call__connection${connected ? " is-live" : ""}`} role="status">
              <span className="dispatcher-call__dot" aria-hidden="true" />
              {connectionLabel}
            </div>
            <div className="dispatcher-call__duration" aria-label="Call duration">
              <span>Duration</span>
              <time dir="ltr">{formatDuration(durationMs)}</time>
            </div>
          </div>
        </div>
      </header>

      <div className="dispatcher-call__workspace">
        <section className="dispatcher-call__transcript" aria-label="Conversation and language controls">
          {socket && room && (
            <CallTranscriptPanels
              key={`${room.sessionId}:dispatcher`}
              socket={socket}
              sessionId={room.sessionId}
              speaker="dispatcher"
            />
          )}
        </section>
        <section className="dispatcher-call__citizen" aria-label="Citizen view">
          {socket && room && (
            <DispatcherVisualPanel
              key={`${room.sessionId}:${socket.id || "socket"}`}
              socket={socket}
              sessionId={room.sessionId}
              roomStatus={room.status}
            />
          )}
        </section>
      </div>

      <footer className="dispatcher-call__controls">
        {socket && room && !ended ? (
          <VoiceCall
            socket={socket}
            sessionId={room.sessionId}
            role="dispatcher"
            roomStatus={room.status}
            variant="dispatcher"
          />
        ) : (
          <div className="dispatcher-call__ended" role="status">
            {ended ? "This call has ended." : "Waiting for call connection."}
          </div>
        )}
        <button
          className="dispatcher-call__end"
          type="button"
          onClick={onEndCall}
          disabled={!socket || !room || ended || isEnding}
        >
          <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <path d="M4.6 14.5c4.4-3.1 10.4-3.1 14.8 0l1.2.9a1.6 1.6 0 0 1 .5 2l-1 2a1.6 1.6 0 0 1-1.8.8l-3.4-.8a1.6 1.6 0 0 1-1.2-1.5v-1a10 10 0 0 0-3.4 0v1a1.6 1.6 0 0 1-1.2 1.5l-3.4.8a1.6 1.6 0 0 1-1.8-.8l-1-2a1.6 1.6 0 0 1 .5-2l1.2-.9Z" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" />
          </svg>
          {isEnding ? "Ending call…" : "End call"}
        </button>
        {error && <p className="dispatcher-call__error" role="alert">{error}</p>}
      </footer>
    </main>
  );
}

export default DispatcherCallScreen;
