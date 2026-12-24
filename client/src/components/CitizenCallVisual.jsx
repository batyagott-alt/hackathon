import { CallAvatar } from "./CallIcons.jsx";
import CPRMonitor from "./CPRMonitor.jsx";
import { useCallVisuals } from "../hooks/useCallVisuals.js";
import { useCallCPRMonitor } from "../hooks/useCallCPRMonitor.js";
import VisualGuide from "./VisualGuide.jsx";
import "./CallVisuals.css";

function CitizenCallVisual({
  socket,
  sessionId,
  roomStatus,
  compact = false
}) {
  const { content } = useCallVisuals({
    socket,
    sessionId,
    role: "citizen",
    roomStatus
  });
  const cprMonitor = useCallCPRMonitor({
    socket,
    sessionId,
    role: "citizen",
    roomStatus,
    visual: content
  });

  return (
    <section
      className={`call-visual-panel${compact ? " call-visual-panel--compact" : ""}`}
      aria-label="Visual assistance"
    >
      {!compact && (
        <div className="call-visual-panel__heading">
          <div>
            <p className="eyebrow">VISUAL ASSISTANCE</p>
            <h3 id="citizen-visual-title">Instruction visual</h3>
          </div>
        </div>
      )}

      {content ? (
        <div className="call-visual-panel__content" aria-live="polite">
          {!compact && <p className="call-visual-panel__instruction">{content.text}</p>}
          {cprMonitor.state ? (
            <CPRMonitor
              key={`${content.instructionId}:${content.mediaId}`}
              visual={content}
              state={cprMonitor.state}
              speaker="citizen"
            />
          ) : (
            <VisualGuide
              key={`${content.instructionId}:${content.mediaId}`}
              media={content}
              altText={content.text}
            />
          )}
        </div>
      ) : (
        <p className="call-visual-panel__empty" role="status">
            <CallAvatar active={roomStatus === "active"} dispatcher={true} />
          {roomStatus === "active"
            ? "Waiting for visual assistance"
            : "Waiting for call connection"}
        </p>
      )}
      {cprMonitor.error && (
        <p className="call-visual-panel__status" role="alert">
            {cprMonitor.error}
        </p>
      )}
    </section>
  );
}

export default CitizenCallVisual;
