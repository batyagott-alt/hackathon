import { useEffect, useState } from "react";
import { useTranscript } from "../hooks/useTranscript.js";
import { subscribeToDispatcherLanguageProfile } from "../services/callLanguageProfile.js";
import LanguageProfilePanel from "./LanguageProfilePanel.jsx";
import TranscriptPanel from "./TranscriptPanel.jsx";
import "./CallTranscriptPanels.css";

const LANGUAGE_OPTIONS = ["en", "es", "fr", "he", "tr"];
const DEFAULT_PROFILE = {
  primaryLanguage: "en",
  supportedLanguages: ["en", "fr", "he"]
};

function CallTranscriptPanels({ socket, sessionId, speaker }) {
  const transcript = useTranscript({ socket, sessionId, speaker });
  const [profile, setProfile] = useState(DEFAULT_PROFILE);
  const [profileError, setProfileError] = useState("");

  useEffect(() => subscribeToDispatcherLanguageProfile({
    socket,
    sessionId,
    speaker,
    profile,
    onError: setProfileError
  }), [socket, sessionId, speaker, profile]);

  function updateProfile(nextProfile) {
    setProfileError("");
    setProfile(nextProfile);
  }

  function clearError() {
    setProfileError("");
    transcript.clearError();
  }

  const error = profileError || transcript.error;

  return (
    <div className="call-transcript-panels">
      {error && (
        <div className="call-transcript-error" role="alert">
          <span>{error}</span>
          <button type="button" onClick={clearError} aria-label="Dismiss message">
            ×
          </button>
        </div>
      )}
      <TranscriptPanel
        transcripts={transcript.transcripts}
        translations={transcript.translations}
        translationErrors={transcript.translationErrors}
        instructions={transcript.instructions}
        speaker={speaker}
        onClear={transcript.clearTranscripts}
        onConfirmSpeech={transcript.confirmSpeech}
        onApproveInstruction={transcript.approveInstruction}
        onCancelInstruction={transcript.cancelInstruction}
      />
      <LanguageProfilePanel
        socket={socket}
        speaker={speaker}
        profile={profile}
        languageState={transcript.languageStates}
        languageOptions={LANGUAGE_OPTIONS}
        onProfileChange={updateProfile}
        onOverride={transcript.overrideLanguage}
      />
    </div>
  );
}

export default CallTranscriptPanels;
