import { useTranscript } from "../hooks/useTranscript.js";
import TranscriptPanel from "./TranscriptPanel.jsx";
import "./CallTranscriptPanels.css";

function CallTranscriptPanels({ socket, sessionId, speaker }) {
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
        transcripts={transcript.transcripts}
        instructions={transcript.instructions}
        speaker={speaker}
        onClear={transcript.clearTranscripts}
        onApproveInstruction={transcript.approveInstruction}
        onCancelInstruction={transcript.cancelInstruction}
      />
    </div>
  );
}

export default CallTranscriptPanels;
