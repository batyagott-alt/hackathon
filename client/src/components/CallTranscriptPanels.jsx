import { useTranscript } from "../hooks/useTranscript.js";
import TranscriptPanel from "./TranscriptPanel.jsx";
import "./CallTranscriptPanels.css";

function CallTranscriptPanels({ socket, sessionId, speaker, ended = false }) {
  const transcript = useTranscript({ socket, sessionId, speaker });

  function clearError() {
    transcript.clearError();
  }

  return (
    <div className="call-transcript-panels">
      {transcript.error && (
        <div className="call-transcript-error" role="alert">
          <span>{transcript.error}</span>
          <button type="button" onClick={clearError} aria-label="Dismiss message">
            ×
          </button>
        </div>
      )}
      <TranscriptPanel
        ended={ended}
        transcripts={transcript.transcripts}
        instructions={transcript.instructions}
        speaker={speaker}
        onClear={transcript.clearTranscripts}
        onCancelInstruction={transcript.cancelInstruction}
      />
    </div>
  );
}

export default CallTranscriptPanels;
