import { recoverAudioBuffer } from './transcriptState.js'
import assert from 'node:assert/strict'
import test from 'node:test'
import { applyAiRecovery } from './transcriptState.js'

test('only matching dispatcher recovery clears AI error and preserves other errors', () => {
  const event = { sessionId: 'a', code: 'AI_UNAVAILABLE', errorId: 'new' }
  const state = { aiError: event, error: 'Translation failed' }
  for (const change of [{ sessionId: 'b' }, { code: 'OTHER' }, { errorId: 'old' }, { errorId: null }]) {
    assert.equal(applyAiRecovery(state, { ...event, ...change }, 'a', 'dispatcher'), state)
  }
  assert.equal(applyAiRecovery(state, event, 'a', 'citizen'), state)
  const next = applyAiRecovery(state, event, 'a', 'dispatcher')
  assert.deepEqual(next, { aiError: null, error: state.error })
  assert.equal(applyAiRecovery(next, event, 'a', 'dispatcher'), next)
})

test('incomplete recovery preserves independent translation and provider errors', () => {
  const event = { sessionId: 'a', code: 'INSTRUCTION_ANALYSIS_INCOMPLETE' }
  const state = { analysisWarning: 'Please repeat', error: 'Translation failed', aiError: { errorId: 'new' } }
  assert.equal(applyAiRecovery(state, event, 'b', 'dispatcher'), state)
  assert.deepEqual(applyAiRecovery(state, event, 'a', 'dispatcher'), { ...state, analysisWarning: '' })
})

test('audio warning clears only on live text from a replacement stream of the affected speaker', () => {
  const warning = { sessionId: 's', speaker: 'dispatcher', streamId: 'old' }
  const live = { ...warning, streamId: 'new', text: 'hello' }
  for (const patch of [{ speaker: 'citizen' }, { sessionId: 'other' }, { streamId: 'old' }, { text: '' }]) {
    assert.equal(recoverAudioBuffer(warning, { ...live, ...patch }), warning)
  }
  assert.equal(recoverAudioBuffer(warning, live), null)
})
