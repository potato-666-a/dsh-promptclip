/**
 * Additional functional and failure-mode tests for the non-browser modules.
 *
 * The existing per-module suites cover the happy paths and the first layer of
 * refusals. This file goes after the remaining real-world failures a user can
 * run into: a host whose service lookup throws, an uploader that answers without
 * a receipt, a detached byte buffer, a composer that silently drops the written
 * draft, a persistence chain that has to survive a failed write, a corrupt
 * IndexedDB connection, and identifier generation when `crypto.randomUUID` is
 * missing. No source file is changed by these tests; every browser service is a
 * small fake, and every global touched is restored in a `finally`.
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import {
  createHostPromptPort, createHostQueuePort, resolveConversation, stashQueueItem, stashQueueItems,
} from '../src/client/host-queue.js'
import { MAX_IMAGE_CHARS, createImageRef } from '../src/client/image.js'
import { createFileRef } from '../src/client/files.js'
import { makeId } from '../src/client/model.js'
import { createSendDriver } from '../src/client/send-driver.js'
import { SCHEDULE_RETRY_MS, createScheduler } from '../src/client/schedule.js'
import { createLocalStorageBackend, createPersistence } from '../src/client/storage.js'
import { createFileStore, createIndexedDbBackend } from '../src/client/file-store.js'
import { createPromptClipStore } from '../src/client/store.js'

/** 2026-12-14 10:00:00 local time. */
const BASE = new Date(2026, 11, 14, 10, 0, 0, 0).getTime()
const SESSION = 's1'
const PICTURE = { id: 'img1', mediaType: 'image/png', data: 'QUJD', name: 'a.png' }
const FILE = { id: 'file-1', name: 'notes.txt', size: 3, mediaType: 'text/plain' }
const BLOB = new Blob(['hello'], { type: 'text/plain' })

/** @returns {Promise<void>} one macrotask hop. */
const hop = () => new Promise((resolve) => setImmediate(resolve))

// ---------------------------------------------------------------------------
// host-queue.js
// ---------------------------------------------------------------------------

test('a service getter that throws is treated as an unavailable service, not a crash', async () => {
  // Cordis throws on reading an uninjected service property; ctx.get is the
  // neutral lookup. When both are hostile the ports must still answer "no".
  const hostile = { get: () => undefined }
  Object.defineProperty(hostile, 'sessions', {
    get() { throw new Error('cannot get property "sessions" without inject') },
  })

  assert.equal(resolveConversation(hostile, 's1'), undefined)
  assert.equal(resolveConversation(null, 's1'), undefined, 'no context, no queue')
  assert.equal(resolveConversation(hostile, ''), undefined, 'no session, no lookup')

  const queuePort = createHostQueuePort(hostile)
  assert.equal(queuePort.available('s1'), false)
  assert.deepEqual(await queuePort.edit('s1', 'm1', 'x'), { ok: false, reason: 'unavailable' })
  assert.deepEqual(await queuePort.remove('s1', 'm1'), { ok: false, reason: 'unavailable' })
  assert.deepEqual(await queuePort.readImage('s1', { attachmentId: 'a1' }), { ok: false, reason: 'unavailable' })

  const promptPort = createHostPromptPort(hostile)
  assert.equal(promptPort.canAddress(), false)
  assert.equal(promptPort.available('s1'), false)
  assert.deepEqual(await promptPort.send('s1', 'hello'), { ok: false, reason: 'unavailable' })
  assert.deepEqual(await promptPort.send('s1', 'look', [PICTURE]), { ok: false, reason: 'imagesUnsupported' })

  // Both the neutral lookup and the property read throwing is still safe.
  const bothThrow = { get() { throw new Error('inject guard') } }
  Object.defineProperty(bothThrow, 'sessions', { get() { throw new Error('property denied') } })
  assert.equal(createHostQueuePort(bothThrow).available('s1'), false)
  assert.equal(createHostPromptPort(bothThrow).canAddress(), false)
})

/** A queue port whose conversation answers `updateQueue` with a RemoteResult failure. */
function queuePortAnswering(error) {
  const face = { updateQueue: async () => ({ ok: false, error }) }
  return createHostQueuePort({ get: () => ({ scope: () => ({ get: () => face }) }) })
}

test('a refusal with no code or message is still described in one line', async () => {
  const cases = [
    [42, '42'],
    [{}, '[object Object]'],
    [{ code: '', message: '' }, '[object Object]'],
    [{ code: 'session/gone' }, 'session/gone'],
    [{ message: 'nope' }, 'nope'],
    [null, 'refused'],
    [undefined, 'refused'],
  ]
  for (const [error, detail] of cases) {
    assert.deepEqual(
      await queuePortAnswering(error).remove('s1', 'm1'),
      { ok: false, reason: 'refused', detail },
      `error=${String(error)}`,
    )
  }
})

test('prompt-port availability follows the conversation send verb, not the block-capable session', async () => {
  const sent = []
  const face = { send: async (text) => { sent.push(text) } }
  const ctx = {
    get: () => ({
      scope: (sessionId) => (sessionId === 's1'
        ? { get: (name) => (name === 'conversation' ? face : undefined) }
        : undefined),
    }),
  }
  const port = createHostPromptPort(ctx)
  assert.equal(port.canAddress(), true)
  assert.equal(port.available('s1'), true)
  assert.equal(port.available('s2'), false, 'an unknown session exposes no face')
  assert.equal(port.available(''), false, 'an empty session id is not addressable')

  // A text-only deployment: nothing can take blocks, but text still goes out, so
  // the port stays available and only attachment entries are refused.
  const textOnly = createHostPromptPort({
    sessions: { scope: () => ({ conversation: face }), binding: () => undefined },
  })
  assert.equal(textOnly.canAddress(), true)
  assert.equal(textOnly.available('s1'), true)
  assert.deepEqual(await textOnly.send('s1', 'hello'), { ok: true })
  assert.deepEqual(await textOnly.send('s1', 'look', [PICTURE]), { ok: false, reason: 'imagesUnsupported' })
  assert.deepEqual(await textOnly.send('s1', 'see', [], [FILE]), { ok: false, reason: 'filesUnsupported' })
  assert.deepEqual(sent, ['hello'], 'only the text entry reached the conversation')

  // A scope without a send verb is not a prompt port, even though it is addressable.
  const sendless = createHostPromptPort({ sessions: { scope: () => ({ conversation: {} }) } })
  assert.equal(sendless.canAddress(), true)
  assert.equal(sendless.available('s1'), false)
  assert.deepEqual(await sendless.send('s1', 'hello'), { ok: false, reason: 'unavailable' })

  // A context whose sessions service has no scope function cannot address anything.
  assert.equal(createHostPromptPort({ sessions: { scope: 'not a function' } }).canAddress(), false)
  assert.equal(createHostPromptPort(undefined).canAddress(), false)
  assert.equal(createHostPromptPort(undefined).available('s1'), false)
})

test('a throwing text send is refused with its message, never escaping the port', async () => {
  const attempts = []
  const face = {
    send: async (text) => {
      attempts.push(text)
      if (text === 'error') throw new Error('session is busy')
      throw 'raw refusal'
    },
  }
  const port = createHostPromptPort({ sessions: { scope: () => ({ conversation: face }) } })

  assert.deepEqual(await port.send('s1', 'error'), { ok: false, reason: 'refused', detail: 'session is busy' })
  assert.deepEqual(await port.send('s1', 'string'), { ok: false, reason: 'refused', detail: 'raw refusal' })
  assert.deepEqual(attempts, ['error', 'string'])
})

test('a throwing block prompt is refused with its message, including a non-Error rejection', async () => {
  const prompted = []
  const session = {
    prompt: async (blocks, mode) => {
      prompted.push({ blocks, mode })
      if (blocks.some((block) => block.type === 'text' && block.text === 'error')) throw new Error('session closed')
      throw 'prompt refused'
    },
  }
  const port = createHostPromptPort({
    sessions: { scope: () => ({ conversation: {} }), binding: () => ({ session }) },
  })

  assert.deepEqual(await port.send('s1', 'error', [PICTURE]), { ok: false, reason: 'refused', detail: 'session closed' })
  assert.deepEqual(await port.send('s1', 'plain', [PICTURE]), { ok: false, reason: 'refused', detail: 'prompt refused' })
  assert.equal(prompted.length, 2)
  assert.equal(prompted[0].mode, 'queue', 'attachments always go through the queued prompt call')
  assert.deepEqual(prompted[0].blocks, [{ type: 'image', mediaType: 'image/png', data: 'QUJD' }, { type: 'text', text: 'error' }])
})

/** A ctx with a block-capable session and a scripted uploader. */
function uploadContext(upload) {
  const prompted = []
  const session = {
    prompt: async (blocks, mode) => {
      prompted.push({ blocks, mode })
      return { ok: true }
    },
  }
  return {
    prompted,
    ctx: {
      sessions: { scope: () => ({ conversation: {} }), binding: () => ({ session }) },
      fileUpload: { upload },
    },
    files: { get: async () => BLOB },
  }
}

test('an uploader that answers without a receipt is refused, not sent half-attached', async () => {
  const emptyAnswers = [
    { ok: true, value: {} },
    { ok: true, value: null },
    { ok: true, value: { receiptId: '' } },
    { ok: true, value: { receiptId: 42 } },
    { ok: true },
  ]
  for (const answer of emptyAnswers) {
    const { ctx, prompted, files } = uploadContext(async () => answer)
    const port = createHostPromptPort(ctx, { files })
    assert.deepEqual(
      await port.send('s1', 'see', [], [FILE]),
      { ok: false, reason: 'sendFailed' },
      `answer=${JSON.stringify(answer)}`,
    )
    assert.deepEqual(prompted, [], 'a prompt without a receipt would lose the file, so it never reaches the session')
  }

  // A non-Error throw from the uploader is described, not propagated.
  const thrown = uploadContext(async () => { throw 'uploader offline' })
  const port = createHostPromptPort(thrown.ctx, { files: thrown.files })
  assert.deepEqual(await port.send('s1', 'see', [], [FILE]), {
    ok: false, reason: 'sendFailed', detail: 'uploader offline',
  })
  assert.deepEqual(thrown.prompted, [])
})

test('the staged blob carries the file record media type without copying a matching blob', async () => {
  const uploads = []
  const { ctx, files } = uploadContext(async (sessionId, blob, name) => {
    uploads.push({ blob, name })
    return { ok: true, value: { receiptId: 'receipt-1' } }
  })
  const port = createHostPromptPort(ctx, { files })

  assert.deepEqual(await port.send('s1', 'same', [], [FILE]), { ok: true })
  assert.equal(uploads[0].blob, BLOB, 'a blob whose type already matches is handed over as the same object')
  assert.equal(uploads[0].name, 'notes.txt')

  assert.deepEqual(await port.send('s1', 'retagged', [], [{ ...FILE, mediaType: 'application/json' }]), { ok: true })
  assert.notEqual(uploads[1].blob, BLOB, 'a different record type gets a retagged copy')
  assert.equal(uploads[1].blob.type, 'application/json')
  assert.equal(await uploads[1].blob.text(), 'hello', 'the bytes are unchanged')

  assert.deepEqual(await port.send('s1', 'untyped', [], [{ ...FILE, mediaType: '' }]), { ok: true })
  assert.equal(uploads[2].blob, BLOB, 'an empty record type keeps the stored blob as it is')
})

test('readImage survives a throwing binding and reports missing bytes instead of returning them', async () => {
  const ref = { attachmentId: 'att-1', mediaType: 'image/png', bytes: 3, name: 'shot.png' }
  const throwingBinding = createHostQueuePort({
    sessions: { binding: () => { throw new Error('binding failed') } },
  })
  assert.deepEqual(await throwingBinding.readImage('s1', ref), { ok: false, reason: 'unavailable' })
  assert.deepEqual(
    await createHostQueuePort({ sessions: { binding: 'not a function' } }).readImage('s1', ref),
    { ok: false, reason: 'unavailable' },
  )

  let reply = { ok: true, value: { attachment: ref } }
  const session = { readAttachment: async () => reply }
  const port = createHostQueuePort({
    get: () => undefined,
    sessions: { scope: () => ({ conversation: {} }), binding: () => ({ session }) },
  })
  // A success branch without bytes is a refusal, never a picture with `undefined` data.
  for (const value of [undefined, null, {}, { data: 'QUJD' }, { data: 42 }]) {
    reply = { ok: true, value }
    assert.deepEqual(
      await port.readImage('s1', ref),
      { ok: false, reason: 'refused', detail: 'image bytes missing' },
      `value=${JSON.stringify(value)}`,
    )
  }
  reply = { ok: true, value: undefined }
  assert.deepEqual(await port.readImage('s1', ref), { ok: false, reason: 'refused', detail: 'image bytes missing' },
    'an undefined value branch is still a refusal')

  // Plain arrays and ArrayBuffers are accepted as byte containers, and the
  // projection's own attachment is kept when the reader does not echo it.
  reply = { ok: true, value: { attachment: ref, data: [1, 2, 3] } }
  let result = await port.readImage('s1', ref)
  assert.equal(result.ok, true)
  assert.deepEqual(result.data, [1, 2, 3])
  assert.equal(result.attachment, ref)

  const buffer = new Uint8Array([65, 66, 67]).buffer
  reply = { ok: true, value: { data: buffer } }
  result = await port.readImage('s1', ref)
  assert.equal(result.ok, true)
  assert.equal(result.data, buffer)
  assert.equal(result.attachment, ref, 'the projection attachment is the fallback when the reader omits it')
})

/** One durable-reference queued row. */
function referencedPicture() {
  return {
    id: 'm1',
    content: [{ type: 'image', attachment: { attachmentId: 'att-1', mediaType: 'image/png', bytes: 3, name: 'shot.png' } }],
  }
}

test('a corrupt byte buffer is refused before removal while arrays and ArrayBuffers are decoded', async () => {
  class BrokenBytes extends Uint8Array {
    subarray() { throw new Error('detached buffer') }
  }
  class BrokenStringBytes extends Uint8Array {
    subarray() { throw 'buffer gone' }
  }
  const removed = []
  const added = []
  const addItem = (...args) => { added.push(args); return 'i-new' }

  for (const [data, detail] of [[new BrokenBytes([1, 2, 3]), 'detached buffer'], [new BrokenStringBytes([1, 2, 3]), 'buffer gone']]) {
    const port = {
      readImage: async () => ({ ok: true, data }),
      remove: async (...args) => { removed.push(args); return { ok: true } },
    }
    assert.deepEqual(
      await stashQueueItem(port, 's1', referencedPicture(), addItem),
      { ok: false, reason: 'refused', detail },
    )
  }
  assert.deepEqual(removed, [], 'a row whose bytes cannot be decoded stays in the queue')
  assert.deepEqual(added, [], 'nothing half-decoded is stored')

  // The accepted plain-array and ArrayBuffer shapes decode to the same base64.
  for (const data of [[65, 66, 67], new Uint8Array([65, 66, 67]).buffer]) {
    const stored = []
    const port = {
      readImage: async () => ({ ok: true, data }),
      remove: async () => ({ ok: true }),
    }
    const outcome = await stashQueueItem(port, 's1', referencedPicture(), (text, images) => {
      stored.push({ text, images })
      return 'i-arr'
    })
    assert.deepEqual(outcome, { ok: true, itemId: 'i-arr', chars: 4 })
    assert.deepEqual(stored, [{
      text: '',
      images: [{ mediaType: 'image/png', data: 'QUJD', name: 'shot.png' }],
    }])
  }
})

test('decoded bytes over the per-image cap are refused before removal, and exactly at the cap come back', async () => {
  // base64 is 4 * ceil(bytes / 3); the cap is MAX_IMAGE_CHARS characters.
  const capBytes = (MAX_IMAGE_CHARS / 4) * 3
  assert.equal(capBytes, 600000)

  const removed = []
  const added = []
  const overPort = {
    readImage: async () => ({ ok: true, data: new Uint8Array(capBytes + 1) }),
    remove: async (...args) => { removed.push(args); return { ok: true } },
  }
  assert.deepEqual(
    await stashQueueItem(overPort, 's1', referencedPicture(), (...args) => { added.push(args); return 'i-big' }),
    { ok: false, reason: 'tooLarge' },
    'the projection under-reported the size, so the decoded bytes decide',
  )
  assert.deepEqual(removed, [])
  assert.deepEqual(added, [])

  const atCap = new Uint8Array(capBytes)
  const port = {
    readImage: async () => ({ ok: true, data: atCap }),
    remove: async () => ({ ok: true }),
  }
  const storedImages = []
  const outcome = await stashQueueItem(port, 's1', referencedPicture(), (text, images) => {
    storedImages.push(...images)
    return 'i-big'
  })
  assert.deepEqual(outcome, { ok: true, itemId: 'i-big', chars: MAX_IMAGE_CHARS })
  assert.equal(storedImages[0].data.length, MAX_IMAGE_CHARS)
  assert.equal(storedImages[0].mediaType, 'image/png')
})

test('moving queued pictures into the real clipboard store keeps its image budget truthful', async () => {
  let seed = 0
  const store = createPromptClipStore({ newId: (prefix) => `${prefix}${++seed}` })
  const existing = store.addItem('already here', 's1', [{ id: 'img0', mediaType: 'image/png', data: 'A'.repeat(100) }])
  assert.equal(store.imageChars(), 100)

  const ref = { attachmentId: 'att-1', mediaType: 'image/png', bytes: 3, name: 'moved.png' }
  const hostQueue = {
    readImage: async () => ({ ok: true, data: new Uint8Array([1, 2, 3]) }),
    remove: async () => ({ ok: true }),
  }
  const queue = [
    { id: 'm1', content: [{ type: 'text', text: 'with ref' }, { type: 'image', attachment: ref }] },
    { id: 'm2', content: [{ type: 'text', text: 'inline' }, { type: 'image', mediaType: 'image/png', data: 'B'.repeat(200) }] },
  ]
  // `stashQueueItem` expects `(text, images, files) => id`; the surface binds the
  // session id in front of the store's own four-argument addItem.
  const addItem = (text, images, files) => store.addItem(text, 's1', images, files)
  const tally = await stashQueueItems(hostQueue, 's1', queue, addItem, { usedChars: store.imageChars() })

  assert.deepEqual([tally.moved, tally.skipped, tally.failed], [2, 0, 0])
  assert.equal(store.imageChars(), 304, '100 existing + 4 decoded from the reference + 200 inline')
  const moved = store.items('s1').filter((item) => item.id !== existing)
  assert.deepEqual(moved.map((item) => item.text), ['with ref', 'inline'])
  assert.deepEqual(moved[0].images, [{ id: moved[0].images[0].id, mediaType: 'image/png', data: 'AQID', name: 'moved.png' }])
  assert.equal(moved[1].images[0].data.length, 200)
})

// ---------------------------------------------------------------------------
// send-driver.js
// ---------------------------------------------------------------------------

/**
 * Composer stand-in: accepted text clears the draft, a refused one keeps it.
 * @param {'accept'|'reject'} [mode] - settlement style.
 * @returns {object} port.
 */
function fakeComposer(mode = 'accept') {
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
      }, 5)
    },
  }
}

/** @param {string[]} texts - entries to seed. @returns {{store: object, ids: string[]}} seeded store. */
function seed(texts) {
  let counter = 0
  const store = createPromptClipStore({ newId: (prefix) => `${prefix}${++counter}` })
  return { store, ids: texts.map((text) => store.addItem(text, 'session-a')) }
}

test('subscribers see every state change, get a stable snapshot between changes, and stop after disposal', async () => {
  const { store, ids } = seed(['first', 'second'])
  const driver = createSendDriver({ store })
  const snapshots = []
  let firstCalls = 0
  let secondCalls = 0
  const disposeFirst = driver.subscribe(() => { firstCalls += 1; snapshots.push(driver.getSnapshot()) })
  const disposeSecond = driver.subscribe(() => { secondCalls += 1 })

  const initial = driver.getSnapshot()
  assert.equal(driver.getSnapshot(), initial, 'the snapshot keeps its reference until a state change')
  assert.deepEqual(initial, { active: false, currentId: null, stopRequested: false })

  // Wiring the composer is not a state change, and neither are store writes.
  driver.setPort(fakeComposer())
  assert.equal(firstCalls, 0)
  assert.equal(secondCalls, 0)

  await driver.sendItems([ids[0]])
  assert.equal(firstCalls, 3)
  assert.equal(secondCalls, 3)
  assert.deepEqual(snapshots, [
    { active: true, currentId: null, stopRequested: false },
    { active: true, currentId: ids[0], stopRequested: false },
    { active: false, currentId: null, stopRequested: false },
  ], 'start, current-entry, and finish are each published once')
  assert.notEqual(driver.getSnapshot(), initial, 'a changed state gets a new snapshot object')

  disposeFirst()
  const before = secondCalls
  await driver.sendItems([ids[1]])
  assert.equal(firstCalls, 3, 'a disposed listener is never called again')
  assert.equal(secondCalls, before + 3, 'the other listener keeps receiving changes')
  disposeSecond()
  assert.equal(typeof disposeFirst, 'function')
})

test('a composer that never shows the written draft fails the entry with writeFailed without submitting', async () => {
  const { store, ids } = seed(['stuck draft'])
  const notices = []
  const drafts = []
  let submits = 0
  const driver = createSendDriver({ store, onNotice: (reason) => notices.push(reason) })
  driver.setPort({
    getState: () => ({ phase: 'plain', draft: '', queue: [] }),
    setDraft: (text) => { drafts.push(text) },
    submit: () => { submits += 1 },
  })

  // The idle wait passes at once; only the 5s "draft appeared" budget has to
  // expire, so let the clock jump well past it on each read.
  const realNow = Date.now
  let ticks = 0
  Date.now = () => realNow() + (++ticks) * 100000
  let result
  try {
    result = await driver.sendItems(ids)
  } finally {
    Date.now = realNow
  }

  assert.deepEqual(result, { sent: [], failed: ids, skipped: [] })
  assert.deepEqual(drafts, ['stuck draft'], 'the driver tried to write the text once')
  assert.equal(submits, 0, 'an entry whose text never reached the composer is never submitted')
  assert.deepEqual(notices, ['writeFailed'])
  const item = store.getSnapshot().items[0]
  assert.deepEqual([item.status, item.error, item.text], ['failed', 'writeFailed', 'stuck draft'])
  assert.deepEqual(driver.getSnapshot(), { active: false, currentId: null, stopRequested: false })
})

test('a claimed command chip with an empty draft is idle for a scheduled send', async () => {
  const { store, ids } = seed(['goes in'])
  const driver = createSendDriver({ store })
  let state = { phase: 'claimed', draft: '', queue: [] }
  const submitted = []
  driver.setPort({
    getState: () => state,
    setDraft: (text) => { state = { phase: 'plain', draft: text, queue: [] } },
    submit: () => {
      submitted.push(state.draft)
      state = { phase: 'sending', draft: state.draft, queue: [] }
      setTimeout(() => { state = { phase: 'plain', draft: '', queue: [] } }, 5)
    },
  })

  const result = await driver.sendItems(ids, { onlyIfIdle: true })

  assert.deepEqual(result, { sent: ids, failed: [], skipped: [] }, 'a claimed chip with no arguments holds no draft worth protecting')
  assert.deepEqual(submitted, ['goes in'])
  assert.equal(store.getSnapshot().items[0].status, 'sent')
})

test('a failed entry retried after the composer is attached is delivered and its failure reason cleared', async () => {
  const { store, ids } = seed(['retry me'])
  const driver = createSendDriver({ store })

  const first = await driver.sendItems(ids)
  assert.deepEqual(first, { sent: [], failed: ids, skipped: [] })
  assert.equal(store.getSnapshot().items[0].error, 'noComposer')

  driver.setPort(fakeComposer('accept'))
  const second = await driver.sendItems(ids)
  assert.deepEqual(second, { sent: ids, failed: [], skipped: [] })
  const item = store.getSnapshot().items[0]
  assert.equal(item.status, 'sent')
  assert.equal(Object.hasOwn(item, 'error'), false, 'the old failure reason is cleared on success')
  assert.equal(item.text, 'retry me')
})

test('an admission refusal the panel can explain is kept verbatim while an unknown one becomes sendFailed', async () => {
  const file = { id: 'f_1', name: 'notes.txt', size: 12, mediaType: 'text/plain' }
  let counter = 0
  const store = createPromptClipStore({ newId: (prefix) => `${prefix}${++counter}` })
  const explained = store.addItem('file unsupported', 'session-a', [], [file])
  const mystery = store.addItem('mystery', 'session-a', [], [file])
  const timeout = store.addItem('timed out', 'session-a', [], [file])
  const outcomes = new Map([
    ['file unsupported', { ok: false, reason: 'filesUnsupported' }],
    ['mystery', { ok: false, reason: 'weird' }],
    ['timed out', { ok: false, reason: 'timeout' }],
  ])
  const calls = []
  const notices = []
  const hostPrompt = {
    send: async (sessionId, text) => { calls.push(text); return outcomes.get(text) },
  }
  const driver = createSendDriver({ store, hostPrompt, onNotice: (reason) => notices.push(reason) })

  const result = await driver.sendItems([explained, mystery, timeout])

  assert.deepEqual(result.failed, [explained, mystery, timeout])
  assert.deepEqual(calls, ['file unsupported', 'mystery', 'timed out'], 'every entry is still attempted')
  assert.deepEqual(notices, ['filesUnsupported', 'sendFailed', 'sendFailed'])
  const items = store.getSnapshot().items
  assert.deepEqual(items.map((item) => item.error), ['filesUnsupported', 'sendFailed', 'sendFailed'])
  assert.deepEqual(items.map((item) => item.text), ['file unsupported', 'mystery', 'timed out'], 'the text is kept for a retry')
})

// ---------------------------------------------------------------------------
// schedule.js
// ---------------------------------------------------------------------------

/** A store whose clock and ids are predictable. */
function makeStore() {
  let seed = 0
  return createPromptClipStore({ newId: (prefix) => `${prefix}${++seed}`, now: () => BASE })
}

/** A driver that records what it was asked to send and marks the ids sent. */
function fakeDriver(store) {
  const calls = []
  return {
    calls,
    sendItems: async (ids) => {
      calls.push([...ids])
      for (const id of ids) store.setItemStatus(id, 'sent')
      return { sent: [...ids], failed: [], skipped: [] }
    },
  }
}

/** A scheduler on a virtual clock with a manual timer queue. */
function harness(options = {}) {
  const store = options.store ?? makeStore()
  const driver = options.driver ?? fakeDriver(store)
  const clock = { now: options.start ?? BASE }
  const timers = []
  const cleared = []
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
      cleared.push(id)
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
      await hop()
    }
    clock.now = target
  }
  return { store, driver, scheduler, clock, timers, cleared, fired, advance }
}

/** Add one entry and schedule it. */
function scheduleEntry(store, text, at, session = SESSION) {
  const id = store.addItem(text, session)
  assert.equal(store.scheduleItem(id, at), true)
  return id
}

test('re-selecting the mounted session keeps the armed timer and still adopts a sooner schedule', async () => {
  const h = harness()
  h.scheduler.setLiveSession(SESSION)
  const later = scheduleEntry(h.store, 'later', BASE + 60000)
  assert.equal(h.timers.length, 1)
  const armed = h.timers[0]

  h.scheduler.setLiveSession(SESSION)
  assert.equal(h.timers.length, 1)
  assert.equal(h.timers[0], armed, 'the same timer handle survives re-selecting the same session')
  assert.deepEqual(h.cleared, [], 'the armed timer was not cleared and re-created')

  const sooner = scheduleEntry(h.store, 'sooner', BASE + 5000)
  assert.equal(h.timers.length, 1)
  assert.deepEqual(h.cleared, [armed.id], 'a real schedule change still replaces the timer')
  assert.equal(h.timers[0].delay, 5000)

  await h.advance(5100)
  assert.deepEqual(h.driver.calls, [[sooner]])
  assert.equal(h.timers.length, 1)
  assert.equal(h.timers[0].at, BASE + 60000, 'the later entry kept its own time')
  await h.advance(60000)
  assert.deepEqual(h.driver.calls, [[sooner], [later]])
  h.scheduler.dispose()
})

test('setLiveSession treats non-strings as no session while the empty string stays a real one', () => {
  const h = harness()
  h.scheduler.setLiveSession('')
  assert.equal(h.scheduler.liveSession(), '', 'the empty string is a session identity, not "nothing"')
  const fresh = h.store.addItem('fresh session', '')
  assert.equal(h.store.scheduleItem(fresh, BASE + 1000), true)
  assert.equal(h.timers.length, 1, 'a schedule in a brand-new session is armed')

  h.scheduler.setLiveSession(42)
  assert.equal(h.scheduler.liveSession(), null, 'a non-string is normalized to null')
  assert.equal(h.timers.length, 0, 'leaving the session disarms its timer')

  h.scheduler.setLiveSession('s1')
  assert.equal(h.scheduler.liveSession(), 's1')
  h.scheduler.setLiveSession(undefined)
  assert.equal(h.scheduler.liveSession(), null)
  h.scheduler.dispose()
})

test('an unaddressable host falls back to the composer, then moves to the host once it can address sessions', async () => {
  let addressable = false
  const hostCalls = []
  const hostPrompt = {
    canAddress: () => addressable,
    send: async (sessionId, text) => { hostCalls.push({ sessionId, text }); return { ok: true } },
  }
  const h = harness({ hostPrompt })
  h.scheduler.setLiveSession(SESSION)
  assert.equal(h.scheduler.usesHost(), false)

  const viaComposer = scheduleEntry(h.store, 'through the composer', BASE + 1000)
  const other = scheduleEntry(h.store, 'for another session', BASE + 1000, 's2')
  assert.equal(h.timers.length, 1, 'only the mounted session can be served while the host cannot address one')

  await h.advance(1200)
  assert.deepEqual(h.driver.calls, [[viaComposer]])
  assert.deepEqual(hostCalls, [])
  assert.equal(h.store.getSnapshot().items.find((item) => item.id === other).status, 'pending', 'the other session waits')
  assert.equal(h.timers.length, 0, 'nothing is armed for the session the composer cannot serve')

  addressable = true
  h.scheduler.sync()
  assert.equal(h.scheduler.usesHost(), true)
  assert.equal(h.timers.length, 1, 'once addressable, the waiting session is armed even though it is not mounted')
  assert.equal(
    h.timers[0].at,
    BASE + 1000 + SCHEDULE_RETRY_MS,
    'the newly reachable entry is not retried sooner than the retry spacing after the last attempt',
  )
  await h.advance(SCHEDULE_RETRY_MS + 10)
  assert.deepEqual(hostCalls, [{ sessionId: 's2', text: 'for another session' }])
  assert.equal(h.store.getSnapshot().items.find((item) => item.id === other).status, 'sent')
  h.scheduler.dispose()
})

test('a wake or flush arriving while a delivery is in flight does not send the same entry twice', async () => {
  const calls = []
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const hostPrompt = {
    canAddress: () => true,
    send: async (sessionId, text) => { calls.push({ sessionId, text }); await gate; return { ok: true } },
  }
  const h = harness({ hostPrompt })
  h.scheduler.setLiveSession('elsewhere')
  const id = scheduleEntry(h.store, 'once only', BASE + 1000)
  h.clock.now = BASE + 1000

  const waking = h.scheduler.wake()
  const flushing = h.scheduler.flushDue()
  const wakingAgain = h.scheduler.wake()
  await hop()
  assert.deepEqual(calls, [{ sessionId: SESSION, text: 'once only' }], 'the later signals join the in-flight delivery instead of starting a second one')
  release()
  await Promise.all([waking, flushing, wakingAgain])

  assert.equal(calls.length, 1)
  assert.equal(h.store.getSnapshot().items.find((item) => item.id === id).status, 'sent')
  assert.equal(h.fired.length, 1, 'one fire is reported, not one per signal')
  assert.equal(h.timers.length, 0)
  h.scheduler.dispose()
})

test('a schedule added while another delivery is in flight still gets its own timer afterwards', async () => {
  const store = makeStore()
  let added
  const driver = {
    calls: [],
    sendItems: async (ids) => {
      driver.calls.push([...ids])
      for (const id of ids) store.setItemStatus(id, 'sent')
      // A background tab editing the document mid-delivery: the store notifies
      // the scheduler while `firing` is still true. Only the first delivery does
      // this, so the second call is the one that must pick the new entry up.
      if (added === undefined) {
        added = store.addItem('added mid-flight', SESSION)
        assert.equal(store.scheduleItem(added, BASE + 3000), true)
      }
      return { sent: [...ids], failed: [], skipped: [] }
    },
  }
  const h = harness({ store, driver })
  h.scheduler.setLiveSession(SESSION)
  const first = scheduleEntry(store, 'first', BASE + 1000)

  await h.advance(1000)
  assert.deepEqual(driver.calls, [[first]])
  assert.equal(h.timers.length, 1, 'the new schedule is armed once the in-flight fire settles')
  assert.equal(h.timers[0].at, BASE + 1000 + SCHEDULE_RETRY_MS, 'and respects the retry spacing after the attempt')

  await h.advance(SCHEDULE_RETRY_MS + 100)
  assert.deepEqual(driver.calls, [[first], [added]])
  assert.equal(store.getSnapshot().items.find((item) => item.id === added).status, 'sent')
  h.scheduler.dispose()
})

// ---------------------------------------------------------------------------
// storage.js
// ---------------------------------------------------------------------------

/** In-memory backend shared by the persistence tests. */
function memoryBackend(initial) {
  const backend = {
    kind: 'memory',
    writes: [],
    stored: initial,
    external: null,
    read: async () => backend.stored,
    write: async (text) => { backend.writes.push(text); backend.stored = text; return true },
    subscribe: (listener) => {
      backend.external = listener
      return () => { backend.external = null }
    },
    isWritable: () => true,
    push: (text) => {
      backend.stored = text
      if (backend.external !== null) backend.external(text)
    },
  }
  return backend
}

/** Wait until a predicate holds, or fail after a short budget. */
async function waitUntil(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error('condition never held')
}

test('a localStorage getter that throws degrades to the in-memory backend instead of breaking the panel', async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    get() { throw new Error('SecurityError: storage is disabled') },
  })
  try {
    const backend = createLocalStorageBackend('dsh.promptclip.v1')
    assert.equal(backend.kind, 'local')
    assert.equal(backend.isWritable(), false)
    assert.equal(await backend.read(), null)
    assert.equal(await backend.write('{}'), false)
    assert.equal(typeof backend.subscribe(() => {}), 'function')
  } finally {
    if (previous === undefined) delete globalThis.localStorage
    else Object.defineProperty(globalThis, 'localStorage', previous)
  }
})

test('the debounce timer writes without flush, and a burst of edits still becomes one write', async () => {
  const backend = memoryBackend('start')
  const persistence = createPersistence({ backend, debounceMs: 20 })
  persistence.schedule('first')
  persistence.schedule('second')
  persistence.schedule('third')
  assert.deepEqual(backend.writes, [], 'nothing is written during the quiet period')

  await waitUntil(() => backend.writes.length > 0)
  assert.deepEqual(backend.writes, ['third'], 'the timer writes once, with the newest document')

  persistence.schedule('fourth')
  await waitUntil(() => backend.writes.length >= 2)
  assert.deepEqual(backend.writes, ['third', 'fourth'], 'a later edit gets its own debounce timer')
  persistence.dispose()
})

test('a failed write does not poison the chain: the next document still reaches storage', async () => {
  const backend = memoryBackend('start')
  backend.write = async (text) => {
    backend.writes.push(text)
    if (text === 'bad') return false
    backend.stored = text
    return true
  }
  const errors = []
  const persistence = createPersistence({ backend, debounceMs: 1000, onError: (message) => errors.push(message) })

  persistence.schedule('bad')
  await persistence.flush()
  assert.deepEqual(backend.writes, ['bad'])
  assert.deepEqual(errors, ['write-failed'])

  persistence.schedule('good')
  await persistence.flush()
  assert.deepEqual(backend.writes, ['bad', 'good'], 'the chain continues after a refused write')
  assert.deepEqual(errors, ['write-failed'], 'the earlier failure is reported once, not again')
  assert.equal(backend.stored, 'good')
  persistence.dispose()
})

test('an in-flight write is serialized ahead of the next document and flush waits for both', async () => {
  const backend = memoryBackend()
  const order = []
  let releaseFirst
  const firstGate = new Promise((resolve) => { releaseFirst = resolve })
  backend.write = async (text) => {
    order.push(`start:${text}`)
    if (text === 'one') await firstGate
    order.push(`end:${text}`)
    backend.stored = text
    return true
  }
  const persistence = createPersistence({ backend, debounceMs: 1000 })

  persistence.schedule('one')
  const firstFlush = persistence.flush()
  persistence.schedule('two')
  const secondFlush = persistence.flush()
  await hop()
  assert.deepEqual(order, ['start:one'], 'the second write waits for the first to settle')

  releaseFirst()
  await Promise.all([firstFlush, secondFlush])
  assert.deepEqual(order, ['start:one', 'end:one', 'start:two', 'end:two'], 'writes land in schedule order')
  assert.equal(backend.stored, 'two', 'the newest document wins')
  persistence.dispose()
})

test('a write that fails after the controller was disposed is swallowed instead of reported', async () => {
  const backend = memoryBackend()
  let fail
  const gate = new Promise((_resolve, reject) => { fail = reject })
  backend.write = async (text) => { backend.writes.push(text); await gate; return true }
  const errors = []
  const persistence = createPersistence({ backend, debounceMs: 5, onError: (message) => errors.push(message) })

  persistence.schedule('in flight')
  const flushing = persistence.flush()
  await hop()
  assert.deepEqual(backend.writes, ['in flight'], 'the write started before dispose')
  persistence.dispose()
  fail(new Error('disk went away'))
  await flushing
  assert.deepEqual(errors, [], 'a disposed controller does not report a failure the user can no longer act on')
})

// ---------------------------------------------------------------------------
// file-store.js - IndexedDB failure modes
// ---------------------------------------------------------------------------

/** A bare IDBRequest stand-in. */
function requestDouble() {
  return { result: undefined, error: null, onsuccess: null, onerror: null, onupgradeneeded: null, onblocked: null }
}

/** A working fake database, optionally wired for an upgrade or overridden per test. */
function fakeDb(rows, options = {}) {
  const names = options.names
  const created = options.created
  return {
    objectStoreNames: { contains: (name) => (names === undefined ? true : names.has(name)) },
    createObjectStore: (name) => {
      created?.push(name)
      names?.add(name)
      return {}
    },
    transaction: () => ({
      error: null,
      onabort: null,
      objectStore: () => ({
        get: (id) => {
          const request = requestDouble()
          queueMicrotask(() => { request.result = rows.get(id); request.onsuccess?.() })
          return request
        },
        put: (value, id) => {
          const request = requestDouble()
          queueMicrotask(() => { rows.set(id, value); request.result = id; request.onsuccess?.() })
          return request
        },
        delete: (id) => {
          const request = requestDouble()
          queueMicrotask(() => { rows.delete(id); request.onsuccess?.() })
          return request
        },
        getAllKeys: () => {
          const request = requestDouble()
          queueMicrotask(() => { request.result = [...rows.keys()]; request.onsuccess?.() })
          return request
        },
      }),
    }),
  }
}

/** A factory that opens `db` successfully on a microtask. */
function openFactory(db, onOpen) {
  return {
    open: () => {
      onOpen?.()
      const request = requestDouble()
      request.result = db
      queueMicrotask(() => { request.onsuccess?.() })
      return request
    },
  }
}

test('a factory whose open throws synchronously fails one read and is retried on the next call', async () => {
  const rows = new Map([['f_1', BLOB]])
  const attempts = []
  const factory = {
    open: () => {
      attempts.push('open')
      if (attempts.length === 1) throw new Error('open threw')
      const request = requestDouble()
      request.result = fakeDb(rows)
      queueMicrotask(() => { request.onsuccess?.() })
      return request
    },
  }
  const store = createFileStore({ factory })
  assert.equal(store.persistent(), true)

  assert.equal(await store.get('f_1'), undefined, 'the synchronous throw is a failed read, not a rejection')
  assert.equal(attempts.length, 1)
  assert.equal(await store.get('f_1'), BLOB, 'the next call gets a fresh open attempt')
  assert.equal(attempts.length, 2)
})

test('the first open creates the missing object store and a later open leaves it alone', async () => {
  const names = new Set()
  const created = []
  const db = fakeDb(new Map(), { names, created })
  const factory = {
    open: () => {
      const request = requestDouble()
      request.result = db
      queueMicrotask(() => { request.onupgradeneeded?.(); request.onsuccess?.() })
      return request
    },
  }

  const first = createFileStore({ factory })
  assert.equal(await first.get('missing'), undefined)
  assert.deepEqual(created, ['files'], 'the first open creates exactly the plugin store')
  assert.equal(names.has('files'), true)

  const second = createFileStore({ factory })
  assert.deepEqual(await second.keys(), [])
  assert.deepEqual(created, ['files'], 'an existing object store is not created a second time')
})

test('a database that refuses a transaction reports empty reads and failed writes instead of throwing', async () => {
  let opens = 0
  const db = fakeDb(new Map())
  db.transaction = () => { throw new Error('InvalidStateError: the database connection is closing') }
  const factory = openFactory(db, () => { opens += 1 })
  const store = createFileStore({ factory })

  assert.equal(await store.get('f_1'), undefined)
  assert.equal(await store.put('f_1', BLOB), false)
  assert.deepEqual(await store.keys(), [])
  await store.remove('f_1')
  assert.equal(opens, 1, 'the one open connection is reused for every failed operation')
})

test('the IndexedDB backend reports a request error, an aborted transaction, and their fallback messages', async () => {
  let mode = 'request-error'
  const db = fakeDb(new Map())
  db.transaction = () => {
    const transaction = {
      error: null,
      onabort: null,
      objectStore: () => ({
        get: () => {
          const request = requestDouble()
          queueMicrotask(() => {
            if (mode === 'request-error') {
              request.error = new Error('read failed')
              request.onerror?.()
            } else if (mode === 'request-default') {
              request.onerror?.()
            } else if (mode === 'tx-error') {
              transaction.error = new Error('tx aborted')
              transaction.onabort?.()
            } else if (mode === 'tx-default') {
              transaction.onabort?.()
            } else {
              request.result = 'value'
              request.onsuccess?.()
            }
          })
          return request
        },
      }),
    }
    return transaction
  }
  const backend = createIndexedDbBackend({ factory: openFactory(db) })

  await assert.rejects(backend.get('f_1'), /read failed/)
  mode = 'request-default'
  await assert.rejects(backend.get('f_1'), /indexeddb request failed/)
  mode = 'tx-error'
  await assert.rejects(backend.get('f_1'), /tx aborted/)
  mode = 'tx-default'
  await assert.rejects(backend.get('f_1'), /indexeddb transaction aborted/)
  mode = 'success'
  assert.equal(await backend.get('f_1'), 'value', 'the same connection still serves a later successful read')
})

// ---------------------------------------------------------------------------
// model.js / files.js / image.js - identifier fallbacks
// ---------------------------------------------------------------------------

test('identifiers still work when crypto.randomUUID is unavailable', () => {
  // The normal path first: a modern browser supplies crypto.randomUUID, and the
  // id is the prefix plus 16 hex characters from the UUID.
  const modern = Array.from({ length: 20 }, () => makeId('i'))
  for (const id of modern) assert.match(id, /^i_[0-9a-f]{16}$/, `modern entry id ${id}`)
  assert.equal(new Set(modern).size, 20)
  assert.match(createImageRef({ mediaType: 'image/png', data: 'QUJD' }).id, /^img_[0-9a-f]{16}$/)
  assert.match(createFileRef({ name: 'a.txt', size: 1, mediaType: 'text/plain' }).id, /^f_[0-9a-f]{16}$/)

  const previous = Object.getOwnPropertyDescriptor(globalThis, 'crypto')
  const restore = () => {
    if (previous === undefined) delete globalThis.crypto
    else Object.defineProperty(globalThis, 'crypto', previous)
  }
  try {
    for (const cryptoValue of [undefined, {}, { randomUUID: 'not a function' }]) {
      Object.defineProperty(globalThis, 'crypto', { configurable: true, writable: true, value: cryptoValue })

      const ids = Array.from({ length: 50 }, () => makeId('i'))
      for (const id of ids) assert.match(id, /^i_[a-z0-9]+$/, `entry id ${id}`)
      assert.equal(new Set(ids).size, 50, 'fallback entry ids do not collide inside one run')

      const images = Array.from({ length: 20 }, () => createImageRef({ mediaType: 'image/png', data: 'QUJD' }))
      for (const image of images) assert.match(image.id, /^img_[a-z0-9]+$/, `image id ${image.id}`)
      assert.equal(new Set(images.map((image) => image.id)).size, 20)

      const files = Array.from({ length: 20 }, () => createFileRef({ name: 'a.txt', size: 1, mediaType: 'text/plain' }))
      for (const file of files) assert.match(file.id, /^f_[a-z0-9]+$/, `file id ${file.id}`)
      assert.equal(new Set(files.map((file) => file.id)).size, 20)
    }
  } finally {
    restore()
  }
})
