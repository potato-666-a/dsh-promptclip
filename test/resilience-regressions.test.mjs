/**
 * Regressions for failure paths that escaped the host seams.
 *
 * The port and the driver promise outcomes, not rejections. Before these tests,
 * a throwing `sessions.scope`/`sessions.binding`, a rejected byte-store read, or
 * a custom prompt port that rejected could reject `send`, `sendItems` or the
 * scheduler's `fire`; the timer handle was already spent, so every remaining
 * scheduled entry silently lost its timer. These tests pin the repaired
 * behaviour: one bad entry fails on its own, later entries still run, and the
 * scheduler re-arms for whatever is still due.
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { createHostPromptPort } from '../src/client/host-queue.js'
import { createScheduler } from '../src/client/schedule.js'
import { createSendDriver } from '../src/client/send-driver.js'
import { createPromptClipStore } from '../src/client/store.js'

const SESSION = 's1'
/** 2026-12-14 10:00:00 local time. */
const BASE = new Date(2026, 11, 14, 10, 0, 0, 0).getTime()
const PICTURE = { mediaType: 'image/png', data: 'QUJD' }
const FILE = { id: 'f1', name: 'notes.txt', size: 4, mediaType: 'text/plain' }

/**
 * A store with deterministic ids and a frozen clock.
 * @returns {object} store.
 */
function makeStore() {
  let seed = 0
  return createPromptClipStore({
    newId: (prefix) => `${prefix}${++seed}`,
    now: () => BASE,
  })
}

test('a host prompt port resolves an outcome when resolving the session throws', async () => {
  const scopeThrows = createHostPromptPort({
    sessions: {
      scope: () => { throw new Error('scope exploded') },
    },
  })
  assert.deepEqual(await scopeThrows.send('s1', 'hello'), {
    ok: false,
    reason: 'sendFailed',
    detail: 'scope exploded',
  }, 'a throwing scope is a failed entry, not an unhandled rejection')

  const bindingThrows = createHostPromptPort({
    sessions: {
      scope: () => ({ conversation: { send: async () => ({ ok: true }) } }),
      binding: () => { throw new Error('binding exploded') },
    },
  })
  assert.deepEqual(await bindingThrows.send('s1', 'look', [PICTURE]), {
    ok: false,
    reason: 'sendFailed',
    detail: 'binding exploded',
  }, 'a throwing binding fails the attachment entry before any prompt is built')

  let prompted = 0
  const bytesThrow = createHostPromptPort({
    sessions: {
      binding: () => ({ session: { prompt: async () => { prompted += 1; return { ok: true } } } }),
    },
    fileUpload: { upload: async () => ({ ok: true, value: { receiptId: 'r1' } }) },
  }, {
    files: { get: async () => { throw new Error('disk exploded') } },
  })
  assert.deepEqual(await bytesThrow.send('s1', 'see', [], [FILE]), {
    ok: false,
    reason: 'sendFailed',
    detail: 'disk exploded',
  }, 'a rejected byte-store read is reported instead of rejecting send')
  assert.equal(prompted, 0, 'nothing was prompted without the file bytes')
})

test('a text-only send that resolves a failed RemoteResult is a refusal, not a success', async () => {
  const port = createHostPromptPort({
    sessions: {
      scope: () => ({
        conversation: {
          send: async () => ({ ok: false, error: { code: 'session/busy', message: 'busy' } }),
        },
      }),
    },
  })
  assert.deepEqual(await port.send('s1', 'hello'), {
    ok: false,
    reason: 'refused',
    detail: 'session/busy: busy',
  })

  const plain = createHostPromptPort({
    sessions: { scope: () => ({ conversation: { send: async () => undefined } }) },
  })
  assert.deepEqual(await plain.send('s1', 'hello'), { ok: true }, 'a void send still counts as delivered')
})

test('a rejecting host prompt fails only its entry and the scheduler re-arms the rest', async () => {
  const store = makeStore()
  const a = store.addItem('reject', SESSION)
  const b = store.addItem('ok', SESSION)
  const c = store.addItem('later', SESSION)
  store.scheduleItem(a, BASE + 1000)
  store.scheduleItem(b, BASE + 1000)
  store.scheduleItem(c, BASE + 5000)

  const clock = { now: BASE }
  const timers = []
  const calls = []
  const fired = []
  let handle = 0
  const scheduler = createScheduler({
    store,
    driver: { sendItems: async () => ({ sent: [], failed: [], skipped: [] }) },
    hostPrompt: {
      canAddress: () => true,
      available: () => true,
      send: async (sessionId, text) => {
        calls.push({ sessionId, text })
        if (text === 'reject') throw new Error('transport exploded')
        return { ok: true }
      },
    },
    now: () => clock.now,
    setTimer: (fn, delay) => {
      handle += 1
      timers.push({ id: handle, fn, at: clock.now + delay })
      return handle
    },
    clearTimer: (id) => {
      const index = timers.findIndex((timer) => timer.id === id)
      if (index >= 0) timers.splice(index, 1)
    },
    onFire: (event) => fired.push(event),
  })
  const settle = async () => {
    for (let step = 0; step < 3; step += 1) await new Promise((resolve) => setImmediate(resolve))
  }
  const runNext = async () => {
    const next = timers.splice(0, 1)[0]
    assert.notEqual(next, undefined, 'a timer should be armed')
    clock.now = next.at
    next.fn()
    await settle()
  }

  scheduler.setLiveSession(SESSION)
  assert.equal(timers.length, 1)
  assert.equal(timers[0].at, BASE + 1000, 'the scheduler arms for the earliest due entry')

  await runNext()
  assert.deepEqual(calls.map((call) => call.text), ['reject', 'ok'], 'the first rejection does not stop the second due entry')
  assert.equal(store.getSnapshot().items.find((item) => item.id === a).status, 'failed')
  assert.equal(store.getSnapshot().items.find((item) => item.id === a).error, 'sendFailed', 'the rejected entry is reported, not left armed')
  assert.equal(store.getSnapshot().items.find((item) => item.id === b).status, 'sent')
  assert.equal(store.getSnapshot().items.find((item) => item.id === c).status, 'pending')
  assert.equal(fired.length, 1, 'the fire callback still runs for a batch with a rejection')
  assert.deepEqual(fired[0].result, { sent: [b], failed: [a], skipped: [] })
  assert.equal(timers.length, 1, 'the later schedule still gets a timer after the rejection')
  assert.equal(timers[0].at, BASE + 6000, 'the retry backoff is measured from the failed attempt and still honours the later schedule')

  await runNext()
  assert.deepEqual(calls.map((call) => call.text), ['reject', 'ok', 'later'])
  assert.equal(store.getSnapshot().items.find((item) => item.id === c).status, 'sent')
  assert.equal(timers.length, 0, 'nothing remains to arm')
  assert.equal(fired.length, 2)
  assert.deepEqual(fired[1].result, { sent: [c], failed: [], skipped: [] })
  scheduler.dispose()
})

test('a rejecting host prompt fails one attachment entry without aborting the batch', async () => {
  const store = makeStore()
  const first = store.addItem('one', SESSION, [PICTURE])
  const second = store.addItem('two', SESSION, [PICTURE])
  const calls = []
  const notices = []
  const driver = createSendDriver({
    store,
    hostPrompt: {
      send: async (sessionId, text) => {
        calls.push({ sessionId, text })
        if (text === 'one') throw new Error('host port rejected')
        return { ok: true }
      },
    },
    onNotice: (reason) => notices.push(reason),
  })

  const result = await driver.sendItems([first, second])
  assert.deepEqual(result, { sent: [second], failed: [first], skipped: [] })
  assert.deepEqual(calls.map((call) => call.text), ['one', 'two'], 'the batch continues after a rejected port call')
  assert.equal(store.getSnapshot().items.find((item) => item.id === first).status, 'failed')
  assert.equal(store.getSnapshot().items.find((item) => item.id === first).error, 'sendFailed')
  assert.equal(store.getSnapshot().items.find((item) => item.id === second).status, 'sent')
  assert.deepEqual(notices, ['sendFailed'])
  assert.equal(driver.getSnapshot().active, false, 'the driver releases its active state')
  assert.equal(driver.getSnapshot().currentId, null)
})
