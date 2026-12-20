import { useCallVisuals } from "../hooks/useCallVisuals.js";
import VisualGuide from "./VisualGuide.jsx";
import "./CallVisuals.css";

function DispatcherVisualPanel({ socket, sessionId, roomStatus }) {
  const {
    approve,
    approvedInstructionId,
    cancel,
    content,
    error,
    mode,
    notice,
    pendingAction,
    setVisualMode
  } = useCallVisuals({
    socket,
    sessionId,
    role: "dispatcher",
    roomStatus
  });

  const isApproved = content && approvedInstructionId === content.instructionId;
  const isAutomaticDemo = mode === "automatic" && content?.demoAutoDisplay === true;
  const requiresOperatorApproval =
    !isAutomaticDemo &&
    (content?.requiresOperatorApproval === true || content?.approved === false);

  return (
    <section className="call-visual-panel" aria-labelledby="dispatcher-visual-title">
      <div className="call-visual-panel__heading">
        <div>
          <p className="eyebrow">VISUAL ASSISTANCE</p>
          <h3 id="dispatcher-visual-title">Instruction and visual</h3>
        </div>
        <label className="call-visual-panel__mode">
          <span>Display mode</span>
          <select
            value={mode}
            onChange={(event) => setVisualMode(event.target.value)}
            disabled={!socket || Boolean(pendingAction)}
          >
            <option value="controlled">Operator approval</option>
            <option value="automatic">Automatic demo</option>
          </select>
        </label>
      </div>

      {content ? (
        <div className="call-visual-panel__content" aria-live="polite">
          <p className="call-visual-panel__instruction">{content.text}</p>
          <VisualGuide
            key={`${content.instructionId}:${content.mediaId}`}
            media={content}
            altText={content.text}
          />
          {mode === "automatic" && !requiresOperatorApproval ? (
            <p className="call-visual-panel__status">
              Automatic demo mode. The citizen receives this visual without
              individual approval.
            </p>
          ) : isApproved ? (
            <p className="call-visual-panel__status">Visual approved.</p>
          ) : (
            <p className="call-visual-panel__status">
              Review the instruction and approve the visual before it is sent.
            </p>
          )}
          <div className="call-visual-panel__actions">
            {(mode === "controlled" || requiresOperatorApproval) && !isApproved && (
              <button
                className="primary-button"
                onClick={approve}
                disabled={!socket || Boolean(pendingAction)}
              >
                {pendingAction === "approve" ? "Approving..." : "Approve visual"}
              </button>
            )}
            <button
              className="end-button"
              onClick={cancel}
              disabled={!socket || Boolean(pendingAction)}
            >
              {pendingAction === "cancel" ? "Cancelling..." : "Cancel visual"}
            </button>
          </div>
        </div>
      ) : (
        <p className="call-visual-panel__empty" role="status">
          {notice || (roomStatus === "active"
            ? "A visual proposal will appear when a dispatcher instruction is recognized."
            : "Visual proposals are available while both participants are connected.")}
        </p>
      )}
      {error && <p className="error-message" role="alert">{error}</p>}
    </section>
  );
}

export default DispatcherVisualPanel;
