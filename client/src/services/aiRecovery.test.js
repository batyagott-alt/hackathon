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
