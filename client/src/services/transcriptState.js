export const MAX_TRANSCRIPT_HISTORY = 200
const MAX_INTERIM_TRANSCRIPTS = 16
const LANGUAGE_SPEAKERS = ['dispatcher', 'citizen']

function isSpeakerLanguageState(speaker, state) {
  return state !== null
    && typeof state === 'object'
    && !Array.isArray(state)
    && state.speaker === speaker
}

function extractLanguageStates(payload, expectedSessionId) {
  if (
    !payload
    || typeof payload !== 'object'
    || Array.isArray(payload)
    || typeof expectedSessionId !== 'string'
    || expectedSessionId.trim() === ''
  ) {
    return null
  }

  const sessionState = payload.sessionState
  if (
    sessionState !== undefined
    && (!sessionState || typeof sessionState !== 'object' || Array.isArray(sessionState))
  ) {
    return null
  }
  const outerSessionId = payload.sessionId
  const innerSessionId = sessionState?.sessionId
  if (
    (outerSessionId !== undefined && outerSessionId !== expectedSessionId)
    || (innerSessionId !== undefined && innerSessionId !== expectedSessionId)
    || (outerSessionId === undefined && innerSessionId === undefined)
  ) {
    return null
  }

  const speakers = sessionState?.speakers || payload.speakers
  if (speakers !== undefined) {
    if (!speakers || typeof speakers !== 'object' || Array.isArray(speakers)) {
      return null
    }
    if (!LANGUAGE_SPEAKERS.every((speaker) => (
      isSpeakerLanguageState(speaker, speakers[speaker])
    ))) {
      return null
    }
    return speakers
  }

  const languageState = payload.languageState
  if (
    languageState
    && LANGUAGE_SPEAKERS.includes(languageState.speaker)
    && isSpeakerLanguageState(languageState.speaker, languageState)
  ) {
    return { [languageState.speaker]: languageState }
  }
  return null
}

function areSameLanguageStates(left, right) {
  return LANGUAGE_SPEAKERS.every((speaker) => {
    const previous = left[speaker]
    const incoming = right[speaker]
    if (previous === incoming) return true
    if (!previous || !incoming) return previous === incoming
    const previousKeys = Object.keys(previous)
    return previousKeys.length === Object.keys(incoming).length
      && previousKeys.every((key) => Object.is(previous[key], incoming[key]))
  })
}

export function mergeLanguageUpdate(current, payload, expectedSessionId) {
  if (!current || typeof current !== 'object' || Array.isArray(current)) {
    return current
  }
  const incomingStates = extractLanguageStates(payload, expectedSessionId)
  if (!incomingStates) return current

  const merged = { ...current, ...incomingStates }
  return areSameLanguageStates(current, merged) ? current : merged
}

function isFinalWithId(item) {
  return item.isFinal === true
    && typeof item.transcriptId === 'string'
    && item.transcriptId.trim() !== ''
}

function matchesInterim(item, incoming) {
  return item.isFinal !== true
    && item.sessionId === incoming.sessionId
    && item.speaker === incoming.speaker
    && item.streamId === incoming.streamId
}

function mergeTranscript(previous, incoming) {
  const merged = { ...previous, ...incoming }
  const keys = Object.keys(merged)
  return keys.length === Object.keys(previous).length
    && keys.every((key) => Object.is(previous[key], merged[key]))
    ? previous
    : merged
}

export function getTranscriptKey(item) {
  if (isFinalWithId(item)) {
    return JSON.stringify([item.sessionId, item.transcriptId])
  }
  return JSON.stringify([
    item.sessionId,
    item.speaker,
    item.streamId || null,
    'interim'
  ])
}

export function updateTranscriptHistory(history, result, defaults = {}) {
  if (!result || typeof result.text !== 'string') return history
  const incoming = {
    ...result,
    sessionId: result.sessionId || defaults.sessionId || '',
    speaker: result.speaker || defaults.speaker || '',
    streamId: result.streamId || null
  }
  if (incoming.isFinal === true && !isFinalWithId(incoming)) return history

  if (incoming.isFinal !== true) {
    const index = history.findIndex((item) => matchesInterim(item, incoming))
    const partial = { ...incoming, isFinal: false }
    if (index < 0) {
      const next = [...history, partial]
      let interimCount = next.filter((item) => item.isFinal !== true).length
      while (interimCount > MAX_INTERIM_TRANSCRIPTS) {
        const oldestInterim = next.findIndex((item) => item.isFinal !== true)
        next.splice(oldestInterim, 1)
        interimCount -= 1
      }
      return next
    }
    const updated = mergeTranscript(history[index], partial)
    if (updated === history[index]) return history
    return history.map((item, itemIndex) => (itemIndex === index ? updated : item))
  }

  const withoutMatchingInterim = history.filter(
    (item) => !matchesInterim(item, incoming)
  )
  const finalIndex = withoutMatchingInterim.findIndex(
    (item) => isFinalWithId(item)
      && item.sessionId === incoming.sessionId
      && item.transcriptId === incoming.transcriptId
  )
  if (
    withoutMatchingInterim.length === history.length
    && finalIndex >= 0
    && withoutMatchingInterim[finalIndex] === mergeTranscript(
      withoutMatchingInterim[finalIndex],
      incoming
    )
  ) {
    return history
  }
  let next = finalIndex < 0
    ? [...withoutMatchingInterim, incoming]
    : withoutMatchingInterim.map((item, index) => (
      index === finalIndex
        ? mergeTranscript(item, incoming)
        : item
    ))

  let finalCount = next.filter((item) => item.isFinal === true).length
  while (finalCount > MAX_TRANSCRIPT_HISTORY) {
    const oldestFinal = next.findIndex((item) => item.isFinal === true)
    next.splice(oldestFinal, 1)
    finalCount -= 1
  }
  return next
}

export function recoverAudioBuffer(warning, transcript) {
  if (!warning || warning.sessionId !== transcript.sessionId ||
    warning.speaker !== transcript.speaker || !transcript.streamId ||
    warning.streamId === transcript.streamId || !transcript.text?.trim()) return warning
  return null
}

export function applyAiRecovery(state, event, sessionId, speaker) {
  if (speaker === 'dispatcher' && event?.sessionId === sessionId &&
    event.code === 'INSTRUCTION_ANALYSIS_INCOMPLETE') return { ...state, analysisWarning: '' }
  if (speaker !== 'dispatcher' || event?.sessionId !== sessionId ||
    event?.code !== 'AI_UNAVAILABLE' || !event.errorId ||
    state.aiError?.errorId !== event.errorId) return state
  return { ...state, aiError: null }
}
