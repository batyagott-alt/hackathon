const DEFAULT_ICE_SERVERS = [{ urls: "stun:stun.l.google.com:19302" }];

export function parseIceServers(value) {
  if (typeof value !== "string" || value.trim() === "") {
    return DEFAULT_ICE_SERVERS.map((server) => ({ ...server }));
  }

  let iceServers;
  try {
    iceServers = JSON.parse(value);
  } catch {
    throw new Error("VITE_ICE_SERVERS must be a valid JSON array.");
  }

  if (
    !Array.isArray(iceServers) ||
    iceServers.some((server) => {
      if (!server || typeof server !== "object" || Array.isArray(server)) {
        return true;
      }

      const urlsAreValid =
        typeof server.urls === "string" && server.urls.trim() !== ""
          ? true
          : Array.isArray(server.urls) &&
            server.urls.length > 0 &&
            server.urls.every((url) => typeof url === "string" && url.trim() !== "");
      const usernameIsValid =
        server.username === undefined || typeof server.username === "string";
      const credentialIsValid =
        server.credential === undefined || typeof server.credential === "string";

      return !urlsAreValid || !usernameIsValid || !credentialIsValid;
    })
  ) {
    throw new Error("VITE_ICE_SERVERS must be an array of ICE server objects with valid urls.");
  }

  return iceServers;
}
