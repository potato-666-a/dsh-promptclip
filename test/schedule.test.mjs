import assert from 'node:assert/strict'
import test from 'node:test'

import {
  MAX_HOST_ATTEMPTS, MAX_TIMER_MS, SCHEDULE_CATCHUP_MS, SCHEDULE_RETRY_MS, classify, createScheduler,
  formatClock, msUntil, parseClock, timerDelay,
} from '../src/client/schedule.js'
import { createPromptClipStore } from '../src/client/store.js'
import { historyOutcome } from '../src/client/model.js'

const SESSION = 's1'
/** 2026-12-14 10:00:00 local time. */
const BASE = new Date(2026, 11, 14, 10, 0, 0, 0).getTime()

/**
 * A driver that records what it was asked to send and answers as told.
 *
 * Like the real one, a settled call writes the outcome back into the store: that
 * is what clears an entry's schedule, and the scheduler's contract depends on it.
 * @param {object} store - store the outcomes land in.
 * @param {object} [behaviour] - knobs.
 * @returns {object} driver double.
 */
function fakeDriver(store, behaviour = {}) {
  const calls = []
  return {
    calls,
    sendItems: async (ids) => {
      calls.push(ids)
      if (behaviour.busy === true) return { sent: [], failed: [], skipped: ids }
      if (behaviour.fail === true) {
        for (const id of ids) store.setItemStatus(id, 'failed', 'sendFailed')
        return { sent: [], failed: ids, skipped: [] }
      }
      for (const id of ids) store.setItemStatus(id, 'sent')
      return { sent: ids, failed: [], skipped: [] }
    },
  }
}

/**
 * A host prompt double: admits a prompt by Session id, as `ISession.prompt` does.
 * @param {object} [behaviour] - knobs: `unavailable`, `refused`, `scripts` (per-call outcomes).
 * @returns {object} port double.
 */
function fakeHostPrompt(behaviour = {}) {
  const calls = []
  const scripts = Array.isArray(behaviour.scripts) ? [...behaviour.scripts] : []
  return {
    calls,
    canAddress: () => behaviour.canAddress !== false,
    available: () => true,
    send: async (sessionId, text, images, files) => {
      const call = { sessionId, text }
      if (Array.isArray(images) && images.length > 0) call.images = images
      if (Array.isArray(files) && files.length > 0) call.files = files
      calls.push(call)
      const scripted = scripts.shift()
      if (scripted !== undefined) return scripted
      if (behaviour.unavailable === true) return { ok: false, reason: 'unavailable' }
      if (behaviour.refused === true) return { ok: false, reason: 'refused', detail: 'refused' }
      return { ok: true }
    },
  }
}

/**
 * A store whose clock and ids are predictable.
 * @returns {object} store.
 */
function makeStore() {
  let seed = 0
  return createPromptClipStore({
    newId: (prefix) => `${prefix}${++seed}`,
    now: () => BASE,
  })
}

/**
 * A scheduler on a virtual clock with a manual timer queue.
 * @param {object} options - wiring.
 * @returns {object} harness.
 */
function harness(options = {}) {
  const store = options.store ?? makeStore()
  const driver = options.driver ?? fakeDriver(store)
  const clock = { now: options.start ?? BASE }
  const timers = []
  const fired = []
  let handle = 0
  const scheduler = createScheduler({
    store,
    driver,
    hostPrompt: options.hostPrompt,
    now: () => clock.now,
    setTimer: (fn, delay) => {
      handle += 1
      timers.push({ id: handle, fn, delay, at: clock.now + delay })
      return handle
    },
    clearTimer: (id) => {
      const index = timers.findIndex((timer) => timer.id === id)
      if (index >= 0) timers.splice(index, 1)
    },
    onFire: (event) => fired.push(event),
  })
  /**
   * Advance the clock, running every timer whose moment arrives on the way, and
   * let the async driver settle.
   * @param {number} ms - virtual milliseconds.
   * @returns {Promise<void>} completion.
   */
  const advance = async (ms) => {
    const target = clock.now + ms
    for (;;) {
      timers.sort((left, right) => left.at - right.at)
      const next = timers[0]
      if (next === undefined || next.at > target) break
      clock.now = next.at
      timers.shift()
      next.fn()
      // Let the async delivery settle: a macrotask hop drains every promise
      // chain the driver and the scheduler built, so assertions see the end state.
      await new Promise((resolve) => { setImmediate(resolve) })
    }
    clock.now = target
  }
  return { store, driver, scheduler, clock, timers, fired, advance }
}

/**
 * Add one entry to the store and schedule it.
 * @param {object} store - prompt clipboard store.
 * @param {string} text - entry text.
 * @param {number} at - schedule instant.
 * @returns {string} entry id.
 */
function schedule(store, text, at) {
  const id = store.addItem(text, SESSION)
  assert.equal(store.scheduleItem(id, at), true)
  return id
}

test('a clock value names the next time the clock reads that way', () => {
  assert.equal(parseClock('10:30', BASE), new Date(2026, 11, 14, 10, 30).getTime())
  assert.equal(parseClock('09:00', BASE), new Date(2026, 11, 15, 9, 0).getTime(), 'a past time means tomorrow')
  assert.equal(parseClock('10:00', BASE), new Date(2026, 11, 15, 10, 0).getTime(), 'now itself means tomorrow')
  assert.equal(parseClock('17:05', BASE), new Date(2026, 11, 14, 17, 5).getTime())
  assert.equal(parseClock('7:05', BASE), new Date(2026, 11, 15, 7, 5).getTime(), 'a past time means tomorrow')
  assert.equal(parseClock('23:59:30', BASE), new Date(2026, 11, 14, 23, 59, 30).getTime())
  for (const bad of ['', '24:00', '10:60', '10', 'ten:30', '10:30:60', null, undefined, 42]) {
    assert.equal(parseClock(bad, BASE), null, `should refuse ${String(bad)}`)
  }
})

test('times format back to the picker value', () => {
  assert.equal(formatClock(new Date(2026, 11, 14, 9, 5).getTime()), '09:05')
  assert.equal(formatClock(new Date(2026, 11, 14, 23, 59).getTime()), '23:59')
  assert.equal(formatClock(undefined), '')
})

test('delays and verdicts come from the clock, with a catch-up window', () => {
  assert.equal(msUntil(BASE + 5000, BASE), 5000)
  assert.equal(timerDelay(BASE + 1500, BASE), 1500)
  assert.equal(timerDelay(BASE - 9000, BASE), 0, 'a past instant has no negative delay')
  assert.equal(timerDelay(Number.POSITIVE_INFINITY, BASE), MAX_TIMER_MS)
  assert.equal(classify(BASE + 1, BASE), 'wait')
  assert.equal(classify(BASE, BASE), 'due')
  assert.equal(classify(BASE - SCHEDULE_CATCHUP_MS, BASE), 'due')
  assert.equal(classify(BASE - SCHEDULE_CATCHUP_MS - 1, BASE), 'missed')
  // The window has to outlast a throttled renderer: a hidden window ticks its
  // timers at most once a minute, which the old one-minute window could not
  // survive — that alone made a healthy schedule read as expired.
  assert.ok(SCHEDULE_CATCHUP_MS > 60000, 'the catch-up window outlasts a hidden-window tick')
})

test('the scheduled entry is handed to the driver at its time, not before', async () => {
  const h = harness()
  h.scheduler.setLiveSession(SESSION)
  const id = schedule(h.store, 'at ten past', BASE + 600000)

  assert.equal(h.timers.length, 1, 'one timer for the whole Session')
  assert.equal(h.timers[0].delay, 600000)
  await h.advance(599000)
  assert.deepEqual(h.driver.calls, [], 'nothing happens early')
  await h.advance(2000)

  assert.deepEqual(h.driver.calls, [[id]])
  assert.equal(h.fired.length, 1)
  assert.deepEqual(h.fired[0].ids, [id])
  assert.equal(h.fired[0].at, BASE + 600000)
  const delivered = h.store.getSnapshot().items[0]
  assert.equal(delivered.status, 'sent')
  assert.equal(delivered.sendAt, null, 'a delivered entry keeps no timer')
  h.scheduler.dispose()
})

test('the earliest schedule wins and the timer moves when the document changes', async () => {
  const h = harness()
  h.scheduler.setLiveSession(SESSION)
  const later = schedule(h.store, 'later', BASE + 900000)
  assert.equal(h.timers.length, 1)
  assert.equal(h.timers[0].delay, 900000)

  const sooner = schedule(h.store, 'sooner', BASE + 60000)
  assert.equal(h.timers.length, 1, 'still one timer')
  assert.equal(h.timers[0].delay, 60000)

  await h.advance(61000)
  assert.deepEqual(h.driver.calls, [[sooner]])
  assert.equal(h.timers.length, 1)
  assert.equal(h.timers[0].at, BASE + 900000, 'the old timer was replaced, not duplicated')

  await h.advance(900000)
  assert.deepEqual(h.driver.calls, [[sooner], [later]])
  h.scheduler.dispose()
})

test('clearing or deleting a schedule leaves no timer behind', async () => {
  const h = harness()
  h.scheduler.setLiveSession(SESSION)
  const id = schedule(h.store, 'cancel me', BASE + 60000)
  assert.equal(h.timers.length, 1)

  assert.equal(h.store.scheduleItem(id, null), true)
  assert.equal(h.timers.length, 0, 'clearing the time disarms the timer')

  const doomed = schedule(h.store, 'delete me', BASE + 60000)
  assert.equal(h.timers.length, 1)
  h.store.deleteItem(doomed)
  assert.equal(h.timers.length, 0)
  await h.advance(120000)
  assert.deepEqual(h.driver.calls, [])
  h.scheduler.dispose()
})

test('a schedule in a Session that is not on screen never fires', async () => {
  const h = harness()
  h.scheduler.setLiveSession('other-session')
  schedule(h.store, 'not now', BASE + 1000)
  assert.equal(h.timers.length, 0, 'no timer for a Session that is not mounted')

  h.scheduler.setLiveSession(SESSION)
  assert.equal(h.timers.length, 1)
  await h.advance(2000)
  assert.equal(h.driver.calls.length, 1)

  h.scheduler.setLiveSession(null)
  assert.equal(h.timers.length, 0, 'leaving the Session disarms everything')
  h.scheduler.dispose()
})

test('a schedule that expired while the page was away is reported, not fired', async () => {
  const h = harness({ start: BASE + 3600000 })
  h.scheduler.setLiveSession(SESSION)
  const id = schedule(h.store, 'stale', BASE)

  const item = h.store.getSnapshot().items.find((row) => row.id === id)
  assert.equal(item.status, 'failed')
  assert.equal(item.error, 'scheduleMissed')
  assert.equal(item.sendAt, null)
  assert.equal(h.timers.length, 0)
  await h.advance(60000)
  assert.deepEqual(h.driver.calls, [])
  h.scheduler.dispose()
})

test('a schedule that is a little late still fires on arrival', async () => {
  const h = harness({ start: BASE + 30000 })
  h.scheduler.setLiveSession(SESSION)
  const id = schedule(h.store, 'just late', BASE)
  assert.equal(h.timers.length, 1)
  assert.equal(h.timers[0].delay, 0)
  await h.advance(10)
  assert.deepEqual(h.driver.calls, [[id]])
  h.scheduler.dispose()
})

test('a busy composer defers the send instead of spinning or dropping it', async () => {
  const store = makeStore()
  const driver = fakeDriver(store, { busy: true })
  const h = harness({ store, driver })
  h.scheduler.setLiveSession(SESSION)
  const id = schedule(store, 'wait for the batch', BASE + 1000)

  await h.advance(1100)
  assert.deepEqual(h.driver.calls, [[id]], 'it tried once')
  assert.equal(h.store.getSnapshot().items[0].status, 'pending', 'the entry is untouched')
  assert.equal(h.timers.length, 1, 'and it will try again')
  assert.equal(h.timers[0].delay, SCHEDULE_RETRY_MS)

  driver.sendItems = async (ids) => { driver.calls.push(ids); return { sent: ids, failed: [], skipped: [] } }
  await h.advance(SCHEDULE_RETRY_MS + 10)
  assert.equal(driver.calls.length, 2)
  h.scheduler.dispose()
})

test('a failed delivery does not leave a schedule behind', async () => {
  const store = makeStore()
  const h = harness({ store, driver: fakeDriver(store, { fail: true }) })
  h.scheduler.setLiveSession(SESSION)
  const id = schedule(store, 'will fail', BASE + 1000)
  await h.advance(1100)
  const item = store.getSnapshot().items.find((row) => row.id === id)
  assert.equal(item.status, 'failed')
  assert.equal(item.sendAt, null, 'a second attempt would repeat a failure the user already sees')
  assert.equal(h.timers.length, 0)
  h.scheduler.dispose()
})

test('a brand-new session, whose id is still empty, still fires', async () => {
  const h = harness()
  h.scheduler.setLiveSession('')
  const id = h.store.addItem('in a fresh session', '')
  h.store.scheduleItem(id, BASE + 1000)
  assert.equal(h.timers.length, 1, 'an empty session key is a session, not "no session"')
  await h.advance(1100)
  assert.deepEqual(h.driver.calls, [[id]])
  h.scheduler.dispose()
})

test('disposing stops the clock for good', async () => {
  const h = harness()
  h.scheduler.setLiveSession(SESSION)
  schedule(h.store, 'never', BASE + 1000)
  h.scheduler.dispose()
  assert.equal(h.timers.length, 0)
  await h.advance(60000)
  assert.deepEqual(h.driver.calls, [])
})

test('flushDue delivers without waiting for the timer', async () => {
  const h = harness()
  h.scheduler.setLiveSession(SESSION)
  const id = schedule(h.store, 'now please', BASE + 1000)
  h.clock.now = BASE + 2000
  await h.scheduler.flushDue()
  assert.deepEqual(h.driver.calls, [[id]])
  h.scheduler.dispose()
})

test('a timer that never ran is caught up when the window is looked at again', async () => {
  // The reported bug: a schedule set while the window is in the background did
  // not go out until the clipboard panel was opened. The timer lives in the
  // renderer, and a hidden renderer does not run it on time — so what matters is
  // not the timer but that coming back delivers what came due meanwhile.
  const hostPrompt = fakeHostPrompt()
  const h = harness({ hostPrompt })
  h.scheduler.setLiveSession('some-other-session')
  const id = schedule(h.store, 'send me while I am elsewhere', BASE + 60000)
  assert.equal(h.timers.length, 1)

  // The window got hidden: the armed timer never ran (Chromium froze it).
  h.timers.length = 0
  h.clock.now = BASE + 300000
  assert.deepEqual(hostPrompt.calls, [], 'nothing was delivered while it was frozen')

  await h.scheduler.wake()

  assert.deepEqual(hostPrompt.calls, [{ sessionId: SESSION, text: 'send me while I am elsewhere' }])
  assert.equal(h.store.getSnapshot().items.find((item) => item.id === id).status, 'sent')
  assert.equal(h.timers.length, 0, 'and nothing is left armed')
  h.scheduler.dispose()
})

test('coming back never sends an instruction hours after its time', async () => {
  // The other half of the same contract: a page that was gone overnight must not
  // dump yesterday's schedule into the session. Note there is no document change
  // between arming and waking, so this is the delivery path itself that decides.
  const hostPrompt = fakeHostPrompt()
  const h = harness({ hostPrompt })
  h.scheduler.setLiveSession('some-other-session')
  const id = schedule(h.store, 'stale', BASE + 60000)
  h.timers.length = 0
  h.clock.now = BASE + 86400000

  await h.scheduler.wake()

  const item = h.store.getSnapshot().items.find((row) => row.id === id)
  assert.equal(item.status, 'failed')
  assert.equal(item.error, 'scheduleMissed')
  assert.deepEqual(hostPrompt.calls, [])
  h.scheduler.dispose()
})

test('a wake-up with nothing due changes nothing at all', async () => {
  const hostPrompt = fakeHostPrompt()
  const h = harness({ hostPrompt })
  h.scheduler.setLiveSession(SESSION)
  const id = schedule(h.store, 'later today', BASE + 600000)

  // A focus event ten seconds before the time must not pull it forward, and must
  // not leave the retry backoff applied to it either.
  h.clock.now = BASE + 590000
  await h.scheduler.wake()
  assert.deepEqual(hostPrompt.calls, [])
  assert.equal(h.timers.length, 1, 'still exactly one timer')
  assert.equal(h.timers[0].at, BASE + 600000, 'still the time it was set for')

  await h.advance(11000)
  assert.deepEqual(hostPrompt.calls.map((call) => call.text), ['later today'])
  h.scheduler.dispose()
})

test('a host prompt port removes the "that session must be open" limit', async () => {
  const hostPrompt = fakeHostPrompt()
  const h = harness({ hostPrompt })
  // Another Session is on screen — or none at all: it must not matter any more.
  h.scheduler.setLiveSession('some-other-session')
  const id = schedule(h.store, 'send me from the background', BASE + 1000)

  assert.equal(h.scheduler.usesHost(), true)
  assert.equal(h.timers.length, 1, 'it arms even though the owning session is not live')
  await h.advance(1200)

  assert.deepEqual(hostPrompt.calls, [{ sessionId: SESSION, text: 'send me from the background' }])
  assert.deepEqual(h.driver.calls, [], 'the composer path is not used at all')
  assert.equal(h.store.getSnapshot().items[0].status, 'sent')
  assert.equal(h.fired[0].transport, 'host')
  h.scheduler.dispose()
})

test('a whole batch can be armed for one time and goes out in order', async () => {
  const hostPrompt = fakeHostPrompt()
  const h = harness({ hostPrompt })
  h.scheduler.setLiveSession('elsewhere')
  const first = h.store.addItem('一', SESSION)
  const second = h.store.addItem('二', SESSION)
  const third = h.store.addItem('三', SESSION)
  const batchId = h.store.activeBatch(SESSION).id

  const armed = h.store.scheduleBatch(batchId, BASE + 600000)
  assert.deepEqual(armed, [first, second, third], 'every pending entry of the batch is armed')
  assert.equal(h.store.batchSchedule(batchId), BASE + 600000, 'the batch reads back as armed as a whole')
  assert.equal(h.timers.length, 1, 'still one timer, not one per entry')

  await h.advance(601000)
  assert.deepEqual(hostPrompt.calls.map((call) => call.text), ['一', '二', '三'])
  assert.deepEqual(h.store.getSnapshot().items.map((item) => item.status), ['sent', 'sent', 'sent'])
  assert.equal(h.store.batchSchedule(batchId), null, 'a delivered batch keeps no schedule')
  h.scheduler.dispose()
})

test('clearing a batch schedule disarms the timer', async () => {
  const h = harness({ hostPrompt: fakeHostPrompt() })
  h.scheduler.setLiveSession(SESSION)
  h.store.addItem('一', SESSION)
  const batchId = h.store.activeBatch(SESSION).id
  h.store.scheduleBatch(batchId, BASE + 60000)
  assert.equal(h.timers.length, 1)
  h.store.scheduleBatch(batchId, null)
  assert.equal(h.store.batchSchedule(batchId), null)
  assert.equal(h.timers.length, 0)
  h.scheduler.dispose()
})

test('arming an empty batch is a no-op, not a timer for nothing', async () => {
  const h = harness({ hostPrompt: fakeHostPrompt() })
  h.scheduler.setLiveSession(SESSION)
  const id = h.store.addItem('already gone', SESSION)
  h.store.setItemStatus(id, 'sent')
  const batchId = h.store.activeBatch(SESSION).id
  assert.deepEqual(h.store.scheduleBatch(batchId, BASE + 60000), [])
  assert.equal(h.timers.length, 0)
  h.scheduler.dispose()
})

test('a host refusal fails that entry and drops its schedule', async () => {
  const h = harness({ hostPrompt: fakeHostPrompt({ refused: true }) })
  h.scheduler.setLiveSession(SESSION)
  const id = schedule(h.store, 'rejected', BASE + 1000)
  await h.advance(1200)
  const item = h.store.getSnapshot().items[0]
  assert.equal(item.id, id)
  assert.equal(item.status, 'failed')
  assert.equal(item.error, 'sendFailed')
  assert.equal(item.sendAt, null)
  assert.equal(h.timers.length, 0, 'nothing is left armed to retry a refusal')
  h.scheduler.dispose()
})

test('an unaddressable session is retried, then reported as missed', async () => {
  const h = harness({ hostPrompt: fakeHostPrompt({ unavailable: true }) })
  h.scheduler.setLiveSession(SESSION)
  schedule(h.store, 'nobody home', BASE + 1000)
  await h.advance(1200)
  assert.equal(h.store.getSnapshot().items[0].status, 'pending', 'the first attempt only postpones')
  assert.equal(h.timers.length, 1, 'and it comes back')

  // Each further attempt is one SCHEDULE_RETRY_MS apart, up to MAX_HOST_ATTEMPTS.
  await h.advance(MAX_HOST_ATTEMPTS * SCHEDULE_RETRY_MS)
  const item = h.store.getSnapshot().items[0]
  assert.equal(item.status, 'failed')
  assert.equal(item.error, 'scheduleMissed', 'a session that never becomes addressable is reported, not spun on')
  h.scheduler.dispose()
})

test('a scheduled entry carries its pictures to the host, not just its text', async () => {
  const hostPrompt = fakeHostPrompt()
  const h = harness({ hostPrompt })
  h.scheduler.setLiveSession('elsewhere')
  const picture = { id: 'img1', mediaType: 'image/png', data: 'QUJD', name: 'a.png' }
  const id = h.store.addItem('with a screenshot', SESSION, [picture])
  h.store.scheduleItem(id, BASE + 1000)

  await h.advance(1200)
  assert.equal(hostPrompt.calls.length, 1)
  assert.equal(hostPrompt.calls[0].sessionId, SESSION)
  assert.equal(hostPrompt.calls[0].text, 'with a screenshot')
  assert.deepEqual(hostPrompt.calls[0].images, [picture], 'the pictures travel with the entry')
  assert.equal(h.store.getSnapshot().items[0].status, 'sent')
  h.scheduler.dispose()
})

test('a scheduled entry carries its files to the host, not just its text', async () => {
  const hostPrompt = fakeHostPrompt()
  const h = harness({ hostPrompt })
  h.scheduler.setLiveSession('elsewhere')
  const file = { id: 'f_1', name: 'notes.txt', size: 12, mediaType: 'text/plain' }
  const id = h.store.addItem('with a file', SESSION, [], [file])
  h.store.scheduleItem(id, BASE + 1000)

  await h.advance(1200)
  assert.equal(hostPrompt.calls.length, 1)
  assert.equal(hostPrompt.calls[0].sessionId, SESSION)
  assert.deepEqual(hostPrompt.calls[0].files, [file], 'the file record travels with the entry')
  assert.equal(h.store.getSnapshot().items[0].status, 'sent')
  h.scheduler.dispose()
})

test('a scheduled file entry reports a self-explaining refusal verbatim', async () => {
  const hostPrompt = fakeHostPrompt({ scripts: [{ ok: false, reason: 'fileMissing' }] })
  const h = harness({ hostPrompt })
  h.scheduler.setLiveSession('elsewhere')
  const file = { id: 'f_1', name: 'notes.txt', size: 12, mediaType: 'text/plain' }
  const id = h.store.addItem('see attached', SESSION, [], [file])
  h.store.scheduleItem(id, BASE + 1000)

  await h.advance(1200)
  const item = h.store.getSnapshot().items.find((row) => row.id === id)
  assert.equal(item.status, 'failed')
  assert.equal(item.error, 'fileMissing', 'the reason is kept verbatim, not flattened to sendFailed')
  assert.deepEqual(item.files, [file], 'and the record is still there to retry with')
  assert.equal(item.sendAt, null, 'a failed entry keeps no schedule')
  h.scheduler.dispose()
})

test('with auto-retry on, a transient host refusal stays scheduled and succeeds on a later pass', async () => {
  const scripts = [{ ok: false, reason: 'refused' }, { ok: true }, { ok: true }]
  const hostPrompt = fakeHostPrompt({ scripts })
  const h = harness({ hostPrompt })
  h.store.setRetry({ enabled: true, times: 2 })
  h.scheduler.setLiveSession('elsewhere')
  const first = schedule(h.store, 'first', BASE + 1000)
  const second = schedule(h.store, 'second', BASE + 1000)

  await h.advance(1200)
  assert.deepEqual(hostPrompt.calls.map((call) => call.text), ['first', 'second'], 'the later entry is attempted even though the first one failed')
  const afterFirst = h.store.getSnapshot().items
  assert.equal(afterFirst.find((item) => item.id === first).status, 'pending', 'the transient refusal is not final yet')
  assert.equal(afterFirst.find((item) => item.id === first).sendAt, BASE + 1000, 'its schedule stays armed')
  assert.equal(afterFirst.find((item) => item.id === second).status, 'sent')
  assert.deepEqual(h.fired[0].result.sent, [second])
  assert.deepEqual(h.fired[0].result.skipped, [first])
  assert.equal(h.timers.length, 1, 'the failed entry comes back')

  await h.advance(SCHEDULE_RETRY_MS)
  assert.deepEqual(hostPrompt.calls.map((call) => call.text), ['first', 'second', 'first'])
  const done = h.store.getSnapshot().items.find((item) => item.id === first)
  assert.equal(done.status, 'sent')
  assert.equal(done.sendAt, null)
  assert.equal(h.timers.length, 0)
  h.scheduler.dispose()
})

test('a scheduled host refusal is retried only as many times as configured, then fails', async () => {
  const hostPrompt = fakeHostPrompt({ scripts: [{ ok: false, reason: 'refused' }, { ok: false, reason: 'refused' }, { ok: false, reason: 'refused' }] })
  const h = harness({ hostPrompt })
  h.store.setRetry({ enabled: true, times: 2 })
  h.scheduler.setLiveSession('elsewhere')
  const id = schedule(h.store, 'never accepted', BASE + 1000)

  await h.advance(1200)
  assert.equal(hostPrompt.calls.length, 1)
  assert.equal(h.store.getSnapshot().items[0].status, 'pending')
  assert.equal(h.timers.length, 1)

  await h.advance(SCHEDULE_RETRY_MS)
  assert.equal(hostPrompt.calls.length, 2, 'first retry')
  assert.equal(h.store.getSnapshot().items[0].status, 'pending')
  assert.equal(h.timers.length, 1)

  await h.advance(SCHEDULE_RETRY_MS)
  assert.equal(hostPrompt.calls.length, 3, 'second retry')
  const item = h.store.getSnapshot().items.find((row) => row.id === id)
  assert.equal(item.status, 'failed')
  assert.equal(item.error, 'sendFailed')
  assert.equal(item.sendAt, null, 'an exhausted entry keeps no timer')
  assert.equal(h.timers.length, 0)
  assert.deepEqual(h.fired.at(-1).result.failed, [id])
  h.scheduler.dispose()
})

test('with auto-retry off a scheduled host refusal is still final at once', async () => {
  const hostPrompt = fakeHostPrompt({ scripts: [{ ok: false, reason: 'refused' }, { ok: true }] })
  const h = harness({ hostPrompt })
  h.store.setRetry({ enabled: false, times: 3 })
  h.scheduler.setLiveSession('elsewhere')
  const id = schedule(h.store, 'refused once', BASE + 1000)

  await h.advance(1200)
  const item = h.store.getSnapshot().items.find((row) => row.id === id)
  assert.equal(hostPrompt.calls.length, 1)
  assert.equal(item.status, 'failed')
  assert.equal(item.error, 'sendFailed')
  assert.equal(item.sendAt, null)
  assert.equal(h.timers.length, 0)
  h.scheduler.dispose()
})

test('a permanent scheduled refusal is never retried, even with auto-retry on', async () => {
  const hostPrompt = fakeHostPrompt({ scripts: [{ ok: false, reason: 'fileMissing' }, { ok: true }] })
  const h = harness({ hostPrompt })
  h.store.setRetry({ enabled: true, times: 3 })
  h.scheduler.setLiveSession('elsewhere')
  const file = { id: 'f_1', name: 'notes.txt', size: 12, mediaType: 'text/plain' }
  const id = h.store.addItem('see attached', SESSION, [], [file])
  h.store.scheduleItem(id, BASE + 1000)

  await h.advance(1200)
  const item = h.store.getSnapshot().items.find((row) => row.id === id)
  assert.equal(hostPrompt.calls.length, 1, 'a missing file cannot be fixed by retrying')
  assert.equal(item.status, 'failed')
  assert.equal(item.error, 'fileMissing')
  assert.equal(item.sendAt, null)
  assert.equal(h.timers.length, 0)
  h.scheduler.dispose()
})

test('scheduled attempts leave a persisted history trail: retries count up, waiting keeps the schedule, exhaustion fails', async () => {
  const hostPrompt = fakeHostPrompt({
    scripts: [{ ok: false, reason: 'refused' }, { ok: false, reason: 'refused' }, { ok: false, reason: 'refused' }],
  })
  const h = harness({ hostPrompt })
  h.store.setRetry({ enabled: true, times: 2 })
  h.scheduler.setLiveSession('elsewhere')
  const id = schedule(h.store, 'scheduled retries', BASE + 1000)

  await h.advance(1200)
  let item = h.store.getSnapshot().items.find((row) => row.id === id)
  assert.equal(item.status, 'pending', 'a transient refusal waits for the next tick')
  assert.equal(item.attempts, 1)
  assert.equal(item.queuedAt, BASE, 'the store clock stamps the first queue time')
  assert.equal(item.lastAttemptAt, BASE)
  assert.equal(item.sendAt, BASE + 1000, 'the schedule is still armed while waiting')
  assert.equal(historyOutcome(item), 'waiting', 'history shows waiting to retry')

  await h.advance(SCHEDULE_RETRY_MS)
  item = h.store.getSnapshot().items.find((row) => row.id === id)
  assert.equal(item.attempts, 2)
  assert.equal(item.status, 'pending')
  assert.equal(historyOutcome(item), 'waiting')

  await h.advance(SCHEDULE_RETRY_MS)
  item = h.store.getSnapshot().items.find((row) => row.id === id)
  assert.equal(item.status, 'failed')
  assert.equal(item.error, 'sendFailed')
  assert.equal(item.attempts, 3, 'one first attempt + two retries')
  assert.equal(item.sendAt, null)
  assert.equal(historyOutcome(item), 'failed')
  assert.equal('stopped' in item, false)
  assert.equal(h.timers.length, 0)
  h.scheduler.dispose()
})

test('a successful scheduled send records its single attempt; a missed schedule is a history outcome without attempts', async () => {
  const hostPrompt = fakeHostPrompt({ scripts: [{ ok: true }] })
  const h = harness({ hostPrompt })
  h.scheduler.setLiveSession('elsewhere')
  const id = schedule(h.store, 'on time', BASE + 1000)
  await h.advance(1200)
  const sent = h.store.getSnapshot().items.find((row) => row.id === id)
  assert.equal(sent.status, 'sent')
  assert.equal(sent.attempts, 1)
  assert.equal(sent.queuedAt, BASE)
  assert.equal(sent.sendAt, null)
  assert.equal(historyOutcome(sent), 'sent')
  h.scheduler.dispose()

  // Missed while the page was away: reported as failed/expired without ever
  // entering an attempt, and still visible in history via its terminal status.
  const late = harness({ hostPrompt: fakeHostPrompt(), start: BASE + 60000 + SCHEDULE_CATCHUP_MS + 1000 })
  const missedId = schedule(late.store, 'too late', BASE + 1000)
  late.scheduler.setLiveSession('elsewhere')
  await late.advance(0)
  const missed = late.store.getSnapshot().items.find((row) => row.id === missedId)
  assert.equal(missed.status, 'failed')
  assert.equal(missed.error, 'scheduleMissed')
  assert.equal('attempts' in missed, false)
  assert.equal(historyOutcome(missed), 'missed')
  late.scheduler.dispose()
})
