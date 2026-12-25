import CPRMonitor from "./CPRMonitor.jsx";
import { useCallCPRMonitor } from "../hooks/useCallCPRMonitor.js";
import { useCallVisuals } from "../hooks/useCallVisuals.js";
import VisualGuide from "./VisualGuide.jsx";
import "./CallVisuals.css";

function DispatcherVisualPanel({ socket, sessionId, roomStatus }) {
  const {
    approve,
    approvedInstructionId,
    cancel,
    content,
    displayedContent,
    error,
    mode,
    notice,
    heldCount,
    pendingAction,
    setVisualMode
  } = useCallVisuals({
    socket,
    sessionId,
    role: "dispatcher",
    roomStatus
  });
  const cprMonitor = useCallCPRMonitor({
    socket,
    sessionId,
    role: "dispatcher",
    roomStatus,
    visual: displayedContent
  });

  const isApproved = content && approvedInstructionId === content.instructionId;
  const isDisplayed = displayedContent
    && content?.instructionId === displayedContent.instructionId;

  return (
    <section className="call-visual-panel dispatcher-visual-panel" aria-labelledby="dispatcher-visual-title">
      <div className="call-visual-panel__heading">
        <div>
          <p className="eyebrow">CITIZEN VIEW</p>
          <h3 id="dispatcher-visual-title">Citizen view</h3>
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

      {heldCount > 0 && (
        <p key={heldCount} className="call-visual-panel__status" role="alert">
          Instruction held because negation was detected. Please repeat the intended instruction clearly.
        </p>
      )}
      <div className="dispatcher-visual-panel__screen" aria-live="polite">
        {displayedContent ? (
          <>
            <p className="call-visual-panel__instruction">{displayedContent.text}</p>
            {cprMonitor.state ? (
              <CPRMonitor
                key={`${displayedContent.instructionId}:${displayedContent.mediaId}`}
                visual={displayedContent}
                state={cprMonitor.state}
                speaker="dispatcher"
                onResetTimer={cprMonitor.resetTimer}
                monitorError={cprMonitor.error}
              />
            ) : (
              <VisualGuide
                key={`${displayedContent.instructionId}:${displayedContent.mediaId}`}
                media={displayedContent}
                altText={displayedContent.text}
              />
            )}
            <p className="call-visual-panel__status">This visual is currently shown to the citizen.</p>
          </>
        ) : (
          <p className="call-visual-panel__empty" role="status">
            {roomStatus === "active"
              ? "No visual is currently shown to the citizen."
              : "Visuals are available while both participants are connected."}
          </p>
        )}
      </div>

      {content && !isDisplayed && (
        <div className="dispatcher-visual-panel__proposal">
          <p className="eyebrow">PENDING VISUAL</p>
          <p className="call-visual-panel__instruction">{content.text}</p>
          <VisualGuide
            key={`${content.instructionId}:${content.mediaId}`}
            media={content}
            altText={content.text}
          />
          {content.requiresDispatcherApproval ? (
            <p className="call-visual-panel__status">
              Dispatcher approval is required before this visual can be shown.
            </p>
          ) : mode === "automatic" ? (
            <p className="call-visual-panel__status">Automatic demo mode is active.</p>
          ) : isApproved ? (
            <p className="call-visual-panel__status">Visual approved and being delivered.</p>
          ) : (
            <p className="call-visual-panel__status">Review and approve this visual to show it to the citizen.</p>
          )}
          <div className="call-visual-panel__actions">
            {(mode === "controlled" || content.requiresDispatcherApproval) &&
              !isApproved && (
              <button
                className="primary-button"
                onClick={approve}
                disabled={!socket || Boolean(pendingAction)}
              >
                {pendingAction === "approve" ? "Approving..." : "Approve visual"}
              </button>
              )}
            <button
              className="button button-quiet"
              onClick={() => cancel(content.instructionId)}
              disabled={!socket || Boolean(pendingAction)}
            >
              {pendingAction === "cancel" ? "Stopping..." : "Cancel proposal"}
            </button>
          </div>
        </div>
      )}
      {displayedContent && (
        <div className="dispatcher-visual-panel__actions">
          <button
            className="button button-quiet"
            type="button"
            onClick={() => cancel(displayedContent.instructionId)}
            disabled={!socket || Boolean(pendingAction)}
          >
            {pendingAction === "cancel" ? "Stopping..." : "Stop visual"}
          </button>
        </div>
      )}
      {!content && notice && <p className="call-visual-panel__status">{notice}</p>}
      {cprMonitor.error && !cprMonitor.state && (
        <p className="error-message" role="alert">{cprMonitor.error}</p>
      )}
      {error && <p className="error-message" role="alert">{error}</p>}
    </section>
  );
}

export default DispatcherVisualPanel;
