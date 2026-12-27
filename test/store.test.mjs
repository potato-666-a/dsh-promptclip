import assert from 'node:assert/strict'
import test from 'node:test'
import { PANEL_HEIGHT, PANEL_WIDTH, STATUS_FAILED, STATUS_PENDING, STATUS_SENDING, STATUS_SENT } from '../src/client/model.js'
import { createPromptClipStore } from '../src/client/store.js'

/** Session used by the fixtures. */
const SESSION = 'session-a'

/** @returns {object} store with a deterministic id factory and a recorded change log. */
function makeStore(options = {}) {
  let counter = 0
  const changes = []
  const store = createPromptClipStore({
    initial: options.initial,
    newId: (prefix) => `${prefix}${++counter}`,
    onChange: (state, reason) => changes.push({ reason, items: state.items.length }),
  })
  return { store, changes }
}

test('add, edit, delete, and reorder keep a dense order', () => {
  const { store, changes } = makeStore()
  assert.deepEqual(store.items(SESSION), [])
  assert.equal(store.activeBatch(SESSION), undefined)

  const a = store.addItem('  first  ', SESSION)
  const b = store.addItem('second', SESSION)
  const c = store.addItem('third', SESSION)
  assert.equal(store.addItem('   ', SESSION), undefined)
  assert.equal(store.items(SESSION).length, 3)
  assert.equal(store.items(SESSION)[0].text, 'first')
  assert.equal(store.batches(SESSION).length, 1)

  store.moveItem(c, 0)
  assert.deepEqual(store.items(SESSION).map((item) => item.text), ['third', 'first', 'second'])
  assert.deepEqual(store.items(SESSION).map((item) => item.order), [0, 1, 2])

  store.moveItem(a, 99)
  assert.deepEqual(store.items(SESSION).map((item) => item.id), [c, b, a])
  assert.deepEqual(store.items(SESSION).map((item) => item.order), [0, 1, 2])

  store.setItemText(a, 'first edited')
  assert.equal(store.items(SESSION)[2].text, 'first edited')
  store.setItemText(a, '   ')
  assert.equal(store.items(SESSION)[2].text, 'first edited')

  store.deleteItem(b)
  assert.deepEqual(store.items(SESSION).map((item) => item.id), [c, a])
  assert.deepEqual(store.items(SESSION).map((item) => item.order), [0, 1])
  assert.deepEqual(changes.map((change) => change.reason), [
    'batch', 'add', 'add', 'add', 'move', 'move', 'edit', 'delete',
  ])
})

test('a reorder counts the rows the panel lists, not the sent ones it hides', () => {
  const { store } = makeStore()
  const a = store.addItem('a', SESSION)
  const b = store.addItem('b', SESSION)
  const c = store.addItem('c', SESSION)
  // `a` has been sent and now sits collapsed in its own bucket. The list the
  // user reorders is [b, c], so index 1 is `c` — not the batch index 1, which
  // is where `b` already was (that made every downward drag a silent no-op).
  store.setItemStatus(a, 'sent')
  store.moveItem(b, 1)
  assert.deepEqual(store.items(SESSION).map((item) => item.id), [a, c, b], 'b and c traded places')
  assert.deepEqual(store.items(SESSION).map((item) => item.order), [0, 1, 2])
  // The sent entry keeps its own slot in the batch order throughout.
  assert.equal(store.items(SESSION)[0].id, a)
  assert.equal(store.items(SESSION)[0].status, 'sent')

  // Dragging the last listed row to the top of the list works as well.
  store.moveItem(b, 0)
  assert.deepEqual(store.items(SESSION).map((item) => item.id), [a, b, c])

  // A sent row cannot be reordered at all: it is not in the list being dragged.
  store.moveItem(a, 2)
  assert.deepEqual(store.items(SESSION).map((item) => item.id), [a, b, c], 'nothing moved')
})

test('each session owns its own batch and entries', () => {
  const { store } = makeStore()
  const mine = store.addItem('mine', 'session-a')
  const theirs = store.addItem('theirs', 'session-b')
  assert.deepEqual(store.items('session-a').map((item) => item.id), [mine])
  assert.deepEqual(store.items('session-b').map((item) => item.id), [theirs])
  assert.equal(store.pendingCount('session-a'), 1)
  assert.notEqual(store.activeBatch('session-a').id, store.activeBatch('session-b').id)
  assert.equal(store.batches('session-c').length, 0)
  assert.deepEqual(store.items('session-c'), [])
})

test('a stopped send releases in-flight entries back to pending', () => {
  const { store } = makeStore()
  const id = store.addItem('one', SESSION)
  store.setItemStatus(id, STATUS_SENDING)
  assert.equal(store.items(SESSION)[0].status, STATUS_SENDING)
  store.releaseSending()
  assert.equal(store.items(SESSION)[0].status, STATUS_PENDING)
})

test('a failure keeps its reason and a retry clears it', () => {
  const { store } = makeStore()
  const id = store.addItem('one', SESSION)
  store.setItemStatus(id, STATUS_FAILED, 'sendFailed')
  assert.equal(store.items(SESSION)[0].error, 'sendFailed')
  store.setItemStatus(id, STATUS_SENDING)
  assert.equal(store.items(SESSION)[0].error, undefined)
  store.setItemStatus(id, STATUS_SENT)
  assert.equal(store.items(SESSION)[0].status, STATUS_SENT)
})

test('a document restored from storage revives interrupted sends', () => {
  const store = createPromptClipStore({
    newId: (prefix) => `${prefix}1`,
    initial: {
      version: 2,
      batches: [{ id: 'b1', sessionId: SESSION, name: '', order: 0, createdAt: 1 }],
      items: [{ id: 'i1', batchId: 'b1', text: 'x', order: 0, status: 'sending' }],
      activeBatchId: 'b1',
      panel: { open: true, x: 10, y: 20 },
    },
  })
  assert.equal(store.items(SESSION)[0].status, STATUS_PENDING)
  assert.equal(store.getSnapshot().panel.open, true)
})

test('panel state and batch rename round-trip through the document', () => {
  const { store } = makeStore()
  store.addItem('x', SESSION)
  store.setPanelOpen(true)
  store.setPanelPosition(12, 34)
  const batchId = store.activeBatch(SESSION).id
  store.renameBatch(batchId, '  first batch  ')
  const document = JSON.parse(store.toJSON())
  assert.deepEqual(document.panel, { open: true, x: 12, y: 34, w: null, h: null })
  assert.equal(document.batches[0].name, 'first batch')
  assert.equal(document.batches[0].sessionId, SESSION)
})

test('batches can be created, renamed, switched, and deleted with their entries', () => {
  const { store } = makeStore()
  const first = store.ensureBatch(SESSION).id
  const a = store.addItem('in first', SESSION)

  const second = store.createBatch(SESSION, '  第二批  ')
  assert.equal(store.batches(SESSION).length, 2)
  assert.equal(store.activeBatch(SESSION).id, second)
  assert.equal(store.activeBatch(SESSION).name, '第二批')
  assert.deepEqual(store.items(SESSION), [])

  const b = store.addItem('in second', SESSION)
  store.setActiveBatch(first)
  assert.deepEqual(store.items(SESSION).map((item) => item.text), ['in first'])

  store.renameBatch(first, '改过的')
  assert.equal(store.activeBatch(SESSION).name, '改过的')

  // Deleting the active batch parks the selection on a surviving sibling.
  store.renameBatch(second, '第二')
  store.setActiveBatch(second)
  store.deleteBatch(second)
  assert.deepEqual(store.batches(SESSION).map((batch) => batch.id), [first])
  assert.equal(store.activeBatch(SESSION).id, first)
  assert.deepEqual(store.items(SESSION).map((item) => item.id), [a])
  assert.equal(store.items(SESSION, second).length, 0)
  assert.equal(JSON.parse(store.toJSON()).items.some((item) => item.id === b), false)
})

test('"send every batch" walks batches and lines in display order', () => {
  const { store } = makeStore()
  const first = store.ensureBatch(SESSION).id
  const a = store.addItem('a', SESSION)
  const b = store.addItem('b', SESSION)
  const second = store.createBatch(SESSION, 'second')
  const c = store.addItem('c', SESSION)
  const d = store.addItem('d', SESSION)
  store.setActiveBatch(first)
  store.setItemStatus(a, STATUS_SENT)

  assert.deepEqual(store.pendingIds(SESSION), [b, c, d])
  assert.deepEqual(store.pendingIds(SESSION, second), [c, d])
  // Cross-session isolation: another Session sees nothing here.
  assert.deepEqual(store.pendingIds('session-b'), [])
})

test('a sent entry can be put back in line at the end of its batch', () => {
  const { store } = makeStore()
  const a = store.addItem('a', SESSION)
  const b = store.addItem('b', SESSION)
  store.setItemStatus(a, STATUS_SENT)
  store.setItemStatus(b, STATUS_SENDING)
  store.setItemStatus(b, STATUS_FAILED, 'sendFailed')
  store.requeueItem(a)
  store.requeueItem(b)

  const items = store.items(SESSION)
  assert.deepEqual(items.map((item) => item.text), ['a', 'b'])
  assert.deepEqual(items.map((item) => item.order), [0, 1])
  assert.deepEqual(items.map((item) => item.status), [STATUS_PENDING, STATUS_PENDING])
  assert.equal('error' in items[1], false)
  assert.equal(store.pendingCount(SESSION), 2)
})

test('the long-paste preference is stored and normalized', () => {
  const { store } = makeStore()
  assert.equal(JSON.parse(store.toJSON()).paste.mode, 'ask')
  store.setPasteMode('clip')
  assert.equal(JSON.parse(store.toJSON()).paste.mode, 'clip')
  const before = store.getSnapshot()
  store.setPasteMode('clip')
  assert.equal(store.getSnapshot(), before, 'a repeated choice must not churn the snapshot')
})

test('"send it now" can never become a remembered long-paste preference', () => {
  // A stored `send` turned every later long paste into an immediate submission —
  // the "pasting a log into the composer just sent it" report. It is a one-shot
  // answer to the question, so neither the store nor the serializer may keep it.
  const { store } = makeStore()
  store.setPasteMode('send')
  assert.equal(JSON.parse(store.toJSON()).paste.mode, 'ask', 'send is refused and falls back to asking')
  store.setPasteMode('clip')
  store.setPasteMode('send')
  assert.equal(JSON.parse(store.toJSON()).paste.mode, 'ask', 'and it also clears a previous stash preference')

  // An older document that still carries the bad value is repaired on load,
  // which is what saves a user who cannot find the setting (there was none).
  const legacy = makeStore({ initial: { version: 3, paste: { mode: 'send' } } }).store
  assert.equal(JSON.parse(legacy.toJSON()).paste.mode, 'ask')
})

test('the toggle nudge round-trips and ignores a no-op', () => {
  const { store, changes } = makeStore()
  store.setButtonOffset(-64, 18)
  assert.deepEqual(JSON.parse(store.toJSON()).button, { dx: -64, dy: 18 })
  const before = changes.length
  store.setButtonOffset(-64, 18)
  assert.equal(changes.length, before)
  store.setButtonOffset(Number.NaN, 5)
  assert.deepEqual(JSON.parse(store.toJSON()).button, { dx: 0, dy: 5 })
})

test('an explicit active batch wins inside its own session only', () => {
  const { store } = makeStore()
  store.addItem('a', 'session-a')
  store.addItem('b', 'session-b')
  const first = store.batches('session-a')[0]
  store.setActiveBatch(first.id)
  assert.equal(store.activeBatch('session-a').id, first.id)
  // A batch of another session must not become this session's active batch.
  store.setActiveBatch('does-not-exist')
  assert.equal(store.activeBatch('session-b').id, store.batches('session-b')[0].id)
})

/** One storeable picture for the fixtures. */
const PICTURE = { id: 'img1', mediaType: 'image/png', data: 'QUJD', name: 'a.png' }

test('a caption-less screenshot can be stashed, sent, and dropped by its own button', () => {
  const { store } = makeStore()
  assert.equal(store.addItem('   ', SESSION), undefined, 'nothing at all is still nothing to add')
  const id = store.addItem('', SESSION, [PICTURE])
  assert.notEqual(id, undefined)
  const item = store.items(SESSION)[0]
  assert.equal(item.text, '')
  assert.equal(item.images.length, 1)
  assert.equal(item.images[0].id, 'img1')
  assert.equal(store.imageChars(), 'QUJD'.length)

  // Blanking the text of an entry that has a picture must not delete it.
  store.setItemText(id, '   ')
  assert.equal(store.items(SESSION)[0].text, '')
  assert.equal(store.items(SESSION).length, 1)

  // Removing the last picture of a caption-less entry removes the entry:
  // there would be nothing left to send.
  store.removeImage(id, 'img1')
  assert.deepEqual(store.items(SESSION), [])
})

test('removing one picture leaves the entry and its text alone', () => {
  const { store } = makeStore()
  const id = store.addItem('see attached', SESSION, [PICTURE, { ...PICTURE, id: 'img2' }])
  store.removeImage(id, 'img1')
  const item = store.items(SESSION)[0]
  assert.equal(item.text, 'see attached')
  assert.deepEqual(item.images.map((image) => image.id), ['img2'])
  // An unknown picture is a no-op, not a silent truncation.
  store.removeImage(id, 'nope')
  assert.deepEqual(store.items(SESSION)[0].images.map((image) => image.id), ['img2'])
  // Attaching more appends in order.
  store.attachImages(id, [{ ...PICTURE, id: 'img3' }])
  assert.deepEqual(store.items(SESSION)[0].images.map((image) => image.id), ['img2', 'img3'])
})

test('a resized panel size is stored clamped, and null goes back to automatic', () => {
  const { store, changes } = makeStore()
  store.addItem('x', SESSION)
  const before = changes.length

  store.setPanelSize(520, 480)
  assert.deepEqual(store.getSnapshot().panel, {
    open: false, x: null, y: null, w: 520, h: 480,
  })
  assert.equal(changes[before].reason, 'panel-size', 'the change is announced once')

  // Same size again: no commit, no re-render.
  store.setPanelSize(520, 480)
  assert.equal(changes.length, before + 1)

  store.setPanelSize(10, 99999)
  assert.equal(store.getSnapshot().panel.w, PANEL_WIDTH.min)
  assert.equal(store.getSnapshot().panel.h, PANEL_HEIGHT.max)

  store.setPanelSize(null, null)
  assert.equal(store.getSnapshot().panel.w, null)
  assert.equal(store.getSnapshot().panel.h, null)
})

test('pictures are dropped rather than trusted when they cannot be stored', () => {
  const { store } = makeStore()
  const id = store.addItem('x', SESSION, [{ id: 'bad', mediaType: 'image/bmp', data: 'QUJD' }, PICTURE])
  assert.deepEqual(store.items(SESSION)[0].images.map((image) => image.id), ['img1'])
  store.attachImages(id, [{ nope: true }])
  assert.equal(store.items(SESSION)[0].images.length, 1)
})

/** One file record, as the panel would hand it over. */
const FILE = { id: 'f_1', name: 'notes.txt', size: 12, mediaType: 'text/plain' }

test('an entry may be stashed with only a file, and only an empty one is refused', () => {
  const { store } = makeStore()
  assert.equal(store.addItem('', SESSION, [], []), undefined, 'no text, no picture, no file: refused')
  assert.equal(store.addItem('   ', SESSION), undefined)

  const id = store.addItem('', SESSION, [], [FILE])
  assert.notEqual(id, undefined, 'a file with no caption is a complete entry')
  const item = store.items(SESSION)[0]
  assert.equal(item.text, '')
  assert.deepEqual(item.files, [FILE])
  assert.deepEqual(item.images, [])
  assert.equal(item.status, STATUS_PENDING)
  assert.equal(store.pendingCount(SESSION), 1)
})

test('files are normalized on the way in: deduped, capped, and never bytes', () => {
  const { store } = makeStore()
  store.addItem('x', SESSION, [], [
    { id: 'f_1', name: 'a.txt', size: 1, mediaType: 'text/plain' },
    { id: 'f_1', name: 'a again.txt', size: 1 },
    { id: 'f_2', name: 'b.txt', size: 2, data: 'SHOULD NOT SURVIVE' },
    { nope: true },
  ])
  const files = store.items(SESSION)[0].files
  assert.deepEqual(files.map((file) => file.id), ['f_1', 'f_2'], 'a duplicate id is kept once, junk is dropped')
  assert.equal('data' in files[1], false, 'no bytes reach the document')
  assert.equal(store.addItem('', SESSION, [], [{ nope: true }]), undefined,
    'a file list with nothing usable leaves nothing to send')
})

test('removing the last file of a caption-less entry removes the entry', () => {
  const { store } = makeStore()
  const id = store.addItem('', SESSION, [], [FILE])
  store.removeFile(id, 'nope')
  assert.equal(store.items(SESSION).length, 1, 'an unknown file is a no-op')
  store.removeFile(id, 'f_1')
  assert.deepEqual(store.items(SESSION), [], 'nothing left to send')
})

test('removing one file leaves the entry and its caption, also with a picture left', () => {
  const { store } = makeStore()
  const picture = { id: 'img1', mediaType: 'image/png', data: 'QUJD' }
  const id = store.addItem('see attached', SESSION, [picture], [FILE, { ...FILE, id: 'f_2', name: 'b.txt' }])
  store.removeFile(id, 'f_1')
  const item = store.items(SESSION)[0]
  assert.equal(item.text, 'see attached')
  assert.deepEqual(item.files.map((file) => file.id), ['f_2'])
  assert.deepEqual(item.images.map((image) => image.id), ['img1'], 'the picture is untouched')

  // A caption-less entry with a picture still has something to send after its file goes.
  const bare = store.addItem('', SESSION, [picture], [FILE])
  store.removeFile(bare, 'f_1')
  assert.deepEqual(store.items(SESSION).map((row) => row.id).includes(bare), true, 'the entry survives')
  assert.deepEqual(store.items(SESSION).find((row) => row.id === bare).files, [])

  // And the same the other way round: dropping the last picture keeps a file entry alive.
  store.removeImage(bare, 'img1')
  assert.equal(store.items(SESSION).some((row) => row.id === bare), false, 'now it is empty, so it goes')
})

test('attaching files to an existing entry appends in order and caps the list', () => {
  const { store } = makeStore()
  const id = store.addItem('x', SESSION, [], [{ ...FILE, id: 'f_1' }])
  store.attachFiles(id, [{ ...FILE, id: 'f_2' }])
  assert.deepEqual(store.items(SESSION)[0].files.map((file) => file.id), ['f_1', 'f_2'])
  // A duplicate attach changes nothing.
  store.attachFiles(id, [{ ...FILE, id: 'f_1' }])
  assert.deepEqual(store.items(SESSION)[0].files.map((file) => file.id), ['f_1', 'f_2'])
  // Junk is ignored rather than throwing.
  store.attachFiles(id, [{ nope: true }])
  assert.equal(store.items(SESSION)[0].files.length, 2)
  // A long list is capped at eight.
  store.attachFiles(id, Array.from({ length: 12 }, (_value, index) => ({ id: `f_x${index}`, name: `x${index}.txt`, size: 1 })))
  assert.equal(store.items(SESSION)[0].files.length, 8)
})

test('the retry preference is clamped, published once per real change, and reported as a budget', () => {
  const { store, changes } = makeStore()
  assert.deepEqual(store.getSnapshot().retry, { enabled: false, times: 2 })
  assert.equal(store.retryTimes(), 0, 'auto-retry starts off')

  store.setRetry({ enabled: true })
  assert.deepEqual(store.getSnapshot().retry, { enabled: true, times: 2 })
  assert.equal(store.retryTimes(), 2)
  assert.equal(changes.at(-1).reason, 'retry', 'the change is labelled for persistence')

  store.setRetry({ enabled: true })
  assert.equal(changes.length, 1, 'setting the same value publishes nothing')

  store.setRetry({ times: 99 })
  assert.equal(store.getSnapshot().retry.times, 10, 'too many attempts are cut to the ceiling')
  assert.equal(store.retryTimes(), 10)
  store.setRetry({ times: 0 })
  assert.equal(store.getSnapshot().retry.times, 1, 'zero is raised to one extra attempt')
  store.setRetry({ times: 3.4 })
  assert.equal(store.getSnapshot().retry.times, 3)
  const countAfterTimes = changes.length
  store.setRetry({ times: 3 })
  assert.equal(changes.length, countAfterTimes, 'a clamped no-op is not persisted again')
  store.setRetry({ times: 'many' })
  assert.equal(store.getSnapshot().retry.times, 2, 'a malformed count falls back to the default')

  store.setRetry({ enabled: false })
  assert.equal(store.retryTimes(), 0, 'off again means no retries, while the chosen count stays remembered')
  assert.equal(store.getSnapshot().retry.times, 2)
  assert.equal(changes.at(-1).reason, 'retry')
})

test('a retry preference loaded with the document is honoured, and junk is repaired', () => {
  const saved = makeStore({ initial: { retry: { enabled: true, times: 4 } } }).store
  assert.deepEqual(saved.getSnapshot().retry, { enabled: true, times: 4 })
  assert.equal(saved.retryTimes(), 4)

  const junk = makeStore({ initial: { retry: { enabled: 1, times: 500 } } }).store
  assert.deepEqual(junk.getSnapshot().retry, { enabled: false, times: 10 })
  assert.equal(junk.retryTimes(), 0)
})

test('noteAttempt records the send-history trail and requeue starts a clean queue cycle', () => {
  const { store, changes } = makeStore()
  const id = store.addItem('需要历史', SESSION)
  assert.equal('attempts' in store.items(SESSION)[0], false, 'a fresh entry has no history trail yet')

  store.noteAttempt(id)
  let item = store.items(SESSION)[0]
  assert.equal(item.status, STATUS_SENDING, 'attempting moves the entry to sending')
  assert.equal(item.attempts, 1)
  assert.equal(typeof item.queuedAt, 'number')
  assert.equal(item.queuedAt, item.lastAttemptAt, 'the first attempt is both queue and attempt time')
  assert.equal(changes.at(-1).reason, 'attempt')
  const firstQueuedAt = item.queuedAt

  // A Stop-marked failure keeps attempts/times and gains the stop marker.
  store.setItemStatus(id, STATUS_FAILED, 'sendFailed', { stopped: true })
  item = store.items(SESSION)[0]
  assert.equal(item.status, STATUS_FAILED)
  assert.equal(item.error, 'sendFailed')
  assert.equal(item.stopped, true)
  assert.equal(item.attempts, 1)
  assert.equal(item.queuedAt, firstQueuedAt)

  // A fresh attempt clears the marker but keeps counting from the first queue time.
  store.noteAttempt(id)
  item = store.items(SESSION)[0]
  assert.equal(item.status, STATUS_SENDING)
  assert.equal(item.attempts, 2)
  assert.equal(item.queuedAt, firstQueuedAt, 'queuedAt is the first queue time, not the latest attempt')
  assert.equal('stopped' in item, false, 'retrying clears the earlier Stop marker')
  assert.equal('error' in item, false, 'retrying clears the earlier failure reason')

  store.setItemStatus(id, STATUS_SENT)
  item = store.items(SESSION)[0]
  assert.equal(item.status, STATUS_SENT)
  assert.equal(item.attempts, 2)
  assert.equal(item.queuedAt, firstQueuedAt)
  assert.equal('error' in item, false)
  const persisted = store.toDocument().items[0]
  assert.equal(persisted.attempts, 2)
  assert.equal(persisted.queuedAt, firstQueuedAt)
  assert.equal(typeof persisted.lastAttemptAt, 'number')

  // noteAttempt is a no-op on an already-sent entry.
  const before = store.getSnapshot()
  store.noteAttempt(id)
  assert.equal(store.getSnapshot(), before, 'a sent entry cannot re-enter the queue by accident')

  // Requeueing removes the outcome and trail, so the entry returns to 待发送.
  store.requeueItem(id)
  item = store.items(SESSION)[0]
  assert.equal(item.status, STATUS_PENDING)
  for (const field of ['attempts', 'queuedAt', 'lastAttemptAt', 'stopped', 'error']) {
    assert.equal(field in item, false, `requeue clears ${field}`)
  }
  assert.equal(item.sendAt, null, 'requeue disarms any old schedule')
  assert.equal(store.toDocument().items[0].status, STATUS_PENDING)
})

test('releaseSending returns an interrupted attempt to pending without losing its history trail', () => {
  const { store } = makeStore()
  const id = store.addItem('中断', SESSION)
  store.noteAttempt(id)
  store.releaseSending()
  const item = store.items(SESSION)[0]
  assert.equal(item.status, STATUS_PENDING)
  assert.equal(item.attempts, 1, 'the interrupted attempt is still recorded')
  assert.equal(typeof item.queuedAt, 'number')
})
