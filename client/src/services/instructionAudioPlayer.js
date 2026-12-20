function instructionKey(sessionId, instructionId) {
  return JSON.stringify([sessionId, instructionId])
}

function isAudioData(audio) {
  return audio instanceof ArrayBuffer || ArrayBuffer.isView(audio)
}

function rememberInstruction(collection, sessionId, instructionId) {
  const instructionIds = collection.get(sessionId) || new Set()
  instructionIds.delete(instructionId)
  instructionIds.add(instructionId)
  while (instructionIds.size > 200) {
    instructionIds.delete(instructionIds.values().next().value)
  }
  collection.set(sessionId, instructionIds)
  return instructionIds
}

export function createInstructionAudioPlayer(options = {}) {
  const AudioConstructor = options.Audio || globalThis.Audio
  const urlApi = options.urlApi || globalThis.URL
  const onError = options.onError || (() => {})
  const queue = []
  const cancelledBySession = new Map()
  const seenBySession = new Map()
  let active = null

  function getInstructionSet(collection, sessionId, create = false) {
    let instructionIds = collection.get(sessionId)
    if (!instructionIds && create) {
      instructionIds = new Set()
      collection.set(sessionId, instructionIds)
    }
    return instructionIds
  }

  function stopActive() {
    if (!active) return
    const current = active
    active = null
    current.player.onended = null
    current.player.onerror = null
    current.player.pause()
    current.player.currentTime = 0
    urlApi.revokeObjectURL(current.url)
  }

  function finishActive(expectedKey) {
    if (!active || active.key !== expectedKey) return
    const current = active
    active = null
    current.player.onended = null
    current.player.onerror = null
    urlApi.revokeObjectURL(current.url)
    playNext()
  }

  function playNext() {
    if (active) return
    while (queue.length > 0) {
      const instruction = queue.shift()
      const { sessionId, instructionId } = instruction
      const key = instructionKey(sessionId, instructionId)
      const cancelled = getInstructionSet(cancelledBySession, sessionId);
      if (cancelled?.has(instructionId)) continue
      if (!isAudioData(instruction.audio)) {
        onError(new Error("Instructional audio payload must be binary data."), instruction)
        continue
      }

      let url
      let player
      try {
        url = urlApi.createObjectURL(new Blob(
          [instruction.audio],
          { type: instruction.contentType || "audio/mpeg" }
        ))
        player = new AudioConstructor(url)
        active = { key, sessionId, instructionId, url, player }
        player.onended = () => finishActive(key)
        player.onerror = () => {
          onError(new Error("Instructional audio playback failed."), instruction)
          finishActive(key)
        }
        Promise.resolve(player.play()).catch((error) => {
          if (!active || active.key !== key) return
          onError(error, instruction)
          finishActive(key)
        })
        return
      } catch (error) {
        if (active && active.key === key) {
          active = null
          if (player) {
            player.onended = null
            player.onerror = null
            player.pause()
          }
        }
        if (url) urlApi.revokeObjectURL(url)
        onError(error, instruction)
      }
    }
  }

  function enqueue(instruction) {
    if (
      !instruction
      || typeof instruction.sessionId !== "string"
      || typeof instruction.instructionId !== "string"
      || !isAudioData(instruction.audio)
    ) {
      return false
    }
    const seen = getInstructionSet(seenBySession, instruction.sessionId, true)
    const cancelled = getInstructionSet(cancelledBySession, instruction.sessionId)
    if (seen.has(instruction.instructionId) || cancelled?.has(instruction.instructionId)) {
      return false
    }
    rememberInstruction(seenBySession, instruction.sessionId, instruction.instructionId)
    queue.push(instruction)
    playNext()
    return true
  }

  function cancel({ sessionId, instructionId }) {
    if (
      typeof sessionId !== "string"
      || typeof instructionId !== "string"
      || sessionId.trim() === ""
      || instructionId.trim() === ""
    ) {
      return false
    }
    const cancelled = getInstructionSet(cancelledBySession, sessionId, true)
    const alreadyCancelled = cancelled.has(instructionId)
    rememberInstruction(cancelledBySession, sessionId, instructionId)
    const queuedBefore = queue.length
    for (let index = queue.length - 1; index >= 0; index -= 1) {
      const queued = queue[index]
      if (queued.sessionId === sessionId && queued.instructionId === instructionId) {
        queue.splice(index, 1)
      }
    }
    if (
      active
      && active.sessionId === sessionId
      && active.instructionId === instructionId
    ) {
      stopActive()
      playNext()
    }
    return !alreadyCancelled || queue.length !== queuedBefore
  }

  function cleanupSession(sessionId) {
    for (let index = queue.length - 1; index >= 0; index -= 1) {
      if (queue[index].sessionId === sessionId) {
        queue.splice(index, 1)
      }
    }
    if (active && active.sessionId === sessionId) {
      stopActive()
      playNext()
    }
    cancelledBySession.delete(sessionId)
    seenBySession.delete(sessionId)
  }

  function cleanup() {
    queue.length = 0
    stopActive()
    cancelledBySession.clear()
    seenBySession.clear()
  }

  function getState() {
    return {
      activeInstructionId: active?.instructionId || null,
      queuedInstructionIds: queue.map((item) => item.instructionId)
    }
  }

  return { enqueue, cancel, cleanupSession, cleanup, getState }
}
