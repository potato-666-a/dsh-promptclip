/**
 * Batch and item state machine for the prompt clipboard.
 *
 * Holds one immutable document, publishes it to subscribers (React reads it
 * through useSyncExternalStore), and reports every change through `onChange`
 * so a persistence layer can debounce writes. No React, no services, no DOM.
 *
 * List operations take a `sessionId`: each Session owns its own batches, and a
 * Session's batch is created the first time something is stashed there.
 */
import { normalizeImages, totalImageChars } from './image.js'
import { normalizeFiles } from './files.js'
import {
  BUTTON_OFFSET, PANEL_HEIGHT, PANEL_WIDTH, PASTE_ASK, PASTE_CLIP,
  STATUS_FAILED, STATUS_PENDING, STATUS_SENDING, STATUS_SENT,
  activeBatchOf, allDueItems, allScheduled, batchScheduleOf, batchesOfSession, createEmptyState,
  dueItemsOfSession, itemsOfBatch, makeId, normalizeRetry, normalizeState, pendingCount, pendingIdsOfBatch,
  pendingIdsOfSession, retryBudget, scheduledOfSession, serialize, sessionOfBatch,
} from './model.js'

/**
 * Revive a loaded document: an entry left `sending` by a crash or a reload is
 * pending again, so a restored list never shows a phantom in-flight row.
 * @param {object} state - normalized document.
 * @returns {object} revived document.
 */
function revive(state) {
  let touched = false
  const items = state.items.map((item) => {
    if (item.status !== STATUS_SENDING) return item
    touched = true
    const { error: _error, ...rest } = item
    return { ...rest, status: STATUS_PENDING }
  })
  return touched ? { ...state, items } : state
}

/**
 * Create the store.
 * @param {object} [options] - creation options.
 * @param {object} [options.initial] - starting document (already parsed).
 * @param {(state: object, reason: string) => void} [options.onChange] - change sink.
 * @param {() => string} [options.newId] - identifier factory.
 * @param {() => number} [options.now] - clock.
 * @returns {object} store.
 */
export function createPromptClipStore(options = {}) {
  const newId = options.newId ?? makeId
  const now = options.now ?? Date.now
  const onChange = options.onChange
  let state = revive(normalizeState(options.initial ?? createEmptyState(now()), { newId, now: now() }).state)
  const listeners = new Set()

  /** Publish one new document. */
  const commit = (next, reason) => {
    if (next === state) return
    state = next
    for (const listener of [...listeners]) listener()
    if (onChange !== undefined) onChange(state, reason)
  }

  /**
   * Rewrite one batch's item orders to a dense 0..n-1 sequence, preserving the
   * current list order (not the array's insertion order).
   * @param {object[]} items - all items.
   * @param {string} batchId - batch to renumber.
   * @returns {object[]} items with corrected orders.
   */
  const renumber = (items, batchId) => {
    const ordered = items
      .filter((item) => item.batchId === batchId)
      .sort((left, right) => left.order - right.order)
    const orderById = new Map(ordered.map((item, index) => [item.id, index]))
    return items.map((item) => {
      const next = orderById.get(item.id)
      return next === undefined || next === item.order ? item : { ...item, order: next }
    })
  }

  /**
   * Rewrite one Session's batch orders to a dense 0..n-1 sequence, preserving
   * the current list order. Other Sessions keep their own numbering.
   * @param {object[]} batches - all batches.
   * @param {string} sessionId - Session to renumber.
   * @returns {object[]} batches with corrected orders.
   */
  const renumberBatches = (batches, sessionId) => {
    const ordered = batches
      .filter((batch) => batch.sessionId === sessionId)
      .sort((left, right) => left.order - right.order)
    const orderById = new Map(ordered.map((batch, index) => [batch.id, index]))
    return batches.map((batch) => {
      const next = orderById.get(batch.id)
      return next === undefined || next === batch.order ? batch : { ...batch, order: next }
    })
  }

  /**
   * The batch a Session's panel shows.
   * @param {string} sessionId - session identity.
   * @returns {object|undefined} active batch.
   */
  const activeBatch = (sessionId) => activeBatchOf(state, sessionId)

  /**
   * The Session's active batch, created when it has none yet.
   * @param {string} sessionId - session identity.
   * @returns {object} existing or freshly committed batch.
   */
  const ensureBatch = (sessionId) => {
    const existing = activeBatch(sessionId)
    if (existing !== undefined) return existing
    const own = batchesOfSession(state, sessionId)
    const batch = {
      id: newId('b'),
      sessionId,
      name: '',
      order: own.reduce((max, row) => Math.max(max, row.order), -1) + 1,
      createdAt: now(),
    }
    commit({ ...state, batches: [...state.batches, batch], activeBatchId: batch.id }, 'batch')
    return batch
  }

  const store = {
    /** @returns {object} current document (stable reference until the next change). */
    getSnapshot: () => state,

    /**
     * Extra attempts a failed send earns under the current preference.
     * @returns {number} zero when automatic retry is off, otherwise 1..10.
     */
    retryTimes: () => retryBudget(state),

    /**
     * @param {() => void} listener - change callback.
     * @returns {() => void} disposer.
     */
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },

    /**
     * Adopt a document read from storage.
     * @param {unknown} raw - parsed or raw stored document.
     * @returns {void}
     */
    replaceDocument: (raw) => {
      commit(revive(normalizeState(raw, { newId, now: now() }).state), 'load')
    },

    /** @returns {object} persistable projection of the current document. */
    toDocument: () => serialize(state),

    /** @returns {string} serialized document. */
    toJSON: () => JSON.stringify(serialize(state)),

    /**
     * Batches one Session owns, in list order.
     * @param {string} sessionId - session identity.
     * @returns {object[]} batches.
     */
    batches: (sessionId) => batchesOfSession(state, sessionId),

    /**
     * The batch a Session's panel shows, without creating one.
     * @param {string} sessionId - session identity.
     * @returns {object|undefined} batch.
     */
    activeBatch,

    /** @returns {object} the Session's active batch, created when missing. */
    ensureBatch,

    /**
     * Append a new empty batch to a Session and make it current.
     * @param {string} sessionId - session identity.
     * @param {string} [name] - batch name.
     * @returns {string} the new batch id.
     */
    createBatch: (sessionId, name) => {
      const own = batchesOfSession(state, sessionId)
      const batch = {
        id: newId('b'),
        sessionId,
        name: typeof name === 'string' ? name.trim() : '',
        // A Session numbers its own batches densely from zero. Renumber first
        // so a gap left by a deleted batch (or by a reload that numbered all
        // Sessions together) can never make this order collide with a survivor.
        order: own.length,
        createdAt: now(),
      }
      commit({
        ...state,
        batches: [...renumberBatches(state.batches, sessionId), batch],
        activeBatchId: batch.id,
      }, 'batch-create')
      return batch.id
    },

    /**
     * Remove a batch together with its entries.
     * @param {string} batchId - batch to drop.
     * @returns {void}
     */
    deleteBatch: (batchId) => {
      const removed = state.batches.find((batch) => batch.id === batchId)
      if (removed === undefined) return
      const survivors = state.batches.filter((batch) => batch.id !== batchId)
      const siblings = survivors.filter((batch) => batch.sessionId === removed.sessionId)
      // Keep the Session's surviving batches dense so a later createBatch
      // (which numbers from the Session's count) cannot duplicate an order.
      const batches = renumberBatches(survivors, removed.sessionId)
      const activeBatchId = state.activeBatchId === batchId
        ? (siblings.find((batch) => batch.order < removed.order)?.id
          ?? siblings.find((batch) => batch.order > removed.order)?.id
          ?? siblings[0]?.id
          ?? '')
        : state.activeBatchId
      commit({
        ...state,
        batches,
        items: state.items.filter((item) => item.batchId !== batchId),
        activeBatchId,
      }, 'batch-delete')
    },

    /**
     * Put a sent entry back in line at the end of its batch.
     * @param {string} id - entry id.
     * @returns {void}
     */
    requeueItem: (id) => {
      const target = state.items.find((item) => item.id === id)
      if (target === undefined) return
      // Requeueing starts a fresh queue cycle: the old send-history trail goes
      // with the old outcome, so the row returns to 待发送 and leaves 发送历史
      // until it is attempted again.
      const {
        error: _error, sendAt: _sendAt, attempts: _attempts, queuedAt: _queuedAt,
        lastAttemptAt: _lastAttemptAt, stopped: _stopped, ...rest
      } = target
      const items = state.items.map((item) => (item.id === id
        ? { ...rest, status: STATUS_PENDING, sendAt: null, order: itemsOfBatch(state, target.batchId).length }
        : item))
      commit({ ...state, items: renumber(items, target.batchId) }, 'requeue')
    },

    /**
     * Record that one entry is entering a send attempt right now.
     *
     * Called by the driver and scheduler at the point an attempt actually
     * starts (not when an entry is merely waiting for an idle composer, and not
     * for entries skipped by Stop). The entry becomes `sending` and gets its
     * persisted history trail: first queue time, last attempt time and a running
     * attempt count. A fresh attempt also clears an earlier Stop marker.
     * @param {string} id - entry id.
     * @returns {void}
     */
    noteAttempt: (id) => {
      const target = state.items.find((item) => item.id === id)
      if (target === undefined || target.status === STATUS_SENT) return
      const at = now()
      const attempts = (typeof target.attempts === 'number' && Number.isFinite(target.attempts)
        ? Math.max(0, Math.round(target.attempts))
        : 0) + 1
      const items = state.items.map((item) => {
        if (item.id !== id) return item
        const { stopped: _stopped, error: _previousError, ...rest } = item
        return {
          ...rest,
          status: STATUS_SENDING,
          attempts,
          queuedAt: typeof item.queuedAt === 'number' && Number.isFinite(item.queuedAt) ? item.queuedAt : at,
          lastAttemptAt: at,
        }
      })
      commit({ ...state, items }, 'attempt')
    },

    /**
     * Schedule one entry for a later delivery, or clear its schedule.
     *
     * A schedule is a time, not a queue: the entry keeps its place in the batch,
     * and the scheduler only decides *when* the normal send path runs for it.
     * @param {string} id - entry id.
     * @param {number|null} sendAt - epoch milliseconds, or null to clear.
     * @returns {boolean} whether the entry now carries the requested schedule.
     */
    scheduleItem: (id, sendAt) => {
      const target = state.items.find((item) => item.id === id)
      if (target === undefined || target.status === STATUS_SENT) return false
      const at = typeof sendAt === 'number' && Number.isFinite(sendAt) && sendAt > 0 ? sendAt : null
      if ((target.sendAt ?? null) === at) return true
      const items = state.items.map((item) => (item.id === id ? { ...item, sendAt: at } : item))
      commit({ ...state, items }, at === null ? 'unschedule' : 'schedule')
      return true
    },

    /**
     * Entries of one Session that carry a schedule, soonest first.
     * @param {string} sessionId - session identity.
     * @returns {object[]} scheduled items.
     */
    scheduled: (sessionId) => scheduledOfSession(state, sessionId),

    /**
     * Every scheduled entry of every Session, soonest first.
     * @returns {object[]} scheduled items.
     */
    allScheduled: () => allScheduled(state),

    /**
     * Every entry whose time has come, across all Sessions.
     * @param {number} now - current epoch milliseconds.
     * @returns {object[]} due items, earliest first.
     */
    allDueItems: (now) => allDueItems(state, now),

    /** @returns {string|null} the Session that owns a batch. */
    sessionOfBatch: (batchId) => sessionOfBatch(state, batchId),

    /** @returns {number|null} the instant a batch is armed for as a whole. */
    batchSchedule: (batchId) => batchScheduleOf(state, batchId),

    /**
     * Arm a whole batch for one time: every entry it would still send.
     *
     * The entries keep their order and their identity; only the instant is
     * added, so the timer machinery stays the per-entry one that is already
     * tested, and a row still shows the minute it will go out.
     * @param {string} batchId - batch to arm.
     * @param {number|null} sendAt - epoch milliseconds, or null to clear.
     * @returns {string[]} ids that now carry the schedule (empty when the batch
     * has nothing left to send).
     */
    scheduleBatch: (batchId, sendAt) => {
      const at = typeof sendAt === 'number' && Number.isFinite(sendAt) && sendAt > 0 ? sendAt : null
      const targets = itemsOfBatch(state, batchId).filter((item) => item.status !== STATUS_SENT)
      if (targets.length === 0) return []
      const moving = new Set(targets.map((item) => item.id))
      const items = state.items.map((item) => (moving.has(item.id) && (item.sendAt ?? null) !== at
        ? { ...item, sendAt: at }
        : item))
      if (items.some((item, index) => item !== state.items[index])) {
        commit({ ...state, items }, at === null ? 'unschedule-batch' : 'schedule-batch')
      }
      return targets.map((item) => item.id)
    },

    /**
     * Entries of one Session whose time has come.
     * @param {string} sessionId - session identity.
     * @param {number} now - current epoch milliseconds.
     * @returns {object[]} due items, earliest first.
     */
    dueItems: (sessionId, now) => dueItemsOfSession(state, sessionId, now),

    /**
     * Remember what a long paste should do by default.
     *
     * Only "ask" and "stash it" are preferences; "send it now" is a one-shot
     * answer that always goes through the question, so a `send` handed in here
     * is stored as "ask" rather than becoming a silent auto-send for every later
     * paste.
     * @param {string} mode - one of PASTE_ASK, PASTE_CLIP.
     * @returns {void}
     */
    setPasteMode: (mode) => {
      const next = mode === PASTE_CLIP ? PASTE_CLIP : PASTE_ASK
      const current = state.paste ?? { mode: PASTE_ASK }
      if (current.mode === next) return
      commit({ ...state, paste: { mode: next } }, 'paste-mode')
    },

    /**
     * Change the automatic-retry preference. The count is clamped to
     * {@link RETRY_TIMES}; a no-op change does not publish or persist.
     * @param {{ enabled?: boolean, times?: number }} patch - fields to change.
     * @returns {void}
     */
    setRetry: (patch) => {
      const changes = typeof patch === 'object' && patch !== null ? patch : {}
      const next = normalizeRetry({ ...(state.retry ?? {}), ...changes })
      const current = normalizeRetry(state.retry)
      if (current.enabled === next.enabled && current.times === next.times) return
      commit({ ...state, retry: next }, 'retry')
    },

    /**
     * Remember which batch a Session's panel shows.
     * @param {string} batchId - batch id.
     * @returns {void}
     */
    setActiveBatch: (batchId) => {
      if (state.activeBatchId === batchId) return
      if (!state.batches.some((batch) => batch.id === batchId)) return
      commit({ ...state, activeBatchId: batchId }, 'active-batch')
    },

    /**
     * Number of entries of one Session not yet sent.
     * @param {string} sessionId - session identity.
     * @returns {number} pending count.
     */
    pendingCount: (sessionId) => pendingCount(state, sessionId),

    /**
     * Items of a Session's active batch, in list order.
     * @param {string} sessionId - session identity.
     * @param {string} [batchId] - explicit batch instead of the active one.
     * @returns {object[]} ordered items.
     */
    items: (sessionId, batchId) => {
      const target = batchId ?? activeBatch(sessionId)?.id
      return target === undefined ? [] : itemsOfBatch(state, target)
    },

    /**
     * Ids a send action would carry, in the order it promises them.
     * @param {string} sessionId - session identity.
     * @param {string} [batchId] - limit to one batch; default is every batch.
     * @returns {string[]} ordered ids.
     */
    pendingIds: (sessionId, batchId) => (batchId === undefined
      ? pendingIdsOfSession(state, sessionId)
      : pendingIdsOfBatch(state, batchId)),

    /**
     * Append an entry to a Session's active batch.
     *
     * Text may be blank when the entry carries pictures or files: a screenshot
     * with no caption is a complete thing to stash. The entry is refused only
     * when it would hold nothing at all.
     * @param {string} text - prompt text.
     * @param {string} sessionId - session identity.
     * @param {object[]} [images] - pictures to attach, in order.
     * @param {object[]} [files] - other attachments (records only), in order.
     * @returns {string|undefined} new id, or undefined when there is nothing to add.
     */
    addItem: (text, sessionId, images, files) => {
      const value = typeof text === 'string' ? text.trim() : ''
      const pictures = normalizeImages(images)
      const attachments = normalizeFiles(files)
      if (value === '' && pictures.length === 0 && attachments.length === 0) return undefined
      const batch = ensureBatch(sessionId)
      const item = {
        id: newId('i'),
        batchId: batch.id,
        text: value,
        images: pictures,
        files: attachments,
        order: itemsOfBatch(state, batch.id).length,
        status: STATUS_PENDING,
        sendAt: null,
      }
      commit({ ...state, items: [...state.items, item] }, 'add')
      return item.id
    },

    /**
     * Attach more pictures to an existing entry.
     * @param {string} id - entry id.
     * @param {object[]} images - pictures to append.
     * @returns {void}
     */
    attachImages: (id, images) => {
      const list = normalizeImages(images)
      if (list.length === 0) return
      const target = state.items.find((item) => item.id === id)
      if (target === undefined) return
      const current = target.images ?? []
      const next = normalizeImages([...current, ...list])
      // The entry is already at its picture cap, or every candidate was refused:
      // there is nothing to store, so do not publish an identical document.
      if (next.length === current.length) return
      const items = state.items.map((item) => (item.id === id ? { ...item, images: next } : item))
      commit({ ...state, items }, 'edit')
    },

    /**
     * Attach more files to an existing entry.
     * @param {string} id - entry id.
     * @param {object[]} files - file records to append.
     * @returns {void}
     */
    attachFiles: (id, files) => {
      const list = normalizeFiles(files)
      if (list.length === 0) return
      const target = state.items.find((item) => item.id === id)
      if (target === undefined) return
      const current = target.files ?? []
      const next = normalizeFiles([...current, ...list])
      // Duplicate ids are dropped by normalization and the list is capped, so an
      // unchanged length means nothing would be added.
      if (next.length === current.length) return
      const items = state.items.map((item) => (item.id === id ? { ...item, files: next } : item))
      commit({ ...state, items }, 'edit')
    },

    /**
     * Drop one picture from an entry.
     *
     * Removing the last attachment of a caption-less entry would leave nothing
     * to send, so the entry goes with it.
     * @param {string} id - entry id.
     * @param {string} imageId - picture identity.
     * @returns {void}
     */
    removeImage: (id, imageId) => {
      const target = state.items.find((item) => item.id === id)
      if (target === undefined) return
      const images = (target.images ?? []).filter((image) => image.id !== imageId)
      if (images.length === (target.images ?? []).length) return
      if (images.length === 0 && target.text.trim() === '' && (target.files ?? []).length === 0) {
        const items = state.items.filter((item) => item.id !== id)
        commit({ ...state, items: renumber(items, target.batchId) }, 'delete')
        return
      }
      const items = state.items.map((item) => (item.id === id ? { ...item, images } : item))
      commit({ ...state, items }, 'edit')
    },

    /**
     * Drop one file from an entry, under the same rule as {@link removeImage}:
     * an entry left with nothing to send goes with its last attachment.
     * @param {string} id - entry id.
     * @param {string} fileId - file record identity.
     * @returns {void}
     */
    removeFile: (id, fileId) => {
      const target = state.items.find((item) => item.id === id)
      if (target === undefined) return
      const files = (target.files ?? []).filter((file) => file.id !== fileId)
      if (files.length === (target.files ?? []).length) return
      if (files.length === 0 && target.text.trim() === '' && (target.images ?? []).length === 0) {
        const items = state.items.filter((item) => item.id !== id)
        commit({ ...state, items: renumber(items, target.batchId) }, 'delete')
        return
      }
      const items = state.items.map((item) => (item.id === id ? { ...item, files } : item))
      commit({ ...state, items }, 'edit')
    },

    /**
     * Base64 characters every stored image occupies.
     * @returns {number} total.
     */
    imageChars: () => totalImageChars(state.items),

    /**
     * Remove one entry.
     * @param {string} id - entry id.
     * @returns {void}
     */
    deleteItem: (id) => {
      const target = state.items.find((item) => item.id === id)
      if (target === undefined) return
      const items = state.items.filter((item) => item.id !== id)
      commit({ ...state, items: renumber(items, target.batchId) }, 'delete')
    },

    /**
     * Replace one entry's text.
     *
     * Blank text is only refused when the entry would be left with no attachment
     * either — that would be an entry with nothing to send.
     * @param {string} id - entry id.
     * @param {string} text - new text.
     * @returns {void}
     */
    setItemText: (id, text) => {
      const raw = typeof text === 'string' ? text : ''
      const target = state.items.find((item) => item.id === id)
      if (target === undefined) return
      // Whitespace-only text on an entry that still has a picture or a file
      // means "no caption", not "a caption made of spaces".
      const value = raw.trim() === '' ? '' : raw
      if (value === target.text) return
      if (value === '' && (target.images ?? []).length === 0 && (target.files ?? []).length === 0) return
      const items = state.items.map((item) => (item.id === id ? { ...item, text: value } : item))
      commit({ ...state, items }, 'edit')
    },

    /**
     * Move one entry to a position inside its own batch.
     *
     * The index is the one the panel shows: entries that have been sent are
     * collapsed into their own bucket and are not part of the list being
     * reordered. Counting them made every downward drag a no-op — the row was
     * moved to the index it already held — and pushed the last entries out of
     * reach the more of them had been sent. They keep their own places in the
     * batch order; only the rows that are still listed trade places.
     * @param {string} id - entry id.
     * @param {number} targetIndex - destination index among the batch's listed items.
     * @returns {void}
     */
    moveItem: (id, targetIndex) => {
      const moving = state.items.find((item) => item.id === id)
      if (moving === undefined) return
      const siblings = itemsOfBatch(state, moving.batchId)
      const listed = siblings.filter((item) => item.status !== STATUS_SENT)
      const from = listed.findIndex((item) => item.id === id)
      if (from < 0) return
      const to = Math.max(0, Math.min(listed.length - 1, Math.trunc(targetIndex)))
      if (from === to) return
      const reordered = [...listed]
      reordered.splice(from, 1)
      reordered.splice(to, 0, moving)
      // Put the reordered rows back into the slots the listed rows held, so a
      // sent entry keeps its place in the batch order.
      const queue = reordered[Symbol.iterator]()
      const merged = siblings.map((item) => (item.status === STATUS_SENT ? item : queue.next().value))
      const orderById = new Map(merged.map((item, index) => [item.id, index]))
      const items = state.items.map((item) => (orderById.has(item.id)
        ? { ...item, order: orderById.get(item.id) }
        : item))
      commit({ ...state, items }, 'move')
    },

    /**
     * Set one entry's status, clearing any stored failure reason.
     * @param {string} id - entry id.
     * @param {string} status - target status.
     * @param {string} [error] - reason kept with a failure.
     * @param {{ stopped?: boolean }} [meta] - marks a failure the user stopped.
     * @returns {void}
     */
    setItemStatus: (id, status, error, meta) => {
      let touched = false
      const items = state.items.map((item) => {
        if (item.id !== id) return item
        const { error: _previous, sendAt: _sendAt, stopped: _previousStopped, ...rest } = item
        touched = true
        // A terminal status ends the schedule with it: a finished or failed
        // entry must never leave a timer that could fire on its own later.
        const terminal = status === STATUS_SENT || status === STATUS_FAILED
        const row = { ...rest, sendAt: terminal ? null : (item.sendAt ?? null), status }
        if (error !== undefined && status === STATUS_FAILED) row.error = error
        // `stopped` is only meaningful on a failed row; any other transition
        // (a retry, a success, a release) clears the old Stop marker.
        if (status === STATUS_FAILED && meta?.stopped === true) row.stopped = true
        return row
      })
      if (touched) commit({ ...state, items }, 'status')
    },

    /** Return every `sending` entry to pending (a stopped or aborted batch). @returns {void} */
    releaseSending: () => {
      const touched = state.items.some((item) => item.status === STATUS_SENDING)
      if (!touched) return
      commit({
        ...state,
        items: state.items.map((item) => (item.status === STATUS_SENDING
          ? { ...item, status: STATUS_PENDING }
          : item)),
      }, 'release')
    },

    /**
     * Show or hide the panel.
     * @param {boolean} open - desired visibility.
     * @returns {void}
     */
    setPanelOpen: (open) => {
      if (state.panel.open === open) return
      commit({ ...state, panel: { ...state.panel, open } }, 'panel')
    },

    /**
     * Remember where the panel was dropped.
     *
     * Non-finite coordinates are stored as `null` (automatic placement), the
     * same shape a damaged document normalizes to, so a bad drag can never
     * leave NaN in memory or in the persisted projection.
     * @param {number|null} x - viewport x, or null for automatic.
     * @param {number|null} y - viewport y, or null for automatic.
     * @returns {void}
     */
    setPanelPosition: (x, y) => {
      const coord = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null)
      const nextX = coord(x)
      const nextY = coord(y)
      if (state.panel.x === nextX && state.panel.y === nextY) return
      commit({ ...state, panel: { ...state.panel, x: nextX, y: nextY } }, 'panel-position')
    },

    /**
     * Remember a panel size the user dragged out, or `null` to go back to the
     * automatic one (the grip's double-click).
     *
     * Stored clamped to {@link PANEL_WIDTH} / {@link PANEL_HEIGHT}: the renderer
     * already clamps what it applies, and keeping the stored value in range means
     * a smaller window on the next launch cannot inherit an unusable size.
     * @param {number|null} w - width in CSS pixels, or null.
     * @param {number|null} h - height in CSS pixels, or null.
     * @returns {void}
     */
    setPanelSize: (w, h) => {
      const snap = (value, range) => (typeof value === 'number' && Number.isFinite(value)
        ? Math.max(range.min, Math.min(range.max, Math.round(value)))
        : null)
      const nextW = snap(w, PANEL_WIDTH)
      const nextH = snap(h, PANEL_HEIGHT)
      if (state.panel.w === nextW && state.panel.h === nextH) return
      commit({ ...state, panel: { ...state.panel, w: nextW, h: nextH } }, 'panel-size')
    },

    /**
     * Remember how far the composer toggle was nudged from its home corner.
     * Stored clamped to {@link BUTTON_OFFSET}, the same range normalization
     * applies on load, so the live offset always survives a reload unchanged.
     * @param {number} dx - horizontal offset in CSS pixels.
     * @param {number} dy - vertical offset in CSS pixels.
     * @returns {void}
     */
    setButtonOffset: (dx, dy) => {
      const nudge = (value) => Math.max(
        BUTTON_OFFSET.min,
        Math.min(BUTTON_OFFSET.max, Math.round(Number.isFinite(value) ? value : 0)),
      )
      const x = nudge(dx)
      const y = nudge(dy)
      const current = state.button ?? { dx: 0, dy: 0 }
      if (current.dx === x && current.dy === y) return
      commit({ ...state, button: { dx: x, dy: y } }, 'button-offset')
    },

    /**
     * Rename a batch.
     * @param {string} batchId - batch id.
     * @param {string} name - new name.
     * @returns {void}
     */
    renameBatch: (batchId, name) => {
      const target = state.batches.find((batch) => batch.id === batchId)
      if (target === undefined) return
      const value = typeof name === 'string' ? name.trim() : ''
      // Accepting the rename box as it opened (the prefilled label) must not
      // rewrite the document, announce a change, or schedule another save.
      if (target.name === value) return
      const batches = state.batches.map((batch) => (batch.id === batchId ? { ...batch, name: value } : batch))
      commit({ ...state, batches }, 'rename')
    },
  }

  return store
}

export { STATUS_FAILED, STATUS_PENDING, STATUS_SENDING, STATUS_SENT }
