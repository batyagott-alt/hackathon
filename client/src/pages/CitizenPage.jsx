import VisualGuide from "../components/VisualGuide.jsx";
import { useVisualGuide } from "../hooks/useVisualGuide.js";
import "../styles/CitizenPage.css";

const statusMessages = {
  idle: {
    title: "ההמחשה תופיע כאן",
    message: "הקלידו הנחיה או בחרו משפט לדוגמה כדי להתחיל.",
  },
  loading: {
    title: "מנתחים את ההנחיה",
    message: "המחשת דמו לא־רפואית תופיע עם התוצאה; הנחיה רפואית דורשת אישור.",
  },
  empty: {
    title: "לא נמצאה המחשה מתאימה",
    message: "לא נציג המחשה שאינה מתאימה. אפשר לנסח את ההנחיה מחדש.",
  },
  noMedia: {
    title: "ההנחיה זוהתה ללא המחשה מתאימה",
    message: "ההנחיה נשמרת, אך לא תוצג המחשה שאינה מתאימה.",
  },
  incomplete: {
    title: "ההנחיה אינה שלמה",
    message: "יש להמתין להמשך ההנחיה לפני בחירת המחשה.",
  },
  cancelled: {
    title: "ההנחיה בוטלה",
    message: "ההמחשה המשויכת להנחיה זו הוסרה מהמסך.",
  },
  pendingApproval: {
    title: "הצעה ממתינה לאישור",
    message: "נמצאה המחשה, אך היא תוצג רק לאחר אישור המוקדנית.",
  },
  error: {
    title: "לא ניתן להציג המחשה",
    message: "בדקו שהשרת פועל ונסו שוב.",
  },
};

const sampleInstructions = [
  { label: "פתיחת קישור", text: "פתח את הקישור בטלפון" },
  { label: "הרמת יד", text: "הרם יד אחת" },
  { label: "כיוון לדלת", text: "הצבע אל הדלת" },
  { label: "ישיבה", text: "שב על הכיסא" },
  { label: "פנייה ימינה", text: "פנה ימינה" },
];

function GuidePanel({
  status,
  instruction,
  recommendation,
  guide,
  error,
  requestId,
  approveRecommendation,
  cancelInstruction,
}) {
  const matched =
    (status === "approved" || status === "demoDisplayed") && guide;
  const pendingApproval = status === "pendingApproval" && recommendation;
  const currentStatus = statusMessages[status] || statusMessages.idle;

  return (
    <section
      className="visual-guide"
      aria-labelledby="visual-guide-title"
      aria-live="polite"
    >
      <div className="visual-guide__heading">
        <div>
          <p className="eyebrow">ההמחשה שלך</p>
          <h2 id="visual-guide-title">
            {matched ? "כך נראית ההנחיה" : currentStatus.title}
          </h2>
        </div>
        {matched && (
          <span className="guide-badge">
            <span className="guide-badge__dot" aria-hidden="true" />
            {status === "demoDisplayed" ? "המחשת דמו" : "אושר להדגמה"}
          </span>
        )}
      </div>

      {matched ? (
        <>
          <VisualGuide
            key={requestId}
            media={guide}
            altText={instruction}
          />
          <div className="visual-guide__instruction">
            <span className="visual-guide__instruction-label">
              ההנחיה שהוזנה
            </span>
            <p>{instruction}</p>
          </div>
          <button
            className="approval-button approval-button--secondary"
            type="button"
            onClick={cancelInstruction}
          >
            ביטול ההנחיה (הדגמה)
          </button>
        </>
      ) : (
        <div
          className={`visual-guide__canvas visual-guide__canvas--${status}`}
          role={status === "error" ? "alert" : "status"}
        >
          {status === "loading" ? (
            <span className="loading-indicator" aria-hidden="true" />
          ) : (
            <span className="visual-guide__placeholder-icon" aria-hidden="true">
              <svg viewBox="0 0 48 48" fill="none">
                <rect
                  x="5"
                  y="8"
                  width="38"
                  height="32"
                  rx="8"
                  stroke="currentColor"
                  strokeWidth="2"
                />
                <path
                  d="M19 19.5v9l8-4.5-8-4.5Z"
                  fill="currentColor"
                />
                <path
                  d="M14 34h20"
                  stroke="currentColor"
                  strokeLinecap="round"
                  strokeWidth="2"
                />
              </svg>
            </span>
          )}
          <div className="visual-guide__placeholder-copy">
            <strong>
              {currentStatus.title}
            </strong>
            <p>{status === "error" ? error : currentStatus.message}</p>
          </div>
          {pendingApproval && (
            <div className="approval-controls">
              <p>
                כפתור זה מדמה אישור חיצוני לצורכי בדיקה בלבד. במערכת המלאה
                האישור יגיע מממשק המוקדנית.
              </p>
              <button
                className="approval-button"
                type="button"
                onClick={approveRecommendation}
              >
                אישור מוקדנית (הדמיה)
              </button>
              <button
                className="approval-button approval-button--secondary"
                type="button"
                onClick={cancelInstruction}
              >
                ביטול ההנחיה (הדמיה)
              </button>
            </div>
          )}
        </div>
      )}

      <p className="visual-guide__disclaimer">
        המחשות הדמו נועדו להדגמה בלבד ואינן הנחיות רפואיות.
      </p>
    </section>
  );
}

function CitizenPage() {
  const {
    input,
    setInput,
    status,
    instruction,
    guide,
    recommendation,
    error,
    requestId,
    submitInstruction,
    approveRecommendation,
    cancelInstruction,
  } = useVisualGuide();

  function handleSubmit(event) {
    event.preventDefault();
    submitInstruction(input);
  }

  return (
    <div className="citizen-page" dir="rtl" lang="he">
      <header className="citizen-header">
        <div className="citizen-header__inner">
          <a className="brand" href="/" aria-label="מסך אזרח - דף הבית">
            <span className="brand__mark" aria-hidden="true">
              <svg viewBox="0 0 32 32" fill="none">
                <path
                  d="M16 3.5 27 8v7.2c0 6.7-4.5 11.4-11 13.3C9.5 26.6 5 21.9 5 15.2V8l11-4.5Z"
                  stroke="currentColor"
                  strokeWidth="2"
                />
                <path
                  d="m11.5 16.2 3 3 6.3-6.5"
                  stroke="currentColor"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth="2"
                />
              </svg>
            </span>
            <span className="brand__name">סיוע ברור</span>
          </a>
          <span className="demo-pill">
            <span className="demo-pill__dot" aria-hidden="true" />
            סביבת הדגמה
          </span>
        </div>
      </header>

      <main className="citizen-main">
        <section className="welcome-panel" aria-labelledby="page-title">
          <div className="welcome-panel__copy">
            <p className="eyebrow">תמיכה בזמן אמת</p>
            <h1 id="page-title">הנחיות שקל להבין</h1>
            <p className="welcome-panel__description">
              הזינו משפט לדוגמה. המחשות דמו לא־רפואיות יוצגו מיד לאחר התאמה;
              הנחיות רפואיות נשארות חסומות עד אימות ואישור.
            </p>
          </div>
          <div className="welcome-panel__status">
            <span className="status-icon" aria-hidden="true">
              <svg viewBox="0 0 24 24" fill="none">
                <path
                  d="M12 3.5v2m0 13v2m8.5-8.5h-2m-13 0h-2m14.01-6.01-1.42 1.42M7.91 16.09l-1.42 1.42m12.02 0-1.42-1.42M7.91 7.91 6.49 6.49"
                  stroke="currentColor"
                  strokeLinecap="round"
                  strokeWidth="1.8"
                />
                <circle
                  cx="12"
                  cy="12"
                  r="4.25"
                  stroke="currentColor"
                  strokeWidth="1.8"
                />
              </svg>
            </span>
            <span>המסך מותאם גם לשימוש בנייד</span>
          </div>
        </section>

        <div className="citizen-grid">
          <section className="instruction-card" aria-labelledby="instruction-title">
            <div className="card-heading">
              <span className="step-number" aria-hidden="true">
                1
              </span>
              <div>
                <p className="eyebrow">מתחילים כאן</p>
                <h2 id="instruction-title">מה ההנחיה שקיבלתם?</h2>
              </div>
            </div>

            <form onSubmit={handleSubmit}>
              <label className="visually-hidden" htmlFor="instruction-input">
                כתיבת הנחיה
              </label>
              <textarea
                id="instruction-input"
                className="instruction-input"
                value={input}
                onChange={(event) => setInput(event.target.value)}
                placeholder="לדוגמה: פתח את הקישור בטלפון"
                maxLength={500}
                rows={4}
                aria-describedby="instruction-help"
              />
              <div className="input-meta" id="instruction-help">
                <span>אפשר לכתוב בעברית או באנגלית</span>
                <span>{input.length}/500</span>
              </div>
              <button
                className="submit-button"
                type="submit"
                disabled={!input.trim() || status === "loading"}
              >
                {status === "loading" ? "מנתחים הנחיה..." : "נתח הנחיה"}
                <svg viewBox="0 0 20 20" fill="none" aria-hidden="true">
                  <path
                    d="M4 10h11m0 0-4-4m4 4-4 4"
                    stroke="currentColor"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth="1.8"
                  />
                </svg>
              </button>
            </form>

            <div className="sample-prompts">
              <p className="sample-prompts__title">או בחרו משפט לדוגמה</p>
              <div className="sample-prompts__list">
                {sampleInstructions.map((sample) => (
                  <button
                    className="sample-button"
                    key={sample.label}
                    type="button"
                    disabled={status === "loading"}
                    onClick={() => submitInstruction(sample.text)}
                  >
                    {sample.label}
                  </button>
                ))}
              </div>
            </div>
          </section>

          <GuidePanel
            status={status}
            instruction={instruction}
            guide={guide}
            recommendation={recommendation}
            error={error}
            requestId={requestId}
            approveRecommendation={approveRecommendation}
            cancelInstruction={cancelInstruction}
          />
        </div>

        <aside className="safety-note" aria-label="הבהרה">
          <span className="safety-note__icon" aria-hidden="true">
            i
          </span>
          <p>
            זהו אב־טיפוס להדגמה. במערכת אמיתית, ההמחשות יוצגו רק בהתאם לאישור
            ולנהלי המוקד.
          </p>
        </aside>
      </main>

      <footer className="citizen-footer">
        <span>סיוע ברור</span>
        <span>אב־טיפוס להאקתון</span>
      </footer>
    </div>
  );
}

export default CitizenPage;
