import { useState } from 'react'
import LanguageProfilePanel from './components/LanguageProfilePanel.jsx'
import TranscriptPanel from './components/TranscriptPanel.jsx'
import CPRDemoPanel from './preview/CPRDemoPanel.jsx'
import { useCPRDemoState } from './preview/useCPRDemoState.js'
import { createSessionId, useLiveAidSession } from './preview/useLiveAidSession.js'
import './styles/developer2-preview.css'

function formatDuration(milliseconds) {
  const seconds = Math.floor(milliseconds / 1000)
  return `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`
}

export default function Developer2Preview() {
  const [sessionId] = useState(() => (
    new URLSearchParams(window.location.search).get('session') || createSessionId()
  ))
  const [speaker] = useState(() => (
    new URLSearchParams(window.location.search).get('speaker') === 'citizen'
      ? 'citizen'
      : 'dispatcher'
  ))
  const session = useLiveAidSession(speaker, sessionId)
  const cprDemo = useCPRDemoState(session.socket, speaker, sessionId)
  const otherSpeaker = speaker === 'dispatcher' ? 'citizen' : 'dispatcher'
  const otherTabUrl = `?session=${encodeURIComponent(sessionId)}&speaker=${otherSpeaker}`

  async function stopRecording() {
    await session.stopRecording()
  }

  return (
    <main className="liveaid-shell">
      <header className="topbar">
        <a className="brand" href={window.location.pathname} aria-label="LiveAid preview home">
          <span className="brand-mark" aria-hidden="true">+</span>
          <span>LiveAid <small>COMMUNICATIONS</small></span>
        </a>
        <span className="preview-chip">Developer preview</span>
      </header>

      <section className="hero">
        <div>
          <p className="eyebrow">Emergency language bridge</p>
          <h1>Every voice,<br /><span>understood in real time.</span></h1>
          <p className="hero-copy">
            Live multilingual speech recognition with intelligent language routing.
            Original speech stays intact throughout the conversation.
          </p>
        </div>
        <div className={`signal-card ${session.isRecording ? 'is-active' : ''}`}>
          <div className="signal-orbit"><span className="signal-core">●</span></div>
          <div>
            <strong>{session.isRecording ? 'Listening now' : 'Ready when you are'}</strong>
            <span>{session.isRecording ? 'Microphone stream active' : 'No audio is sent until you start'}</span>
          </div>
        </div>
      </section>

      <section className="session-bar">
        <div className="connection-indicator">
          <span className={`status-dot ${session.connectionState}`} />
          <span>{session.connectionState === 'connected' ? 'Connected to local service' : 'Connecting to local service'}</span>
        </div>
        <span className="session-id">Session <code>{sessionId.slice(0, 8)}</code></span>
        <a
          className="button button-quiet invite-button"
          href={otherTabUrl}
          target="_blank"
          rel="noreferrer"
        >
          Open {otherSpeaker} view
        </a>
      </section>

      {session.error && (
        <div className="error-banner" role="alert">
          <span>{session.error}</span>
          <button type="button" onClick={session.clearError} aria-label="Dismiss message">×</button>
        </div>
      )}

      <div className="workspace-grid">
        <div className="workspace-main">
          <section className="panel recording-panel">
            <div className="panel-heading">
              <div>
                <p className="eyebrow">Secure audio stream</p>
                <h2>{speaker === 'dispatcher' ? 'Dispatcher microphone' : 'Citizen microphone'}</h2>
              </div>
              <span className={`recording-badge ${session.isRecording ? 'recording' : ''}`}>
                <span /> {session.isRecording ? 'Recording' : 'Standby'}
              </span>
            </div>
            <div className="recording-controls">
              <div className="duration">
                <span className="duration-value">{formatDuration(session.durationMs)}</span>
                <span>Recording duration</span>
              </div>
              <div className="button-row">
                <button
                  className="button button-primary"
                  type="button"
                  disabled={session.isRecording || session.connectionState !== 'connected'}
                  onClick={session.startRecording}
                >
                  <span className="mic-icon" aria-hidden="true">●</span> Start microphone
                </button>
                <button
                  className="button button-stop"
                  type="button"
                  disabled={!session.isRecording}
                  onClick={stopRecording}
                >
                  Stop and keep transcript
                </button>
              </div>
            </div>
            <p className="privacy-note">Audio is streamed live for transcription and is not stored by this preview.</p>
          </section>

          <TranscriptPanel
            transcripts={session.transcripts}
            translations={session.translations}
            translationErrors={session.translationErrors}
            instructions={session.instructions}
            speaker={speaker}
            onClear={session.clearTranscripts}
            onConfirmSpeech={session.confirmSpeech}
            onApproveInstruction={session.approveInstruction}
            onCancelInstruction={session.cancelInstruction}
          />
        </div>

        <aside className="workspace-side">
          <CPRDemoPanel
            speaker={speaker}
            monitorState={cprDemo.state}
            error={cprDemo.error}
            onShowCPRAnimation={cprDemo.showCPRAnimation}
            onResetTimer={cprDemo.resetTimer}
            onStopCPRAnimation={cprDemo.stopCPRAnimation}
          />
          <LanguageProfilePanel
            socket={session.socket}
            speaker={speaker}
            profile={session.profile}
            languageState={session.languageStates}
            languageOptions={session.languageOptions}
            onProfileChange={session.applyProfile}
            onOverride={session.overrideLanguage}
          />
          <section className="panel routing-panel">
            <p className="eyebrow">Routing logic</p>
            <h2>Translation decisions</h2>
            <ul>
              <li><span>01</span> Supported languages stay original.</li>
              <li><span>02</span> Unknown languages wait for detection.</li>
              <li><span>03</span> Translation targets dispatcher primary language.</li>
              <li><span>04</span> Speech requires dispatcher confirmation.</li>
            </ul>
            <div className="confidence-note">Recognition confidence is separate from language detection.</div>
          </section>
        </aside>
      </div>

      <footer className="footer-note">
        <span>LiveAid multilingual communications</span>
        <span>Nova-3 · Multilingual · PCM16 / 16 kHz</span>
      </footer>
    </main>
  )
}
