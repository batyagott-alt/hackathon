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

function VoiceCall({
  socket,
  sessionId,
  role,
  roomStatus,
  variant = "default",
  isEnding = false,
  onEndCall
}) {
  const sessionRef = useRef(null);
  const initialRoomStatus = useRef(roomStatus);
  const audioRef = useRef(null);
  const [remoteStream, setRemoteStream] = useState(null);
  const [voiceStatus, setVoiceStatus] = useState("Waiting for peer");
  const [microphoneEnabled, setMicrophoneEnabled] = useState(false);
  const [muted, setMuted] = useState(false);
  const [audioStatus, setAudioStatus] = useState("Not sending");
  const [notice, setNotice] = useState("");
  const [citizenNotice, setCitizenNotice] = useState("");
  useEffect(() => {
    if (!socket || role !== "dispatcher") return;
    let interrupted = false;
    let timer;
    const clear = () => {
      clearTimeout(timer);
      setCitizenNotice("");
    };
    function update(event) {
      if (event.sessionId !== sessionId) return;
      clearTimeout(timer);
      if (event.state === "connected") {
        if (!interrupted) return;
        setCitizenNotice("Citizen transcription restored");
        interrupted = false;
        timer = setTimeout(clear, 4000);
        return;
      }
      interrupted = true;
      setCitizenNotice(event.state === "reconnecting"
        ? `Citizen transcription interrupted. Reconnecting (${event.attempt}/${event.limit})`
        : event.state === "unavailable" ? "Citizen transcription unavailable. Ask the citizen to retry."
        : "Citizen transcription interrupted");
    }
    socket.on("citizen:transcription", update);
    socket.on("disconnect", clear);
    return () => {
      clearTimeout(timer);
      socket.off("citizen:transcription", update);
      socket.off("disconnect", clear);
    };
  }, [socket, role, sessionId]);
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
        onTransportNotice: setNotice,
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
    requestRemotePlayback();
    await session.enableMicrophone();
  }

  function requestRemotePlayback() {
    if (!audioRef.current) {
      return;
    }
    audioRef.current.play().catch(() => {
      setError(
        variant === "citizen"
          ? "Audio playback is blocked. Try again."
          : "Browser blocked audio playback. Press Play in the audio controls."
      );
    });
  }

  function toggleMute() {
    const session = sessionRef.current;
    if (session) {
      requestRemotePlayback();
      setMuted(session.toggleMute());
    }
  }

  function retryAudioStreaming() {
    sessionRef.current?.retryAudioStreaming();
  }

  const unavailable = audioStatus === "Audio processing unavailable" && microphoneEnabled;
  const feedback = unavailable || notice || citizenNotice ? (
    <span className="transcription-notice" role="status">
      {citizenNotice && <span>{citizenNotice}</span>}
      {(unavailable || notice) && <span>{unavailable ? "Your transcription is unavailable" : notice}</span>}
      {unavailable && <button type="button" onClick={retryAudioStreaming}>Retry transcription</button>}
    </span>
  ) : null;

  if (variant === "dispatcher") {
    const microphoneLabel = !microphoneEnabled
      ? "Enable microphone"
      : muted
        ? "Unmute"
        : "Mute";
    const microphoneDisabled = !microphoneEnabled
      && (!webRtcSupported || Boolean(iceConfig.error) || roomStatus !== "active");

    return (
      <section className="dispatcher-call__voice" aria-label="Voice call controls">
        {feedback}
        {remoteStream && (
          <audio
            ref={audioRef}
            autoPlay
            controls
            playsInline
            aria-label="Citizen audio"
          />
        )}
        <span className={`dispatcher-call__voice-status${voiceStatus === "Voice connected" ? " is-connected" : ""}`}>
          {voiceStatus}
        </span>
        <button
          className="dispatcher-call__mute"
          type="button"
          onClick={() => microphoneEnabled ? toggleMute() : enableMicrophone()}
          disabled={microphoneDisabled}
        >
          <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <rect x="9" y="3" width="6" height="12" rx="3" stroke="currentColor" strokeWidth="1.7" />
            <path d="M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v3m-4 0h8" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
            {muted && microphoneEnabled && (
              <path d="m4 4 16 16" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
            )}
          </svg>
          {microphoneLabel}
        </button>
        {error && <span className="dispatcher-call__voice-error" role="alert">{error}</span>}
        {(iceConfig.error || !webRtcSupported) && (
          <span className="dispatcher-call__voice-error" role="alert">
            {iceConfig.error || "This browser does not support WebRTC voice calls."}
          </span>
        )}
      </section>
    );
  }

  if (variant === "citizen") {
    const microphoneLabel = !microphoneEnabled
      ? "Enable microphone"
      : muted
        ? "Unmute"
        : "Mute";
    const microphoneDisabled = !microphoneEnabled
      && (!webRtcSupported || Boolean(iceConfig.error) || roomStatus !== "active");

    return (
      <section className="citizen-call__controls" aria-label="Call controls">
        {feedback}
        {remoteStream && (
          <audio
            ref={audioRef}
            autoPlay
            playsInline
            aria-label="Dispatcher audio"
          />
        )}
        <button
          className="citizen-call__control citizen-call__control--mute"
          type="button"
          onClick={() => microphoneEnabled ? toggleMute() : enableMicrophone()}
          disabled={microphoneDisabled}
          aria-label={microphoneLabel}
        >
          <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <rect x="9" y="3" width="6" height="12" rx="3" stroke="currentColor" strokeWidth="1.7" />
            <path d="M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v3m-4 0h8" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
            {muted && microphoneEnabled && (
              <path d="m4 4 16 16" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
            )}
          </svg>
          <span>{microphoneLabel}</span>
        </button>
        <button
          className="citizen-call__control citizen-call__control--end"
          type="button"
          onClick={onEndCall}
          disabled={!socket || isEnding}
          aria-label="End call"
        >
          <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <path d="M4.6 14.5c4.4-3.1 10.4-3.1 14.8 0l1.2.9a1.6 1.6 0 0 1 .5 2l-1 2a1.6 1.6 0 0 1-1.8.8l-3.4-.8a1.6 1.6 0 0 1-1.2-1.5v-1a10 10 0 0 0-3.4 0v1a1.6 1.6 0 0 1-1.2 1.5l-3.4.8a1.6 1.6 0 0 1-1.8-.8l-1-2a1.6 1.6 0 0 1 .5-2l1.2-.9Z" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" />
          </svg>
          <span>{isEnding ? "Ending…" : "End call"}</span>
        </button>
        {(error || iceConfig.error || !webRtcSupported) && (
          <p className="citizen-call__audio-error" role="alert">
            {error
              || "Audio is unavailable right now."}
          </p>
        )}
      </section>
    );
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
        <audio
          ref={audioRef}
          autoPlay
          controls
          playsInline
          aria-label="Other participant audio"
        />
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
      {feedback}
      {!webRtcSupported && (
        <p className="voice-error" role="alert">This browser does not support WebRTC voice calls.</p>
      )}
      {iceConfig.error && <p className="voice-error" role="alert">{iceConfig.error}</p>}
      {error && <p className="voice-error" role="alert">{error}</p>}
    </section>
  );
}

export default VoiceCall;
