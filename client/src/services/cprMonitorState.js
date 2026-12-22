export const CPR_DEMO_VISUAL = Object.freeze({
  mediaId: "cpr",
  mediaType: "animation",
  mediaUrl: "/media/animations/cpr.svg",
  text: "CPR demonstration animation",
  requiresDispatcherApproval: true,
  medicalReviewStatus: "unreviewed_prototype",
  medicalReviewWarning: "UNVALIDATED PROTOTYPE MEDICAL VISUAL — NOT CLINICALLY VALIDATED. Demonstration only; not medical guidance."
});

export const CPR_DEMO_MODE = "cpr-demo-v1";
export const CPR_DEMO_BPM = 110;
export const CPR_DEMO_BEAT_INTERVAL_MS = 60_000 / CPR_DEMO_BPM;

export function isCPRAnimation(visual) {
  return visual?.mediaId === CPR_DEMO_VISUAL.mediaId
    && visual.mediaType === CPR_DEMO_VISUAL.mediaType
    && visual.mediaUrl === CPR_DEMO_VISUAL.mediaUrl;
}

export function formatCPRTime(elapsedMs) {
  const totalSeconds = Math.floor(Math.max(0, elapsedMs) / 1000);
  const minutes = Math.floor(totalSeconds / 60).toString().padStart(2, "0");
  const seconds = (totalSeconds % 60).toString().padStart(2, "0");
  return `${minutes}:${seconds}`;
}

export function getCPRElapsedMs(timerStartedAt, now = Date.now()) {
  return Math.max(0, now - timerStartedAt);
}

export function resetCPRMonitorTimer(state, timerStartedAt) {
  if (!state || !Number.isFinite(timerStartedAt)) {
    throw new TypeError("An active CPR demo state and timer timestamp are required.");
  }
  return { ...state, timerStartedAt };
}

export function playCPRDemoBeep(audioContext) {
  const oscillator = audioContext.createOscillator();
  const gain = audioContext.createGain();
  const startAt = audioContext.currentTime;

  oscillator.type = "square";
  oscillator.frequency.setValueAtTime(1050, startAt);
  gain.gain.setValueAtTime(0.0001, startAt);
  gain.gain.exponentialRampToValueAtTime(0.06, startAt + 0.004);
  gain.gain.exponentialRampToValueAtTime(0.0001, startAt + 0.075);
  oscillator.connect(gain);
  gain.connect(audioContext.destination);
  oscillator.start(startAt);
  oscillator.stop(startAt + 0.085);
}

export function startCPRDemoMetronome({
  audioContext,
  beatStartedAt,
  intervalMs = CPR_DEMO_BEAT_INTERVAL_MS,
  now = Date.now,
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
  onBeat = () => {},
  onError = () => {}
}) {
  if (!audioContext || !Number.isFinite(beatStartedAt)) {
    throw new TypeError("An audio context and beat start time are required.");
  }

  let beatIndex = Math.floor(Math.max(0, now() - beatStartedAt) / intervalMs);
  let active = true;
  let cleaned = false;
  const intervalId = setIntervalFn(() => {
    if (!active) return;
    const nextBeatIndex = Math.floor(Math.max(0, now() - beatStartedAt) / intervalMs);
    if (nextBeatIndex <= beatIndex) return;

    beatIndex = nextBeatIndex;
    try {
      playCPRDemoBeep(audioContext);
      onBeat();
    } catch (error) {
      active = false;
      clearIntervalFn(intervalId);
      onError(error);
    }
  }, 24);

  return () => {
    if (cleaned) return Promise.resolve();
    cleaned = true;
    active = false;
    clearIntervalFn(intervalId);
    if (audioContext.state === "closed") return Promise.resolve();
    return audioContext.close();
  };
}
