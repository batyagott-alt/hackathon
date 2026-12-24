import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { getTranscriptKey } from '../services/transcriptState.js'

function formatTime(timestamp) {
  if (!timestamp) return 'Live'
  const parsed = new Date(timestamp)
  return Number.isNaN(parsed.getTime())
    ? 'Live'
    : parsed.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
}

function TranscriptCard({
  item,
  instructions,
  speaker,
  onApproveInstruction,
  onCancelInstruction
}) {
  return (
    <article className={`transcript-card ${item.isFinal ? 'is-final' : 'is-interim'}`}>
      <div className="transcript-meta">
        <span>{item.speaker === 'dispatcher' ? 'Dispatcher' : 'Citizen'}</span>
        <span>English</span>
        {typeof item.confidence === 'number' && (
          <span>{Math.round(item.confidence * 100)}% recognition confidence</span>
        )}
        <time>{formatTime(item.timestamp)}</time>
      </div>
      <p className="transcript-original" dir="auto">{item.originalText || item.text}</p>
      {instructions.map((instruction) => (
        <div className="instruction-association" key={instruction.instructionId}>
          <span>
            Instruction · {instruction.status === 'superseded'
              ? 'Superseded'
              : instruction.status === 'cancelled' ? 'Cancelled' : 'Active'}
          </span>
          <p dir="auto">{instruction.text}</p>
          {speaker === 'dispatcher' && instruction.status === 'active' && (
            <div className="instruction-actions">
              <button
                className="button button-secondary"
                type="button"
                onClick={() => onApproveInstruction(instruction.instructionId)}
              >
                Approve instruction audio
              </button>
              <button
                className="button button-quiet"
                type="button"
                onClick={() => onCancelInstruction(instruction.instructionId)}
              >
                Cancel instruction
              </button>
            </div>
          )}
        </div>
      ))}
    </article>
  )
}

const MemoizedTranscriptCard = memo(TranscriptCard)

function TranscriptPanel({
  transcripts,
  instructions,
  speaker,
  onClear,
  onApproveInstruction,
  onCancelInstruction
}) {
  const [copyError, setCopyError] = useState('')
  const transcriptListRef = useRef(null)
  const finalText = useMemo(() => transcripts
    .filter((item) => item.isFinal)
    .map((item) => item.originalText || item.text)
    .join('\n'), [transcripts])
  const instructionsByTranscript = useMemo(() => {
    const association = new Map()
    for (const instruction of instructions) {
      for (const transcriptId of instruction.transcriptIds) {
        const matching = association.get(transcriptId) || []
        matching.push(instruction)
        association.set(transcriptId, matching)
      }
    }
    return association
  }, [instructions])

  useEffect(() => {
    const transcriptList = transcriptListRef.current
    if (!transcriptList) return
    transcriptList.scrollTo({
      top: transcriptList.scrollHeight,
      behavior: 'smooth'
    })
  }, [transcripts, instructions])

  const copyTranscript = useCallback(async () => {
    if (!finalText) return
    try {
      await navigator.clipboard.writeText(finalText)
      setCopyError('')
    } catch {
      setCopyError('Clipboard access was denied by the browser.')
    }
  }, [finalText])

  return (
    <section className="panel transcript-panel" aria-labelledby="transcript-heading">
      <div className="panel-heading transcript-heading">
        <div>
          <p className="eyebrow">Live conversation</p>
          <h2 id="transcript-heading">Original transcript</h2>
        </div>
        <div className="transcript-actions">
          <button className="button button-quiet" type="button" onClick={copyTranscript} disabled={!finalText}>
            Copy
          </button>
          <button className="button button-quiet" type="button" onClick={onClear} disabled={transcripts.length === 0}>
            Clear
          </button>
        </div>
      </div>
      {copyError && <p className="copy-error" role="status">{copyError}</p>}
      <div className="transcript-list" ref={transcriptListRef} aria-live="polite">
        {transcripts.length === 0 ? (
          <div className="transcript-empty">
            <span className="empty-wave" aria-hidden="true">〰</span>
            <p>Your live transcript will appear here.</p>
            <small>LiveAid transcription is fixed to English.</small>
          </div>
        ) : transcripts.map((item) => (
          <MemoizedTranscriptCard
            key={getTranscriptKey(item)}
            item={item}
            instructions={instructionsByTranscript.get(item.transcriptId) || []}
            speaker={speaker}
            onApproveInstruction={onApproveInstruction}
            onCancelInstruction={onCancelInstruction}
          />
        ))}
      </div>
    </section>
  )
}

export default memo(TranscriptPanel)
