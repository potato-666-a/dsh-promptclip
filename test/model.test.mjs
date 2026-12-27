import assert from 'node:assert/strict'
import test from 'node:test'
import {
  PANEL_HEIGHT, PANEL_WIDTH, RETRY_TIMES, SCHEMA_VERSION, STATUS_FAILED, STATUS_PENDING, STATUS_SENDING, STATUS_SENT,
  batchesOfSession, createEmptyState, dueItemsOfSession, itemHasContent, itemsOfBatch, normalizeState, parseState,
  isRetryableFailure, normalizeRetry, pendingCount, retryBudget, scheduledOfSession, serialize,
  historyOfSession, historyOutcome, isHistoryItem,
} from '../src/client/model.js'

/** One valid batch row for the fixtures. */
const batchRow = (id, sessionId, name = '') => ({ id, sessionId, name, order: 0, createdAt: 1 })

test('a fresh document starts with no batches until a session stashes something', () => {
  const state = createEmptyState(1000, 's1')
  assert.equal(state.version, SCHEMA_VERSION)
  assert.deepEqual(state.batches, [])
  assert.deepEqual(state.items, [])
  assert.equal(state.activeBatchId, '')
  assert.equal(state.panel.open, false)
})

test('normalization drops unknown, malformed, and orphaned entries', () => {
  const raw = {
    version: 999,
    batches: [
      batchRow('b1', 's1', 'first'),
      batchRow('b1', 's1', 'duplicate'),
      batchRow('b2', ''),
      { nope: true },
    ],
    items: [
      { id: 'a', batchId: 'b1', text: 'one', order: 2, status: STATUS_PENDING },
      { id: 'a', batchId: 'b1', text: 'duplicated id', order: 3 },
      { id: 'b', batchId: 'missing', text: 'orphan', order: 1 },
      { id: 'c', batchId: 'b1', order: 1 },
      { id: 'd', batchId: 'b1', text: 'bad status', order: 0, status: 'exploded' },
    ],
    activeBatchId: 'missing',
    panel: { open: 'yes', x: 'left' },
  }
  const { state: normalized } = normalizeState(raw, { now: 5, newId: () => 'generated' })
  assert.equal(normalized.version, SCHEMA_VERSION)
  assert.deepEqual(normalized.batches.map((batch) => batch.id), ['b1'])
  assert.equal(normalized.batches[0].sessionId, 's1')
  assert.equal(normalized.batches[0].name, 'first')
  assert.deepEqual(normalized.items.map((item) => item.id), ['d', 'a'])
  assert.deepEqual(normalized.items.map((item) => item.order), [0, 1])
  assert.equal(normalized.items[1].status, STATUS_PENDING)
  assert.equal(normalized.activeBatchId, 'b1')
  assert.deepEqual(normalized.panel, { open: false, x: null, y: null, w: null, h: null })
})

test('batches saved before the per-session split are dropped, not resurrected', () => {
  const { state: normalized } = normalizeState({
    batches: [{ id: 'legacy', name: 'old', order: 0, createdAt: 1 }],
    items: [{ id: 'a', batchId: 'legacy', text: 'x', order: 0, status: STATUS_PENDING }],
    activeBatchId: 'legacy',
    panel: {},
  })
  assert.deepEqual(normalized.batches, [])
  assert.deepEqual(normalized.items, [])
  assert.equal(normalized.activeBatchId, '')
})

test('a failure reason survives normalization only for failed entries', () => {
  const { state: normalized } = normalizeState({
    batches: [batchRow('b1', 's1')],
    items: [
      { id: 'a', batchId: 'b1', text: 'x', order: 0, status: STATUS_FAILED, error: 'sendFailed' },
      { id: 'b', batchId: 'b1', text: 'y', order: 1, status: STATUS_SENT, error: 'stale' },
    ],
    activeBatchId: 'b1',
    panel: {},
  })
  assert.equal(normalized.items[0].error, 'sendFailed')
  assert.equal(normalized.items[1].error, undefined)
})

test('parseState recovers from broken text', () => {
  const broken = parseState('{not json')
  assert.equal(broken.recoverable, false)
  assert.deepEqual(broken.state.batches, [])
  const roundTrip = parseState(JSON.stringify(serialize(createEmptyState(7))))
  assert.equal(roundTrip.recoverable, true)
})

test('serialize keeps a stable key set and drops runtime-only fields', () => {
  const state = createEmptyState(1)
  state.batches.push({ ...batchRow('b1', 's1'), id: 'b1', sessionId: 's1', icon: 'ignored' })
  state.items.push({ id: 'a', batchId: 'b1', text: 'x', order: 0, status: STATUS_SENT, transient: true })
  const document = serialize(state)
  assert.deepEqual(Object.keys(document), ['version', 'batches', 'items', 'activeBatchId', 'panel', 'button', 'paste', 'retry'])
  assert.deepEqual(Object.keys(document.batches[0]), ['id', 'sessionId', 'name', 'order', 'createdAt'])
  assert.deepEqual(Object.keys(document.items[0]), ['id', 'batchId', 'text', 'order', 'status', 'sendAt'])
  assert.equal(document.items[0].sendAt, null, 'a missing schedule persists as an explicit null')
  assert.deepEqual(document.button, { dx: 0, dy: 0 })
  assert.deepEqual(document.paste, { mode: 'ask' })
  assert.deepEqual(document.retry, { enabled: false, times: RETRY_TIMES.default })
})

test('a schedule round-trips and is dropped once the entry is sent', () => {
  const raw = {
    version: 2,
    batches: [{ id: 'b1', sessionId: 's1', name: '', order: 0, createdAt: 1 }],
    items: [
      { id: 'a', batchId: 'b1', text: 'later', order: 0, status: STATUS_PENDING, sendAt: 1797203100000 },
      { id: 'b', batchId: 'b1', text: 'gone', order: 1, status: STATUS_SENT, sendAt: 1797203100000 },
      { id: 'c', batchId: 'b1', text: 'junk', order: 2, status: STATUS_PENDING, sendAt: 'soon' },
    ],
    activeBatchId: 'b1',
  }
  const { state } = normalizeState(raw)
  assert.equal(state.items[0].sendAt, 1797203100000)
  assert.equal(state.items[1].sendAt, null, 'a sent entry never keeps a schedule')
  assert.equal(state.items[2].sendAt, null, 'nonsense is dropped, not trusted')
  assert.equal(serialize(state).items[0].sendAt, 1797203100000)
})

test('due items are the pending ones whose time has come, earliest first', () => {
  const state = createEmptyState(1)
  state.batches.push({ ...batchRow('b1', 's1'), id: 'b1', sessionId: 's1' })
  state.items.push(
    { id: 'late', batchId: 'b1', text: 'late', order: 0, status: STATUS_PENDING, sendAt: 3000 },
    { id: 'early', batchId: 'b1', text: 'early', order: 1, status: STATUS_PENDING, sendAt: 1000 },
    { id: 'future', batchId: 'b1', text: 'future', order: 2, status: STATUS_PENDING, sendAt: 9000 },
    { id: 'done', batchId: 'b1', text: 'done', order: 3, status: STATUS_SENT, sendAt: 500 },
    { id: 'loose', batchId: 'b1', text: 'loose', order: 4, status: STATUS_PENDING, sendAt: null },
  )
  assert.deepEqual(dueItemsOfSession(state, 's1', 4000).map((item) => item.id), ['early', 'late'])
  assert.deepEqual(dueItemsOfSession(state, 's1', 0).map((item) => item.id), [])
  assert.deepEqual(scheduledOfSession(state, 's1').map((item) => item.id), ['early', 'late', 'future'])
  assert.deepEqual(dueItemsOfSession(state, 'other', 4000), [], 'another session owns nothing here')
})

test('the toggle nudge survives normalization and rejects nonsense', () => {
  const base = { batches: [], items: [], activeBatchId: '', panel: {} }
  assert.deepEqual(normalizeState({ ...base, button: { dx: -40, dy: 12 } }).state.button, { dx: -40, dy: 12 })
  assert.deepEqual(normalizeState({ ...base, button: { dx: 'left', dy: Number.NaN } }).state.button, { dx: 0, dy: 0 })
  assert.deepEqual(normalizeState({ ...base, button: { dx: -99999, dy: 99999 } }).state.button, { dx: -2000, dy: 2000 })
  assert.deepEqual(normalizeState(base).state.button, { dx: 0, dy: 0 })
})

test('batches and pending counts are scoped to one session', () => {
  const state = createEmptyState(1)
  state.batches.push(batchRow('b1', 's1'), batchRow('b2', 's2'))
  state.items.push(
    { id: 'a', batchId: 'b1', text: 'one', order: 0, status: STATUS_PENDING },
    { id: 'b', batchId: 'b2', text: 'two', order: 0, status: STATUS_PENDING },
    { id: 'c', batchId: 'b1', text: 'three', order: 1, status: STATUS_SENT },
  )
  assert.deepEqual(batchesOfSession(state, 's1').map((batch) => batch.id), ['b1'])
  assert.deepEqual(batchesOfSession(state, 's2').map((batch) => batch.id), ['b2'])
  assert.deepEqual(batchesOfSession(state, 's3'), [])
  assert.deepEqual(itemsOfBatch(state, 'b1').map((item) => item.id), ['a', 'c'])
  assert.equal(pendingCount(state, 's1'), 1)
  assert.equal(pendingCount(state, 's2'), 1)
  assert.equal(pendingCount(state), 2)
})

test('a picture survives a save and load, and a broken one is dropped alone', () => {
  const image = { id: 'img1', mediaType: 'image/png', data: 'QUJD', name: 'a.png', width: 640, height: 480 }
  const raw = {
    version: SCHEMA_VERSION,
    batches: [{ id: 'b1', sessionId: 's1', name: '', order: 0, createdAt: 1 }],
    items: [
      { id: 'a', batchId: 'b1', text: 'look at this', order: 0, status: STATUS_PENDING, images: [image] },
      { id: 'b', batchId: 'b1', text: 'damaged', order: 1, status: STATUS_PENDING, images: [{ id: 'x' }, image] },
      { id: 'c', batchId: 'b1', text: '', order: 2, status: STATUS_PENDING, images: [image] },
      { id: 'd', batchId: 'b1', text: '', order: 3, status: STATUS_PENDING, images: [] },
    ],
  }
  const { state } = normalizeState(raw)
  assert.deepEqual(state.items.map((item) => item.id), ['a', 'b', 'c'], 'an entry with nothing to send is dropped')
  assert.deepEqual(state.items[0].images, [image])
  assert.equal(state.items[1].images.length, 1, 'only the unusable picture is lost')
  assert.equal(state.items[2].text, '', 'a caption-less screenshot is a real entry')
  assert.deepEqual(serialize(state).items[0].images, [image])
  assert.equal('images' in serialize(state).items[1], true, 'the picture that did survive is persisted')
})

test('an entry counts as content when it has text or a picture', () => {
  const image = { id: 'i', mediaType: 'image/png', data: 'QUJD' }
  assert.equal(itemHasContent({ text: 'hi' }), true)
  assert.equal(itemHasContent({ text: '   ' }), false)
  assert.equal(itemHasContent({ text: '', images: [image] }), true)
  assert.equal(itemHasContent({ text: '', images: [] }), false)
  assert.equal(itemHasContent({}), false)
  assert.equal(itemHasContent(undefined), false)
})

test('a text-only document serializes exactly as it did before pictures existed', () => {
  const state = normalizeState({
    batches: [{ id: 'b1', sessionId: 's1', name: '', order: 0, createdAt: 1 }],
    items: [{ id: 'a', batchId: 'b1', text: 'plain', order: 0, status: STATUS_PENDING }],
    activeBatchId: 'b1',
  }).state
  const row = serialize(state).items[0]
  assert.deepEqual(Object.keys(row), ['id', 'batchId', 'text', 'order', 'status', 'sendAt'])
})

test('an entry is content when it has a file, and only then', () => {
  const file = { id: 'f_1', name: 'notes.txt', size: 12, mediaType: 'text/plain' }
  assert.equal(itemHasContent({ text: '', files: [file] }), true, 'a file alone is sendable')
  assert.equal(itemHasContent({ text: '   ', files: [] }), false)
  assert.equal(itemHasContent({ text: '', images: [], files: [file] }), true)
})

test('a file record survives normalization and is persisted as a record only', () => {
  const raw = {
    batches: [batchRow('b1', 's1')],
    items: [
      { id: 'a', batchId: 'b1', text: 'see attached', order: 0, status: STATUS_PENDING,
        files: [{ id: 'f_1', name: 'notes.txt', size: 12, mediaType: 'text/plain', data: 'SHOULD NOT SURVIVE' }] },
      { id: 'b', batchId: 'b1', text: '', order: 1, status: STATUS_PENDING,
        files: [{ id: 'f_2', name: 'only-a-file.bin', size: 5 }] },
      { id: 'c', batchId: 'b1', text: '', order: 2, status: STATUS_PENDING,
        files: [{ id: 'f_3' }, null, 'nope'] },
    ],
    activeBatchId: 'b1',
  }
  const { state } = normalizeState(raw)
  assert.deepEqual(state.items.map((item) => item.id), ['a', 'b'], 'a file with no name leaves nothing to send')

  assert.deepEqual(state.items[0].files, [{ id: 'f_1', name: 'notes.txt', size: 12, mediaType: 'text/plain' }])
  assert.equal('data' in state.items[0].files[0], false, 'no bytes are kept in the document')
  assert.equal(state.items[1].text, '', 'a file with no caption is a real entry')

  const rows = serialize(state).items
  assert.deepEqual(rows[0].files, [{ id: 'f_1', name: 'notes.txt', size: 12, mediaType: 'text/plain' }])
  assert.deepEqual(rows[1].files, [{ id: 'f_2', name: 'only-a-file.bin', size: 5 }],
    'an empty media type is left out of the stored row')
})

test('an entry with no file writes no files key at all', () => {
  const state = normalizeState({
    batches: [batchRow('b1', 's1')],
    items: [{ id: 'a', batchId: 'b1', text: 'plain', order: 0, status: STATUS_PENDING }],
    activeBatchId: 'b1',
  }).state
  assert.equal('files' in serialize(state).items[0], false, 'the stored row stays exactly as before')
})

test('a resized panel size is remembered, clamped, and can be forgotten', () => {
  const sized = normalizeState({ panel: { open: true, x: 10, y: 20, w: 640, h: 520 } }).state
  assert.deepEqual(sized.panel, { open: true, x: 10, y: 20, w: 640, h: 520 })
  assert.deepEqual(serialize(sized).panel, { open: true, x: 10, y: 20, w: 640, h: 520 })

  // No size stored → the automatic one, which is what null means.
  const automatic = normalizeState({ panel: { open: true, x: 10, y: 20 } }).state
  assert.equal(automatic.panel.w, null)
  assert.equal(automatic.panel.h, null)

  // A hand-edited document cannot open a panel one pixel wide or off the screen.
  const clamped = normalizeState({ panel: { w: 10, h: 99999 } }).state.panel
  assert.equal(clamped.w, PANEL_WIDTH.min, 'too narrow is raised to the floor')
  assert.equal(clamped.h, PANEL_HEIGHT.max, 'too tall is cut to the ceiling')
  const wide = normalizeState({ panel: { w: 99999, h: -5 } }).state.panel
  assert.equal(wide.w, PANEL_WIDTH.max)
  assert.equal(wide.h, PANEL_HEIGHT.min)

  // Junk is the automatic size, not a crash.
  const junk = normalizeState({ panel: { w: 'wide', h: Number.NaN } }).state.panel
  assert.equal(junk.w, null)
  assert.equal(junk.h, null)
})

test('auto-retry defaults off with two extra attempts and survives a round-trip', () => {
  const fresh = createEmptyState(1)
  assert.deepEqual(fresh.retry, { enabled: false, times: RETRY_TIMES.default })
  assert.equal(retryBudget(fresh), 0, 'off means no retries at all')

  const optedIn = normalizeState({ ...fresh, retry: { enabled: true, times: 4 } }).state
  assert.deepEqual(optedIn.retry, { enabled: true, times: 4 })
  assert.equal(retryBudget(optedIn), 4)
  assert.deepEqual(parseState(JSON.stringify(serialize(optedIn))).state.retry, { enabled: true, times: 4 })
})

test('a retry preference from an older document is added on load and bad values are repaired', () => {
  const legacy = { version: 3, batches: [], items: [], activeBatchId: '', panel: {}, button: {}, paste: { mode: 'ask' } }
  const loaded = normalizeState(legacy)
  assert.deepEqual(loaded.state.retry, { enabled: false, times: RETRY_TIMES.default })
  assert.equal(loaded.changed, false, 'a document that only lacks the optional section projects to the same defaults')
  assert.equal(normalizeState(loaded.state).changed, false, 'a normalized document no longer reports a change')

  assert.deepEqual(normalizeRetry({ enabled: 'yes', times: 2 }), { enabled: false, times: 2 }, 'only true turns it on')
  assert.deepEqual(normalizeRetry({ enabled: true, times: 999 }), { enabled: true, times: RETRY_TIMES.max })
  assert.deepEqual(normalizeRetry({ enabled: true, times: -4 }), { enabled: true, times: RETRY_TIMES.min })
  assert.deepEqual(normalizeRetry({ enabled: true, times: 2.6 }), { enabled: true, times: 3 }, 'fractional counts round to whole attempts')
  assert.deepEqual(normalizeRetry({ enabled: true, times: Number.NaN }), { enabled: true, times: RETRY_TIMES.default })
  assert.deepEqual(normalizeRetry('garbage'), { enabled: false, times: RETRY_TIMES.default })
})

test('only transient failures are worth retrying; permanent refusals are not', () => {
  for (const reason of ['sendFailed', 'timeout', 'writeFailed']) {
    assert.equal(isRetryableFailure(reason), true, `${reason} is retryable`)
  }
  for (const reason of ['filesUnsupported', 'fileMissing', 'imagesUnsupported', 'noComposer', 'scheduleMissed', 'unavailable', '', undefined, null, 42]) {
    assert.equal(isRetryableFailure(reason), false, `${String(reason)} is not retryable`)
  }
})

test('send history includes every attempted or terminal entry across the session, newest first', () => {
  const state = createEmptyState(1)
  state.batches.push(
    { id: 'b1', sessionId: 's1', name: '第一批', order: 0, createdAt: 1 },
    { id: 'b2', sessionId: 's1', name: '', order: 1, createdAt: 2 },
    { id: 'b3', sessionId: 's2', name: '', order: 0, createdAt: 3 },
  )
  state.items.push(
    { id: 'stashed', batchId: 'b1', text: '从未尝试', order: 0, status: STATUS_PENDING, sendAt: null },
    { id: 'legacy-sent', batchId: 'b1', text: '旧已发', order: 1, status: STATUS_SENT, sendAt: null },
    { id: 'failed', batchId: 'b1', text: '失败', order: 2, status: STATUS_FAILED, sendAt: null, attempts: 2, queuedAt: 100, lastAttemptAt: 200, error: 'sendFailed' },
    { id: 'sent', batchId: 'b2', text: '重试后成功', order: 0, status: STATUS_SENT, sendAt: null, attempts: 3, queuedAt: 300, lastAttemptAt: 400 },
    { id: 'waiting', batchId: 'b2', text: '等重试', order: 1, status: STATUS_PENDING, sendAt: 5000, attempts: 1, queuedAt: 500, lastAttemptAt: 500 },
    { id: 'other-session', batchId: 'b3', text: '别的会话', order: 0, status: STATUS_SENT, sendAt: null },
  )

  assert.equal(isHistoryItem(state.items[0]), false, 'a never-attempted pending entry is not history')
  assert.deepEqual(historyOfSession(state, 's1').map((item) => item.id), ['waiting', 'sent', 'failed', 'legacy-sent'],
    'session-wide, newest activity first, legacy rows keep order')
  assert.deepEqual(historyOfSession(state, 's2').map((item) => item.id), ['other-session'], 'another session is isolated')
  assert.deepEqual(historyOfSession(state, 'nobody'), [])

  assert.equal(historyOutcome(state.items[0]), 'interrupted')
  assert.equal(historyOutcome(state.items[1]), 'sent')
  assert.equal(historyOutcome(state.items[2]), 'failed')
  assert.equal(historyOutcome(state.items[3]), 'sent')
  assert.equal(historyOutcome(state.items[4]), 'waiting')
  assert.equal(historyOutcome({ status: STATUS_SENDING, attempts: 1 }), 'sending')
  assert.equal(historyOutcome({ status: STATUS_SENDING, attempts: 2 }), 'retrying')
  assert.equal(historyOutcome({ status: STATUS_FAILED, stopped: true, error: 'sendFailed' }), 'stopped')
  assert.equal(historyOutcome({ status: STATUS_FAILED, error: 'scheduleMissed' }), 'missed')
  assert.equal(historyOutcome({ status: STATUS_PENDING, attempts: 1, sendAt: null }), 'interrupted')
})

test('the history trail survives normalization and serialization, while bad values are dropped', () => {
  const raw = {
    version: 3,
    batches: [{ id: 'b1', sessionId: 's1', name: '', order: 0, createdAt: 1 }],
    items: [
      { id: 'ok', batchId: 'b1', text: 'ok', order: 0, status: STATUS_SENT, attempts: 2, queuedAt: 100, lastAttemptAt: 200, stopped: true },
      { id: 'stopped', batchId: 'b1', text: 'stop', order: 1, status: STATUS_FAILED, error: 'sendFailed', attempts: 1, queuedAt: 100, lastAttemptAt: 150, stopped: true },
      { id: 'junk', batchId: 'b1', text: 'junk', order: 2, status: STATUS_PENDING, attempts: -3, queuedAt: 'soon', lastAttemptAt: null, stopped: true },
      { id: 'legacy', batchId: 'b1', text: 'legacy', order: 3, status: STATUS_SENT },
    ],
    activeBatchId: 'b1',
  }
  const { state: normalized } = normalizeState(raw)
  const byId = Object.fromEntries(normalized.items.map((item) => [item.id, item]))
  assert.equal(byId.ok.attempts, 2)
  assert.equal(byId.ok.queuedAt, 100)
  assert.equal(byId.ok.lastAttemptAt, 200)
  assert.equal('stopped' in byId.ok, false, 'a sent entry never keeps a Stop marker')
  assert.equal(byId.stopped.stopped, true)
  assert.equal('attempts' in byId.junk, false, 'negative attempts are dropped')
  assert.equal('queuedAt' in byId.junk, false, 'non-numeric timestamps are dropped')
  assert.equal('stopped' in byId.junk, false, 'only a failed row can carry stopped')
  assert.equal('attempts' in byId.legacy, false, 'an older sent row needs no trail to belong to history')
  assert.deepEqual(historyOfSession(normalized, 's1').map((item) => item.id), ['ok', 'stopped', 'legacy'],
    'legacy sent rows still appear in history; a pending row with dropped junk attempts does not')

  const persisted = serialize(normalized)
  const persistedById = Object.fromEntries(persisted.items.map((item) => [item.id, item]))
  assert.deepEqual(
    Object.keys(persistedById.stopped),
    ['id', 'batchId', 'text', 'order', 'status', 'sendAt', 'error', 'attempts', 'queuedAt', 'lastAttemptAt', 'stopped'],
    'history fields follow the base fields in a stable order',
  )
  assert.deepEqual(Object.keys(persistedById.legacy), ['id', 'batchId', 'text', 'order', 'status', 'sendAt'],
    'an untouched legacy row keeps its exact key set')
  assert.equal(persistedById.stopped.stopped, true)

  const roundTrip = parseState(JSON.stringify(persisted)).state
  assert.deepEqual(
    historyOfSession(roundTrip, 's1').map((item) => [item.id, historyOutcome(item), item.attempts ?? 0]),
    [['ok', 'sent', 2], ['stopped', 'stopped', 1], ['legacy', 'sent', 0]],
    'history and its outcomes survive a save/load round-trip',
  )
})
