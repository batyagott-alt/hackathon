export const MAX_TRANSCRIPT_HISTORY = 200
const MAX_INTERIM_TRANSCRIPTS = 16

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
