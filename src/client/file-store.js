/**
 * Where the bytes of a clipboard file wait until its entry is sent.
 *
 * The document is one JSON string in localStorage, and the pictures in it
 * already spend most of that 5 MB budget on their own (image.js). A generic
 * file can be any size at all, so its bytes go to IndexedDB — the one browser
 * store whose quota fits — under the id the document's record carries.
 *
 * Nothing here decides *when* a file is sent: it only answers "what were the
 * bytes of file `id`", which is what `host-queue.js` asks when it stages an
 * entry with `fileUpload.upload`.
 *
 * The IndexedDB plumbing is behind a tiny backend interface so the store's
 * behaviour (missing backend, a failed write, a missing record) can be tested
 * without a browser.
 */

/** Database this plugin keeps its file bytes in (origin-scoped). */
export const FILE_DB_NAME = 'dsh-promptclip'
/** Object store inside {@link FILE_DB_NAME}. */
export const FILE_STORE_NAME = 'files'

/**
 * A store backed by a plain key-value object in memory — the shape tests use,
 * and what the plugin falls back to when the browser has no IndexedDB: files
 * then live only while the page lives, which is still better than refusing them.
 *
 * @param {Map<string, Blob>} [entries] - initial contents.
 * @returns {object} backend.
 */
export function createMemoryBackend(entries = new Map()) {
  return {
    get: async (id) => entries.get(id),
    put: async (id, blob) => { entries.set(id, blob) },
    del: async (ids) => { for (const id of ids) entries.delete(id) },
    keys: async () => [...entries.keys()],
  }
}

/**
 * The real backend: one object store, opened on first use.
 *
 * Every call opens through the same cached promise, so a first paint that adds
 * nothing pays nothing and concurrent calls share one connection.
 * @param {object} [options] - seams.
 * @param {IDBFactory} [options.factory] - `indexedDB`.
 * @param {string} [options.dbName] - database name.
 * @param {string} [options.storeName] - object store name.
 * @returns {object|undefined} backend, or undefined when there is no IndexedDB.
 */
export function createIndexedDbBackend(options = {}) {
  const factory = options.factory
    ?? (typeof indexedDB === 'undefined' ? undefined : indexedDB)
  if (factory === undefined || factory === null) return undefined
  const dbName = options.dbName ?? FILE_DB_NAME
  const storeName = options.storeName ?? FILE_STORE_NAME
  /** @type {Promise<IDBDatabase>|undefined} */
  let opening

  const open = () => {
    if (opening === undefined) {
      opening = new Promise((resolve, reject) => {
        let request
        try {
          request = factory.open(dbName, 1)
        } catch (error) {
          reject(error)
          return
        }
        request.onupgradeneeded = () => {
          const db = request.result
          if (!db.objectStoreNames.contains(storeName)) db.createObjectStore(storeName)
        }
        request.onsuccess = () => { resolve(request.result) }
        request.onerror = () => { reject(request.error ?? new Error('indexeddb open failed')) }
        request.onblocked = () => { reject(new Error('indexeddb open blocked')) }
      })
      // A failed open must not be remembered as the permanent answer: the next
      // call gets a fresh attempt.
      opening.catch(() => { opening = undefined })
    }
    return opening
  }

  /**
   * Run one request inside a transaction and settle with its result.
   * @param {'readonly'|'readwrite'} mode - transaction mode.
   * @param {(store: IDBObjectStore) => IDBRequest} work - the request to await.
   * @returns {Promise<any>} the request's result.
   */
  const run = async (mode, work) => {
    const db = await open()
    return await new Promise((resolve, reject) => {
      let transaction
      try {
        transaction = db.transaction(storeName, mode)
      } catch (error) {
        reject(error)
        return
      }
      const request = work(transaction.objectStore(storeName))
      request.onsuccess = () => { resolve(request.result) }
      request.onerror = () => { reject(request.error ?? new Error('indexeddb request failed')) }
      transaction.onabort = () => { reject(transaction.error ?? new Error('indexeddb transaction aborted')) }
    })
  }

  return {
    get: async (id) => await run('readonly', (store) => store.get(id)),
    put: async (id, blob) => { await run('readwrite', (store) => store.put(blob, id)) },
    del: async (ids) => {
      for (const id of ids) await run('readwrite', (store) => store.delete(id))
    },
    keys: async () => {
      const keys = await run('readonly', (store) => store.getAllKeys())
      return Array.isArray(keys) ? keys.map(String) : []
    },
  }
}

/**
 * Create the file store.
 *
 * Every method reports failure instead of throwing: a clipboard that cannot
 * keep a file's bytes must say so once, not take the panel down.
 * @param {object} [options] - seams.
 * @param {object} [options.backend] - explicit backend (tests).
 * @param {IDBFactory} [options.factory] - passed to {@link createIndexedDbBackend}.
 * @param {string} [options.dbName] - passed to {@link createIndexedDbBackend}.
 * @returns {object} store.
 */
export function createFileStore(options = {}) {
  const chosen = options.backend ?? createIndexedDbBackend(options)
  // An explicit backend counts as durable: only the memory fallback is not.
  const durable = chosen !== undefined
  const backend = chosen ?? createMemoryBackend()

  return {
    /** @returns {boolean} whether bytes outlive the page (IndexedDB, not memory). */
    persistent: () => durable,

    /**
     * Keep one file's bytes.
     * @param {string} id - record id from the document.
     * @param {Blob} blob - the file's bytes.
     * @returns {Promise<boolean>} whether they were stored.
     */
    put: async (id, blob) => {
      if (typeof id !== 'string' || id === '') return false
      try {
        await backend.put(id, blob)
        return true
      } catch {
        return false
      }
    },

    /**
     * Read one file's bytes.
     * @param {string} id - record id from the document.
     * @returns {Promise<Blob|undefined>} the bytes, or undefined when they are gone.
     */
    get: async (id) => {
      if (typeof id !== 'string' || id === '') return undefined
      try {
        const value = await backend.get(id)
        return value === null || value === undefined ? undefined : value
      } catch {
        return undefined
      }
    },

    /**
     * Drop the bytes of files that are no longer referenced.
     * @param {string[]|string} ids - records to forget.
     * @returns {Promise<void>} completion.
     */
    remove: async (ids) => {
      const list = (Array.isArray(ids) ? ids : [ids]).filter((id) => typeof id === 'string' && id !== '')
      if (list.length === 0) return
      try {
        await backend.del(list)
      } catch {
        // A leak of bytes in IndexedDB is not worth a visible failure: the
        // document no longer references them, so they cannot be sent again.
      }
    },

    /**
     * Every id whose bytes are still held.
     * @returns {Promise<string[]>} ids.
     */
    keys: async () => {
      try {
        const keys = await backend.keys()
        return Array.isArray(keys) ? keys.map(String) : []
      } catch {
        return []
      }
    },
  }
}
