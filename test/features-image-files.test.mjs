/**
 * Additional behaviour tests for images, files, the file byte store, the
 * long-paste question, drag geometry and persistence.
 *
 * These cases cover behaviour the existing per-module suites do not assert:
 * boundary values, refusal priority, damaged inputs and the failure/retry paths
 * of collaborators.
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import {
  MAX_DOC_IMAGE_CHARS, MAX_IMAGE_CHARS, MAX_IMAGES_PER_ITEM, base64OfDataUrl, collectImages,
  formatBytes, imageRefusal, totalImageChars,
} from '../src/client/image.js'
import {
  MAX_FILE_NAME_CHARS, cleanFileName, fileRefusal,
} from '../src/client/files.js'
import {
  createFileStore, createIndexedDbBackend,
} from '../src/client/file-store.js'
import {
  longPastePlan, resolveLongPaste,
} from '../src/client/paste.js'
import {
  edgeScrollStep,
} from '../src/client/drag-geometry.js'
import {
  createPersistence,
} from '../src/client/storage.js'
import { createPromptClipStore } from '../src/client/store.js'

/**
 * A file double the browser would hand in: a Blob with a name.
 * @param {string} name - file name.
 * @param {string} [type] - media type.
 * @param {number} [size] - byte count.
 * @returns {object} file-like object.
 */
function fileOf(name, type = 'image/png', size = 300) {
  const bytes = new Uint8Array(size)
  for (let index = 0; index < size; index += 1) bytes[index] = index % 251
  return { type, name, size, arrayBuffer: async () => bytes.buffer }
}

test('base64OfDataUrl reads only a plain base64 data URL', () => {
  assert.equal(base64OfDataUrl('data:image/png;base64,AAAA'), 'AAAA')
  assert.equal(base64OfDataUrl('data:text/plain;base64,SGVsbG8='), 'SGVsbG8=', 'any media type, as long as the body is base64')
  assert.equal(base64OfDataUrl('data:image/png,raw'), '', 'a URL without the base64 marker carries no base64 body')
  assert.equal(base64OfDataUrl('data:image/png;base64'), '', 'no comma, no body')
  assert.equal(base64OfDataUrl('data:image/png;base64,'), '', 'an empty body is an empty string')
  assert.equal(base64OfDataUrl('data:image/png;base64,AAAA,BBBB'), 'AAAA,BBBB', 'only the first comma splits type from body')
  assert.equal(base64OfDataUrl(null), '', 'a non-string is never a data URL')
  assert.equal(base64OfDataUrl(undefined), '')
  assert.equal(base64OfDataUrl(42), '')
})

test('formatBytes rounds at the kilobyte and megabyte boundaries', () => {
  assert.equal(formatBytes(1023), '1023 B')
  assert.equal(formatBytes(1024), '1 KB')
  assert.equal(formatBytes(1024 * 1024 - 1), '1024 KB', 'just under a megabyte still counts in kilobytes')
  assert.equal(formatBytes(1024 * 1024), '1.0 MB')
  assert.equal(formatBytes(1.5 * 1024 * 1024), '1.5 MB')
  assert.equal(formatBytes(Number.NaN), '0 B')
  assert.equal(formatBytes(Number.POSITIVE_INFINITY), '0 B')
  assert.equal(formatBytes(undefined), '0 B')
  assert.equal(formatBytes('2048'), '0 B', 'a non-number is not a size')
})

test('imageRefusal decides by priority and treats a non-numeric context as zero', () => {
  const small = { mediaType: 'image/png', data: 'A'.repeat(100) }
  const empty = { mediaType: 'image/png', data: '' }
  const huge = { mediaType: 'image/png', data: 'A'.repeat(MAX_IMAGE_CHARS + 1) }

  // The cap on the entry is checked before anything about the picture itself.
  assert.equal(imageRefusal(empty, { usedChars: 0, count: MAX_IMAGES_PER_ITEM }), 'tooManyImages')
  // An empty picture is named before the document budget is blamed.
  assert.equal(imageRefusal(empty, { usedChars: MAX_DOC_IMAGE_CHARS }), 'emptyImage')
  // A single oversized picture is named before the document budget is blamed.
  assert.equal(imageRefusal(huge, { usedChars: MAX_DOC_IMAGE_CHARS }), 'imageTooLarge')

  // Exactly at the per-image limit is allowed when the document has room.
  const atLimit = { mediaType: 'image/png', data: 'A'.repeat(MAX_IMAGE_CHARS) }
  assert.equal(imageRefusal(atLimit, { usedChars: 0 }), null)
  // Exactly at the document limit is allowed; one more character is not.
  const used = MAX_DOC_IMAGE_CHARS - MAX_IMAGE_CHARS
  assert.equal(imageRefusal(atLimit, { usedChars: used, count: 0 }), null)
  assert.equal(imageRefusal(atLimit, { usedChars: used + 1, count: 0 }), 'storageFull')

  // A damaged context must not make every image look refused.
  assert.equal(imageRefusal(small, { usedChars: Number.NaN, count: Number.NaN }), null)
  assert.equal(imageRefusal(small), null, 'no context at all is an empty document')
  // Infinity is not a damaged zero: infinite usage leaves no room, and an
  // infinite image count is already over the entry cap.
  assert.equal(imageRefusal(small, { usedChars: Number.POSITIVE_INFINITY, count: 0 }), 'storageFull')
  assert.equal(imageRefusal(small, { usedChars: 0, count: Number.POSITIVE_INFINITY }), 'tooManyImages')
  assert.equal(imageRefusal(small, { usedChars: Number.NEGATIVE_INFINITY, count: -4 }), null,
    'negative counters clamp to zero rather than refusing')
})

test('totalImageChars skips malformed image entries instead of throwing', () => {
  const items = [
    { images: [null, 'x', { mediaType: 'image/png' }, { data: 42 }, { data: 'AB' }] },
    { images: 'not a list' },
    {},
    { images: [{ data: 'CDE' }, undefined] },
  ]
  assert.equal(totalImageChars(items), 5, 'only the two string payloads count')
  assert.equal(totalImageChars('nope'), 0, 'a non-list document is empty usage')
  assert.equal(totalImageChars(null), 0)
})

test('collectImages respects images already on the entry and reports the first refusal', async () => {
  const oneLeft = await collectImages([fileOf('a.png'), fileOf('b.png')], {
    usedChars: 0, count: MAX_IMAGES_PER_ITEM - 1,
  })
  assert.deepEqual(oneLeft.images.map((image) => image.name), ['a.png'], 'only the last slot is filled')
  assert.equal(oneLeft.reason, 'tooManyImages', 'the second picture breaks the entry cap')

  const fullEntry = await collectImages([fileOf('a.png')], { usedChars: 0, count: MAX_IMAGES_PER_ITEM })
  assert.deepEqual(fullEntry.images, [])
  assert.equal(fullEntry.reason, 'tooManyImages')

  // A full document refuses the first picture for storageFull; the unsupported
  // file that follows must not overwrite that first reason.
  const fullDoc = await collectImages(
    [fileOf('a.png'), fileOf('b.zip', 'application/zip')],
    { usedChars: 2499999 },
  )
  assert.deepEqual(fullDoc.images, [])
  assert.equal(fullDoc.reason, 'storageFull', 'the first refusal wins over the later unsupported type')

  assert.deepEqual(await collectImages('not a list', { usedChars: 0 }), { images: [], reason: null })

  // The batch path reads the same counters: an infinite budget leaves no room
  // instead of resetting usage to zero and accepting every picture.
  assert.deepEqual(await collectImages([fileOf('a.png')], { usedChars: Number.POSITIVE_INFINITY }),
    { images: [], reason: 'storageFull' })
  assert.deepEqual(await collectImages([fileOf('a.png')], { usedChars: 0, count: Number.POSITIVE_INFINITY }),
    { images: [], reason: 'tooManyImages' })
})

test('a long file name keeps an extension only when it is short, and a path-only name is empty', () => {
  const longWithLongExtension = `${'a'.repeat(300)}.${'b'.repeat(20)}`
  const cleaned = cleanFileName(longWithLongExtension)
  assert.equal(cleaned.length, MAX_FILE_NAME_CHARS)
  assert.equal(cleaned, 'a'.repeat(MAX_FILE_NAME_CHARS), 'a 21-character extension is not worth keeping')

  const dotAtStart = `.${'a'.repeat(300)}`
  const hidden = cleanFileName(dotAtStart)
  assert.equal(hidden.length, MAX_FILE_NAME_CHARS)
  assert.equal(hidden, `.${'a'.repeat(MAX_FILE_NAME_CHARS - 1)}`, 'a leading dot is not an extension')

  assert.equal(cleanFileName('C:\\folder\\'), '', 'a path with no leaf has no name')
  assert.equal(cleanFileName('   '), '', 'whitespace only is empty')
  assert.equal(cleanFileName('dir/sub/  y.txt  '), 'y.txt', 'the leaf is trimmed after the path is dropped')

  const exact = 'z'.repeat(MAX_FILE_NAME_CHARS)
  assert.equal(cleanFileName(exact), exact, 'exactly at the limit nothing is cut')
  assert.equal(cleanFileName(`${exact}q`).length, MAX_FILE_NAME_CHARS)
})

test('fileRefusal refuses a non-string name and ignores a non-numeric count', () => {
  assert.equal(fileRefusal({ name: 42 }), 'unreadableFile', 'a numeric name is not a name')
  assert.equal(fileRefusal({ name: null }), 'unreadableFile')
  assert.equal(fileRefusal({ name: {} }), 'unreadableFile')
  assert.equal(fileRefusal({ name: '   ' }), 'unreadableFile', 'a whitespace-only name is not readable')
  assert.equal(fileRefusal({ name: '\t\n' }), 'unreadableFile')
  assert.equal(fileRefusal({ name: 'C:\\folder\\' }), 'unreadableFile', 'a path with no leaf cleans to no name')
  assert.equal(fileRefusal({ name: '  a.txt  ' }), null, 'a cleanable name is accepted')
  assert.equal(fileRefusal({ name: 'a.txt' }, { count: Number.NaN }), null, 'a damaged count is not a full entry')
  assert.equal(fileRefusal({ name: 'a.txt' }, { count: '8' }), null, 'a count that is not a number is ignored')
  assert.equal(fileRefusal({ name: 'a.txt' }, { count: Number.POSITIVE_INFINITY }), null)
  assert.equal(fileRefusal({ name: 'a.txt' }, {}), null, 'an empty context is a fresh entry')
})

test('a failed IndexedDB open is retried on the next call instead of poisoning the store', async () => {
  const rows = new Map()
  const db = {
    objectStoreNames: { contains: () => true },
    transaction: () => ({
      objectStore: () => ({
        get: (id) => {
          const request = { result: undefined, error: null, onsuccess: null, onerror: null }
          queueMicrotask(() => {
            request.result = rows.get(id)
            request.onsuccess?.()
          })
          return request
        },
      }),
      error: null,
      onabort: null,
    }),
  }
  const attempts = []
  const factory = {
    open: () => {
      const request = { result: db, error: null, onsuccess: null, onerror: null, onupgradeneeded: null }
      attempts.push(request)
      if (attempts.length === 1) {
        request.error = new Error('open failed')
        queueMicrotask(() => { request.onerror?.() })
      } else if (attempts.length === 2) {
        queueMicrotask(() => { request.onblocked?.() })
      } else {
        queueMicrotask(() => { request.onsuccess?.() })
      }
      return request
    },
  }

  const backend = createIndexedDbBackend({ factory })
  const store = createFileStore({ backend })
  assert.equal(store.persistent(), true, 'a real factory still counts as durable')

  assert.equal(await store.get('f_1'), undefined, 'the first open failed')
  assert.equal(attempts.length, 1)
  assert.equal(await store.get('f_1'), undefined, 'the second open was blocked')
  assert.equal(attempts.length, 2)
  rows.set('f_1', 'bytes')
  assert.equal(await store.get('f_1'), 'bytes', 'the third attempt reopened and served the read')
  assert.equal(attempts.length, 3)
})

test('the store normalizes null, non-array and numeric backend answers', async () => {
  const answers = {
    get: async (id) => (id === 'f_null' ? null : id === 'f_zero' ? 0 : id === 'f_empty' ? '' : undefined),
    put: async () => {},
    del: async () => {},
    keys: async () => [1, 'f_2'],
  }
  const store = createFileStore({ backend: answers })
  assert.equal(store.persistent(), true)
  assert.equal(await store.get('f_null'), undefined, 'a null answer is a missing file')
  assert.equal(await store.get('f_zero'), 0, 'a falsy but present value is returned as it is')
  assert.equal(await store.get('f_empty'), '', 'an empty string is a value, not a missing file')
  assert.deepEqual(await store.keys(), ['1', 'f_2'], 'key ids come back as strings')

  const oddKeys = createFileStore({
    backend: { get: async () => undefined, put: async () => {}, del: async () => {}, keys: async () => 'not a list' },
  })
  assert.deepEqual(await oddKeys.keys(), [], 'a non-array listing is an empty listing')
})

test('resolving a long paste without optional collaborators is safe', () => {
  assert.equal(longPastePlan('STASH'), 'ask', 'only the exact stored "clip" stashes')
  assert.equal(longPastePlan(null), 'ask')

  let counter = 0
  const store = createPromptClipStore({ newId: (prefix) => `${prefix}${++counter}` })
  const sent = []
  const driver = { sendItems: async (ids) => { sent.push([...ids]); return { sent: [...ids], failed: [], skipped: [] } } }
  const sessionId = 'session-b'

  // "just paste" with no insert callback still reports the choice and stashes nothing.
  assert.equal(resolveLongPaste('paste', { text: 'plain', store, sessionId }), 'paste')
  assert.equal(store.getSnapshot().items.length, 0)
  assert.equal(sent.length, 0)

  // "send" with no driver still records the clipboard entry instead of throwing.
  assert.equal(resolveLongPaste('send', { text: 'no driver', store, sessionId }), 'send')
  assert.equal(store.getSnapshot().items.length, 1)
  assert.equal(sent.length, 0, 'nothing was sent because there was no driver')

  // A driver is never asked to send an id the store did not hand back.
  const refusingStore = { addItem: () => undefined, setPasteMode: () => {} }
  assert.equal(resolveLongPaste('send', { text: 'lost', store: refusingStore, driver, sessionId }), 'send')
  assert.equal(sent.length, 0, 'an entry that was not added cannot be sent')
})

test('the edge scroll is zero exactly at the zone boundary and honours custom limits', () => {
  const box = { top: 200, bottom: 500 }
  assert.equal(edgeScrollStep(box, 228), 0, 'exactly at the top zone boundary nothing moves')
  assert.equal(edgeScrollStep(box, 227), -1, 'one pixel into the top zone is the slowest step')
  assert.equal(edgeScrollStep(box, 472), 0, 'exactly at the bottom zone boundary nothing moves')
  assert.equal(edgeScrollStep(box, 473), 1, 'one pixel into the bottom zone is the slowest step')
  assert.equal(edgeScrollStep(box, 200), -14, 'the middle of the zone is half its depth')
  assert.equal(edgeScrollStep(box, 500), 14)

  // Custom zone and cap.
  assert.equal(edgeScrollStep(box, 205, 10, 4), -3)
  assert.equal(edgeScrollStep(box, 500, 10, 4), 4, 'the step never exceeds the custom cap')
  assert.equal(edgeScrollStep(box, 199, 0, 16), -1, 'a zero zone only scrolls outside the box')
  assert.equal(edgeScrollStep(box, 228, 0, 16), 0)
  assert.equal(edgeScrollStep({ top: 200 }, 300), 0, 'a box without a bottom edge scrolls nothing')
})

test('a disposed persistence stops writing and adopting, and a throwing backend write is reported', async () => {
  const written = []
  let external = null
  const backend = {
    kind: 'test',
    read: async () => 'stored',
    write: async (text) => {
      written.push(text)
      if (text === 'boom') throw new Error('disk full')
      return true
    },
    subscribe: (listener) => {
      external = listener
      return () => { external = null }
    },
    isWritable: () => true,
  }
  const errors = []
  const adopted = []
  const persistence = createPersistence({
    backend,
    debounceMs: 10,
    onError: (message) => errors.push(message),
    onExternal: (text) => adopted.push(text),
  })

  assert.equal(await persistence.load(), 'stored')
  assert.equal(persistence.kind(), 'test')
  assert.equal(persistence.isWritable(), true)

  persistence.schedule('boom')
  await persistence.flush()
  assert.deepEqual(written, ['boom'])
  assert.deepEqual(errors, ['disk full'], 'a thrown backend error is reported, not left as an unhandled rejection')

  external('from another window')
  assert.deepEqual(adopted, ['from another window'])

  persistence.dispose()
  assert.equal(external, null, 'no external listener is left behind')
  persistence.schedule('after dispose')
  await persistence.flush()
  assert.deepEqual(written, ['boom'], 'a document scheduled after dispose is never written')
})
