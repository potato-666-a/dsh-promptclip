import assert from 'node:assert/strict'
import test from 'node:test'

import {
  QUEUE_PREVIEW_CHARS, REMOVE_ACTION, STASH_BLOCKED_REASONS, createHostPromptPort, createHostQueuePort,
  describeQueueItem, editAction, isStashBlocked, preview, resolveConversation, stashPayload, stashQueueItem,
  stashQueueItems,
} from '../src/client/host-queue.js'
import { MAX_DOC_IMAGE_CHARS, MAX_IMAGE_CHARS } from '../src/client/image.js'

/** A queued user message as the Host projects it. */
function queued(id, text) {
  return { id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }
}

test('a queued message is described by its text, preview, and editability', () => {
  const row = describeQueueItem(queued('m1', '  one\n  two  '))
  assert.equal(row.id, 'm1')
  assert.equal(row.text, 'one\n  two')
  assert.equal(row.preview, 'one two')
  assert.equal(row.editable, true)
  assert.equal(row.extraBlocks, 0)
})

test('a message carrying an image or a file cannot be edited', () => {
  const row = describeQueueItem({
    id: 'm2',
    role: 'user',
    content: [{ type: 'text', text: 'look' }, { type: 'image', attachment: { id: 'a1' } }],
    source: { kind: 'user' },
  })
  assert.equal(row.text, 'look')
  assert.equal(row.editable, false, 'editing would drop the image')
  assert.equal(row.extraBlocks, 1)
  assert.equal(row.stashable, false, 'an image block without inline data cannot be rebuilt')
  assert.equal(row.stashBlocked, 'unsupported')
})

test('an empty or malformed queue entry never becomes a row', () => {
  assert.equal(describeQueueItem({ id: 'm3', content: [], source: { kind: 'user' } }).editable, false)
  assert.equal(describeQueueItem({ id: 'm4' }).text, '')
  assert.equal(describeQueueItem(undefined).id, '')
  assert.equal(describeQueueItem({ content: [{ type: 'text', text: 'x' }] }).id, '')
})

test('previews collapse to one line and stop at the limit', () => {
  assert.equal(preview('\n\n  spaced   out \t text \n'), 'spaced out text')
  const long = preview('x'.repeat(QUEUE_PREVIEW_CHARS + 40))
  assert.equal(long.length, QUEUE_PREVIEW_CHARS)
  assert.equal(long.endsWith('…'), true)
  assert.equal(preview(undefined), '')
})

test('edit and remove payloads match the host QueueAction vocabulary', () => {
  assert.deepEqual(editAction('new'), { kind: 'edit', content: [{ type: 'text', text: 'new' }] })
  assert.deepEqual(REMOVE_ACTION, { kind: 'remove' })
  assert.equal(Object.isFrozen(REMOVE_ACTION), true, 'a shared action must not be mutated by a caller')
  assert.deepEqual(editAction(undefined).content, [{ type: 'text', text: '' }])
})

/** A context whose session scope answers with a recording conversation face. */
function fakeContext(behaviour = {}) {
  const calls = []
  const conversation = {
    updateQueue: async (itemId, action) => {
      calls.push({ itemId, action })
      if (behaviour.fail !== undefined) throw new Error(behaviour.fail)
      return undefined
    },
  }
  const ctx = {
    sessions: {
      scope: (sessionId) => (behaviour.noScope === true
        ? undefined
        : { get: (name) => (name === 'conversation' ? (behaviour.noConversation === true ? undefined : conversation) : undefined) }),
    },
  }
  return { ctx, calls }
}

test('the port reaches the session-scoped conversation face', async () => {
  const { ctx, calls } = fakeContext()
  const port = createHostQueuePort(ctx)
  assert.equal(port.available('s1'), true)
  assert.deepEqual(await port.remove('s1', 'm1'), { ok: true })
  assert.deepEqual(await port.edit('s1', 'm2', 'edited'), { ok: true })
  assert.deepEqual(calls, [
    { itemId: 'm1', action: { kind: 'remove' } },
    { itemId: 'm2', action: { kind: 'edit', content: [{ type: 'text', text: 'edited' }] } },
  ])
})

test('a refusal becomes an answer, never a throw', async () => {
  const { ctx } = fakeContext({ fail: 'session/queue-item-not-found: gone' })
  const port = createHostQueuePort(ctx)
  const result = await port.remove('s1', 'm1')
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'refused')
  assert.match(result.detail, /queue-item-not-found/)
})

test('a deployment without the session scope is reported, not guessed at', async () => {
  for (const behaviour of [{ noScope: true }, { noConversation: true }]) {
    const { ctx } = fakeContext(behaviour)
    const port = createHostQueuePort(ctx)
    assert.equal(port.available('s1'), false)
    assert.deepEqual(await port.remove('s1', 'm1'), { ok: false, reason: 'unavailable' })
  }
  const bare = createHostQueuePort({})
  assert.equal(bare.available('s1'), false)
  assert.deepEqual(await bare.edit('s1', 'm1', 'x'), { ok: false, reason: 'unavailable' })
})

test('a row without an identity is refused before it reaches the host', async () => {
  const { ctx, calls } = fakeContext()
  const port = createHostQueuePort(ctx)
  assert.deepEqual(await port.remove('s1', ''), { ok: false, reason: 'stale' })
  // No session means no conversation face at all, so that is the reported cause.
  assert.deepEqual(await port.remove('', 'm1'), { ok: false, reason: 'unavailable' })
  assert.equal(calls.length, 0)
})

test('resolveConversation accepts either the service on ctx or through ctx.get', () => {
  const { ctx } = fakeContext()
  assert.notEqual(resolveConversation(ctx, 's1'), undefined)
  const viaGet = { get: (name) => (name === 'sessions' ? ctx.sessions : undefined) }
  assert.notEqual(resolveConversation(viaGet, 's1'), undefined)
  assert.equal(resolveConversation(ctx, ''), undefined, 'no session, no queue')
})

/**
 * A context whose Session scope answers with a recording conversation face and,
 * optionally, a Session object that can admit content blocks itself.
 * @param {object} [behaviour] - knobs.
 * @returns {object} fake context and recording sinks.
 */
function promptContext(behaviour = {}) {
  const sent = []
  const prompted = []
  const uploaded = []
  const conversation = {
    send: async (text) => { sent.push(text) },
  }
  const session = {
    prompt: async (blocks, mode) => {
      prompted.push({ blocks, mode })
      return behaviour.promptResult ?? { ok: true }
    },
  }
  const services = {
    sessions: {
      scope: () => ({ get: (name) => (name === 'conversation' ? conversation : undefined) }),
      binding: (sessionId) => (behaviour.noBinding === true ? undefined : { session }),
    },
  }
  if (behaviour.withUploader !== false) {
    services.fileUpload = {
      upload: async (sessionId, blob, name) => {
        uploaded.push({ sessionId, type: blob?.type, size: blob?.size, name })
        if (behaviour.uploadFails === true) throw new Error('upload refused')
        // A RemoteResult: the receipt is read out of the value branch.
        return behaviour.uploadResult ?? { ok: true, value: { receiptId: 'receipt-1', file: { id: 'f-1' } } }
      },
    }
  }
  return { ctx: services, sent, prompted, uploaded }
}

/**
 * A file byte store answering from a plain map.
 * @param {object[]} entries - `[id, blob]` pairs.
 * @returns {{get: Function}} the store face the port reads.
 */
function fileStoreOf(entries = []) {
  const blobs = new Map(entries)
  return { get: async (id) => blobs.get(id) }
}

/** One storeable picture, already inline in the document. */
const PICTURE = { id: 'img1', mediaType: 'image/png', data: 'QUJD', name: 'a.png' }

/** One stored file record plus the bytes behind it. */
const FILE = { id: 'file-1', name: 'notes.txt', size: 3, mediaType: 'text/plain' }
const FILE_BLOB = new Blob(['abc'], { type: 'text/plain' })

test('text still goes through the conversation send verb', async () => {
  const { ctx, sent, prompted } = promptContext()
  const port = createHostPromptPort(ctx)
  assert.deepEqual(await port.send('s1', 'hello'), { ok: true })
  assert.deepEqual(sent, ['hello'])
  assert.deepEqual(prompted, [], 'no content blocks are built for plain text')
})

test('a picture goes inline as an image block, without touching the uploader', async () => {
  const { ctx, sent, prompted, uploaded } = promptContext()
  const port = createHostPromptPort(ctx)
  assert.deepEqual(await port.send('s1', 'look', [PICTURE]), { ok: true })
  assert.deepEqual(sent, [], 'an entry with pictures cannot use the text-only verb')
  assert.deepEqual(uploaded, [], 'a picture needs no upload: the host promotes the inline block itself')
  assert.deepEqual(prompted, [{
    blocks: [{ type: 'image', mediaType: 'image/png', data: 'QUJD' }, { type: 'text', text: 'look' }],
    mode: 'queue',
  }], 'attachments first, text last — the order the composer serializes its own attachments in')
})

test('a caption-less entry sends its pictures with no empty text block', async () => {
  const { ctx, prompted } = promptContext()
  const port = createHostPromptPort(ctx)
  await port.send('s1', '   ', [PICTURE, { ...PICTURE, id: 'img2' }])
  assert.equal(prompted.length, 1)
  assert.deepEqual(prompted[0].blocks.map((block) => block.type), ['image', 'image'], 'order is preserved')
})

test('a file is staged with the uploader and referenced by its receipt', async () => {
  const { ctx, sent, prompted, uploaded } = promptContext()
  const port = createHostPromptPort(ctx, { files: fileStoreOf([[FILE.id, FILE_BLOB]]) })
  assert.deepEqual(await port.send('s1', 'see', [], [FILE]), { ok: true })
  assert.deepEqual(sent, [], 'an entry with a file cannot use the text-only verb')
  assert.equal(uploaded.length, 1)
  assert.equal(uploaded[0].sessionId, 's1')
  assert.equal(uploaded[0].name, 'notes.txt')
  assert.equal(uploaded[0].type, 'text/plain')
  assert.equal(uploaded[0].size, 3, 'the bytes come back from the file store, unchanged')
  assert.deepEqual(prompted, [{
    blocks: [{ type: 'file', receiptId: 'receipt-1' }, { type: 'text', text: 'see' }],
    mode: 'queue',
  }], 'the host takes a generic file only by receipt, exactly like the composer sends it')
})

test('pictures come before files and both before the text', async () => {
  const { ctx, prompted } = promptContext()
  const port = createHostPromptPort(ctx, { files: fileStoreOf([[FILE.id, FILE_BLOB]]) })
  await port.send('s1', 'both', [PICTURE], [FILE])
  assert.deepEqual(prompted[0].blocks.map((block) => block.type), ['image', 'file', 'text'])
})

test('a file whose bytes are gone is reported, never sent without it', async () => {
  const { ctx, prompted, uploaded } = promptContext()
  const port = createHostPromptPort(ctx, { files: fileStoreOf([]) })
  assert.deepEqual(await port.send('s1', 'see', [], [FILE]), { ok: false, reason: 'fileMissing' })
  assert.deepEqual(prompted, [], 'the message must not go out missing its file')
  assert.deepEqual(uploaded, [], 'nothing was uploaded')
})

test('without an uploader a file entry says files are unsupported', async () => {
  const { ctx, prompted } = promptContext({ withUploader: false })
  const port = createHostPromptPort(ctx, { files: fileStoreOf([[FILE.id, FILE_BLOB]]) })
  assert.deepEqual(await port.send('s1', 'see', [], [FILE]), { ok: false, reason: 'filesUnsupported' })
  assert.deepEqual(prompted, [])
})

test('an uploader that refuses the upload fails the whole entry', async () => {
  const { ctx, prompted } = promptContext({ uploadFails: true })
  const port = createHostPromptPort(ctx, { files: fileStoreOf([[FILE.id, FILE_BLOB]]) })
  const result = await port.send('s1', 'see', [], [FILE])
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'sendFailed')
  assert.match(result.detail, /upload refused/)
  assert.deepEqual(prompted, [], 'a refusal is not a delivery')
})

test('an uploader that answers with a failure branch is not mistaken for a receipt', async () => {
  const { ctx, prompted } = promptContext({
    uploadResult: { ok: false, error: { code: 'upload/too-big', message: 'too big' } },
  })
  const port = createHostPromptPort(ctx, { files: fileStoreOf([[FILE.id, FILE_BLOB]]) })
  const result = await port.send('s1', 'see', [], [FILE])
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'sendFailed')
  assert.match(result.detail, /too big/)
  assert.deepEqual(prompted, [])
})

test('a host that refuses the prompt is reported, never swallowed', async () => {
  const { ctx } = promptContext({ promptResult: { ok: false, error: { code: 'session/busy', message: 'busy' } } })
  const port = createHostPromptPort(ctx)
  const result = await port.send('s1', 'x', [PICTURE])
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'refused')
  assert.match(result.detail, /busy/)
})

test('a session that cannot take blocks says so, per attachment kind', async () => {
  const pictures = promptContext({ noBinding: true })
  const picturePort = createHostPromptPort(pictures.ctx)
  assert.deepEqual(await picturePort.send('s1', 'x', [PICTURE]), { ok: false, reason: 'imagesUnsupported' })
  assert.deepEqual(pictures.prompted, [])

  const files = promptContext({ noBinding: true })
  const filePort = createHostPromptPort(files.ctx, { files: fileStoreOf([[FILE.id, FILE_BLOB]]) })
  assert.deepEqual(await filePort.send('s1', 'x', [], [FILE]), { ok: false, reason: 'filesUnsupported' })
  assert.deepEqual(files.prompted, [])
})

/** An image block as the host projects it: the bytes come along inline. */
const QUEUED_IMAGE = { type: 'image', mediaType: 'image/PNG', data: 'QUJD', name: 'chart.png' }

test('a queued message is read back into the payload the clipboard stores', () => {
  assert.deepEqual(stashPayload(queued('m1', '  one\n  two  ')), {
    text: 'one\n  two',
    images: [],
    files: 0,
    carryable: true,
    blocked: undefined,
  })
  // The projection carries the picture's base64, which is exactly a stored image
  // record minus the id the store hands out. The media type is normalized.
  assert.deepEqual(stashPayload({ id: 'm2', content: [QUEUED_IMAGE, { type: 'text', text: 'look' }] }), {
    text: 'look',
    images: [{ mediaType: 'image/png', data: 'QUJD', name: 'chart.png' }],
    files: 0,
    carryable: true,
    blocked: undefined,
  })
  assert.deepEqual(stashPayload({ id: 'm3', content: [QUEUED_IMAGE] }).text, '', 'a caption-less picture still carries')
})

test('a row with a file cannot come back: the host keeps only the upload receipt', () => {
  const payload = stashPayload({ id: 'm4', content: [{ type: 'file', receiptId: 'r1' }, { type: 'text', text: 'see' }] })
  assert.equal(payload.text, 'see', 'the text is still readable...')
  assert.equal(payload.files, 1)
  assert.equal(payload.carryable, false, '...but moving it would lose the file')
  assert.equal(payload.blocked, 'files')
})

test('a row whose content cannot be rebuilt is refused, never half-stored', () => {
  // An image block with no inline data (an older projection shape, or a media
  // type the clipboard cannot store) has nothing to rebuild from.
  const noData = stashPayload({ id: 'm5', content: [{ type: 'image', mediaType: 'image/png', data: '' }] })
  assert.equal(noData.carryable, false)
  assert.equal(noData.blocked, 'unsupported')
  const oddType = stashPayload({ id: 'm6', content: [{ type: 'image', mediaType: 'image/tiff', data: 'QUJD' }] })
  assert.equal(oddType.blocked, 'unsupported')
  const unknown = stashPayload({ id: 'm7', content: [{ type: 'audio', data: 'x' }] })
  assert.equal(unknown.blocked, 'unsupported')

  const empty = stashPayload({ id: 'm8', content: [] })
  assert.equal(empty.carryable, false)
  assert.equal(empty.blocked, 'empty')

  // One entry may hold eight pictures; nine would silently drop the last.
  const nine = Array.from({ length: 9 }, () => QUEUED_IMAGE)
  const over = stashPayload({ id: 'm9', content: nine })
  assert.equal(over.carryable, false)
  assert.equal(over.blocked, 'tooMany')
  const eight = stashPayload({ id: 'm10', content: nine.slice(0, 8) })
  assert.equal(eight.carryable, true, 'exactly the limit still comes back whole')
})

test('blocked reasons are told apart from a failed move', () => {
  assert.deepEqual([...STASH_BLOCKED_REASONS], ['files', 'unsupported', 'tooMany', 'tooLarge', 'storageFull', 'empty'])
  for (const reason of STASH_BLOCKED_REASONS) assert.equal(isStashBlocked(reason), true, reason)
  for (const reason of ['stale', 'refused', 'unavailable', 'stashFailed', undefined, '']) {
    assert.equal(isStashBlocked(reason), false, String(reason))
  }
})

/**
 * A queue port that records what it was asked and answers a fixed result.
 * @param {object} [options] - knobs.
 * @param {object} [options.remove] - the result `remove` answers (default success).
 * @returns {{port: object, removes: object[]}} the port and its call log.
 */
function stashQueuePort(options = {}) {
  const removes = []
  return {
    removes,
    port: {
      remove: async (sessionId, itemId) => {
        removes.push({ sessionId, itemId })
        return options.remove ?? { ok: true }
      },
    },
  }
}

/**
 * A store stub that records what it was handed and answers an id.
 * @param {object} [options] - knobs.
 * @param {string|undefined} [options.id] - the id to answer; `null` answers nothing.
 * @returns {{addItem: Function, adds: object[]}} the stub and its call log.
 */
function stashStore(options = {}) {
  const adds = []
  return {
    adds,
    addItem: (text, images, files) => {
      adds.push({ text, images, files })
      return options.id === null ? undefined : (options.id ?? 'i-new')
    },
  }
}

test('moving one row back removes it from the host first, then stores it', async () => {
  const order = []
  const hostQueue = { remove: async (sessionId, itemId) => { order.push(`remove:${sessionId}:${itemId}`); return { ok: true } } }
  const store = { addItem: (text, images, files) => { order.push('add'); return 'i1' } }
  const message = { id: 'm1', content: [QUEUED_IMAGE, { type: 'text', text: 'look' }] }

  assert.deepEqual(await stashQueueItem(hostQueue, 's1', message, store.addItem), { ok: true, itemId: 'i1', chars: 4 })
  assert.deepEqual(order, ['remove:s1:m1', 'add'], 'a refused removal must not leave a copy behind')
})

test('a row that cannot come back is refused before the host is even asked', async () => {
  const { port, removes } = stashQueuePort()
  const store = stashStore()
  const fileRow = { id: 'm2', content: [{ type: 'file', receiptId: 'r1' }] }
  const result = await stashQueueItem(port, 's1', fileRow, store.addItem)
  assert.deepEqual(result, { ok: false, reason: 'files' })
  assert.deepEqual(removes, [], 'nothing was removed, so nothing was lost')
  assert.deepEqual(store.adds, [])
})

test('a refusal from the host leaves the row in the queue and stores nothing', async () => {
  const { port } = stashQueuePort({ remove: { ok: false, reason: 'refused', detail: 'session/queue-item-not-found: gone' } })
  const store = stashStore()
  const result = await stashQueueItem(port, 's1', queued('m1', 'x'), store.addItem)
  assert.deepEqual(result, { ok: false, reason: 'refused', detail: 'session/queue-item-not-found: gone' })
  assert.deepEqual(store.adds, [], 'the text must not be copied into the clipboard as well')
})

test('a store that answers no id is reported as a failed move, not counted as one', async () => {
  const { port } = stashQueuePort()
  const store = stashStore({ id: null })
  assert.deepEqual(await stashQueueItem(port, 's1', queued('m1', 'x'), store.addItem), { ok: false, reason: 'stashFailed' })
})

test('a row with no identity, or a deployment without a port, is refused', async () => {
  const { port, removes } = stashQueuePort()
  const store = stashStore()
  assert.deepEqual(await stashQueueItem(port, 's1', { content: [{ type: 'text', text: 'x' }] }, store.addItem), {
    ok: false,
    reason: 'stale',
  })
  assert.deepEqual(await stashQueueItem(undefined, 's1', queued('m1', 'x'), store.addItem), {
    ok: false,
    reason: 'unavailable',
  })
  assert.deepEqual(removes, [])
})

test('moving every row walks the queue in order and skips what cannot come back', async () => {
  const { port, removes } = stashQueuePort()
  const store = stashStore()
  const queue = [
    queued('m1', 'first'),
    { id: 'm2', content: [{ type: 'file', receiptId: 'r1' }] },
    queued('m3', 'third'),
  ]
  const tally = await stashQueueItems(port, 's1', queue, store.addItem)
  assert.deepEqual(tally.results.map((entry) => [entry.id, entry.ok, entry.reason]), [
    ['m1', true, undefined],
    ['m2', false, 'files'],
    ['m3', true, undefined],
  ])
  assert.deepEqual([tally.moved, tally.skipped, tally.failed], [2, 1, 0])
  assert.deepEqual(removes.map((call) => call.itemId), ['m1', 'm3'], 'the file row was never touched')
  assert.deepEqual(store.adds.map((call) => call.text), ['first', 'third'], 'the clipboard keeps queue order')
})

test('a host refusal in the middle does not stop the rest of the batch', async () => {
  let seen = 0
  const hostQueue = {
    remove: async (_sessionId, itemId) => {
      seen += 1
      return seen === 2 ? { ok: false, reason: 'refused', detail: 'busy' } : { ok: true }
    },
  }
  const store = stashStore()
  const tally = await stashQueueItems(hostQueue, 's1', [queued('m1', 'a'), queued('m2', 'b'), queued('m3', 'c')], store.addItem)
  assert.deepEqual([tally.moved, tally.skipped, tally.failed], [2, 0, 1])
  assert.deepEqual(tally.results.map((entry) => entry.id), ['m1', 'm2', 'm3'])
  assert.deepEqual(tally.results[1], { id: 'm2', ok: false, reason: 'refused', detail: 'busy' })
  assert.deepEqual(store.adds.map((call) => call.text), ['a', 'c'])
})

test('a port that splices the projection it was handed does not cost later rows', async () => {
  // A host projection can be the live array itself; removing from it while the
  // loop walks it would otherwise skip the row after each move.
  const queue = [queued('m1', 'a'), queued('m2', 'b'), queued('m3', 'c')]
  const hostQueue = {
    remove: async (_sessionId, itemId) => {
      const index = queue.findIndex((row) => row.id === itemId)
      if (index < 0) return { ok: false, reason: 'stale' }
      queue.splice(index, 1)
      return { ok: true }
    },
  }
  const store = stashStore()
  const tally = await stashQueueItems(hostQueue, 's1', queue, store.addItem)
  assert.deepEqual([tally.moved, tally.skipped, tally.failed], [3, 0, 0])
  assert.deepEqual(store.adds.map((call) => call.text), ['a', 'b', 'c'])
  assert.deepEqual(queue, [], 'the projection itself was emptied by the port')
})

test('an empty or malformed queue moves nothing and reports nothing', async () => {
  const { port } = stashQueuePort()
  const store = stashStore()
  for (const queue of [[], undefined, null]) {
    assert.deepEqual(await stashQueueItems(port, 's1', queue, store.addItem), {
      moved: 0,
      skipped: 0,
      failed: 0,
      results: [],
    })
  }
  assert.deepEqual(store.adds, [])
})

/** One inline picture block as the projection carries it, with `chars` base64 characters. */
function queuedPicture(id, chars) {
  return {
    id,
    role: 'user',
    content: [{ type: 'image', mediaType: 'image/png', data: 'A'.repeat(chars) }],
    source: { kind: 'user' },
  }
}

test('a picture heavier than the clipboard per-image budget cannot come back', () => {
  // The composer takes a picture as it is; the clipboard caps one entry's
  // picture at MAX_IMAGE_CHARS characters, and storing past that would break the
  // document's own invariant.
  const over = stashPayload(queuedPicture('p1', MAX_IMAGE_CHARS + 1))
  assert.equal(over.carryable, false)
  assert.equal(over.blocked, 'tooLarge')
  assert.equal(over.images.length, 0, 'the oversized picture is not kept as a partial payload')
  const atLimit = stashPayload(queuedPicture('p2', MAX_IMAGE_CHARS))
  assert.equal(atLimit.carryable, true, 'exactly the per-image limit still comes back')
})

test('a row that would break the document image budget is refused before the host is asked', async () => {
  const { port, removes } = stashQueuePort()
  const store = stashStore()
  const picture = queuedPicture('p1', 4)
  const result = await stashQueueItem(port, 's1', picture, store.addItem, {
    usedChars: MAX_DOC_IMAGE_CHARS,
  })
  assert.deepEqual(result, { ok: false, reason: 'storageFull' })
  assert.deepEqual(removes, [], 'nothing was removed, so nothing was lost')
  assert.deepEqual(store.adds, [], 'the budget is checked before storing')

  // A text-only row costs no image budget, so the same full document does not
  // stop it.
  const text = await stashQueueItem(port, 's1', queued('m1', 'hi'), store.addItem, {
    usedChars: MAX_DOC_IMAGE_CHARS,
  })
  assert.deepEqual(text, { ok: true, itemId: 'i-new', chars: 0 })
})

test('moving every row keeps a running image budget, so a later picture is refused', async () => {
  const { port, removes } = stashQueuePort()
  const store = stashStore()
  // Room for exactly one 4-character picture, and the queue holds two.
  const usedChars = MAX_DOC_IMAGE_CHARS - 4
  const tally = await stashQueueItems(
    port,
    's1',
    [queuedPicture('p1', 4), queued('m2', 'between'), queuedPicture('p3', 4)],
    store.addItem,
    { usedChars },
  )
  assert.deepEqual(tally.results.map((entry) => [entry.id, entry.ok, entry.reason]), [
    ['p1', true, undefined],
    ['m2', true, undefined],
    ['p3', false, 'storageFull'],
  ])
  assert.deepEqual([tally.moved, tally.skipped, tally.failed], [2, 1, 0], 'a budget refusal is skipped, not failed')
  assert.deepEqual(removes.map((call) => call.itemId), ['p1', 'm2'], 'the refused picture stays in the queue')
  assert.deepEqual(store.adds.map((call) => call.text), ['', 'between'])
  assert.equal(store.adds[0].images.length, 1)
})
