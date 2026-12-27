import assert from 'node:assert/strict'
import test from 'node:test'
import { createLocalStorageBackend, createPersistence } from '../src/client/storage.js'

/** Install a fake `localStorage` for one test and restore the global afterwards. */
function withStorage(storage, callback) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, writable: true, value: storage })
  try {
    return callback()
  } finally {
    if (previous === undefined) delete globalThis.localStorage
    else Object.defineProperty(globalThis, 'localStorage', previous)
  }
}

/** In-memory backend with an external-writer hook, for persistence tests. */
function memoryBackend(initial) {
  let stored = initial
  const writes = []
  let external = null
  return {
    kind: 'memory',
    writes,
    read: async () => stored,
    write: async (text) => {
      writes.push(text)
      stored = text
      return true
    },
    subscribe: (listener) => {
      external = listener
      return () => { external = null }
    },
    isWritable: () => true,
    push: (text) => {
      stored = text
      if (external !== null) external(text)
    },
  }
}

test('the browser backend reads and writes one JSON string under its key', async () => {
  const map = new Map([['dsh.promptclip.v1', '{"stored":true}']])
  const storage = {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, value) },
  }
  await withStorage(storage, async () => {
    const backend = createLocalStorageBackend('dsh.promptclip.v1')
    assert.equal(backend.kind, 'local')
    assert.equal(backend.isWritable(), true)
    assert.equal(await backend.read(), '{"stored":true}')
    assert.equal(await backend.write('{"next":1}'), true)
    assert.equal(map.get('dsh.promptclip.v1'), '{"next":1}')
  })
})

test('a throwing browser storage reads as no document and refuses the write', async () => {
  const storage = {
    getItem: () => { throw new Error('denied') },
    setItem: () => { throw new Error('quota') },
  }
  await withStorage(storage, async () => {
    const backend = createLocalStorageBackend('dsh.promptclip.v1')
    assert.equal(await backend.read(), null)
    assert.equal(await backend.write('x'), false)
  })
})

test('without browser storage the backend stays inert instead of throwing', async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  delete globalThis.localStorage
  try {
    const backend = createLocalStorageBackend('dsh.promptclip.v1')
    assert.equal(backend.kind, 'local')
    assert.equal(backend.isWritable(), false)
    assert.equal(await backend.read(), null)
    assert.equal(await backend.write('x'), false)
    assert.equal(typeof backend.subscribe(() => {}), 'function')
  } finally {
    if (previous !== undefined) Object.defineProperty(globalThis, 'localStorage', previous)
  }
})

test('writes are debounced into one and flushed on demand', async () => {
  const backend = memoryBackend('start')
  const persistence = createPersistence({ backend, debounceMs: 30 })
  persistence.schedule('one')
  persistence.schedule('two')
  persistence.schedule('three')
  assert.equal(backend.writes.length, 0)
  await persistence.flush()
  assert.deepEqual(backend.writes, ['three'])
  assert.equal(persistence.kind(), 'memory')
  assert.equal(persistence.isWritable(), true)
  persistence.dispose()
})

test('load answers the stored document and flush without pending work is a no-op', async () => {
  const backend = memoryBackend('stored')
  const persistence = createPersistence({ backend, debounceMs: 1000 })
  assert.equal(await persistence.load(), 'stored')
  await persistence.flush()
  assert.deepEqual(backend.writes, [], 'nothing scheduled, nothing written')
  persistence.dispose()
})

test('an external document is adopted once and echoes are ignored', async () => {
  const backend = memoryBackend('start')
  const adopted = []
  const persistence = createPersistence({
    backend,
    debounceMs: 5,
    onExternal: (text) => adopted.push(text),
  })
  persistence.schedule('mine')
  await persistence.flush()
  // The write answer itself must not come back as an external change.
  assert.deepEqual(adopted, [])
  backend.push('from another window')
  assert.deepEqual(adopted, ['from another window'])
  backend.push('from another window')
  assert.deepEqual(adopted, ['from another window'])
  persistence.dispose()
})

test('a rejected write is reported without throwing, and a refusing backend is not writable', async () => {
  const backend = memoryBackend('start')
  backend.write = async () => false
  const errors = []
  const persistence = createPersistence({
    backend,
    debounceMs: 5,
    onError: (message) => errors.push(message),
  })
  persistence.schedule('x')
  await persistence.flush()
  assert.deepEqual(errors, ['write-failed'])

  const readOnly = memoryBackend('start')
  readOnly.isWritable = () => false
  const guarded = createPersistence({ backend: readOnly, debounceMs: 5 })
  assert.equal(guarded.isWritable(), false)
  persistence.dispose()
  guarded.dispose()
})

test('a disposed persistence ignores later schedules and stops adopting', async () => {
  const backend = memoryBackend('start')
  const adopted = []
  const persistence = createPersistence({
    backend,
    debounceMs: 1,
    onExternal: (text) => adopted.push(text),
  })
  persistence.dispose()
  persistence.schedule('after dispose')
  await persistence.flush()
  assert.deepEqual(backend.writes, [])
  backend.push('after dispose')
  assert.deepEqual(adopted, [])
})
