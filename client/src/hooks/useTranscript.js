import { useCallback, useEffect, useState } from 'react'
import { createInstructionAudioPlayer } from '../services/instructionAudioPlayer.js'
import {
  applyAiRecovery,
  mergeLanguageUpdate,
  MAX_TRANSCRIPT_HISTORY,
  updateTranscriptHistory
} from '../services/transcriptState.js'

function createSessionState(scope) {
  return {
    scope,
    transcripts: [],
    languageStates: {},
    translations: {},
    translationErrors: {},
    instructions: [],
    aiError: null,
    error: ''
  }
}

function isForSession(result, sessionId) {
  return !result?.sessionId || result.sessionId === sessionId
}

function getErrorMessage(result, speaker, fallback) {
  if (speaker === 'citizen') {
    return 'A session service is temporarily unavailable. The original transcript remains available.'
  }
  return result?.message || fallback
}

function areSameFields(left, right) {
  if (!left || !right) return left === right
  const keys = Object.keys(left)
  return keys.length === Object.keys(right).length
    && keys.every((key) => Object.is(left[key], right[key]))
}

function putBoundedResult(current, id, result) {
  const entries = new Map(Object.entries(current))
  const previous = entries.get(id)
  if (
    previous
    && previous.translatedText === result.translatedText
    && previous.audio === result.audio
    && previous.status === result.status
    && previous.targetLanguage === result.targetLanguage
    && previous.translationRequestKey === result.translationRequestKey
  ) {
    return current
  }
  entries.delete(id)
  entries.set(id, { ...previous, ...result })
  while (entries.size > MAX_TRANSCRIPT_HISTORY) {
    entries.delete(entries.keys().next().value)
  }
  return Object.fromEntries(entries)
}

function retainTranscriptIds(collection, retainedIds) {
  const retained = Object.fromEntries(
    Object.entries(collection).filter(([id]) => retainedIds.has(id))
  )
  return Object.keys(retained).length === Object.keys(collection).length
    ? collection
    : retained
}

export function useTranscript({ socket, sessionId, speaker }) {
  const scope = JSON.stringify([sessionId, speaker])
  const [storedState, setStoredState] = useState(() => createSessionState(scope))
  const sessionState = storedState.scope === scope
    ? storedState
    : createSessionState(scope)

  const updateSessionState = useCallback((updater) => {
    setStoredState((current) => updater(
      current.scope === scope ? current : createSessionState(scope)
    ))
  }, [scope])

  useEffect(() => {
    if (!socket) return undefined

    const instructionPlayer = createInstructionAudioPlayer({
      onError: (playbackError, instruction) => {
        updateSessionState((current) => ({
          ...current,
          error: playbackError?.message
            || `Instruction ${instruction?.instructionId || ''} could not be played.`
        }))
      }
    })
    const handleTranscript = (result) => {
      if (!isForSession(result, sessionId)) return
      updateSessionState((current) => {
        const transcripts = updateTranscriptHistory(
          current.transcripts,
          result,
          { sessionId, speaker }
        )
        let languageStates = current.languageStates
        if (result?.languageState && result.speaker) {
          if (!areSameFields(languageStates[result.speaker], result.languageState)) {
            languageStates = { ...languageStates, [result.speaker]: result.languageState }
          }
        }
        if (transcripts === current.transcripts && languageStates === current.languageStates) {
          return current
        }
        const retainedIds = new Set(
          transcripts
            .filter((transcript) => transcript.isFinal && transcript.transcriptId)
            .map((transcript) => transcript.transcriptId)
        )
        return {
          ...current,
          transcripts,
          languageStates,
          translations: retainTranscriptIds(current.translations, retainedIds),
          translationErrors: retainTranscriptIds(current.translationErrors, retainedIds)
        }
      })
    }
    const handleLanguage = (result) => {
      updateSessionState((current) => {
        const languageStates = mergeLanguageUpdate(
          current.languageStates,
          result,
          sessionId
        )
        return languageStates === current.languageStates
          ? current
          : { ...current, languageStates }
      })
    }
    const handleTranslation = (result) => {
      if (!isForSession(result, sessionId) || !result?.transcriptId) return
      updateSessionState((current) => {
        const retainedIds = new Set(
          current.transcripts
            .filter((transcript) => transcript.isFinal && transcript.transcriptId)
            .map((transcript) => transcript.transcriptId)
        )
        if (!retainedIds.has(result.transcriptId)) return current
        const translations = putBoundedResult(
          current.translations,
          result.transcriptId,
          result
        )
        const translationErrors = { ...current.translationErrors }
        delete translationErrors[result.transcriptId]
        if (
          translations === current.translations
          && Object.keys(translationErrors).length === Object.keys(current.translationErrors).length
        ) {
          return current
        }
        return { ...current, translations, translationErrors }
      })
    }
    const handleTranslationError = (result) => {
      if (!isForSession(result, sessionId)) return
      updateSessionState((current) => {
        const transcriptExists = current.transcripts.some(
          (transcript) => transcript.isFinal && transcript.transcriptId === result?.transcriptId
        )
        let translationErrors = current.translationErrors
        if (transcriptExists && result?.transcriptId) {
          const previous = translationErrors[result.transcriptId]
          if (previous?.code !== result.code || previous?.message !== result.message) {
            translationErrors = {
              ...translationErrors,
              [result.transcriptId]: result
            }
          }
        }
        const error = getErrorMessage(
          result,
          speaker,
          'Translation is unavailable; the original transcript is preserved.'
        )
        if (translationErrors === current.translationErrors && current.error === error) {
          return current
        }
        return { ...current, translationErrors, error }
      })
    }
    const handleSpeechAudio = (result) => {
      if (!isForSession(result, sessionId) || !result?.transcriptId || !result.audio) return
      updateSessionState((current) => {
        const transcriptExists = current.transcripts.some(
          (transcript) => transcript.isFinal && transcript.transcriptId === result.transcriptId
        )
        if (!transcriptExists) return current
        const translations = putBoundedResult(
          current.translations,
          result.transcriptId,
          { ...current.translations[result.transcriptId], audio: result.audio }
        )
        return translations === current.translations
          ? current
          : { ...current, translations }
      })
    }
    const handleInstruction = (instruction) => {
      if (
        !instruction?.instructionId
        || instruction.sessionId !== sessionId
      ) {
        return
      }
      updateSessionState((current) => {
        const index = current.instructions.findIndex(
          (item) => item.instructionId === instruction.instructionId
        )
        if (index < 0) {
          return {
            ...current,
            instructions: [...current.instructions, instruction].slice(-MAX_TRANSCRIPT_HISTORY)
          }
        }
        const existing = current.instructions[index]
        if (
          existing.status === instruction.status
          && existing.text === instruction.text
          && existing.replacesInstructionId === instruction.replacesInstructionId
          && existing.transcriptIds?.length === instruction.transcriptIds?.length
          && existing.transcriptIds?.every(
            (transcriptId, idIndex) => transcriptId === instruction.transcriptIds[idIndex]
          )
        ) {
          return current
        }
        return {
          ...current,
          instructions: current.instructions.map((item, itemIndex) => (
            itemIndex === index ? { ...item, ...instruction } : item
          ))
        }
      })
    }
    const handleInstructionAudio = (audio) => {
      if (audio?.sessionId === sessionId) instructionPlayer.enqueue(audio)
    }
    const handleInstructionCancelled = (cancellation) => {
      if (cancellation?.sessionId !== sessionId) return
      instructionPlayer.cancel(cancellation)
      const status = cancellation.reason === 'superseded' ? 'superseded' : 'cancelled'
      updateSessionState((current) => {
        const index = current.instructions.findIndex((item) => (
          item.sessionId === cancellation.sessionId
          && item.instructionId === cancellation.instructionId
        ))
        if (index < 0 || current.instructions[index].status === status) return current
        return {
          ...current,
          instructions: current.instructions.map((item, itemIndex) => (
            itemIndex === index ? { ...item, status } : item
          ))
        }
      })
    }
    const handleError = (result) => {
      if (!isForSession(result, sessionId)) return
      const error = getErrorMessage(result, speaker, 'The live session encountered an error.')
      updateSessionState((current) => (
        current.error === error ? current : { ...current, error }
      ))
    }
    const handleTranscriptError = (result) => {
      if (result?.code !== 'AI_UNAVAILABLE') return handleError(result)
      if (speaker !== 'dispatcher' || result.sessionId !== sessionId || !result.errorId) return
      updateSessionState(current => ({ ...current, aiError: result }))
    }
    const handleRecovery = (result) => {
      updateSessionState(current => applyAiRecovery(current, result, sessionId, speaker))
    }
    const handleDisconnect = () => instructionPlayer.cleanupSession(sessionId)
    const requestTranscriptHistory = () => {
      socket.emit('transcript:resume', { sessionId, speaker }, (result) => {
        if (!result?.ok) handleError(result)
      })
    }
    const listeners = [
      ['connect', requestTranscriptHistory],
      ['transcript:update', handleTranscript],
      ['language:update', handleLanguage],
      ['translation:update', handleTranslation],
      ['translation:error', handleTranslationError],
      ['tts:audio', handleSpeechAudio],
      ['instruction:update', handleInstruction],
      ['instruction:audio', handleInstructionAudio],
      ['instruction:cancelled', handleInstructionCancelled],
      ['transcript:error', handleTranscriptError],
      ['transcript:recovered', handleRecovery],
      ['tts:error', handleError],
      ['disconnect', handleDisconnect]
    ]
    for (const [event, listener] of listeners) socket.on(event, listener)
    if (socket.connected) requestTranscriptHistory()

    return () => {
      for (const [event, listener] of listeners) socket.off(event, listener)
      instructionPlayer.cleanup()
    }
  }, [socket, sessionId, speaker, updateSessionState])

  const emitWithAcknowledgement = useCallback((event, payload, fallback) => {
    if (!socket?.connected) {
      updateSessionState((current) => ({
        ...current,
        error: 'The session is disconnected.'
      }))
      return
    }
    socket.emit(event, payload, (response) => {
      if (!response?.ok) {
        updateSessionState((current) => ({
          ...current,
          error: response?.message || fallback
        }))
      }
    })
  }, [socket, updateSessionState])

  const confirmSpeech = useCallback((translationRequestKey) => {
    if (speaker !== 'dispatcher') return
    emitWithAcknowledgement('tts:confirm', {
      sessionId,
      translationRequestKey,
      confirmed: true,
      semanticSentenceComplete: true
    }, 'Speech could not be confirmed.')
  }, [emitWithAcknowledgement, sessionId, speaker])

  const approveInstruction = useCallback((instructionId) => {
    if (speaker !== 'dispatcher') return
    emitWithAcknowledgement(
      'instruction:approve',
      { sessionId, instructionId },
      'The instruction could not be approved.'
    )
  }, [emitWithAcknowledgement, sessionId, speaker])

  const cancelInstruction = useCallback((instructionId) => {
    if (speaker !== 'dispatcher') return
    emitWithAcknowledgement(
      'instruction:cancelled',
      { sessionId, instructionId },
      'The instruction could not be cancelled.'
    )
  }, [emitWithAcknowledgement, sessionId, speaker])

  const overrideLanguage = useCallback((targetSpeaker, language) => {
    emitWithAcknowledgement('language:override', {
      sessionId,
      speaker: targetSpeaker,
      language: language || null
    }, 'The language override could not be applied.')
  }, [emitWithAcknowledgement, sessionId])

  const clearTranscripts = useCallback(() => {
    updateSessionState((current) => ({
      ...current,
      transcripts: [],
      translations: {},
      translationErrors: {}
    }))
  }, [updateSessionState])
  const clearError = useCallback(() => {
    updateSessionState((current) => (
      current.error ? { ...current, error: '' } : { ...current, aiError: null }
    ))
  }, [updateSessionState])

  return {
    transcripts: sessionState.transcripts,
    languageStates: sessionState.languageStates,
    translations: sessionState.translations,
    translationErrors: sessionState.translationErrors,
    instructions: sessionState.instructions,
    error: sessionState.error || sessionState.aiError?.message || '',
    clearError,
    confirmSpeech,
    approveInstruction,
    cancelInstruction,
    overrideLanguage,
    clearTranscripts
  }
}
