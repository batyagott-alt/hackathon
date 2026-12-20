import { useEffect, useMemo, useRef, useState } from "react";
import { parseIceServers } from "../services/iceServers.js";
import { VoiceCallSession } from "../services/voiceCallSession.js";
import "./VoiceCall.css";

function getIceServerConfig() {
  try {
    return {
      iceServers: parseIceServers(import.meta.env.VITE_ICE_SERVERS),
      error: ""
    };
  } catch (error) {
    return { iceServers: null, error: error.message };
  }
}

function VoiceCall({ socket, sessionId, role, roomStatus }) {
  const sessionRef = useRef(null);
  const initialRoomStatus = useRef(roomStatus);
  const audioRef = useRef(null);
  const [remoteStream, setRemoteStream] = useState(null);
  const [voiceStatus, setVoiceStatus] = useState("Waiting for peer");
  const [microphoneEnabled, setMicrophoneEnabled] = useState(false);
  const [muted, setMuted] = useState(false);
  const [audioStatus, setAudioStatus] = useState("Not sending");
  const [error, setError] = useState("");
  const iceConfig = useMemo(getIceServerConfig, []);
  const audioWorkletUrl = `${import.meta.env.BASE_URL}worklets/pcm16kProcessor.js`;
  const webRtcSupported =
    typeof window !== "undefined" &&
    typeof window.RTCPeerConnection === "function";

  useEffect(() => {
    if (!socket || !iceConfig.iceServers || !webRtcSupported) {
      return undefined;
    }

    let session;
    try {
      session = new VoiceCallSession({
        socket,
        sessionId,
        role,
        roomStatus: initialRoomStatus.current,
        iceServers: iceConfig.iceServers,
        audioWorkletUrl,
        onStatus: setVoiceStatus,
        onAudioStatus: setAudioStatus,
        onError: setError,
        onMicrophoneChange: (enabled, isMuted) => {
          setMicrophoneEnabled(enabled);
          setMuted(isMuted);
        },
        onRemoteStream: setRemoteStream
      });
    } catch (sessionError) {
      const timeoutId = window.setTimeout(() => {
        setError(sessionError.message || "Could not initialize the voice connection.");
      }, 0);
      return () => window.clearTimeout(timeoutId);
    }

    sessionRef.current = session;
    return () => {
      session.close();
      sessionRef.current = null;
    };
  }, [audioWorkletUrl, iceConfig, role, sessionId, socket, webRtcSupported]);

  useEffect(() => {
    if (audioRef.current) {
      audioRef.current.srcObject = remoteStream;
      if (remoteStream) {
        audioRef.current.play().catch(() => {
          setError("Browser blocked audio playback. Press Play in the audio controls.");
        });
      }
    }
  }, [remoteStream]);

  async function enableMicrophone() {
    const session = sessionRef.current;
    if (!session) {
      setError("The voice connection is not ready yet.");
      return;
    }
    await session.enableMicrophone();
  }

  function toggleMute() {
    const session = sessionRef.current;
    if (session) {
      setMuted(session.toggleMute());
    }
  }

  function retryAudioStreaming() {
    sessionRef.current?.retryAudioStreaming();
  }

  return (
    <section className="voice-panel" aria-label="Voice call controls">
      <div className="voice-heading">
        <div>
          <p className="eyebrow">LIVE AUDIO</p>
          <h3>Voice connection</h3>
        </div>
        <span className={`voice-status ${voiceStatus === "Voice connected" ? "connected" : ""}`}>
          {voiceStatus}
        </span>
      </div>

      {remoteStream && (
        <audio ref={audioRef} autoPlay controls playsInline aria-label="Other participant audio" />
      )}

      {!microphoneEnabled ? (
        <button
          className="primary-button"
          onClick={enableMicrophone}
          disabled={!webRtcSupported || Boolean(iceConfig.error) || roomStatus !== "active"}
        >
          Enable Microphone
        </button>
      ) : (
        <button className="voice-control-button" onClick={toggleMute}>
          {muted ? "Unmute" : "Mute"}
        </button>
      )}

      <p className="voice-help">
        {roomStatus !== "active"
          ? "Waiting for both participants to connect before enabling the microphone."
          : microphoneEnabled
            ? "Your microphone is enabled. Mute it any time."
            : "Select Enable Microphone and grant browser permission to start sending audio."}
      </p>
      <p className={`audio-transmission-status ${audioStatus === "Sending audio to server" ? "sending" : ""}`}>
        Audio transmission: <strong>{audioStatus}</strong>
      </p>
      {audioStatus === "Audio processing unavailable" && microphoneEnabled && (
        <button className="voice-control-button" onClick={retryAudioStreaming}>
          Retry Audio Stream
        </button>
      )}
      {!webRtcSupported && (
        <p className="voice-error" role="alert">This browser does not support WebRTC voice calls.</p>
      )}
      {iceConfig.error && <p className="voice-error" role="alert">{iceConfig.error}</p>}
      {error && <p className="voice-error" role="alert">{error}</p>}
    </section>
  );
}

export default VoiceCall;
