import CallSetup from "./CallSetup.jsx";
import CallEnded from "./CallEnded.jsx";
import LiveAidLogo from "./LiveAidLogo.jsx";
import { HangUpIcon } from "./CallIcons.jsx";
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
  const [copyStatus, setCopyStatus] = useState("");
  const invite = useRef(null);
  const waiting = room?.status === "waiting" && joinUrl && !durationMs;
  async function copyInvite() {
    try {
      await navigator.clipboard.writeText(joinUrl);
      setCopyStatus("Link copied");
    } catch {
      invite.current?.select();
      setCopyStatus("Select and copy the link manually.");
    }
  }
  const active = room?.status === "active";
  const ended = room?.status === "ended";
  const connected = Boolean(socket?.connected && active);

  useEffect(() => {
    if (active && callStartedAt.current === null) {
      callStartedAt.current = Date.now();
    }
    if (!active || callStartedAt.current === null) return undefined;

    const updateDuration = () => setDurationMs(Date.now() - callStartedAt.current);
    updateDuration();
    const timerId = window.setInterval(updateDuration, 1000);
    return () => window.clearInterval(timerId);
  }, [active, ended]);

  const connectionLabel = connected
    ? "Live connection"
    : status === "Connection failed" || status === "Disconnected"
        ? "Connection lost"
        : "Waiting to connect";

  return (
    <main className="dispatcher-call" data-phase={ended ? "ended" : waiting ? "waiting" : "live"}>
      <header className="dispatcher-call__header">
        <div className="dispatcher-call__header-inner">
          <LiveAidLogo />
          {!ended && <div className="dispatcher-call__metrics">
            <div className={`dispatcher-call__connection${connected ? " is-live" : ""}`} role="status">
              <span className="dispatcher-call__dot" aria-hidden="true" />
              {connectionLabel}
            </div>
            {!waiting && <div className="dispatcher-call__duration" aria-label="Call duration">
              <span>Duration</span>
              <time dir="ltr">{formatDuration(durationMs)}</time>
            </div>}
          </div>}
        </div>
      </header>

      {waiting && (
        <CallSetup waiting>
          <label htmlFor="caller-link">Private invitation link</label>
          <input id="caller-link" ref={invite} readOnly value={joinUrl} onFocus={event => event.target.select()} />
          <div>
            <button type="button" onClick={copyInvite}>Copy link</button>
            <button className="cancel-invite" type="button" onClick={onEndCall} disabled={!socket || isEnding}>
              {isEnding ? "Cancelling..." : "Cancel invitation"}
            </button>
          </div>
          <span role="status">{copyStatus}</span>
          {error && <p className="error-message" role="alert">{error}</p>}
        </CallSetup>
      )}
      {ended && <CallEnded dispatcher duration={durationMs ? formatDuration(durationMs) : null} error={error} />}
      <div className="dispatcher-call__workspace">
        <section className="dispatcher-call__transcript" aria-label="Conversation transcript">
          {socket && room && (
            <CallTranscriptPanels
              key={`${room.sessionId}:dispatcher`}
              socket={socket}
              sessionId={room.sessionId}
              speaker="dispatcher"
            />
          )}
        </section>
        {!ended && <section className="dispatcher-call__citizen" aria-label="Citizen view">
          {socket && room && (
            <DispatcherVisualPanel
              key={`${room.sessionId}:${socket.id || "socket"}`}
              socket={socket}
              sessionId={room.sessionId}
              roomStatus={room.status}
            />
          )}
        </section>}
      </div>

      {!ended && !waiting && <footer className="dispatcher-call__controls">
        {socket && room && (
          <VoiceCall
            socket={socket}
            sessionId={room.sessionId}
            role="dispatcher"
            roomStatus={room.status}
            variant="dispatcher"
          />
        )}
        <button
          className="dispatcher-call__end"
          type="button"
          onClick={onEndCall}
          disabled={!socket || !room || isEnding}
          aria-label={isEnding ? "Ending call" : "End call"}
          title="End call"
        >
          <HangUpIcon />
          <span>{isEnding ? "Ending..." : "End call"}</span>
        </button>
        {error && <p className="dispatcher-call__error" role="alert">{error}</p>}
      </footer>}
    </main>
  );
}

export default DispatcherCallScreen;
