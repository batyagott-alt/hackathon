import { useCallback, useEffect, useRef, useState } from "react";
import {
  CPR_DEMO_BPM,
  CPR_DEMO_BEAT_INTERVAL_MS,
  formatCPRTime,
  getCPRElapsedMs,
  isCPRAnimation,
  startCPRDemoMetronome
} from "../services/cprMonitorState.js";
import "./CPRMonitor.css";

function CPRMonitor({ visual, state, speaker, onResetTimer, monitorError = "" }) {
  const [elapsedMs, setElapsedMs] = useState(0);
  const [pulseVersion, setPulseVersion] = useState(0);
  const [metronomeEnabled, setMetronomeEnabled] = useState(false);
  const [metronomeError, setMetronomeError] = useState("");
  const [animationUnavailable, setAnimationUnavailable] = useState(false);
  const audioContextRef = useRef(null);
  const isDispatcher = speaker === "dispatcher";

  const handleMetronomeError = useCallback((error) => {
    setMetronomeError(error?.message || "The demo metronome could not continue.");
    setMetronomeEnabled(false);
  }, []);

  useEffect(() => {
    if (!isCPRAnimation(visual) || !Number.isFinite(state?.timerStartedAt)) {
      return undefined;
    }
    const updateTime = () => {
      setElapsedMs(getCPRElapsedMs(state.timerStartedAt));
    };
    updateTime();
    const timerId = window.setInterval(updateTime, 200);
    return () => window.clearInterval(timerId);
  }, [
    state?.timerStartedAt,
    visual?.mediaId,
    visual?.mediaType,
    visual?.mediaUrl
  ]);

  useEffect(() => {
    if (!isCPRAnimation(visual) || !Number.isFinite(state?.beatStartedAt)) {
      return undefined;
    }
    let currentBeat = Math.floor(
      getCPRElapsedMs(state.beatStartedAt) / CPR_DEMO_BEAT_INTERVAL_MS
    );
    const timerId = window.setInterval(() => {
      const nextBeat = Math.floor(
        getCPRElapsedMs(state.beatStartedAt) / CPR_DEMO_BEAT_INTERVAL_MS
      );
      if (nextBeat <= currentBeat) return;
      currentBeat = nextBeat;
      setPulseVersion((version) => version + 1);
    }, 24);
    return () => window.clearInterval(timerId);
  }, [
    state?.beatStartedAt,
    visual?.mediaId,
    visual?.mediaType,
    visual?.mediaUrl
  ]);

  useEffect(() => {
    if (!metronomeEnabled || !audioContextRef.current) return undefined;
    const audioContext = audioContextRef.current;
    const stopMetronome = startCPRDemoMetronome({
      audioContext,
      beatStartedAt: state.beatStartedAt,
      onError: handleMetronomeError
    });

    return () => {
      void stopMetronome().catch((error) => {
        console.error("Could not close the CPR demo metronome:", error);
      });
      if (audioContextRef.current === audioContext) {
        audioContextRef.current = null;
      }
    };
  }, [handleMetronomeError, metronomeEnabled, state?.beatStartedAt]);

  async function toggleMetronome() {
    setMetronomeError("");
    if (metronomeEnabled) {
      setMetronomeEnabled(false);
      return;
    }

    const AudioContextConstructor = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextConstructor) {
      setMetronomeError("Web Audio is not supported in this browser.");
      return;
    }

    const audioContext = new AudioContextConstructor();
    try {
      await audioContext.resume();
      audioContextRef.current = audioContext;
      setMetronomeEnabled(true);
    } catch (error) {
      if (audioContext.state !== "closed") {
        await audioContext.close().catch((closeError) => {
          console.error("Could not release the CPR demo audio context:", closeError);
        });
      }
      setMetronomeError(error?.message || "The demo metronome could not start.");
    }
  }

  if (!isCPRAnimation(visual) || !Number.isFinite(state?.timerStartedAt)) {
    return null;
  }

  return (
    <div className="cpr-monitor">
      <div className="cpr-monitor__animation">
        {animationUnavailable ? (
          <p className="cpr-monitor__asset-message" role="status">
            The CPR demo animation asset is not available yet.
          </p>
        ) : (
          <img
            src={visual.mediaUrl}
            alt="CPR demonstration animation"
            onError={() => setAnimationUnavailable(true)}
          />
        )}
      </div>

      <div className="cpr-monitor__readout">
        {visual.medicalReviewStatus === "unreviewed_prototype" && (
          <p className="cpr-monitor__medical-warning" role="alert">
            {visual.medicalReviewWarning
              || "Unreviewed prototype medical visual. Not clinically validated; for demonstration only. Follow dispatcher instructions, not this animation alone."}
          </p>
        )}
        <p className="cpr-monitor__label">DEMO ELAPSED TIME</p>
        <time className="cpr-monitor__time" dir="ltr" aria-live="off">
          {formatCPRTime(elapsedMs)}
        </time>

        <div className="cpr-monitor__rhythm" aria-label="Prototype rhythm indicator">
          <span
            key={pulseVersion}
            className="cpr-monitor__pulse"
            aria-hidden="true"
          />
          <span>Prototype rhythm · {CPR_DEMO_BPM} BPM</span>
        </div>

        <p className="cpr-monitor__disclaimer">
          Prototype only — not a real patient monitor or clinical pace.
        </p>

        {isDispatcher && (
          <div className="cpr-monitor__controls">
            <button type="button" onClick={onResetTimer} disabled={!onResetTimer}>
              Reset timer
            </button>
            <button
              type="button"
              className="cpr-monitor__audio-control"
              onClick={toggleMetronome}
            >
              {metronomeEnabled ? "Mute metronome" : "Enable metronome"}
            </button>
          </div>
        )}
        {isDispatcher && metronomeError && (
          <p className="cpr-monitor__error" role="alert">{metronomeError}</p>
        )}
        {isDispatcher && monitorError && (
          <p className="cpr-monitor__error" role="alert">{monitorError}</p>
        )}
      </div>
    </div>
  );
}

export default CPRMonitor;
