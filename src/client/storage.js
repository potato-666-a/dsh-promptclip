/**
 * Persistence for the prompt clipboard.
 *
 * One backend: the browser's `localStorage`, under the DSH document origin.
 * The clipboard is composer data, not DSH configuration, so it is never written
 * into the profile, the Host settings document, or another plugin's namespace.
 * Writes are debounced and serialized so a burst of edits becomes one string
 * write, and the newest document always wins.
 */

/** How long edits are batched before one write. */
export const DEFAULT_DEBOUNCE_MS = 400

/**
 * Browser-storage backend. The document is one JSON string under `key`; a
 * missing or throwing `localStorage` degrades to an in-memory session (reads
 * answer null, writes answer false) instead of breaking the panel.
 * @param {string} key - storage key.
 * @returns {object} backend.
 */
export function createLocalStorageBackend(key) {
  const storage = (() => {
    try {
      return typeof globalThis.localStorage === 'undefined' ? undefined : globalThis.localStorage
    } catch (_error) {
      return undefined
    }
  })()

  return {
    kind: 'local',
    /** @returns {Promise<string|null>} stored text. */
    read: async () => {
      if (storage === undefined) return null
      try {
        return storage.getItem(key)
      } catch (_error) {
        return null
      }
    },
    /**
     * @param {string} text - serialized document.
     * @returns {Promise<boolean>} whether storage accepted it.
     */
    write: async (text) => {
      if (storage === undefined) return false
      try {
        storage.setItem(key, text)
        return true
      } catch (_error) {
        return false
      }
    },
    /** @returns {() => void} no external writers in this backend. */
    subscribe: () => () => {},
    /** @returns {boolean} browser storage is always writable when present. */
    isWritable: () => storage !== undefined,
  }
}

/**
 * Debounced, serialized writer over one backend.
 * @param {object} options - persistence options.
 * @param {object} options.backend - storage backend.
 * @param {number} [options.debounceMs] - quiet period before a write.
 * @param {(message: string) => void} [options.onError] - write failure sink.
 * @param {(text: string) => void} [options.onExternal] - documents written elsewhere.
 * @returns {object} persistence controller.
 */
export function createPersistence(options) {
  const backend = options.backend
  const debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS
  const onError = options.onError
  const onExternal = options.onExternal
  let timer
  let pending
  let chain = Promise.resolve()
  let disposed = false
  let lastWritten

  const unsubscribeExternal = backend.subscribe?.((text) => {
    if (disposed || text === lastWritten) return
    lastWritten = text
    if (onExternal !== undefined) onExternal(text)
  }) ?? (() => {})

  /** Write the queued document, serialized after any earlier write. */
  const pump = () => {
    if (pending === undefined) return chain
    const text = pending
    pending = undefined
    lastWritten = text
    chain = chain.then(async () => {
      const ok = await backend.write(text)
      if (!ok && !disposed && onError !== undefined) onError('write-failed')
      return ok
    }).catch((error) => {
      if (!disposed && onError !== undefined) onError(error instanceof Error ? error.message : String(error))
    })
    return chain
  }

  return {
    /** @returns {Promise<string|null>} the stored document. */
    load: async () => await backend.read(),

    /**
     * Queue a document for writing after the quiet period.
     * @param {string} text - serialized document.
     * @returns {void}
     */
    schedule: (text) => {
      if (disposed) return
      pending = text
      if (timer !== undefined) clearTimeout(timer)
      timer = setTimeout(() => {
        timer = undefined
        void pump()
      }, debounceMs)
    },

    /**
     * Write the queued document now (panel close, page hide).
     * @returns {Promise<void>} settlement of the write chain.
     */
    flush: async () => {
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      await pump()
    },

    /** @returns {boolean} whether the backend can still accept writes. */
    isWritable: () => backend.isWritable?.() !== false,

    /** @returns {string} backend kind, for the panel's storage note. */
    kind: () => backend.kind,

    /** Stop timers and external adoption. */
    dispose: () => {
      disposed = true
      if (timer !== undefined) clearTimeout(timer)
      timer = undefined
      unsubscribeExternal()
    },
  }
}
