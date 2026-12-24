import CPRMonitor from "./CPRMonitor.jsx";
import { useCallCPRMonitor } from "../hooks/useCallCPRMonitor.js";
import { useCallVisuals } from "../hooks/useCallVisuals.js";
import VisualGuide from "./VisualGuide.jsx";
import "./CallVisuals.css";

function DispatcherVisualPanel({ socket, sessionId, roomStatus }) {
  const {
    approve,
    canApprove,
    needsRefresh,
    refresh,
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

  const busy = !socket?.connected || Boolean(pendingAction) || needsRefresh;
  const stopDisabled = !socket?.connected || !content?.instructionId || pendingAction === "cancel";
  const uncertain = needsRefresh || Boolean(pendingAction);
  const isDisplayed = displayedContent
    && content?.instructionId === displayedContent.instructionId;

  return (
    <section className="call-visual-panel dispatcher-visual-panel" aria-labelledby="dispatcher-visual-title">
      <div className="call-visual-panel__heading">
        <div>
          <p className="eyebrow">VISUAL ASSISTANCE</p>
          <h3 id="dispatcher-visual-title">Caller preview</h3>
        </div>
        <label className="call-visual-panel__mode">
          <span>Display mode</span>
          <select
            value={mode}
            onChange={(event) => setVisualMode(event.target.value)}
            disabled={busy}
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
            <p className="call-visual-panel__status">{uncertain ? "Display status unconfirmed." : "This visual is currently shown to the citizen."}</p>
          </>
        ) : (
          <p className="call-visual-panel__empty" role="status">
            <svg width="42" height="42" viewBox="0 0 32 32" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
              <rect x="8" y="2" width="16" height="28" rx="3" />
              <path d="M14 26h4M5 15h8l2-4 3 9 2-5h7" />
            </svg>
            {uncertain ? "Display status unconfirmed." : roomStatus === "active"
              ? "No instructions on the caller's screen."
              : "Visuals are available while both participants are connected."}
          </p>
        )}
      </div>

      {content && !isDisplayed && (
        <div className="dispatcher-visual-panel__proposal">
          <p className="eyebrow">{uncertain ? "LAST KNOWN VISUAL" : "PENDING VISUAL"}</p>
          <p className="call-visual-panel__instruction">{content.text}</p>
          <VisualGuide
            key={`${content.instructionId}:${content.mediaId}`}
            media={content}
            altText={content.text}
          />
          {uncertain ? (
            <p className="call-visual-panel__status">Display status unconfirmed.</p>
          ) : content.requiresDispatcherApproval ? (
            <p className="call-visual-panel__status">
              Dispatcher approval is required before this visual can be shown.
            </p>
          ) : mode === "automatic" ? (
            <p className="call-visual-panel__status">Automatic demo mode is active.</p>
          ) : (
            <p className="call-visual-panel__status">Review and approve this visual to show it to the citizen.</p>
          )}
          <div className="call-visual-panel__actions">
            {(mode === "controlled" || content.requiresDispatcherApproval) && (
              <button
                className="primary-button"
                onClick={approve}
                disabled={busy || !canApprove}
              >
                {pendingAction === "approve" ? "Approving..." : "Approve visual"}
              </button>
            )}
            <button
              className="button button-quiet"
              onClick={cancel}
              disabled={stopDisabled}
            >
              {pendingAction === "cancel" ? "Stopping..." : uncertain ? "Stop or cancel visual" : "Cancel proposal"}
            </button>
          </div>
        </div>
      )}
      {displayedContent && (
        <div className="dispatcher-visual-panel__actions">
          <button
            className="button button-quiet"
            type="button"
            onClick={cancel}
            disabled={stopDisabled}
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
      {(needsRefresh || (content && !isDisplayed && !canApprove && !pendingAction)) && (
        <button type="button" className="button button-quiet" onClick={refresh}
          disabled={!socket?.connected || Boolean(pendingAction)}>
          Refresh visual status
        </button>
      )}
    </section>
  );
}

export default DispatcherVisualPanel;
