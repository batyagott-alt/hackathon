import "../styles/VisualGuide.css";

export default function VisualSafetyNotice({ media, monitor = false }) {
  const unreviewed = media.medicalReviewStatus === "unreviewed_prototype";
  const referenceOnly = media.medicalReviewStatus === "reference_checked_not_clinically_approved";
  const warning = (media.medicalReviewWarning || (unreviewed
    ? "Unreviewed prototype. Not clinically validated. Follow the dispatcher."
    : referenceOnly ? "Reference checked. Not clinically approved. Follow the dispatcher." : ""))
    .replace("Unreviewed prototype medical visual.", "Unreviewed prototype.")
    .replace("for demonstration only. Follow dispatcher instructions, not this animation alone.",
      "demo only. Follow the dispatcher.");
  const notes = [
    media.adultOnly && "Adults only.",
    media.note,
    monitor && "Timer and rhythm are illustrative only.",
    Array.isArray(media.doNotUseFor) && media.doNotUseFor.length > 0 &&
      "Do not use for " + media.doNotUseFor.join(", ") + ".",
    media.displayNoteHe
  ].filter(note => typeof note === "string" && note.trim());

  if (!warning && !notes.length) return null;
  return (
    <div className="visual-safety" role={warning ? "alert" : "note"}>
      <strong>{warning || (media.demoOnly ? "Prototype demo" : "Note")}</strong>{" "}
      {notes.map((note, index) => <bdi key={index}>{note} </bdi>)}
    </div>
  );
}
