import HangUpIcon from "./HangUpIcon.jsx";
import PulseLine from "./PulseLine.jsx";
import { useEffect, useRef, useState } from "react";
import CallTranscriptPanels from "./CallTranscriptPanels.jsx";
import DispatcherVisualPanel from "./DispatcherVisualPanel.jsx";
import VoiceCall from "./VoiceCall.jsx";
import "./DispatcherCallScreen.css";

function InvitationLink({ url }) {
  const [result, setResult] = useState("idle");
  const input = useRef(null);
  const copied = result === "copied";

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setResult("idle"), 2000);
    return () => window.clearTimeout(timer);
  }, [copied]);

  async function copyLink() {
    try {
      await navigator.clipboard.writeText(url);
      setResult("copied");
    } catch {
      input.current?.select();
      setResult("failed");
    }
  }

  return (
    <div className="invitation-link">
      <label htmlFor="citizen-link">Private invitation link</label>
      <div className="invitation-row">
        <input ref={input} id="citizen-link" readOnly value={url}
          onFocus={(event) => event.target.select()} />
        <button className="invitation-copy" type="button" onClick={copyLink}>
          <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor"
            strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <rect x="8" y="8" width="13" height="13" rx="3" />
            <path d="M15 5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2" />
          </svg>
          Copy link
        </button>
        <span className="invitation-copy-status" role="status">{copied ? "COPIED" : ""}</span>
      </div>
      {result === "failed" && (
        <small role="alert">Couldn’t copy automatically. Copy the selected link manually.</small>
      )}
    </div>
  );
}

function formatDuration(durationMs) {
  const totalSeconds = Math.floor(durationMs / 1000);
  const minutes = Math.floor(totalSeconds / 60).toString().padStart(2, "0");
  const seconds = (totalSeconds % 60).toString().padStart(2, "0");
  return `${minutes}:${seconds}`;
}

function DispatcherSummary({ durationMs }) {
  const [duration] = useState(() => formatDuration(durationMs));

  return (
    <section className="call-summary">
      <HangUpIcon />
      <div role="status">
        <h1>Call ended</h1>
        <p>Call duration <strong>{duration}</strong></p>
      </div>
      <a href="/">Back to call management</a>
    </section>
  );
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
    <main className="dispatcher-call" data-phase={room.status}>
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
            <span>liveAid.</span>
          </div>
          {room.status === "waiting" && <span className="invite-workspace">Dispatcher workspace</span>}
          {active && joinUrl && (
            <details className="active-invitation">
              <summary>Invite link</summary>
              <InvitationLink key={joinUrl} url={joinUrl} />
            </details>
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

      {room.status === "waiting" && (
        <section className="invitation">
          <div className="invitation-content">
            <p className="eyebrow">02 / CALL INVITATION</p>
            <h2>Waiting for the caller</h2>
            <p>The conversation will open here when the caller joins.</p>
            {joinUrl && <InvitationLink key={joinUrl} url={joinUrl} />}
          </div>
          <PulseLine />
        </section>
      )}
      {ended && <DispatcherSummary durationMs={durationMs} />}
      <div className="dispatcher-call__workspace">
        <section className="dispatcher-call__transcript" aria-label="Conversation and language controls">
          {socket && room && (
            <CallTranscriptPanels
              key={`${room.sessionId}:dispatcher`}
              socket={socket}
              sessionId={room.sessionId}
              speaker="dispatcher"
              ended={ended}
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
          <HangUpIcon />
          <span>{isEnding ? "Ending call..." : room.status === "waiting" ? "Cancel invitation" : "End call"}</span>
        </button>
        {error && <p className="dispatcher-call__error" role="alert">{error}</p>}
      </footer>
    </main>
  );
}

export default DispatcherCallScreen;
