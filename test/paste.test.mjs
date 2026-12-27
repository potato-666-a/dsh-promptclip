import assert from 'node:assert/strict'
import test from 'node:test'

import {
  PASTE_JUST_PASTE, PASTE_LONG_CHARS, PASTE_LONG_LINES, isLongPaste, longPastePlan, resolveLongPaste,
} from '../src/client/paste.js'
import { createPromptClipStore } from '../src/client/store.js'

/** Session used by the fixtures. */
const SESSION = 'session-a'

/**
 * A store with predictable ids, plus a driver double that records what it sent.
 * @returns {{store: object, sent: string[][]}} the harness.
 */
function makeHarness() {
  let counter = 0
  const store = createPromptClipStore({ newId: (prefix) => `${prefix}${++counter}` })
  const sent = []
  const driver = { sendItems: async (ids) => { sent.push([...ids]); return { sent: [...ids], failed: [], skipped: [] } } }
  return { store, sent, driver }
}

test('a paste is long when it is big or tall, and nothing else is', () => {
  assert.equal(isLongPaste('x'.repeat(PASTE_LONG_CHARS - 1)), false)
  assert.equal(isLongPaste('x'.repeat(PASTE_LONG_CHARS)), true)
  assert.equal(isLongPaste(Array.from({ length: PASTE_LONG_LINES - 1 }, () => 'a').join('\n')), false)
  assert.equal(isLongPaste(Array.from({ length: PASTE_LONG_LINES }, () => 'a').join('\n')), true)
  assert.equal(isLongPaste(''), false)
  assert.equal(isLongPaste(undefined), false, 'a missing clipboard text is not a long paste')
})

test('the only stored long-paste preferences are "ask" and "stash"', () => {
  assert.equal(longPastePlan('ask'), 'ask')
  assert.equal(longPastePlan('clip'), 'stash')
  assert.equal(longPastePlan('send'), 'ask', 'a stored "send" asks again instead of sending on its own')
  assert.equal(longPastePlan(undefined), 'ask')
})

test('answering "send it now" sends once and remembers nothing', async () => {
  // The reported bug: a long paste went straight out because `send` had been
  // remembered. Even with the box ticked, this answer must not become a setting.
  const h = makeHarness()
  const outcome = resolveLongPaste('send', {
    text: 'a log pasted into the composer',
    remember: true,
    store: h.store,
    driver: h.driver,
    sessionId: SESSION,
  })
  assert.equal(outcome, 'send')
  assert.equal(h.sent.length, 1, 'it is delivered')
  assert.equal(h.store.getSnapshot().items.length, 1)
  assert.equal(JSON.parse(h.store.toJSON()).paste.mode, 'ask', 'and the preference is untouched')
})

test('answering "stash it" remembers that choice only when asked to', () => {
  const h = makeHarness()
  resolveLongPaste('clip', { text: 'keep me', remember: false, store: h.store, driver: h.driver, sessionId: SESSION })
  assert.equal(JSON.parse(h.store.toJSON()).paste.mode, 'ask')
  assert.equal(h.store.getSnapshot().items.length, 1)
  assert.equal(h.sent.length, 0, 'stashing sends nothing')

  resolveLongPaste('clip', { text: 'keep me too', remember: true, store: h.store, driver: h.driver, sessionId: SESSION })
  assert.equal(JSON.parse(h.store.toJSON()).paste.mode, 'clip', 'the remembered choice is the safe one')
  assert.equal(h.sent.length, 0)
})

test('"just paste it" puts the text back in the composer and sends nothing', () => {
  const h = makeHarness()
  let inserted = ''
  const outcome = resolveLongPaste(PASTE_JUST_PASTE, {
    text: 'ordinary paste',
    remember: true,
    store: h.store,
    driver: h.driver,
    sessionId: SESSION,
    insert: () => { inserted = 'ordinary paste' },
  })
  assert.equal(outcome, 'paste')
  assert.equal(inserted, 'ordinary paste')
  assert.equal(h.store.getSnapshot().items.length, 0, 'closing the question must not stash or send')
  assert.equal(h.sent.length, 0)
  assert.equal(JSON.parse(h.store.toJSON()).paste.mode, 'ask', 'and it remembers nothing either')
})
