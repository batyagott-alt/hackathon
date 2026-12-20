const fs = require("node:fs");
const path = require("node:path");

const CATALOG_PATH = path.join(__dirname, "../data/mediaCatalog.json");
const CLIENT_PUBLIC_PATH = path.resolve(__dirname, "../../client/public");

function isMediaAvailable(mediaPath) {
  if (typeof mediaPath !== "string") {
    return false;
  }
  if (/^https:\/\//u.test(mediaPath)) {
    return true;
  }
  if (!/^\/media\/(?:animations|videos)\//u.test(mediaPath)) {
    return false;
  }

  const absolutePath = path.resolve(CLIENT_PUBLIC_PATH, `.${mediaPath}`);
  const relativePath = path.relative(CLIENT_PUBLIC_PATH, absolutePath);
  return (
    !relativePath.startsWith("..") &&
    !path.isAbsolute(relativePath) &&
    fs.existsSync(absolutePath) &&
    fs.statSync(absolutePath).isFile()
  );
}

function isSelectableMedia(item) {
  return (
    item.isAvailable &&
    item.medicalReviewStatus !== "unreviewed_prototype"
  );
}

function normalizeMediaItem(item) {
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    throw new TypeError("Media catalog items must be objects.");
  }

  const mediaPath =
    item.mediaPath ||
    item.suggestedClientPath ||
    (typeof item.file === "string"
      ? `/media/${item.file.replace(/^\/+/u, "")}`
      : null);
  let mediaType = item.mediaType;
  if (mediaType === "image/svg+xml" || /\.svg(?:$|\?)/iu.test(mediaPath || "")) {
    mediaType = "animation";
  } else if (
    typeof mediaType === "string" &&
    mediaType.startsWith("video/")
  ) {
    mediaType = "video";
  }

  const description =
    item.description ||
    (typeof item.title === "string"
      ? { en: item.title, he: item.titleHe }
      : null);
  if (
    typeof item.id !== "string" ||
    item.id.trim() === "" ||
    !description ||
    typeof mediaPath !== "string" ||
    !["animation", "video"].includes(mediaType)
  ) {
    throw new TypeError(`Media catalog item ${item.id || "(unknown)"} has an unsupported structure.`);
  }

  return {
    ...item,
    description,
    mediaPath,
    mediaType,
    isAvailable: isMediaAvailable(mediaPath)
  };
}

function loadMediaCatalog() {
  const parsed = JSON.parse(fs.readFileSync(CATALOG_PATH, "utf8"));
  const items = Array.isArray(parsed) ? parsed : parsed?.items;
  if (!Array.isArray(items)) {
    throw new TypeError("mediaCatalog.json must be an item array or contain an items array.");
  }

  const ids = new Set();
  const normalizedItems = items.map(normalizeMediaItem);
  for (const item of normalizedItems) {
    if (
      ids.has(item.id)
    ) {
      throw new TypeError("Media catalog IDs must be unique non-empty strings.");
    }
    ids.add(item.id);
  }

  return { version: parsed.version || 1, items: normalizedItems };
}

function getPromptCatalog(catalog) {
  return catalog.items
    .filter(isSelectableMedia)
    .map((item) => {
    const description =
      typeof item.description === "string"
        ? item.description
        : item.description?.en || item.title;
    const tags = Array.isArray(item.tags)
      ? item.tags
      : item.tags && typeof item.tags === "object"
        ? Object.values(item.tags).flat()
        : [];
    if (typeof description !== "string" || description.trim() === "") {
      throw new TypeError(`Media catalog item ${item.id} needs an English description.`);
    }
    const relatedTerms = tags.filter((tag) => typeof tag === "string").join(", ");
    return {
      id: item.id,
      description: relatedTerms
        ? `${description} Related terms: ${relatedTerms}.`
        : description
    };
  });
}

function getMediaRecommendation(mediaId, catalog) {
  if (mediaId === null) {
    return null;
  }

  const item = catalog.items.find((candidate) => candidate.id === mediaId);
  if (!item) {
    throw new RangeError(`AI selected an unknown media ID: ${mediaId}`);
  }
  if (
    !isSelectableMedia(item) ||
    typeof item.mediaPath !== "string" ||
    !["animation", "video"].includes(item.mediaType)
  ) {
    throw new TypeError(`Media catalog item ${mediaId} has invalid media metadata.`);
  }

  return {
    mediaId: item.id,
    mediaUrl: item.mediaPath,
    mediaType: item.mediaType,
    similarityScore: null,
    approved: false,
    requiresOperatorApproval: true,
    demoAutoDisplay:
      item.isDemo === true &&
      item.medicalReviewStatus !== "unreviewed_prototype"
  };
}

module.exports = {
  isMediaAvailable,
  isSelectableMedia,
  getMediaRecommendation,
  getPromptCatalog,
  loadMediaCatalog
};
