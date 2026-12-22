import { useCallVisuals } from "../hooks/useCallVisuals.js";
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
          <VisualGuide
            key={`${content.instructionId}:${content.mediaId}`}
            media={content}
            altText={content.text}
          />
        </div>
      ) : (
        <p className="call-visual-panel__empty" role="status">
          {roomStatus === "active"
            ? "Waiting for visual assistance"
            : "Waiting for call connection"}
        </p>
      )}
    </section>
  );
}

export default CitizenCallVisual;
