import { HangUpIcon } from "./CallIcons.jsx";
import LiveAidLogo from "./LiveAidLogo.jsx";
import "./CallEnded.css";

export default function CallEnded({ duration, error, dispatcher = false }) {
  const summary = (
    <section className="call-summary" aria-labelledby="call-ended-title">
      <span className="call-summary__icon"><HangUpIcon /></span>
      <div>
        <h1 id="call-ended-title">Call ended</h1>
        {dispatcher && duration && <p>Call duration <strong>{duration}</strong></p>}

        {error && <p role="alert">{error}</p>}
      </div>
      {dispatcher && <a href="/">Back to call management</a>}
    </section>
  );

  return dispatcher ? summary : (
    <main className="call-finished" lang="en" dir="ltr">
      <header><LiveAidLogo /></header>
      <div className="call-finished__body">
        {summary}
        {duration && (
          <dl>
            <dt>Call duration</dt>
            <dd>{duration}</dd>
          </dl>
        )}
        <p>You can close this tab.</p>
      </div>
    </main>
  );
}
