import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore
} from 'react'
import { io } from 'socket.io-client'
import { useTranscript } from '../hooks/useTranscript.js'
import { CPR_DEMO_MODE } from '../services/cprMonitorState.js'

const PCM_CHUNK_BYTES = 3200
const LANGUAGE_OPTIONS = ['en', 'es', 'fr', 'he', 'tr']
const PREVIEW_SOCKET_URL = import.meta.env.VITE_LIVEAID_SOCKET_URL
  || 'http://127.0.0.1:3002'

export function createSessionId() {
  return globalThis.crypto?.randomUUID?.()
    || `preview-${Date.now()}-${Math.random().toString(16).slice(2)}`
}

function getFriendlyMicrophoneError(error) {
  if (error?.name === 'NotAllowedError' || error?.name === 'SecurityError') {
    return 'Microphone permission was denied. Allow microphone access and try again.'
  }
  if (error?.name === 'NotFoundError' || error?.name === 'DevicesNotFoundError') {
    return 'No microphone was found on this device.'
  }
  return 'The microphone could not be started. Check browser permissions and try again.'
}

function emitWithAcknowledgement(socket, event, payload) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(new Error(`${event} acknowledgement timed out.`)),
      10000
    )
    socket.emit(event, payload, (response) => {
      clearTimeout(timeout)
      if (!response?.ok) {
        reject(new Error(response?.message || `${event} was rejected.`))
        return
      }
      resolve(response)
    })
  })
}

function releaseRecording(recording) {
  recording.processor.port.onmessage = null
  recording.stream.getTracks().forEach((track) => track.stop())
  recording.source.disconnect()
  recording.processor.disconnect()
  recording.mute.disconnect()
  if (recording.context.state !== 'closed') {
    return recording.context.close()
  }
  return Promise.resolve()
}

function createSocketStore() {
  let socket = null
  const listeners = new Set()
  return {
    getSnapshot: () => socket,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    setSocket(nextSocket) {
      if (socket === nextSocket) return
      socket = nextSocket
      for (const listener of listeners) listener()
    }
  }
}

export function useLiveAidSession(speaker, sessionId) {
  const sessionScope = JSON.stringify([sessionId, speaker])
  const [socketStore] = useState(createSocketStore)
  const socket = useSyncExternalStore(
    socketStore.subscribe,
    socketStore.getSnapshot,
    socketStore.getSnapshot
  )
  const [connectionInfo, setConnectionInfo] = useState({
    scope: sessionScope,
    state: 'connecting'
  })
  const [isRecording, setIsRecording] = useState(false)
  const [durationMs, setDurationMs] = useState(0)
  const [previewErrorInfo, setPreviewErrorInfo] = useState({
    scope: sessionScope,
    message: ''
  })
  const defaultProfile = useMemo(() => ({
    sessionId,
    profile: {
      primaryLanguage: 'en',
      supportedLanguages: ['en', 'fr', 'he']
    }
  }), [sessionId]).profile
  const [profileInfo, setProfileInfo] = useState({ sessionId, profile: defaultProfile })
  const profile = profileInfo.sessionId === sessionId ? profileInfo.profile : defaultProfile
  const connectionState = connectionInfo.scope === sessionScope
    ? connectionInfo.state
    : 'connecting'
  const previewError = previewErrorInfo.scope === sessionScope
    ? previewErrorInfo.message
    : ''
  const socketRef = useRef(null)
  const recordingRef = useRef(null)
  const profileRef = useRef(defaultProfile)
  const sessionKeyRef = useRef('')
  const startedAtRef = useRef(0)
  const sequenceRef = useRef(0)
  const transcript = useTranscript({ socket, sessionId, speaker })
  const clearTranscriptError = transcript.clearError

  const setConnectionState = useCallback((state) => {
    setConnectionInfo((current) => (
      current.scope === sessionScope && current.state === state
        ? current
        : { scope: sessionScope, state }
    ))
  }, [sessionScope])

  const setPreviewError = useCallback((message) => {
    setPreviewErrorInfo((current) => (
      current.scope === sessionScope && current.message === message
        ? current
        : { scope: sessionScope, message }
    ))
  }, [sessionScope])

  useEffect(() => {
    const sessionKey = JSON.stringify([sessionId, speaker])
    sessionKeyRef.current = sessionKey
    profileRef.current = defaultProfile
    const ownedSocket = io(PREVIEW_SOCKET_URL, {
      transports: ['websocket'],
      query: { sessionId, speaker, prototypeMode: CPR_DEMO_MODE }
    })
    socketRef.current = ownedSocket
    socketStore.setSocket(ownedSocket)

    const handleConnect = () => {
      setConnectionState('connected')
      setPreviewError('')
      if (speaker === 'dispatcher') {
        ownedSocket.emit('language:profile', {
          sessionId,
          profile: profileRef.current
        }, (response) => {
          if (!response?.ok) {
            setPreviewError(response?.message || 'The language profile could not be applied.')
          }
        })
      }
    }
    const releaseCurrentRecording = () => {
      const recording = recordingRef.current
      if (!recording) return
      recordingRef.current = null
      setIsRecording(false)
      void releaseRecording(recording).catch((error) => {
        setPreviewError(error.message || 'The microphone audio context could not be released.')
      })
    }
    const handleDisconnect = () => {
      setConnectionState('disconnected')
      releaseCurrentRecording()
    }
    const handleStreamStop = ({ streamId }) => {
      if (streamId === recordingRef.current?.streamId) releaseCurrentRecording()
    }
    ownedSocket.on('audio:stopped', handleStreamStop)
    const handleConnectError = () => {
      setConnectionState('disconnected')
      setPreviewError('Cannot reach the local LiveAid preview server. Start it and reconnect.')
    }
    ownedSocket.on('connect', handleConnect)
    ownedSocket.on('disconnect', handleDisconnect)
    ownedSocket.on('connect_error', handleConnectError)

    return () => {
      ownedSocket.off('connect', handleConnect)
      ownedSocket.off('audio:stopped', handleStreamStop)
      ownedSocket.off('disconnect', handleDisconnect)
      ownedSocket.off('connect_error', handleConnectError)
      socketStore.setSocket(null)
      const recording = recordingRef.current
      if (recording) {
        recordingRef.current = null
        void releaseRecording(recording).catch((error) => {
          console.error('Preview microphone cleanup failed:', error)
        })
      }
      ownedSocket.disconnect()
      if (socketRef.current === ownedSocket) socketRef.current = null
      if (sessionKeyRef.current === sessionKey) sessionKeyRef.current = ''
    }
  }, [defaultProfile, sessionId, setConnectionState, setPreviewError, socketStore, speaker])

  useEffect(() => {
    if (!isRecording) return undefined
    const timer = setInterval(
      () => setDurationMs(Date.now() - startedAtRef.current),
      250
    )
    return () => clearInterval(timer)
  }, [isRecording])

  const applyProfile = useCallback((nextProfile) => {
    profileRef.current = nextProfile
    setProfileInfo({ sessionId, profile: nextProfile })
    const currentSocket = socketRef.current
    if (speaker === 'dispatcher' && currentSocket?.connected) {
      currentSocket.emit('language:profile', { sessionId, profile: nextProfile }, (response) => {
        if (!response?.ok) {
          setPreviewError(response?.message || 'The language profile could not be applied.')
        }
      })
    }
  }, [sessionId, setPreviewError, speaker])

  const startRecording = useCallback(async () => {
    const currentSocket = socketRef.current
    const attemptSessionKey = JSON.stringify([sessionId, speaker])
    if (!currentSocket?.connected) {
      setPreviewError('Connect to the local preview server before recording.')
      return
    }
    if (!navigator.mediaDevices?.getUserMedia || !window.AudioWorkletNode) {
      setPreviewError('This browser does not support microphone capture with AudioWorklet.')
      return
    }

    let stream
    let context
    let source
    let processor
    let mute
    let startRequested = false
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
        video: false
      })
      if (
        sessionKeyRef.current !== attemptSessionKey
        || currentSocket !== socketRef.current
        || !currentSocket.connected
      ) {
        throw new Error('The preview session changed while microphone access was pending.')
      }
      context = new AudioContext()
      await context.audioWorklet.addModule('/pcm-worklet.js')
      source = context.createMediaStreamSource(stream)
      processor = new AudioWorkletNode(context, 'pcm-resampler', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
        processorOptions: { targetRate: 16000, chunkSamples: 1600 }
      })
      mute = context.createGain()
      mute.gain.value = 0
      startRequested = true
      const { streamId } = await emitWithAcknowledgement(currentSocket, 'audio:start', { sessionId, speaker })
      if (!currentSocket.connected) {
        throw new Error('The preview connection closed while starting the microphone.')
      }

      sequenceRef.current = 0
      let resolveFlush
      processor.port.onmessage = ({ data }) => {
        if (data?.type === 'flushed') {
          resolveFlush?.()
          return
        }
        const audio = data?.audio
        if (
          data?.type !== 'chunk'
          || !currentSocket.connected
          || audio?.byteLength !== PCM_CHUNK_BYTES
        ) {
          setPreviewError('Audio transport stopped: the PCM chunk format was invalid.')
          return
        }
        currentSocket.emit('audio:chunk', {
          sessionId,
          speaker,
          sequence: sequenceRef.current++,
          audio
        })
      }
      source.connect(processor)
      processor.connect(mute)
      mute.connect(context.destination)
      recordingRef.current = {
        streamId,
        stream,
        context,
        source,
        processor,
        mute,
        requestFlush: () => new Promise((resolve, reject) => {
          const timeout = setTimeout(() => {
            resolveFlush = null
            reject(new Error('Audio flush timed out; the final audio fragment may be incomplete.'))
          }, 1500)
          resolveFlush = () => {
            clearTimeout(timeout)
            resolve()
          }
          processor.port.postMessage({ type: 'flush' })
        })
      }
      setIsRecording(true)
      setDurationMs(0)
      startedAtRef.current = Date.now()
      setPreviewError('')
    } catch (captureError) {
      if (startRequested && currentSocket.connected) {
        void emitWithAcknowledgement(currentSocket, 'audio:end', { sessionId, speaker })
          .catch((stopError) => {
            setPreviewError(stopError.message || 'The failed recording session could not be closed.')
          })
      }
      stream?.getTracks().forEach((track) => track.stop())
      if (source) source.disconnect()
      if (processor) processor.disconnect()
      if (mute) mute.disconnect()
      let cleanupMessage = ''
      if (context && context.state !== 'closed') {
        try {
          await context.close()
        } catch (closeError) {
          cleanupMessage = ` Audio cleanup also failed: ${closeError.message}`
        }
      }
      const captureMessage = captureError?.name?.includes('NotAllowed')
        || captureError?.name?.includes('NotFound')
        ? getFriendlyMicrophoneError(captureError)
        : captureError?.message || 'Could not start microphone transcription.'
      if (sessionKeyRef.current === attemptSessionKey) {
        setPreviewError(`${captureMessage}${cleanupMessage}`)
      }
    }
  }, [sessionId, setPreviewError, speaker])

  const stopRecording = useCallback(async () => {
    const recording = recordingRef.current
    if (!recording) return
    recordingRef.current = null
    setIsRecording(false)
    try {
      await recording.requestFlush()
    } catch (flushError) {
      setPreviewError(flushError.message || 'The final audio fragment could not be flushed.')
    }
    try {
      await releaseRecording(recording)
    } catch (closeError) {
      setPreviewError(closeError.message || 'The microphone audio context could not be released.')
    }
    try {
      await emitWithAcknowledgement(socketRef.current, 'audio:end', { sessionId, speaker })
    } catch (stopError) {
      setPreviewError(stopError.message || 'The transcription stream could not be stopped cleanly.')
    }
  }, [sessionId, setPreviewError, speaker])

  const clearError = useCallback(() => {
    setPreviewError('')
    clearTranscriptError()
  }, [clearTranscriptError, setPreviewError])

  return {
    ...transcript,
    socket,
    speaker,
    sessionId,
    connectionState,
    isRecording,
    durationMs,
    profile,
    error: previewError || transcript.error,
    clearError,
    applyProfile,
    startRecording,
    stopRecording,
    languageOptions: LANGUAGE_OPTIONS
  }
}
