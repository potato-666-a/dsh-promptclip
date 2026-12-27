/**
 * Feature tests for src/client/model.js and src/client/store.js.
 *
 * These cover behaviors the original model/store suites leave unasserted:
 * normalization's `changed` flag and order/batch handling, schedule edge values,
 * defensive serialization, parse recovery, the query helpers' status filters and
 * cross-session fallbacks, and the store's schedule/terminate/delete/batch-naming
 * transitions plus its change-notification contract.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  SCHEMA_VERSION, STATUS_FAILED, STATUS_PENDING, STATUS_SENDING, STATUS_SENT,
  activeBatch, activeBatchOf, allDueItems, allScheduled, batchScheduleOf,
  createEmptyState, dueItemsOfSession, hasUnsent, itemsOfBatch, normalizeState,
  parseState, pendingCount, pendingIdsOfBatch, pendingIdsOfSession,
  scheduledOfSession, serialize,
} from '../src/client/model.js'
import { createPromptClipStore } from '../src/client/store.js'

/** One batch row for raw-document fixtures. */
const batchRow = (id, sessionId, order, createdAt = 10) => ({ id, sessionId, name: '', order, createdAt })

/** One item row for query-helper fixtures. */
const itemRow = (id, batchId, order, status = STATUS_PENDING, sendAt = null) => ({
  id, batchId, text: id, images: [], files: [], order, status, sendAt,
})

/** Store with deterministic ids and a recorded change log. */
function makeStore(initial) {
  let counter = 0
  const changes = []
  const store = createPromptClipStore({
    initial,
    newId: (prefix) => `${prefix}${++counter}`,
    onChange: (state, reason) => changes.push({ reason, items: state.items.length }),
  })
  return { store, changes, lastReason: () => changes[changes.length - 1]?.reason }
}

/** A valid picture record with a chosen base64 body (its length is the budget unit). */
const picture = (id, data) => ({ id, mediaType: 'image/png', data })

// ---------------------------------------------------------------------------
// model.js
// ---------------------------------------------------------------------------

test('normalizeState reports changed only when the persisted projection actually differs', () => {
  const canonical = createEmptyState(1)

  // A canonical document is already normalized: loaded and left alone.
  const clean = normalizeState(canonical, { now: 1 })
  assert.equal(clean.changed, false)
  assert.deepEqual(clean.state, canonical)

  // Dropping an unknown top-level field does not count as a rewrite: the
  // persisted projection was already free of it.
  assert.equal(normalizeState({ ...canonical, extraField: 'ignored' }, { now: 1 }).changed, false)

  // Anything that changes the stored shape (order gaps, coerced status) is changed.
  const messy = {
    ...canonical,
    batches: [{ id: 'b1', sessionId: 's1', name: 'named', order: 4, createdAt: 2 }],
    items: [{ id: 'a', batchId: 'b1', text: 'hi', order: 9, status: 'exploded' }],
    activeBatchId: 'b1',
  }
  const rewritten = normalizeState(messy, { now: 1 })
  assert.equal(rewritten.changed, true)
  assert.equal(rewritten.state.batches[0].order, 0)
  assert.equal(rewritten.state.items[0].order, 0)
  assert.equal(rewritten.state.items[0].status, STATUS_PENDING)

  // A raw value that is not a document at all becomes an empty one, flagged changed.
  for (const raw of [null, undefined, [], 'text', 42]) {
    const result = normalizeState(raw, { now: 1 })
    assert.equal(result.changed, true, `${String(raw)} is not a document`)
    assert.deepEqual(result.state, canonical)
  }

  // An empty object lacks the explicit activeBatchId '', which the projection
  // records as undefined, so it differs from a fresh document.
  assert.equal(normalizeState({}, { now: 1 }).changed, true)
  assert.deepEqual(normalizeState({}, { now: 1 }).state, canonical)
})

test('normalization renumbers batches densely and coerces non-numeric item orders to zero', () => {
  const raw = {
    batches: [
      batchRow('b1', 's1', 5, 10),
      batchRow('b2', 's2', 1, 'not-a-number'),
    ],
    items: [
      { id: 'neg', batchId: 'b1', text: 'neg', order: -1 },
      { id: 'nan', batchId: 'b1', text: 'nan', order: Number.NaN },
      { id: 'str', batchId: 'b1', text: 'str', order: '5' },
      { id: 'inf', batchId: 'b2', text: 'inf', order: Infinity },
      { id: 'three', batchId: 'b1', text: 'three', order: 3 },
    ],
    activeBatchId: 'b2',
  }
  const { state } = normalizeState(raw, { now: 77 })

  assert.deepEqual(
    state.batches.map((batch) => [batch.id, batch.order, batch.createdAt]),
    [['b1', 0, 10], ['b2', 1, 77]],
    'batch order is rewritten 0..n-1 in stored array order; junk createdAt falls back to now',
  )
  // Finite orders sort first (negative before zero), then ties keep stored order,
  // and every non-number / non-finite order counts as 0.
  assert.deepEqual(state.items.map((item) => item.id), ['neg', 'nan', 'str', 'inf', 'three'])
  assert.deepEqual(state.items.map((item) => item.order), [0, 1, 2, 0, 3])
  assert.deepEqual(state.items.map((item) => item.status), Array(5).fill(STATUS_PENDING))
  assert.deepEqual(itemsOfBatch(state, 'b1').map((item) => item.id), ['neg', 'nan', 'str', 'three'])
  assert.deepEqual(itemsOfBatch(state, 'b2').map((item) => item.id), ['inf'])
  assert.equal(state.activeBatchId, 'b2')
})

test('normalization keeps a failed schedule but drops zero, negative, non-finite, and sent times', () => {
  const raw = {
    batches: [batchRow('b1', 's1', 0)],
    items: [
      { id: 'failed', batchId: 'b1', text: 'x', order: 0, status: STATUS_FAILED, sendAt: 5000, error: 'sendFailed' },
      { id: 'zero', batchId: 'b1', text: 'x', order: 1, status: STATUS_PENDING, sendAt: 0 },
      { id: 'negative', batchId: 'b1', text: 'x', order: 2, status: STATUS_PENDING, sendAt: -5 },
      { id: 'infinite', batchId: 'b1', text: 'x', order: 3, status: STATUS_PENDING, sendAt: Infinity },
      { id: 'string', batchId: 'b1', text: 'x', order: 4, status: STATUS_PENDING, sendAt: '5000' },
      { id: 'in-flight', batchId: 'b1', text: 'x', order: 5, status: STATUS_SENDING, sendAt: 6000 },
      { id: 'sent', batchId: 'b1', text: 'x', order: 6, status: STATUS_SENT, sendAt: 5000 },
    ],
  }
  const { state } = normalizeState(raw, { now: 1 })
  const byId = Object.fromEntries(state.items.map((item) => [item.id, item]))

  assert.equal(byId.failed.sendAt, 5000, 'a failed entry may be retried on a schedule, so its time survives')
  assert.equal(byId.failed.error, 'sendFailed')
  assert.equal(byId.zero.sendAt, null, 'epoch zero is "no schedule", not a real time')
  assert.equal(byId.negative.sendAt, null)
  assert.equal(byId.infinite.sendAt, null)
  assert.equal(byId.string.sendAt, null)
  assert.equal(byId['in-flight'].sendAt, 6000, 'an interrupted send keeps the time it was armed for')
  assert.equal(byId.sent.sendAt, null, 'a finished entry never keeps a schedule')
  assert.equal(serialize(state).items.find((item) => item.id === 'failed').sendAt, 5000)
  assert.equal(serialize(state).items.find((item) => item.id === 'in-flight').sendAt, 6000)
})

test('serialize survives damaged input and projects only the persisted row fields', () => {
  const empty = serialize(undefined)
  assert.equal(empty.version, SCHEMA_VERSION)
  assert.deepEqual(empty.batches, [])
  assert.deepEqual(empty.items, [])
  assert.equal(empty.activeBatchId, undefined)
  assert.deepEqual(empty.panel, { open: false, x: null, y: null, w: null, h: null })
  assert.deepEqual(empty.button, { dx: 0, dy: 0 })
  assert.deepEqual(empty.paste, { mode: 'ask' })
  assert.deepEqual(serialize({ batches: 42, items: 'not-a-list' }).batches, [])
  assert.deepEqual(serialize({ batches: 42, items: 'not-a-list' }).items, [])
  assert.deepEqual(serialize({ paste: { mode: 'clip' } }).paste, { mode: 'clip' })
  assert.deepEqual(serialize({ button: { dx: 5 } }).button, { dx: 5, dy: 0 })

  const doc = serialize({
    ...createEmptyState(1),
    items: [{
      id: 'a', batchId: 'b1', text: 'x', order: 0, status: STATUS_PENDING,
      sendAt: Number.NaN,
      images: [null, 'junk', { id: 'img1', mediaType: 'image/png', data: 'QUJD', name: 7, width: 120, height: 'tall' }],
      files: [null, 'junk', { id: 'f1', name: 'a.txt', size: 3, mediaType: 'text/plain', data: 'bytes' }],
      error: 42,
    }],
  })
  const row = doc.items[0]
  assert.equal(row.sendAt, null, 'a non-finite schedule persists as an explicit null')
  assert.equal('error' in row, false, 'a non-string failure reason is not persisted')
  assert.deepEqual(row.images, [{ id: 'img1', mediaType: 'image/png', data: 'QUJD', width: 120 }],
    'junk image entries are skipped and only typed optional fields survive')
  assert.deepEqual(row.files, [{ id: 'f1', name: 'a.txt', size: 3, mediaType: 'text/plain' }],
    'file bytes never reach the document and junk entries are skipped')
})

test('serialize skips non-object rows and never leaks an empty attachment list', () => {
  // Null / primitive / array rows are junk the normalizer drops; the projection
  // must skip them too, instead of throwing on property access.
  const doc = serialize({
    batches: [null, undefined, 7, 'batch', [], batchRow('b1', 's1', 0)],
    items: [
      null, undefined, 9, 'item', [],
      {
        id: 'a', batchId: 'b1', text: 'x', order: 0, status: STATUS_PENDING,
        images: [null, 'junk', []],
        files: [null, 'junk', []],
      },
      {
        id: 'b', batchId: 'b1', text: 'y', order: 1, status: STATUS_PENDING,
        images: 'not-a-list',
        files: { id: 'f1', name: 'a.txt', size: 1 },
      },
    ],
  })
  assert.deepEqual(doc.batches.map((batch) => batch.id), ['b1'])
  assert.deepEqual(doc.items.map((item) => item.id), ['a', 'b'])
  const [junkOnly, nonList] = doc.items
  assert.equal('images' in junkOnly, false, 'a junk-only image list is omitted, not written as []')
  assert.equal('files' in junkOnly, false, 'a junk-only file list is omitted, not written as []')
  assert.equal('images' in nonList, false, 'a non-list image value projects as absent')
  assert.equal('files' in nonList, false, 'a non-list file value projects as absent')

  // Non-finite numbers project as the same automatic/zero shape normalization uses.
  const numeric = serialize({
    panel: { open: true, x: Number.NaN, y: Number.POSITIVE_INFINITY, w: '300', h: 500 },
    button: { dx: Number.NaN, dy: Number.NEGATIVE_INFINITY },
  })
  assert.deepEqual(numeric.panel, { open: true, x: null, y: null, w: null, h: 500 })
  assert.deepEqual(numeric.button, { dx: 0, dy: 0 })
})

test('parseState separates recoverable JSON from empty, broken, and non-document text', () => {
  for (const text of ['', '   ', null, undefined]) {
    const result = parseState(text)
    assert.equal(result.recoverable, false, `${String(text)} is not stored JSON`)
    assert.equal(result.state.version, SCHEMA_VERSION)
    assert.deepEqual(result.state.batches, [])
    assert.deepEqual(result.state.items, [])
  }
  assert.equal(parseState('{not json').recoverable, false)

  // Valid JSON that is not a document parses fine, then normalizes to empty.
  for (const json of ['null', '[]', '"text"', '42']) {
    const result = parseState(json)
    assert.equal(result.recoverable, true, `${json} is valid JSON`)
    assert.deepEqual(result.state.batches, [])
    assert.deepEqual(result.state.items, [])
    assert.equal(result.state.activeBatchId, '')
  }

  const recovered = parseState(JSON.stringify({
    batches: [batchRow('b1', 's1', 0)],
    items: [{ id: 'a', batchId: 'b1', text: 'kept', order: 0, status: STATUS_PENDING }],
    activeBatchId: 'b1',
  }), { now: 1 })
  assert.equal(recovered.recoverable, true)
  assert.deepEqual(recovered.state.items.map((item) => item.id), ['a'])
  assert.equal(recovered.state.activeBatchId, 'b1')
})

test('activeBatchOf and activeBatch fall back to the first batch without crossing sessions', () => {
  const state = createEmptyState(1)
  state.batches = [
    { id: 'b1', sessionId: 's1', name: '', order: 0, createdAt: 1 },
    { id: 'b2', sessionId: 's2', name: '', order: 0, createdAt: 1 },
    { id: 'b3', sessionId: 's1', name: '', order: 1, createdAt: 1 },
  ]
  state.activeBatchId = 'b2'

  assert.equal(activeBatchOf(state, 's1').id, 'b1', 'a remembered batch of another session is ignored')
  assert.equal(activeBatchOf(state, 's2').id, 'b2')
  assert.equal(activeBatchOf(state, 's3'), undefined, 'a session with no batches has no active batch')
  assert.equal(activeBatch(state).id, 'b2', 'the whole-document view honours the remembered batch')

  state.activeBatchId = 'b3'
  assert.equal(activeBatchOf(state, 's1').id, 'b3')

  state.activeBatchId = 'gone'
  assert.equal(activeBatch(state).id, 'b1', 'a dangling id falls back to the very first batch')
  assert.equal(activeBatchOf(state, 's1').id, 'b1')
  assert.equal(activeBatchOf(state, 's2').id, 'b2', 'each session falls back to its own first batch')

  const empty = createEmptyState(1)
  assert.equal(activeBatch(empty), undefined)
  assert.equal(activeBatchOf(empty, 's1'), undefined)
})

test('pending queries count every non-sent status, including sending and failed rows', () => {
  const state = createEmptyState(1)
  state.batches = [
    { id: 'b1', sessionId: 's1', name: '', order: 0, createdAt: 1 },
    { id: 'b2', sessionId: 's2', name: '', order: 0, createdAt: 1 },
  ]
  state.items = [
    itemRow('a', 'b1', 0, STATUS_PENDING),
    itemRow('b', 'b1', 1, STATUS_SENDING),
    itemRow('c', 'b1', 2, STATUS_FAILED),
    itemRow('d', 'b1', 3, STATUS_SENT),
    itemRow('e', 'b2', 0, STATUS_PENDING),
  ]

  assert.equal(hasUnsent(state), true)
  assert.equal(pendingCount(state), 4, 'only sent rows are excluded across the whole document')
  assert.equal(pendingCount(state, 's1'), 3)
  assert.equal(pendingCount(state, 's2'), 1)
  assert.equal(pendingCount(state, 's3'), 0)
  assert.deepEqual(pendingIdsOfBatch(state, 'b1'), ['a', 'b', 'c'])
  assert.deepEqual(pendingIdsOfBatch(state, 'missing'), [])
  assert.deepEqual(pendingIdsOfSession(state, 's1'), ['a', 'b', 'c'])
  assert.deepEqual(pendingIdsOfSession(state, 's2'), ['e'])
  assert.deepEqual(pendingIdsOfSession(state, 's3'), [])

  const allSent = { ...state, items: state.items.map((row) => ({ ...row, status: STATUS_SENT })) }
  assert.equal(hasUnsent(allSent), false)
  assert.equal(pendingCount(allSent), 0)
  assert.deepEqual(pendingIdsOfBatch(allSent, 'b1'), [])

  const empty = createEmptyState(1)
  assert.equal(hasUnsent(empty), false)
  assert.equal(pendingCount(empty), 0)
})

test('scheduled queries include in-flight and failed rows while due queries only take pending ones', () => {
  const state = createEmptyState(1)
  state.batches = [
    { id: 'b1', sessionId: 's1', name: '', order: 0, createdAt: 1 },
    { id: 'b2', sessionId: 's2', name: '', order: 0, createdAt: 1 },
  ]
  state.items = [
    itemRow('failed-early', 'b1', 0, STATUS_FAILED, 500),
    itemRow('pending-1000', 'b1', 1, STATUS_PENDING, 1000),
    itemRow('sending-2000', 'b1', 2, STATUS_SENDING, 2000),
    itemRow('pending-4000', 'b1', 3, STATUS_PENDING, 4000),
    itemRow('other-1500', 'b2', 0, STATUS_PENDING, 1500),
    itemRow('sent-100', 'b2', 1, STATUS_SENT, 100),
    itemRow('loose', 'b1', 4, STATUS_PENDING, null),
    itemRow('sending-untimed', 'b1', 5, STATUS_SENDING, null),
  ]

  // scheduledOfSession lists any unsent row that carries a numeric time, earliest first.
  assert.deepEqual(
    scheduledOfSession(state, 's1').map((item) => item.id),
    ['failed-early', 'pending-1000', 'sending-2000', 'pending-4000'],
  )
  assert.deepEqual(scheduledOfSession(state, 's2').map((item) => item.id), ['other-1500'])
  assert.deepEqual(scheduledOfSession(state, 's3'), [])

  // dueItemsOfSession only considers pending rows; the exact instant is due.
  assert.deepEqual(dueItemsOfSession(state, 's1', 999).map((item) => item.id), [])
  assert.deepEqual(dueItemsOfSession(state, 's1', 1000).map((item) => item.id), ['pending-1000'])
  assert.deepEqual(dueItemsOfSession(state, 's1', 3000).map((item) => item.id), ['pending-1000'])
  assert.deepEqual(dueItemsOfSession(state, 's1', 4000).map((item) => item.id), ['pending-1000', 'pending-4000'])

  // The all-sessions variants merge every session, still sorted by time.
  assert.deepEqual(
    allScheduled(state).map((item) => item.id),
    ['failed-early', 'pending-1000', 'other-1500', 'sending-2000', 'pending-4000'],
  )
  assert.deepEqual(allDueItems(state, 2000).map((item) => item.id), ['pending-1000', 'other-1500'],
    'failed and in-flight rows never fire on their own')
  assert.deepEqual(allDueItems(state, 4000).map((item) => item.id), ['pending-1000', 'other-1500', 'pending-4000'])
  assert.deepEqual(allDueItems(state, 0), [])
})

// ---------------------------------------------------------------------------
// store.js
// ---------------------------------------------------------------------------

test('batch naming trims, clears blanks, and keeps per-session batch orders independent', () => {
  const { store, lastReason } = makeStore()
  const s1First = store.ensureBatch('s1').id
  store.addItem('one', 's1')
  const s1Second = store.createBatch('s1', 'second')
  const s2First = store.ensureBatch('s2').id
  const unnamed = store.createBatch('s3', 42)

  assert.deepEqual(store.batches('s1').map((batch) => [batch.id, batch.order]), [[s1First, 0], [s1Second, 1]])
  assert.deepEqual(store.batches('s2').map((batch) => [batch.id, batch.order]), [[s2First, 0]],
    'each session numbers its own batches from zero')
  assert.equal(store.batches('s3')[0].id, unnamed)
  assert.equal(store.activeBatch('s3').name, '', 'a non-string batch name becomes empty')

  store.renameBatch(s1First, '   ')
  assert.equal(store.batches('s1')[0].name, '', 'a whitespace-only rename clears the name')
  store.renameBatch(s1First, '  renamed  ')
  assert.equal(store.batches('s1')[0].name, 'renamed')
  store.renameBatch(s1First, undefined)
  assert.equal(store.batches('s1')[0].name, '', 'a missing name clears rather than crashes')
  assert.equal(store.batches('s1')[1].name, 'second', 'renaming one batch leaves its sibling alone')
  assert.equal(store.batches('s1')[0].id, s1First)
  assert.equal(lastReason(), 'rename')
})

test('deleting a batch never leaves an order for createBatch to duplicate', () => {
  const { store, lastReason } = makeStore()
  const first = store.ensureBatch('s1').id
  const second = store.createBatch('s1', 'second')
  const third = store.createBatch('s1', 'third')
  const other = store.ensureBatch('s2').id
  assert.deepEqual(store.batches('s1').map((batch) => batch.order), [0, 1, 2])

  // Deleting the middle batch closes the gap, so the next create is order 2 again.
  store.deleteBatch(second)
  assert.deepEqual(store.batches('s1').map((batch) => [batch.id, batch.order]), [[first, 0], [third, 1]])
  assert.equal(lastReason(), 'batch-delete')
  const fourth = store.createBatch('s1', 'fourth')
  assert.deepEqual(
    store.batches('s1').map((batch) => [batch.id, batch.order]),
    [[first, 0], [third, 1], [fourth, 2]],
    'orders stay dense and the new batch takes the next free slot',
  )
  assert.equal(store.batches('s2').map((batch) => [batch.id, batch.order])[0][0], other)

  // Deleting the last batch and creating again is equally collision-free.
  store.deleteBatch(fourth)
  const fifth = store.createBatch('s1', 'fifth')
  assert.deepEqual(
    store.batches('s1').map((batch) => [batch.id, batch.order]),
    [[first, 0], [third, 1], [fifth, 2]],
  )
  assert.deepEqual(store.batches('s1').map((batch) => batch.order), [0, 1, 2])

  // A reloaded multi-session document numbers batches globally (s1 gets 0 and 2,
  // s2 gets 1); creating in s1 must still not collide with its surviving batch.
  const reloaded = makeStore({
    ...createEmptyState(1),
    batches: [
      batchRow('a1', 's1', 0),
      batchRow('b1', 's2', 1),
      batchRow('a2', 's1', 2),
    ],
    activeBatchId: 'a2',
  })
  const created = reloaded.store.createBatch('s1', 'third')
  assert.deepEqual(
    reloaded.store.batches('s1').map((batch) => [batch.id, batch.order]),
    [['a1', 0], ['a2', 1], [created, 2]],
    'a sparse order inherited from a reload is closed before numbering the new batch',
  )
  assert.deepEqual(reloaded.store.batches('s2').map((batch) => batch.order), [1])
})

test('panel position refuses non-finite coordinates and button offsets are clamped', () => {
  const { store, changes, lastReason } = makeStore()
  store.setPanelPosition(120, 240)
  assert.deepEqual([store.getSnapshot().panel.x, store.getSnapshot().panel.y], [120, 240])
  assert.equal(lastReason(), 'panel-position')

  // NaN is not a position: it normalizes to the same null an automatic panel
  // uses, and never reaches the in-memory snapshot or the document.
  store.setPanelPosition(Number.NaN, 10)
  assert.equal(store.getSnapshot().panel.x, null)
  assert.equal(store.getSnapshot().panel.y, 10)
  store.setPanelPosition(Number.NaN, Number.POSITIVE_INFINITY)
  assert.equal(store.getSnapshot().panel.x, null)
  assert.equal(store.getSnapshot().panel.y, null)
  const doc = store.toDocument()
  assert.deepEqual([doc.panel.x, doc.panel.y], [null, null])
  assert.deepEqual(JSON.parse(store.toJSON()).panel, { open: false, x: null, y: null, w: null, h: null })

  // Repeating a non-finite call is a no-op once the coordinates are null.
  const quiet = changes.length
  store.setPanelPosition(Number.NaN, Number.POSITIVE_INFINITY)
  assert.equal(changes.length, quiet, 'the same non-finite position does not announce a change')
  store.setPanelPosition(50.5, -10)
  assert.deepEqual([store.getSnapshot().panel.x, store.getSnapshot().panel.y], [50.5, -10])

  // The store clamps the same range normalization enforces on load (±2000), so
  // a persisted nudge always equals the live one.
  store.setButtonOffset(99999, -99999)
  assert.deepEqual(store.getSnapshot().button, { dx: 2000, dy: -2000 })
  assert.deepEqual(store.toDocument().button, { dx: 2000, dy: -2000 })
  assert.equal(lastReason(), 'button-offset')
  store.setButtonOffset(10.6, -10.6)
  assert.deepEqual(store.getSnapshot().button, { dx: 11, dy: -11 })
  store.setButtonOffset(Number.NaN, 5)
  assert.deepEqual(store.getSnapshot().button, { dx: 0, dy: 5 }, 'a non-finite offset goes home')

  // Round-tripping the document reproduces the same clamped values.
  const restored = makeStore(parseState(store.toJSON()).state)
  assert.deepEqual(restored.store.getSnapshot().button, { dx: 0, dy: 5 })
})

test('scheduleItem arms and clears one entry, reports success, and refuses sent or unknown ids', () => {
  const { store, changes, lastReason } = makeStore()
  const id = store.addItem('one', 'session-a')

  assert.equal(store.scheduleItem(id, 5000), true)
  assert.equal(store.items('session-a')[0].sendAt, 5000)
  assert.equal(lastReason(), 'schedule')

  const afterArm = changes.length
  assert.equal(store.scheduleItem(id, 5000), true, 'the same instant is accepted')
  assert.equal(changes.length, afterArm, 'and commits nothing')

  assert.equal(store.scheduleItem(id, 0), true)
  assert.equal(store.items('session-a')[0].sendAt, null, 'zero clears the schedule')
  assert.equal(lastReason(), 'unschedule')

  store.scheduleItem(id, 7000)
  assert.equal(store.scheduleItem(id, Number.NaN), true)
  assert.equal(store.items('session-a')[0].sendAt, null)

  store.scheduleItem(id, 7000)
  assert.equal(store.scheduleItem(id, 'tomorrow'), true)
  assert.equal(store.items('session-a')[0].sendAt, null, 'a non-number clears the schedule')

  store.scheduleItem(id, 7000)
  assert.equal(store.scheduleItem(id, -5), true)
  assert.equal(store.items('session-a')[0].sendAt, null)

  store.scheduleItem(id, 8000)
  assert.equal(store.scheduleItem(id, null), true)
  assert.equal(store.items('session-a')[0].sendAt, null)

  store.setItemStatus(id, STATUS_SENT)
  const afterSent = changes.length
  assert.equal(store.scheduleItem(id, 9000), false, 'a sent entry can never be re-armed')
  assert.equal(store.scheduleItem('missing', 9000), false, 'an unknown id is refused')
  assert.equal(changes.length, afterSent, 'both refusals leave the document untouched')
})

test('scheduleBatch arms every unsent entry and batchSchedule only reports a shared instant', () => {
  const initial = {
    version: SCHEMA_VERSION,
    batches: [
      { id: 'b1', sessionId: 's1', name: '', order: 0, createdAt: 1 },
      { id: 'b2', sessionId: 's1', name: '', order: 1, createdAt: 1 },
      { id: 'b3', sessionId: 's1', name: '', order: 2, createdAt: 1 },
      { id: 'b4', sessionId: 's1', name: '', order: 3, createdAt: 1 },
    ],
    items: [
      { id: 'a', batchId: 'b1', text: 'a', order: 0, status: STATUS_PENDING, sendAt: null },
      { id: 'b', batchId: 'b1', text: 'b', order: 1, status: STATUS_PENDING, sendAt: null },
      { id: 'c', batchId: 'b1', text: 'c', order: 2, status: STATUS_SENT, sendAt: null },
      { id: 'd', batchId: 'b2', text: 'd', order: 0, status: STATUS_PENDING, sendAt: 1000 },
      { id: 'e', batchId: 'b2', text: 'e', order: 1, status: STATUS_PENDING, sendAt: 2000 },
      { id: 'f', batchId: 'b3', text: 'f', order: 0, status: STATUS_PENDING, sendAt: 1000 },
      { id: 'g', batchId: 'b3', text: 'g', order: 1, status: STATUS_SENDING, sendAt: 1000 },
    ],
    activeBatchId: 'b1',
  }
  const { store, changes, lastReason } = makeStore(initial)

  assert.equal(store.batchSchedule('b1'), null, 'an unscheduled batch is not armed')
  assert.equal(store.batchSchedule('b2'), null, 'mixed instants are not a batch schedule')
  assert.equal(store.batchSchedule('b3'), 1000, 'an in-flight entry still belongs to what the batch would send')
  assert.equal(store.batchSchedule('b4'), null, 'an empty batch has no schedule')
  assert.equal(store.batchSchedule('missing'), null)

  const before = changes.length
  assert.deepEqual(store.scheduleBatch('b1', 7000), ['a', 'b'], 'sent rows are not armed')
  assert.deepEqual(store.items('s1', 'b1').map((item) => item.sendAt), [7000, 7000, null],
    'the sent row keeps its own empty schedule')
  assert.equal(store.batchSchedule('b1'), 7000)
  assert.equal(lastReason(), 'schedule-batch')

  const afterArm = changes.length
  assert.deepEqual(store.scheduleBatch('b1', 7000), ['a', 'b'])
  assert.equal(changes.length, afterArm, 're-arming the same instant commits nothing')

  assert.deepEqual(store.scheduleBatch('b1', null), ['a', 'b'])
  assert.equal(store.batchSchedule('b1'), null)
  assert.equal(lastReason(), 'unschedule-batch')
  const afterClear = changes.length
  assert.deepEqual(store.scheduleBatch('b1', null), ['a', 'b'])
  assert.equal(changes.length, afterClear, 'clearing an unarmed batch commits nothing')

  assert.deepEqual(store.scheduleBatch('b4', 7000), [], 'an empty batch has nothing to arm')
  assert.deepEqual(store.scheduleBatch('missing', 7000), [])
  assert.equal(changes.length, afterClear)

  assert.deepEqual(store.scheduleBatch('b2', 'not-a-time'), ['d', 'e'], 'a nonsense time clears')
  assert.deepEqual(store.items('s1', 'b2').map((item) => item.sendAt), [null, null])
  assert.equal(store.batchSchedule('b2'), null)
})

test('deleting a batch parks the active selection on a sibling and drops its picture budget', () => {
  const { store, changes, lastReason } = makeStore()
  const first = store.ensureBatch('s1').id
  store.addItem('in first', 's1', [picture('imgA', 'AAAA')])
  const second = store.createBatch('s1', 'second')
  store.addItem('in second', 's1', [picture('imgB', 'BBBBBBBB')])
  const third = store.createBatch('s1', 'third')
  store.addItem('in third', 's1', [picture('imgC', 'CCCC')])
  const fourth = store.createBatch('s1', 'fourth')
  store.addItem('in fourth', 's1', [picture('imgD', 'DDDDDD')])
  const elsewhere = store.ensureBatch('s2').id
  store.addItem('elsewhere', 's2', [picture('imgE', 'EEEEEEEE')])

  assert.equal(store.imageChars(), 4 + 8 + 4 + 6 + 8)

  // Deleting a batch that is not active leaves the selection and other sessions alone.
  store.setActiveBatch(second)
  store.deleteBatch(first)
  assert.equal(store.activeBatch('s1').id, second)
  assert.deepEqual(store.batches('s1').map((batch) => batch.id), [second, third, fourth])
  assert.equal(store.imageChars(), 30 - 4, 'the removed entry no longer counts toward the budget')
  assert.deepEqual(store.items('s2').map((item) => item.text), ['elsewhere'])
  assert.equal(lastReason(), 'batch-delete')

  // Deleting the active middle batch prefers an earlier sibling.
  store.setActiveBatch(third)
  store.deleteBatch(third)
  assert.equal(store.activeBatch('s1').id, second, 'the earlier sibling wins over the later one')
  assert.equal(store.imageChars(), 22)

  // Deleting the active last batch falls back to the earlier sibling too.
  store.setActiveBatch(fourth)
  store.deleteBatch(fourth)
  assert.equal(store.activeBatch('s1').id, second)
  assert.equal(store.imageChars(), 16)

  // Deleting the final batch of a session clears the selection and leaves other sessions be.
  store.setActiveBatch(second)
  store.deleteBatch(second)
  assert.equal(store.getSnapshot().activeBatchId, '')
  assert.equal(store.activeBatch('s1'), undefined)
  assert.deepEqual(store.items('s1'), [])
  assert.equal(store.imageChars(), 8, 'only the other session picture remains')
  assert.equal(store.items('s2').length, 1)

  const quiet = changes.length
  store.deleteBatch('missing')
  assert.equal(changes.length, quiet, 'deleting an unknown batch is a no-op')
  assert.equal(store.sessionOfBatch(elsewhere), 's2')

  // An active first batch falls back to the only later sibling.
  const solo = makeStore()
  const x = solo.store.ensureBatch('s1').id
  const y = solo.store.createBatch('s1', 'y')
  solo.store.setActiveBatch(x)
  solo.store.deleteBatch(x)
  assert.equal(solo.store.activeBatch('s1').id, y, 'with no earlier sibling, the later one takes over')
  solo.store.deleteBatch(y)
  assert.equal(solo.store.getSnapshot().activeBatchId, '')
})

test('terminal statuses end a schedule while releaseSending and requeue keep rows sendable', () => {
  const { store, changes, lastReason } = makeStore()
  const a = store.addItem('a', 'session-a')
  const b = store.addItem('b', 'session-a')
  store.scheduleItem(a, 5000)
  store.scheduleItem(b, 6000)

  store.setItemStatus(a, STATUS_SENDING)
  assert.equal(store.items('session-a')[0].sendAt, 5000, 'an in-flight row keeps the time it was armed for')

  store.setItemStatus(a, STATUS_FAILED, 'sendFailed')
  assert.equal(store.items('session-a')[0].sendAt, null, 'a terminal failure drops the schedule')
  assert.equal(store.items('session-a')[0].error, 'sendFailed')

  store.scheduleItem(a, 7000)
  store.setItemStatus(a, STATUS_PENDING, 'ignored')
  assert.equal(store.items('session-a')[0].sendAt, 7000, 'a non-terminal status keeps the schedule')
  assert.equal('error' in store.items('session-a')[0], false, 'an error only sticks to a failed status')

  const quiet = changes.length
  store.setItemStatus('missing', STATUS_SENT)
  assert.equal(changes.length, quiet, 'an unknown id is a no-op')

  // releaseSending revives in-flight rows without losing their schedules.
  assert.equal(store.items('session-a')[1].sendAt, 6000)
  store.setItemStatus(b, STATUS_SENDING)
  store.releaseSending()
  assert.equal(store.items('session-a')[1].status, STATUS_PENDING)
  assert.equal(store.items('session-a')[1].sendAt, 6000, 'a released row stays armed')
  const afterRelease = changes.length
  store.releaseSending()
  assert.equal(changes.length, afterRelease, 'nothing in flight means no commit')

  // Putting a row back in line clears its timer and appends it at the end.
  store.scheduleItem(a, 8000)
  store.requeueItem(a)
  assert.deepEqual(store.items('session-a').map((item) => item.id), [b, a])
  assert.deepEqual(store.items('session-a').map((item) => item.order), [0, 1])
  assert.equal(store.items('session-a')[1].sendAt, null, 'a requeued row must not fire on its old timer')
  assert.equal(store.items('session-a')[1].status, STATUS_PENDING)
  assert.equal(lastReason(), 'requeue')
})

test('edits that would leave the document unchanged commit nothing', () => {
  const { store, changes, lastReason } = makeStore()
  const batch = store.ensureBatch('session-a').id
  const fileOne = { id: 'f1', name: 'a.txt', size: 3, mediaType: 'text/plain' }
  const id = store.addItem('caption', 'session-a', [picture('img1', 'AAAA')], [fileOne])

  store.renameBatch(batch, 'named')
  assert.equal(lastReason(), 'rename')
  const quiet = changes.length

  // Accepting the rename box as it opened hands back the label it already shows;
  // the trimmed result is the name the batch already has.
  store.renameBatch(batch, 'named')
  store.renameBatch(batch, '  named  ')
  store.renameBatch('missing', 'anything')
  // A refused picture list, a repeated file id, and an unknown entry id add nothing.
  store.attachImages('missing', [picture('imgX', 'AAAA')])
  store.attachFiles(id, [fileOne])
  store.attachFiles(id, [{ ...fileOne, name: 'renamed.txt' }])
  store.attachFiles('missing', [{ id: 'f9', name: 'b.txt', size: 1, mediaType: 'text/plain' }])
  // Writing the same text, or blank text onto a caption-less entry with no attachments.
  store.setItemText(id, 'caption')
  store.setItemText('missing', 'x')
  assert.equal(changes.length, quiet, 'none of these writes changes the document')

  // The caps are what make an attachment a no-op: normalization drops the ninth
  // picture and the ninth file, so there is nothing to store.
  const pictures = Array.from({ length: 8 }, (_value, index) => picture(`c${index}`, 'AAAA'))
  const files = Array.from({ length: 8 }, (_value, index) => ({ id: `cf${index}`, name: `f${index}.txt`, size: 1, mediaType: 'text/plain' }))
  const capped = store.addItem('', 'session-a', pictures, files)
  const cappedQuiet = changes.length
  store.attachImages(capped, [picture('c9', 'AAAA')])
  store.attachFiles(capped, [{ id: 'cf9', name: 'f9.txt', size: 1, mediaType: 'text/plain' }])
  assert.equal(changes.length, cappedQuiet, 'an entry at its attachment cap is left alone')

  // A write that does change something still commits exactly once each.
  const before = changes.length
  store.setItemText(id, 'edited')
  store.renameBatch(batch, 'changed')
  store.attachImages(id, [picture('img2', 'BBBB')])
  store.attachFiles(id, [{ id: 'f2', name: 'b.txt', size: 1, mediaType: 'text/plain' }])
  assert.equal(changes.length, before + 4, 'real edits still reach subscribers')
  assert.equal(lastReason(), 'edit')
  const row = store.items('session-a')[0]
  assert.equal(row.text, 'edited')
  assert.deepEqual(row.images.map((image) => image.id), ['img1', 'img2'])
  assert.deepEqual(row.files.map((file) => file.id), ['f1', 'f2'])
})

test('subscriptions fire once per real change, stop on dispose, and no-op calls stay silent', () => {
  const { store, changes, lastReason } = makeStore()
  store.ensureBatch('session-a')
  let firstCalls = 0
  let secondCalls = 0
  const disposeFirst = store.subscribe(() => { firstCalls += 1 })
  store.subscribe(() => { secondCalls += 1 })

  const id = store.addItem('one', 'session-a')
  assert.equal(firstCalls, 1)
  assert.equal(secondCalls, 1)
  assert.equal(lastReason(), 'add')

  disposeFirst()
  store.setItemText(id, 'edited')
  assert.equal(firstCalls, 1, 'a disposed listener is never called again')
  assert.equal(secondCalls, 2)
  assert.equal(lastReason(), 'edit')

  const quiet = [firstCalls, secondCalls, changes.length]
  store.deleteItem('missing')
  store.deleteBatch('missing')
  store.setItemStatus('missing', STATUS_SENT)
  store.scheduleItem('missing', 1000)
  store.setItemText('missing', 'x')
  store.requeueItem('missing')
  store.attachImages(id, [])
  store.attachFiles(id, [])
  store.setPasteMode('ask')
  store.setPanelOpen(false)
  store.setPanelPosition(null, null)
  store.setActiveBatch('missing')
  store.moveItem(id, 0)
  store.releaseSending()
  assert.deepEqual([firstCalls, secondCalls, changes.length], quiet, 'none of these changes the document')

  // replaceDocument announces a load, replaces the whole document, and revives
  // an interrupted send while keeping its schedule.
  store.replaceDocument({
    version: SCHEMA_VERSION,
    batches: [{ id: 'b9', sessionId: 's9', name: 'restored', order: 0, createdAt: 1 }],
    items: [{ id: 'r1', batchId: 'b9', text: 'half sent', order: 0, status: STATUS_SENDING, sendAt: 5000 }],
    activeBatchId: 'b9',
  })
  assert.equal(lastReason(), 'load')
  assert.equal(secondCalls, 3)
  assert.deepEqual(store.items('session-a'), [], 'the old session entries are gone with the old document')
  const restored = store.items('s9')[0]
  assert.equal(restored.id, 'r1')
  assert.equal(restored.status, STATUS_PENDING, 'an interrupted send comes back as pending')
  assert.equal(restored.sendAt, 5000, 'the schedule survives the reload')
  assert.deepEqual(JSON.parse(store.toJSON()).items.map((item) => item.id), ['r1'])
  assert.equal(JSON.parse(store.toJSON()).batches[0].name, 'restored')
})
