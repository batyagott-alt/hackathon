const conversationHistory = new Map();

function validateSessionId(sessionId) {
  if (typeof sessionId !== "string" || sessionId.trim() === "") {
    throw new TypeError("sessionId must be a non-empty string");
  }
}

function addMessage(sessionId, message) {
  validateSessionId(sessionId);

  if (message === undefined) {
    throw new TypeError("message is required");
  }

  const history = conversationHistory.get(sessionId) || [];
  history.push(message);
  conversationHistory.set(sessionId, history);

  return history.length;
}

function getHistory(sessionId) {
  validateSessionId(sessionId);
  return [...(conversationHistory.get(sessionId) || [])];
}

function clearHistory(sessionId) {
  validateSessionId(sessionId);
  return conversationHistory.delete(sessionId);
}

module.exports = {
  addMessage,
  getHistory,
  clearHistory
};
