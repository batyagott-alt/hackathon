import { useState } from "react";
import "../styles/VisualGuide.css";

const localMediaUrl =
  /^\/media\/(?:animations|videos)\/(?!.*\.\.)[A-Za-z0-9._/-]+$/u;
const remoteMediaUrl = /^https:\/\/[^\s]+$/u;

function isValidHttpsUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password;
  } catch {
    return false;
  }
}

function isValidMedia(media) {
  const isLink = media?.mediaType === "link";
  const isSupportedMediaType =
    ["animation", "video"].includes(media?.mediaType) ||
    (isLink && isValidHttpsUrl(media.mediaUrl));
  return (
    media &&
    typeof media.mediaId === "string" &&
    media.mediaId.trim() !== "" &&
    typeof media.mediaUrl === "string" &&
    (localMediaUrl.test(media.mediaUrl) || remoteMediaUrl.test(media.mediaUrl)) &&
    isSupportedMediaType
  );
}

function VisualGuide({ media, altText }) {
  const [failedMediaUrl, setFailedMediaUrl] = useState(null);

  if (!isValidMedia(media)) {
    return null;
  }

  const mediaFailed = failedMediaUrl === media.mediaUrl;
  const accessibleName =
    typeof altText === "string" && altText.trim()
      ? altText.trim()
      : "Visual assistance";
  const linkDetails = media.linkDetails && typeof media.linkDetails === "object"
    ? media.linkDetails
    : {};
  const medicalReviewWarning =
    media.medicalReviewWarning ||
    (media.medicalReviewStatus === "unreviewed_prototype"
      ? "Unreviewed prototype medical visual. Not clinically validated; for demonstration only. Follow dispatcher instructions, not this animation alone."
      : null);

  return (
    <>
      {medicalReviewWarning && (
        <p className="visual-guide__medical-warning" role="alert">
          {medicalReviewWarning}
        </p>
      )}
      {media.mediaType === "link" ? (
        <article className="visual-guide__link-card" aria-label={linkDetails.title || "External locator"}>
          <div className="visual-guide__link-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="none">
              <path d="M20 10c0 5-8 12-8 12S4 15 4 10a8 8 0 1 1 16 0Z" stroke="currentColor" strokeWidth="1.6" />
              <circle cx="12" cy="10" r="2.5" stroke="currentColor" strokeWidth="1.6" />
            </svg>
          </div>
          <div className="visual-guide__link-copy">
            <p className="visual-guide__link-kicker">{linkDetails.kicker || "EXTERNAL LOCATOR"}</p>
            <h3>{linkDetails.title || accessibleName}</h3>
            {linkDetails.description && <p>{linkDetails.description}</p>}
          </div>
          {(linkDetails.providerName || linkDetails.coverageLabel) && (
            <p className="visual-guide__link-scope">
              {[linkDetails.providerName, linkDetails.coverageLabel].filter(Boolean).join(" · ")}
            </p>
          )}
          <a
            className="visual-guide__link-button"
            href={media.mediaUrl}
            target="_blank"
            rel="noopener noreferrer"
          >
            <span>{linkDetails.actionLabel || "Open locator"}</span>
            <svg viewBox="0 0 20 20" fill="none" aria-hidden="true">
              <path d="M7 4h9v9m0-9-9 9m3-5v7H4V7h7" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </a>
        </article>
      ) : (
        <div className="visual-guide__canvas">
          {mediaFailed ? (
            <p className="visual-guide__media-error" role="alert">
              The visual is currently unavailable.
            </p>
          ) : media.mediaType === "video" ? (
            <video
              className="visual-guide__media"
              src={media.mediaUrl}
              aria-label={accessibleName}
              onError={() => setFailedMediaUrl(media.mediaUrl)}
              controls
              playsInline
              preload="metadata"
            />
          ) : (
            <img
              className="visual-guide__media"
              src={media.mediaUrl}
              alt={accessibleName}
              onError={() => setFailedMediaUrl(media.mediaUrl)}
            />
          )}
        </div>
      )}
    </>
  );
}

export default VisualGuide;
