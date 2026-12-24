import "./LiveAidLogo.css";

export default function LiveAidLogo() {
  return (
    <div className="liveaid-logo" aria-label="LiveAid" dir="ltr">
      <span className="liveaid-logo__icon" aria-hidden="true">
        <svg viewBox="0 0 32 32" fill="none">
          <path
            d="M3.5 16h6l3.2-7.5 5.2 15 3.2-7.5h7.4"
            stroke="currentColor"
            strokeWidth="1.45"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </span>
      <span>liveAid.</span>
    </div>
  );
}
