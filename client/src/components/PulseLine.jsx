export default function PulseLine({ compact = false }) {
  const track = compact
    ? "M0 36H140L150 24L161 57L176 3L190 69L201 28L210 36H352"
    : "M0 75H379L397 50L419 122L442 3L469 146L489 60L502 75H1664";
  return (
    <svg className="landing-pulse" viewBox={compact ? "0 0 352 72" : "0 0 1664 150"} preserveAspectRatio="none" aria-hidden="true">
      <path id="pulse-track" pathLength="100" d={track} />
      <use href="#pulse-track" />
    </svg>
  );
}
