/**
 * The byte store behind a clipboard file.
 *
 * The document holds the record; this is where the bytes wait until the entry is
 * sent. Nothing here may throw at the panel: a browser without IndexedDB, a
 * failed write and a missing record all resolve to a falsy answer.
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import {
  FILE_DB_NAME, FILE_STORE_NAME, createFileStore, createIndexedDbBackend, createMemoryBackend,
} from '../src/client/file-store.js'

/** One byte payload. */
const BLOB = new Blob(['hello'], { type: 'text/plain' })

test('the memory backend holds bytes by id', async () => {
  const backend = createMemoryBackend(new Map([['f_seed', BLOB]]))
  assert.equal(await backend.get('f_seed'), BLOB)
  assert.equal(await backend.get('f_missing'), undefined)

  await backend.put('f_new', BLOB)
  assert.deepEqual((await backend.keys()).sort(), ['f_new', 'f_seed'])

  await backend.del(['f_seed'])
  assert.equal(await backend.get('f_seed'), undefined, 'a deleted id is gone')
  assert.deepEqual(await backend.keys(), ['f_new'])
})

test('bytes go in, come back, and go away', async () => {
  const store = createFileStore({ backend: createMemoryBackend() })
  assert.equal(store.persistent(), true, 'an explicit backend counts as durable')

  assert.equal(await store.put('f_1', BLOB), true)
  assert.equal(await store.get('f_1'), BLOB, 'the very same bytes come back')
  assert.deepEqual(await store.keys(), ['f_1'])

  await store.remove('f_1')
  assert.equal(await store.get('f_1'), undefined, 'removed bytes are gone')
  assert.deepEqual(await store.keys(), [])
})

test('a batch removal forgets several files at once and tolerates junk', async () => {
  const store = createFileStore({ backend: createMemoryBackend() })
  await store.put('f_1', BLOB)
  await store.put('f_2', BLOB)
  await store.put('f_3', BLOB)

  await store.remove(['f_1', 'f_3', '', null, 7])
  assert.deepEqual(await store.keys(), ['f_2'], 'only the named ids are forgotten')

  await store.remove([])
  await store.remove('')
  assert.deepEqual(await store.keys(), ['f_2'], 'an empty request changes nothing')
})

test('without IndexedDB the store falls back to memory and says it is not durable', async () => {
  // `createIndexedDbBackend` answers undefined when there is no factory at all.
  assert.equal(createIndexedDbBackend({ factory: undefined }), undefined)
  assert.equal(createIndexedDbBackend({ factory: null }), undefined)

  // A File store created with an explicit `factory: null` takes that same path.
  const store = createFileStore({ factory: null })
  assert.equal(store.persistent(), false, 'memory-only bytes do not outlive the page')
  assert.equal(await store.put('f_1', BLOB), true, 'the file is still kept while the page lives')
  assert.equal(await store.get('f_1'), BLOB)
})

test('a backend that fails reports failure instead of throwing', async () => {
  const broken = {
    get: async () => { throw new Error('get failed') },
    put: async () => { throw new Error('quota exceeded') },
    del: async () => { throw new Error('delete failed') },
    keys: async () => { throw new Error('read failed') },
  }
  const store = createFileStore({ backend: broken })

  assert.equal(await store.put('f_1', BLOB), false, 'a failed write is reported as false')
  assert.equal(await store.get('f_1'), undefined, 'a failed read is a missing file')
  assert.deepEqual(await store.keys(), [], 'a failed listing is an empty listing')
  await store.remove('f_1') // must resolve, not reject
})

test('an empty id is refused before the backend is touched', async () => {
  let touched = 0
  const counting = {
    get: async () => { touched += 1; return BLOB },
    put: async () => { touched += 1 },
    del: async () => { touched += 1 },
    keys: async () => { touched += 1; return [] },
  }
  const store = createFileStore({ backend: counting })

  assert.equal(await store.put('', BLOB), false)
  assert.equal(await store.put(undefined, BLOB), false)
  assert.equal(await store.get(''), undefined)
  assert.equal(await store.get(null), undefined)
  await store.remove('')
  assert.equal(touched, 0, 'no id, no round trip')
})

test('the database and object store names are the documented ones', () => {
  assert.equal(FILE_DB_NAME, 'dsh-promptclip')
  assert.equal(FILE_STORE_NAME, 'files')
})

test('a fake IndexedDB factory is used through the real backend', async () => {
  // Just enough of IDBFactory to prove the plumbing: one store, one transaction.
  const rows = new Map()
  const request = (work) => {
    const req = { result: undefined, error: null, onsuccess: null, onerror: null }
    queueMicrotask(() => {
      try {
        req.result = work()
        req.onsuccess?.()
      } catch (error) {
        req.error = error
        req.onerror?.()
      }
    })
    return req
  }
  const db = {
    objectStoreNames: { contains: () => true },
    transaction: () => ({
      objectStore: () => ({
        get: (id) => request(() => rows.get(id)),
        put: (value, id) => request(() => { rows.set(id, value); return id }),
        delete: (id) => request(() => { rows.delete(id); return undefined }),
        getAllKeys: () => request(() => [...rows.keys()]),
      }),
      error: null,
      onabort: null,
    }),
  }
  const factory = {
    open: () => {
      const req = { result: db, error: null, onsuccess: null, onerror: null, onupgradeneeded: null }
      queueMicrotask(() => { req.onsuccess?.() })
      return req
    },
  }

  const backend = createIndexedDbBackend({ factory })
  assert.notEqual(backend, undefined, 'a factory means a real backend')
  const store = createFileStore({ backend })
  assert.equal(store.persistent(), true)

  assert.equal(await store.put('f_1', BLOB), true)
  assert.equal(await store.get('f_1'), BLOB)
  assert.deepEqual(await store.keys(), ['f_1'])
  await store.remove('f_1')
  assert.deepEqual(await store.keys(), [])
})
