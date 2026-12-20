export function subscribeToDispatcherLanguageProfile({
  socket,
  sessionId,
  speaker,
  profile,
  onError
}) {
  if (speaker !== "dispatcher") {
    return () => {};
  }
  if (
    !socket ||
    typeof socket.on !== "function" ||
    typeof socket.off !== "function" ||
    typeof socket.emit !== "function" ||
    typeof sessionId !== "string" ||
    sessionId.trim() === ""
  ) {
    throw new TypeError("A connected dispatcher session and Socket.IO client are required.");
  }

  const applyProfile = () => {
    if (!socket.connected) {
      return;
    }
    socket.emit("language:profile", { sessionId, profile }, (response) => {
      if (!response?.ok) {
        onError?.(
          response?.message ||
            response?.error?.message ||
            "The language profile could not be applied."
        );
      }
    });
  };

  socket.on("connect", applyProfile);
  applyProfile();
  return () => socket.off("connect", applyProfile);
}
