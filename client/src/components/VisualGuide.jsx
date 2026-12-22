import { useState } from "react";
import "../styles/VisualGuide.css";

const localMediaUrl =
  /^\/media\/(?:animations|videos)\/(?!.*\.\.)[A-Za-z0-9._/-]+$/u;
const remoteMediaUrl = /^https:\/\/[^\s]+$/u;

function isValidMedia(media) {
  return (
    media &&
    typeof media.mediaId === "string" &&
    media.mediaId.trim() !== "" &&
    typeof media.mediaUrl === "string" &&
    (localMediaUrl.test(media.mediaUrl) || remoteMediaUrl.test(media.mediaUrl)) &&
    ["animation", "video"].includes(media.mediaType)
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
    </>
  );
}

export default VisualGuide;
