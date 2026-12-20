import { useCallVisuals } from "../hooks/useCallVisuals.js";
import VisualGuide from "./VisualGuide.jsx";
import "./CallVisuals.css";

function CitizenCallVisual({ socket, sessionId, roomStatus }) {
  const { content } = useCallVisuals({
    socket,
    sessionId,
    role: "citizen",
    roomStatus
  });

  return (
    <section className="call-visual-panel" aria-labelledby="citizen-visual-title">
      <div className="call-visual-panel__heading">
        <div>
          <p className="eyebrow">VISUAL ASSISTANCE</p>
          <h3 id="citizen-visual-title">Instruction visual</h3>
        </div>
      </div>

      {content ? (
        <div className="call-visual-panel__content" aria-live="polite">
          <p className="call-visual-panel__instruction">{content.text}</p>
          <VisualGuide
            key={`${content.instructionId}:${content.mediaId}`}
            media={content}
            altText={content.text}
          />
        </div>
      ) : (
        <p className="call-visual-panel__empty" role="status">
          {roomStatus === "active"
            ? "An approved visual will appear here."
            : "Visuals are hidden while the call is not active."}
        </p>
      )}
    </section>
  );
}

export default CitizenCallVisual;
