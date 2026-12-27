/**
 * Additional feature tests for the host queue bridge, the scheduler and the
 * send driver.
 *
 * These cover behaviour the existing per-module suites do not assert: boundary
 * values of the preview and payload readers, the queue port's RemoteResult and
 * alternate-resolution paths, batch result alignment when rows fail for
 * different reasons, clock arithmetic edges, multi-session scheduling
 * isolation, disposal, and the send driver's re-entrancy and timeout branches.
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import {
  QUEUE_PREVIEW_CHARS, createHostQueuePort, describeQueueItem, preview, resolveConversation, stashPayload,
  stashQueueItem, stashQueueItems,
} from '../src/client/host-queue.js'
import { MAX_IMAGE_CHARS } from '../src/client/image.js'
import {
  MAX_TIMER_MS, classify, createScheduler, formatClock, msUntil, parseClock, timerDelay,
} from '../src/client/schedule.js'
import { createSendDriver } from '../src/client/send-driver.js'
import { createPromptClipStore } from '../src/client/store.js'

/** 2026-12-14 10:00:00 local time. */
const BASE = new Date(2026, 11, 14, 10, 0, 0, 0).getTime()
const SESSION = 's1'

test('preview keeps text up to the limit whole and truncates only past it', () => {
  const exact = 'z'.repeat(QUEUE_PREVIEW_CHARS)
  assert.equal(preview(exact), exact, 'a preview exactly at the limit is not truncated')

  const over = preview('w'.repeat(QUEUE_PREVIEW_CHARS + 1))
  assert.equal(over.length, QUEUE_PREVIEW_CHARS)
  assert.equal(over, `${'w'.repeat(QUEUE_PREVIEW_CHARS - 1)}…`, 'one character over the limit becomes an ellipsis')

  assert.equal(preview(null), '', 'a missing text is an empty preview')
  assert.equal(preview(' \t\n '), '', 'whitespace-only text flattens to nothing')
})

test('stashPayload joins several text blocks, omits an absent image name, and ranks blocked reasons', () => {
  const joined = stashPayload({
    id: 'm1',
    content: [{ type: 'text', text: 'alpha' }, { type: 'text', text: ' beta ' }],
  })
  assert.deepEqual(joined, {
    text: 'alpha\n beta',
    images: [],
    files: 0,
    carryable: true,
    blocked: undefined,
  })

  const unnamed = stashPayload({ id: 'm2', content: [{ type: 'image', mediaType: 'IMAGE/WEBP', data: 'QUJD' }] })
  assert.deepEqual(unnamed.images, [{ mediaType: 'image/webp', data: 'QUJD' }])
  assert.equal(Object.hasOwn(unnamed.images[0], 'name'), false, 'an absent image name is not stored as a key')

  const blank = stashPayload({ id: 'm3', content: [{ type: 'text', text: '  \n\t ' }] })
  assert.equal(blank.text, '')
  assert.equal(blank.carryable, false)
  assert.equal(blank.blocked, 'empty')

  const tooLarge = () => ({ type: 'image', mediaType: 'image/png', data: 'A'.repeat(MAX_IMAGE_CHARS + 1) })
  const small = { type: 'image', mediaType: 'image/png', data: 'QUJD' }

  const fileWins = stashPayload({ id: 'm4', content: [tooLarge(), { type: 'file', receiptId: 'r1' }] })
  assert.equal(fileWins.files, 1)
  assert.equal(fileWins.blocked, 'files', 'a file outranks every other refusal')
  assert.deepEqual(fileWins.images, [])

  const unsupportedWins = stashPayload({ id: 'm5', content: [tooLarge(), { type: 'audio', data: 'x' }] })
  assert.equal(unsupportedWins.blocked, 'unsupported', 'an unknown block kind outranks an oversized picture')

  const mixed = stashPayload({ id: 'm6', content: [tooLarge(), small] })
  assert.equal(mixed.blocked, 'tooLarge')
  assert.deepEqual(mixed.images, [{ mediaType: 'image/png', data: 'QUJD' }], 'the valid picture is read, but the row stays refused')
})

test('describeQueueItem counts every non-text block and marks an inline picture row stashable', () => {
  const mixed = describeQueueItem({
    id: 'm7',
    content: [
      { type: 'text', text: 'first line' },
      { type: 'file', receiptId: 'r1' },
      { type: 'image', mediaType: 'image/PNG', data: 'QUJD' },
      { type: 'text', text: 'second line' },
    ],
  })
  assert.equal(mixed.text, 'first line\nsecond line')
  assert.equal(mixed.preview, 'first line second line')
  assert.equal(mixed.extraBlocks, 2, 'the file and the picture are both counted')
  assert.equal(mixed.editable, false)
  assert.equal(mixed.stashable, false)
  assert.equal(mixed.stashBlocked, 'files')

  const pictureOnly = describeQueueItem({
    id: 'm8',
    content: [{ type: 'image', mediaType: 'image/png', data: 'QUJD', name: 'shot.png' }],
  })
  assert.deepEqual(pictureOnly, {
    id: 'm8',
    text: '',
    preview: '',
    editable: false,
    extraBlocks: 1,
    stashable: true,
    stashBlocked: undefined,
  })
})

test('stashPayload reads the durable image reference shape of DSH 0.3 queues', () => {
  const ref = { attachmentId: 'att-1', mediaType: 'image/png', bytes: 3, width: 1, height: 1, name: 'shot.png' }

  const withName = stashPayload({
    id: 'r1',
    content: [{ type: 'text', text: 'caption' }, { type: 'image', attachment: ref }],
  })
  assert.deepEqual(withName.images, [{ mediaType: 'image/png', attachment: ref, name: 'shot.png' }])
  assert.equal(withName.text, 'caption')
  assert.equal(withName.carryable, true, 'a referenced picture is carryable before its bytes are read')
  assert.equal(withName.blocked, undefined)

  const unnamedRef = { attachmentId: 'att-2', mediaType: 'image/jpeg', bytes: 3, width: 1, height: 1 }
  const unnamed = stashPayload({ id: 'r2', content: [{ type: 'image', attachment: unnamedRef }] })
  assert.deepEqual(unnamed.images, [{ mediaType: 'image/jpeg', attachment: unnamedRef }])
  assert.equal(Object.hasOwn(unnamed.images[0], 'name'), false)

  // base64 length is 4 * ceil(bytes / 3): 600001 bytes are 800004 characters,
  // just over the 800000-character per-image budget.
  const huge = stashPayload({
    id: 'r3',
    content: [{ type: 'image', attachment: { ...ref, bytes: 600001 } }],
  })
  assert.equal(huge.blocked, 'tooLarge')
  assert.deepEqual(huge.images, [])

  const refFile = stashPayload({
    id: 'r4',
    content: [{ type: 'image', attachment: ref }, { type: 'file', attachment: { attachmentId: 'f1', name: 'a.txt', bytes: 2 } }],
  })
  assert.equal(refFile.files, 1)
  assert.equal(refFile.blocked, 'files', 'a file attachment still outranks a referenced picture')

  for (const broken of [
    { attachmentId: 'x', mediaType: 'image/png' },
    { attachmentId: '', mediaType: 'image/png', bytes: 3 },
    { attachmentId: 'x', mediaType: 'image/png', bytes: 0 },
    { attachmentId: 'x', mediaType: 'image/png', bytes: Number.NaN },
    { attachmentId: 'x', mediaType: 'image/svg+xml', bytes: 3 },
  ]) {
    assert.equal(stashPayload({ id: 'r5', content: [{ type: 'image', attachment: broken }] }).blocked, 'unsupported')
  }

  const row = describeQueueItem({ id: 'r6', content: [{ type: 'text', text: 'caption' }, { type: 'image', attachment: ref }] })
  assert.equal(row.editable, false, 'a picture row is still not text-editable')
  assert.equal(row.extraBlocks, 1)
  assert.equal(row.stashable, true)
})

test('stashQueueItem reads durable image bytes through the session before removing the row', async () => {
  const ref = { attachmentId: 'att-1', mediaType: 'image/png', bytes: 3, width: 1, height: 1, name: 'shot.png' }
  const calls = []
  const port = {
    readImage: async (sessionId, attachment) => {
      calls.push(['read', sessionId, attachment.attachmentId])
      return { ok: true, attachment: { ...attachment, name: 'from-session.png' }, data: new Uint8Array([1, 2, 3]) }
    },
    remove: async (sessionId, itemId) => {
      calls.push(['remove', sessionId, itemId])
      return { ok: true }
    },
  }
  const added = []
  const result = await stashQueueItem(port, 's1', {
    id: 'm1',
    content: [{ type: 'text', text: 'look' }, { type: 'image', attachment: ref }],
  }, (text, images, files) => {
    added.push({ text, images, files })
    return 'i9'
  })

  assert.deepEqual(result, { ok: true, itemId: 'i9', chars: 4 })
  assert.deepEqual(calls, [['read', 's1', 'att-1'], ['remove', 's1', 'm1']], 'bytes are read before the row is removed')
  assert.deepEqual(added, [
    { text: 'look', images: [{ mediaType: 'image/png', data: 'AQID', name: 'from-session.png' }], files: [] },
  ])
})

test('a failed read leaves a referenced-picture row in the queue and stores nothing', async () => {
  const ref = { attachmentId: 'att-1', mediaType: 'image/png', bytes: 3, width: 1, height: 1 }
  const message = { id: 'm1', content: [{ type: 'image', attachment: ref }] }
  const removed = []
  const added = []
  const addItem = (...args) => { added.push(args); return 'i1' }
  const removingPort = { readImage: async () => ({ ok: false, reason: 'refused', detail: 'attachment/not-found: gone' }), remove: async (...args) => { removed.push(args); return { ok: true } } }

  assert.deepEqual(await stashQueueItem(removingPort, 's1', message, addItem), {
    ok: false,
    reason: 'refused',
    detail: 'attachment/not-found: gone',
  })
  assert.deepEqual(removed, [], 'the host is never asked to drop a row whose bytes could not be read')
  assert.deepEqual(added, [])

  const inlineOnlyPort = { remove: async (...args) => { removed.push(args); return { ok: true } } }
  assert.deepEqual(await stashQueueItem(inlineOnlyPort, 's1', message, addItem), { ok: false, reason: 'unavailable' })
  assert.deepEqual(removed, [])
})

test('the host queue port reads durable image references through the Session reader', async () => {
  const ref = { attachmentId: 'att-1', mediaType: 'image/png', bytes: 3, width: 1, height: 1 }
  const requests = []
  let reply = { ok: true, value: { attachment: { ...ref, name: 'shot.png' }, data: new Uint8Array([1, 2, 3]) } }
  const session = {
    readAttachment: async (attachment) => {
      requests.push(attachment)
      return reply
    },
  }
  const ctx = {
    get: () => undefined,
    sessions: {
      scope: () => ({ conversation: {} }),
      binding: (sessionId) => (sessionId === 's1' ? { session } : undefined),
    },
  }
  const port = createHostQueuePort(ctx)

  const ok = await port.readImage('s1', ref)
  assert.equal(ok.ok, true)
  assert.deepEqual([...ok.data], [1, 2, 3])
  assert.equal(ok.attachment.name, 'shot.png')
  assert.deepEqual(requests, [ref], 'the reference from the projection is passed through unchanged')

  assert.deepEqual(await port.readImage('s2', ref), { ok: false, reason: 'unavailable' }, 'an unknown session has no reader')
  reply = { ok: false, error: { code: 'attachment/not-found', message: 'missing' } }
  assert.deepEqual(await port.readImage('s1', ref), { ok: false, reason: 'refused', detail: 'attachment/not-found: missing' })
  session.readAttachment = async () => { throw new Error('boom') }
  assert.deepEqual(await port.readImage('s1', ref), { ok: false, reason: 'refused', detail: 'boom' })

  const withoutBinding = createHostQueuePort({ get: () => ({ scope: () => ({ conversation: {} }) }) })
  assert.deepEqual(await withoutBinding.readImage('s1', ref), { ok: false, reason: 'unavailable' })
  const withoutReader = createHostQueuePort({ get: () => ({ scope: () => ({}), binding: () => ({ session: {} }) }) })
  assert.deepEqual(await withoutReader.readImage('s1', ref), { ok: false, reason: 'unavailable' })
})

test('the host queue port resolves a plain scoped conversation and surfaces RemoteResult refusals', async () => {
  const updates = []
  let reply = { ok: false, error: { code: 'session/queue-item-not-found', message: 'gone' } }
  const face = {
    updateQueue: async (itemId, action) => {
      updates.push({ itemId, action })
      return reply
    },
  }
  const ctx = {
    get: () => { throw new Error('cannot get property "sessions" without inject') },
    sessions: {
      scope: (sessionId) => (sessionId === 's1' ? { conversation: face } : undefined),
    },
  }
  assert.equal(resolveConversation(ctx, 's1'), face, 'a scoped conversation property is a valid face when ctx.get throws')

  const port = createHostQueuePort(ctx)
  assert.equal(port.available('s1'), true)
  assert.equal(port.available('s2'), false, 'a session the scope does not know exposes no face')

  assert.deepEqual(await port.edit('s1', 'm1', 'edited'), {
    ok: false,
    reason: 'refused',
    detail: 'session/queue-item-not-found: gone',
  })
  assert.deepEqual(updates, [
    { itemId: 'm1', action: { kind: 'edit', content: [{ type: 'text', text: 'edited' }] } },
  ])

  reply = { ok: true, value: undefined }
  assert.deepEqual(await port.remove('s1', 'm1'), { ok: true })
  assert.deepEqual(updates[1], { itemId: 'm1', action: { kind: 'remove' } })

  face.updateQueue = async () => { throw 'string refusal' }
  assert.deepEqual(await port.remove('s1', 'm1'), { ok: false, reason: 'refused', detail: 'string refusal' })
})

test('stashQueueItems keeps results aligned with the queue across refused, stale, blocked and store-failed rows', async () => {
  const removes = []
  const port = {
    remove: async (_sessionId, itemId) => {
      removes.push(itemId)
      if (itemId === 'm2') return { ok: false }
      if (itemId === 'm3') return { ok: false, reason: 'refused', detail: 'busy' }
      return { ok: true }
    },
  }
  const adds = []
  const addItem = (text, images) => {
    adds.push({ text, images })
    if (text === 'store-fails') return undefined
    return `i-${adds.length}`
  }
  const queue = [
    {
      id: 'm1',
      content: [
        { type: 'image', mediaType: 'image/png', data: 'AAAA' },
        { type: 'image', mediaType: 'image/png', data: 'BBBBBB' },
        { type: 'text', text: 'pics' },
      ],
    },
    { id: 'm2', content: [{ type: 'text', text: 'default-refused' }] },
    { id: 'm3', content: [{ type: 'text', text: 'busy' }] },
    { id: 'm4', content: [{ type: 'file', receiptId: 'r1' }] },
    { content: [{ type: 'text', text: 'no id' }] },
    { id: 'm6', content: [{ type: 'text', text: 'store-fails' }] },
  ]

  const tally = await stashQueueItems(port, 's1', queue, addItem)

  assert.deepEqual(tally.results.map((entry) => entry.id), ['m1', 'm2', 'm3', 'm4', '', 'm6'])
  assert.deepEqual(tally.results[0], { id: 'm1', ok: true, itemId: 'i-1', chars: 10 }, 'picture chars add up and the store id is reported')
  assert.deepEqual(tally.results[1], { id: 'm2', ok: false, reason: 'refused', detail: undefined }, 'a reasonless refusal defaults to refused')
  assert.deepEqual(tally.results[2], { id: 'm3', ok: false, reason: 'refused', detail: 'busy' })
  assert.deepEqual(tally.results[3], { id: 'm4', ok: false, reason: 'files' })
  assert.deepEqual(tally.results[4], { id: '', ok: false, reason: 'stale' })
  assert.deepEqual(tally.results[5], { id: 'm6', ok: false, reason: 'stashFailed' })
  assert.deepEqual([tally.moved, tally.skipped, tally.failed], [1, 1, 4], 'only blocked rows are skipped; stale, refused and store failures are failures')
  assert.deepEqual(removes, ['m1', 'm2', 'm3', 'm6'], 'blocked and identity-less rows never reach the host')
  assert.deepEqual(adds, [
    { text: 'pics', images: [{ mediaType: 'image/png', data: 'AAAA' }, { mediaType: 'image/png', data: 'BBBBBB' }] },
    { text: 'store-fails', images: [] },
  ])
})

test('clock helpers clamp far-future timers and reject non-finite or malformed values', () => {
  assert.equal(parseClock('00:00', BASE), new Date(2026, 11, 15, 0, 0).getTime(), 'midnight has already passed at ten in the morning')
  assert.equal(parseClock(' 10:30 ', BASE), new Date(2026, 11, 14, 10, 30).getTime(), 'surrounding spaces are trimmed')
  const lateNight = new Date(2026, 11, 14, 23, 59, 59).getTime()
  assert.equal(parseClock('23:59:59', lateNight), new Date(2026, 11, 15, 23, 59, 59).getTime(), 'now itself rolls to tomorrow')
  assert.equal(parseClock('10:30:5', BASE), null, 'seconds need two digits')
  assert.equal(parseClock('   ', BASE), null)

  assert.equal(formatClock(new Date(2026, 11, 14, 0, 0).getTime()), '00:00')
  assert.equal(formatClock(Number.NaN), '')
  assert.equal(formatClock(Number.POSITIVE_INFINITY), '')
  assert.equal(formatClock('09:05'), '')

  assert.equal(msUntil(Number.NaN, BASE), Number.POSITIVE_INFINITY)
  assert.equal(msUntil('soon', BASE), Number.POSITIVE_INFINITY)
  assert.equal(msUntil(BASE - 250, BASE), -250)

  assert.equal(timerDelay(BASE + MAX_TIMER_MS + 5000, BASE), MAX_TIMER_MS, 'a delay past the timer limit is clamped')
  assert.equal(timerDelay(BASE + 0.4, BASE), 1, 'a fractional delay is rounded up')
  assert.equal(timerDelay(BASE, BASE), 0)

  assert.equal(classify(Number.NaN, BASE), 'wait', 'an invalid instant never reads as due')
  assert.equal(classify(BASE - 1000, BASE, 500), 'missed', 'a custom grace shorter than the lateness reports missed')
  assert.equal(classify(BASE - 500, BASE, 500), 'due', 'exactly the grace boundary is still due')
})

/**
 * A store whose clock and ids are predictable.
 * @returns {object} store.
 */
function makeStore() {
  let seed = 0
  return createPromptClipStore({ newId: (prefix) => `${prefix}${++seed}`, now: () => BASE })
}

/**
 * A host prompt double that records what it was asked to admit.
 * @returns {object} port double.
 */
function fakeHostPrompt() {
  const calls = []
  return {
    calls,
    canAddress: () => true,
    available: () => true,
    send: async (sessionId, text) => {
      calls.push({ sessionId, text })
      return { ok: true }
    },
  }
}

/**
 * A scheduler on a virtual clock with a manual timer queue.
 * @param {object} options - wiring.
 * @returns {object} harness.
 */
function harness(options = {}) {
  const store = options.store ?? makeStore()
  const driver = options.driver ?? {
    calls: [],
    sendItems: async (ids) => {
      driver.calls.push(ids)
      for (const id of ids) store.setItemStatus(id, 'sent')
      return { sent: ids, failed: [], skipped: [] }
    },
  }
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
  const advance = async (ms) => {
    const target = clock.now + ms
    for (;;) {
      timers.sort((left, right) => left.at - right.at)
      const next = timers[0]
      if (next === undefined || next.at > target) break
      clock.now = next.at
      timers.shift()
      next.fn()
      // One macrotask hop drains every promise chain the driver and scheduler built.
      await new Promise((resolve) => { setImmediate(resolve) })
    }
    clock.now = target
  }
  return { store, driver, scheduler, clock, timers, fired, advance }
}

test('host-mode schedules in different sessions fire at their own times without disturbing each other', async () => {
  const hostPrompt = fakeHostPrompt()
  const h = harness({ hostPrompt })
  h.scheduler.setLiveSession('elsewhere')

  const firstId = h.store.addItem('for session one', 's1')
  assert.equal(h.store.scheduleItem(firstId, BASE + 1000), true)
  const secondId = h.store.addItem('for session two', 's2')
  assert.equal(h.store.scheduleItem(secondId, BASE + 60000), true)

  assert.equal(h.timers.length, 1, 'still a single timer for the whole document')
  assert.equal(h.timers[0].at, BASE + 1000)

  await h.advance(1200)
  assert.deepEqual(hostPrompt.calls, [{ sessionId: 's1', text: 'for session one' }])
  assert.deepEqual(h.fired.map((event) => [event.transport, event.sessionId, event.ids]), [['host', null, [firstId]]])
  assert.equal(h.store.getSnapshot().items.find((item) => item.id === secondId).status, 'pending', 'the other session is untouched')
  assert.equal(h.timers.length, 1)
  assert.equal(h.timers[0].at, BASE + 60000, 'the remaining session keeps its own time')

  await h.advance(60000)
  assert.deepEqual(hostPrompt.calls.map((call) => call.sessionId), ['s1', 's2'])
  assert.deepEqual(h.fired.map((event) => event.ids), [[firstId], [secondId]])
  assert.deepEqual(h.store.getSnapshot().items.map((item) => item.status), ['sent', 'sent'])
  assert.equal(h.timers.length, 0)
  h.scheduler.dispose()
})

test('missed settlement in composer mode only touches the mounted session until the other is mounted', async () => {
  const h = harness({ start: BASE + 3600000 })
  h.scheduler.setLiveSession('s1')
  const inFirst = h.store.addItem('yesterday for s1', 's1')
  assert.equal(h.store.scheduleItem(inFirst, BASE), true)
  const inSecond = h.store.addItem('yesterday for s2', 's2')
  assert.equal(h.store.scheduleItem(inSecond, BASE), true)

  const afterAdd = h.store.getSnapshot().items
  const firstRow = afterAdd.find((item) => item.id === inFirst)
  assert.equal(firstRow.status, 'failed', 'the mounted session\'s stale schedule is reported')
  assert.equal(firstRow.error, 'scheduleMissed')
  const untouched = afterAdd.find((item) => item.id === inSecond)
  assert.equal(untouched.status, 'pending', 'a stale schedule in an unmounted session is left alone')
  assert.equal(untouched.sendAt, BASE, 'and keeps its schedule for when that session is mounted')
  assert.equal(h.timers.length, 0, 'nothing is armed in composer mode for the unmounted session')

  h.scheduler.setLiveSession('s2')
  const afterSwitch = h.store.getSnapshot().items.find((item) => item.id === inSecond)
  assert.equal(afterSwitch.status, 'failed')
  assert.equal(afterSwitch.error, 'scheduleMissed')
  assert.equal(afterSwitch.sendAt, null)
  assert.deepEqual(h.driver.calls, [], 'nothing was delivered late')
  h.scheduler.dispose()
})

test('dispose is idempotent and detaches the scheduler from later store changes', async () => {
  const h = harness()
  h.scheduler.setLiveSession(SESSION)
  const before = h.store.addItem('before dispose', SESSION)
  assert.equal(h.store.scheduleItem(before, BASE + 1000), true)
  assert.equal(h.timers.length, 1)
  const timerId = h.timers[0].id

  h.scheduler.dispose()
  h.scheduler.dispose()
  assert.equal(h.timers.length, 0, 'the armed timer is cleared and a second dispose is harmless')
  assert.equal(h.timers.some((timer) => timer.id === timerId), false)

  const after = h.store.addItem('after dispose', SESSION)
  assert.equal(h.store.scheduleItem(after, BASE + 500), true)
  assert.equal(h.timers.length, 0, 'the disposed scheduler no longer listens to the store')

  await h.advance(2000)
  assert.deepEqual(h.driver.calls, [])
  const item = h.store.getSnapshot().items.find((row) => row.id === after)
  assert.equal(item.status, 'pending', 'it no longer settles missed schedules either')
  assert.equal(item.sendAt, BASE + 500, 'the untouched schedule is left on the entry')
})

/**
 * Composer stand-in: records submissions and settles like the real input
 * machine — accepted text clears the draft, a refusal keeps it.
 * @param {'accept'|'reject'} mode - settlement style.
 * @returns {object} port.
 */
function fakeComposer(mode) {
  let state = { phase: 'plain', draft: '', queue: [] }
  const submitted = []
  return {
    submitted,
    getState: () => state,
    setDraft: (text) => { state = { ...state, draft: text } },
    submit: () => {
      submitted.push(state.draft)
      state = { ...state, phase: 'sending' }
      setTimeout(() => {
        state = mode === 'accept'
          ? { phase: 'plain', draft: '', queue: [] }
          : { phase: 'plain', draft: state.draft, queue: [] }
      }, 15)
    },
  }
}

/**
 * @param {string[]} texts - entries to seed.
 * @returns {{ store: object, ids: string[] }} seeded store.
 */
function seed(texts) {
  let counter = 0
  const store = createPromptClipStore({ newId: (prefix) => `${prefix}${++counter}` })
  return { store, ids: texts.map((text) => store.addItem(text, 'session-a')) }
}

/**
 * Wait for a condition to hold.
 * @param {() => boolean} predicate - condition.
 * @param {number} [timeoutMs] - budget.
 * @returns {Promise<void>} resolution.
 */
async function until(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error('condition never held')
}

test('a second batch cannot start while one runs, unknown ids are skipped, and an empty batch is a no-op', async () => {
  const { store, ids } = seed(['first', 'second'])
  const driver = createSendDriver({ store })
  const composer = fakeComposer('accept')
  driver.setPort(composer)

  driver.requestStop()
  assert.deepEqual(driver.getSnapshot(), { active: false, currentId: null, stopRequested: false }, 'stopping before a batch starts changes nothing')

  assert.deepEqual(await driver.sendItems([]), { sent: [], failed: [], skipped: [] })
  assert.deepEqual(composer.submitted, [])

  const running = driver.sendItems(['ghost', ids[0], ids[1]])
  assert.deepEqual(await driver.sendItems([ids[1]]), { sent: [], failed: [], skipped: [] }, 'a running batch refuses a second one')
  const result = await running

  assert.deepEqual(result, { sent: ids, failed: [], skipped: [] }, 'the unknown id is skipped without being reported')
  assert.deepEqual(composer.submitted, ['first', 'second'])
  assert.deepEqual(store.getSnapshot().items.map((item) => item.status), ['sent', 'sent'])
  assert.deepEqual(driver.getSnapshot(), { active: false, currentId: null, stopRequested: false })
})

test('failure notices name each reason and a file entry without a prompt port reports filesUnsupported', async () => {
  let counter = 0
  const store = createPromptClipStore({ newId: (prefix) => `${prefix}${++counter}` })
  const file = { id: 'f_1', name: 'notes.txt', size: 12, mediaType: 'text/plain' }
  const fileId = store.addItem('see the file', 'session-a', [], [file])
  const textId = store.addItem('plain text', 'session-a')
  const notices = []
  const driver = createSendDriver({ store, onNotice: (reason) => { notices.push(reason) } })

  const result = await driver.sendItems([fileId, textId])

  assert.deepEqual(result.failed, [fileId, textId])
  assert.deepEqual(result.sent, [])
  assert.deepEqual(result.skipped, [])
  assert.deepEqual(notices, ['filesUnsupported', 'noComposer'], 'each failure reports its stable reason')
  const items = store.getSnapshot().items
  assert.deepEqual(items.map((item) => [item.status, item.error]), [
    ['failed', 'filesUnsupported'],
    ['failed', 'noComposer'],
  ])
  assert.deepEqual(items[0].files, [file], 'the file record is kept for a later retry')
  assert.equal(items[0].text, 'see the file')
  assert.equal(items[1].text, 'plain text')
})

test('clearing the composer port mid-batch fails only the remaining entries with noComposer', async () => {
  const { store, ids } = seed(['first', 'second'])
  const driver = createSendDriver({ store })
  const composer = fakeComposer('accept')
  driver.setPort(composer)

  const done = driver.sendItems(ids)
  await until(() => composer.submitted.length === 1)
  driver.clearPort()
  const result = await done

  assert.deepEqual(result.sent, [ids[0]])
  assert.deepEqual(result.failed, [ids[1]])
  assert.deepEqual(result.skipped, [])
  assert.deepEqual(composer.submitted, ['first'], 'the detached composer never sees the second entry')
  const items = store.getSnapshot().items
  assert.deepEqual(items.map((item) => item.status), ['sent', 'failed'])
  assert.equal(items[1].error, 'noComposer')
  assert.equal(items[1].text, 'second')
})

test('a composer that never turns plain and one that never settles both fail with timeout', async () => {
  const realNow = Date.now

  // 1. Never idle: the composer stays in an in-flight phase for the whole idle budget.
  let firstSeed = 0
  const storeOne = createPromptClipStore({ newId: (prefix) => `${prefix}${++firstSeed}` })
  const waiting = storeOne.addItem('waits for idle', 'session-a')
  const driverOne = createSendDriver({ store: storeOne })
  driverOne.setPort({
    getState: () => ({ phase: 'submitting', draft: '', queue: [] }),
    setDraft: () => { throw new Error('must not write into a busy composer') },
    submit: () => { throw new Error('must not submit from a busy composer') },
  })

  let fakeNow = realNow()
  Date.now = () => { fakeNow += 100000; return fakeNow }
  let idleOutcome
  try {
    idleOutcome = await driverOne.sendItems([waiting])
  } finally {
    Date.now = realNow
  }
  assert.deepEqual(idleOutcome, { sent: [], failed: [waiting], skipped: [] })
  const idleItem = storeOne.getSnapshot().items[0]
  assert.equal(idleItem.status, 'failed')
  assert.equal(idleItem.error, 'timeout')
  assert.equal(idleItem.text, 'waits for idle')

  // 2. Never settles: the submission stays busy with the draft it wrote, past the settle budget.
  let secondSeed = 0
  const storeTwo = createPromptClipStore({ newId: (prefix) => `${prefix}${++secondSeed}` })
  const stuckId = storeTwo.addItem('never settles', 'session-a')
  const driverTwo = createSendDriver({ store: storeTwo })
  let stuckState = { phase: 'plain', draft: '', queue: [] }
  driverTwo.setPort({
    getState: () => stuckState,
    setDraft: (text) => { stuckState = { ...stuckState, draft: text } },
    submit: () => { stuckState = { ...stuckState, phase: 'sending' } },
  })

  fakeNow = realNow()
  Date.now = () => { fakeNow += 100000; return fakeNow }
  let settleOutcome
  try {
    settleOutcome = await driverTwo.sendItems([stuckId])
  } finally {
    Date.now = realNow
  }
  assert.deepEqual(settleOutcome, { sent: [], failed: [stuckId], skipped: [] })
  const stuckItem = storeTwo.getSnapshot().items[0]
  assert.equal(stuckItem.status, 'failed')
  assert.equal(stuckItem.error, 'timeout')
  assert.equal(stuckItem.text, 'never settles')
  assert.equal(Date.now, realNow, 'the real clock is restored after the timeout checks')
})
