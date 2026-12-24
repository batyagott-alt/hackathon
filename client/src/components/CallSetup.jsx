import "./CallSetup.css";

export default function CallSetup({ waiting = false, children }) {
  const path = "M0 60H228L239 42 252 94 266 8 282 111 294 49 302 60H1000";
  return (
    <section className="call-setup">
      <div className="call-setup__row">
        <div>
          <p className="call-setup__step">{waiting ? "02 / Invitation" : "01 / New session"}</p>
          <h1>{waiting ? "Waiting for the caller" : "Start a new call"}</h1>
          <p>{waiting
            ? "Share the private link with the caller. Their conversation will open here automatically."
            : "Create a private link to connect with a caller."}</p>
        </div>
        <div className="call-setup__actions">{children}</div>
      </div>
      <svg className="landing-pulse" viewBox="0 0 1000 120" preserveAspectRatio="none" fill="none" aria-hidden="true">
        <path d={path} />
        <path d={path} className="pulse-tracer" pathLength="100" />
      </svg>
    </section>
  );
}
