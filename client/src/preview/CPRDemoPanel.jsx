import CPRMonitor from "../components/CPRMonitor.jsx";
import VisualGuide from "../components/VisualGuide.jsx";
import { isCPRAnimation } from "../services/cprMonitorState.js";

export default function CPRDemoPanel({
  speaker,
  monitorState,
  error,
  onShowCPRAnimation,
  onResetTimer,
  onStopCPRAnimation
}) {
  const visual = monitorState?.visual;
  const isDispatcher = speaker === "dispatcher";

  return (
    <section className="panel cpr-demo-panel" aria-labelledby="cpr-demo-heading">
      <div className="panel-heading">
        <div>
          <p className="eyebrow">PROTOTYPE VISUAL</p>
          <h2 id="cpr-demo-heading">CPR demonstration</h2>
        </div>
        <span className={`cpr-demo-panel__status${visual ? " is-active" : ""}`}>
          {visual ? "Active" : "Standby"}
        </span>
      </div>

      {isCPRAnimation(visual) ? (
        <div className="cpr-demo-panel__visual">
          <CPRMonitor
            key={monitorState.instanceId}
            visual={visual}
            state={monitorState}
            speaker={speaker}
            onResetTimer={onResetTimer}
          />
          {isDispatcher && (
            <button
              className="button button-quiet cpr-demo-panel__stop"
              type="button"
              onClick={onStopCPRAnimation}
            >
              Stop animation
            </button>
          )}
        </div>
      ) : visual ? (
        <div className="cpr-demo-panel__visual">
          <VisualGuide media={visual} altText={visual.text} />
          {isDispatcher && (
            <button
              className="button button-quiet cpr-demo-panel__stop"
              type="button"
              onClick={onStopCPRAnimation}
            >
              Stop visual
            </button>
          )}
        </div>
      ) : (
        <div className="cpr-demo-panel__empty">
          <p>
            {isDispatcher
              ? "Show the CPR animation to display its prototype monitor in both demo views."
              : "The dispatcher has not started a visual demo."}
          </p>
          {isDispatcher && (
            <button
              className="button button-primary"
              type="button"
              onClick={onShowCPRAnimation}
            >
              Show CPR animation
            </button>
          )}
        </div>
      )}
      {error && <p className="cpr-demo-panel__error" role="alert">{error}</p>}
    </section>
  );
}
