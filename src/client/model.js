/**
 * Pure data model for the prompt clipboard: the stored document shape, its
 * normalization, and small helpers. No React, no services — unit-testable.
 *
 * Document:
 *   { version, batches: Batch[], items: Item[], activeBatchId, panel: Panel, button: Button, paste: Paste }
 *   Batch { id, sessionId, name, order, createdAt }
 *   Item  { id, batchId, text, images, files, order, status, error?, sendAt,
 *           attempts?, queuedAt?, lastAttemptAt?, stopped? }
 *   Panel { open, x, y, w, h }    (x/y the last dropped position, w/h a resized size; null = automatic)
 *   Button { dx, dy }             (nudge applied to the composer toggle)
 *   Paste { mode }                ('ask' | 'clip' | 'send', what a long paste does)
 *
 * `images` is the entry's picture list, stored as base64 with its media type
 * (see image.js). `files` is its list of other attachments, which are records
 * only (id, name, size, media type): their bytes wait in IndexedDB under that id
 * (see files.js and file-store.js), because a generic file does not fit — and
 * cannot be sent inline — like a picture does. An entry is sendable when it has
 * text or at least one picture or file, so a bare screenshot can be stashed and
 * sent without inventing a caption.
 *
 * `sendAt` is the entry's scheduled delivery time in epoch milliseconds, or null
 * for "send it when I say so". It lives in the document so a schedule survives a
 * reload; it is dropped the moment the entry reaches a terminal status, because a
 * failed or finished send must never leave a timer behind.
 *
 * `attempts`, `queuedAt`, `lastAttemptAt` and `stopped` are the send-history
 * trail: they are written when an entry actually enters a send attempt, so the
 * history can show whether it was sent normally or ended in another state
 * (failed, stopped, waiting to retry, interrupted) and survive a reload. They
 * are optional and omitted while an entry has never been tried, which keeps the
 * persisted shape of an untouched document unchanged.
 *
 * A batch belongs to one Session, so each Session has its own clipboard: the
 * panel only ever shows and sends entries that were stashed in that Session.
 */
import { normalizeFiles } from './files.js'
import { normalizeImages } from './image.js'

/** Stored document version; bump when the fold semantics change. */
export const SCHEMA_VERSION = 4

/**
 * Whether an entry carries anything worth sending.
 *
 * Text-only entries are the common case, but a screenshot or a file with no
 * caption is a valid thing to stash: it must be sendable, and it must not be
 * treated as an empty draft that a stray click silently drops.
 * @param {object} item - entry.
 * @returns {boolean} true when there is text, or at least one picture or file.
 */
export function itemHasContent(item) {
  if (typeof item?.text === 'string' && item.text.trim() !== '') return true
  if (Array.isArray(item?.images) && item.images.length > 0) return true
  return Array.isArray(item?.files) && item.files.length > 0
}

/** Entry that has not been sent yet. */
export const STATUS_PENDING = 'pending'
/** Entry a send attempt currently owns. */
export const STATUS_SENDING = 'sending'
/** Entry the Host accepted. */
export const STATUS_SENT = 'sent'
/** Entry whose send attempt failed; the text is kept for a retry. */
export const STATUS_FAILED = 'failed'

/** Every item status the model accepts. */
export const STATUSES = [STATUS_PENDING, STATUS_SENDING, STATUS_SENT, STATUS_FAILED]

/**
 * Size a panel the user has dragged bigger or smaller may be, in CSS pixels.
 * `null` (the stored default) means "the automatic size": the panel picks a
 * width from the viewport and grows with its content up to its own ceiling.
 * A stored number is clamped to these bounds on load, so a hand-edited document
 * can never open a panel that is off-screen or one pixel high.
 */
export const PANEL_WIDTH = { min: 260, max: 900 }
/** Vertical bounds for a resized panel. */
export const PANEL_HEIGHT = { min: 160, max: 1400 }

/**
 * Bounds for the composer toggle's nudge, in CSS pixels. The toggle lives near
 * the composer, so a stored offset only has to absorb a drag across a window;
 * clamping on load and in the store keeps a hand-edited or runaway drag from
 * parking the button somewhere unreachable.
 */
export const BUTTON_OFFSET = { min: -2000, max: 2000 }

/** Long-paste behaviour: ask every time. */
export const PASTE_ASK = 'ask'
/** Long-paste behaviour: stash it in the clipboard, silently. */
export const PASTE_CLIP = 'clip'
/**
 * The answer "send it now" from the long-paste question. A one-shot answer, not
 * a preference: sending spends tokens, so it is asked every single time and is
 * never remembered. A preference of `send` would turn every long paste into an
 * immediate submission with no way back — and did: one user's stored document
 * still carried `{"paste":{"mode":"send"}}`, which is why pasting a log into the
 * composer "just sent it".
 */
export const PASTE_SEND = 'send'
/**
 * Every long-paste behaviour that may be stored as a preference. `PASTE_SEND` is
 * deliberately absent: a stored `send` from an older document is not in this
 * list, so {@link normalizeState} maps it back to "ask" and the setting repairs
 * itself on the next load instead of needing to be found and cleared by hand.
 */
export const PASTE_MODES = [PASTE_ASK, PASTE_CLIP]

/**
 * Automatic retry for failed sends. `times` counts extra attempts after the
 * first one, so 2 means "up to 3 submissions". Retries are off by default:
 * repeating a send can duplicate one that the transport accepted but could not
 * confirm, so the user opts in explicitly.
 */
export const RETRY_TIMES = { min: 1, max: 10, default: 2 }
/** Failure reasons that are worth another attempt. Permanent refusals are not. */
export const RETRYABLE_FAILURES = Object.freeze(['sendFailed', 'timeout', 'writeFailed'])

/**
 * Whether a failure reason may be retried automatically.
 * @param {unknown} reason - failure reason recorded on an entry.
 * @returns {boolean} true when another attempt can reasonably succeed.
 */
export function isRetryableFailure(reason) {
  return typeof reason === 'string' && RETRYABLE_FAILURES.includes(reason)
}

/**
 * Coerce a stored or hand-edited retry preference into its valid shape.
 * A missing or malformed value keeps auto-retry off and uses the default count.
 * @param {unknown} raw - candidate retry section.
 * @returns {{ enabled: boolean, times: number }} valid preference.
 */
export function normalizeRetry(raw) {
  const source = typeof raw === 'object' && raw !== null ? /** @type {Record<string, unknown>} */ (raw) : {}
  const times = typeof source.times === 'number' && Number.isFinite(source.times)
    ? Math.max(RETRY_TIMES.min, Math.min(RETRY_TIMES.max, Math.round(source.times)))
    : RETRY_TIMES.default
  return { enabled: source.enabled === true, times }
}

/**
 * Extra attempts a failure earns right now: zero while auto-retry is off.
 * @param {unknown} state - document (or anything shaped like one).
 * @returns {number} retries after the first attempt.
 */
export function retryBudget(state) {
  const retry = normalizeRetry(/** @type {any} */ (state)?.retry)
  return retry.enabled ? retry.times : 0
}

/**
 * Whether an entry has ever entered the send queue and therefore belongs in
 * 发送历史. A terminal status counts even when it predates the history trail
 * (an older document with `sent` / `failed` rows); pending rows count only once
 * an attempt has actually started. Entries skipped by Stop before their first
 * attempt never entered the queue and stay out of history.
 * @param {object} item - entry.
 * @returns {boolean} true when the entry has a send outcome to show.
 */
export function isHistoryItem(item) {
  if (typeof item !== 'object' || item === null) return false
  if (item.status === STATUS_SENDING || item.status === STATUS_SENT || item.status === STATUS_FAILED) return true
  return (typeof item.attempts === 'number' && item.attempts > 0)
    || (typeof item.queuedAt === 'number' && Number.isFinite(item.queuedAt))
}

/**
 * Classify one history entry's current outcome. The stored status stays the
 * small four-state lifecycle the driver already owns; history adds the finer
 * distinctions the panel shows in its status chip.
 * @param {object} item - entry that is (or was) in the send queue.
 * @returns {'sent'|'failed'|'missed'|'stopped'|'sending'|'retrying'|'waiting'|'interrupted'} outcome.
 */
export function historyOutcome(item) {
  if (item.status === STATUS_SENT) return 'sent'
  if (item.status === STATUS_FAILED) {
    if (item.stopped === true) return 'stopped'
    if (item.error === 'scheduleMissed') return 'missed'
    return 'failed'
  }
  if (item.status === STATUS_SENDING) {
    return (typeof item.attempts === 'number' && item.attempts > 1) ? 'retrying' : 'sending'
  }
  if (typeof item.attempts === 'number' && item.attempts > 0) {
    return typeof item.sendAt === 'number' ? 'waiting' : 'interrupted'
  }
  // A history item normally has a status or an attempt count; treat anything
  // else (a hand-edited record with only queuedAt) as not yet attempted.
  return 'interrupted'
}

/**
 * Entries of one Session that belong in 发送历史, newest activity first.
 *
 * History spans every batch of the Session, not just the active one: switching
 * batches must not hide what was already sent. Entries without a recorded
 * timestamp (older documents) keep their batch and line order after the timed
 * ones, so the historical order stays stable.
 * @param {object} state - document.
 * @param {string} sessionId - session identity.
 * @returns {object[]} history entries in display order.
 */
export function historyOfSession(state, sessionId) {
  const owned = new Set(batchesOfSession(state, sessionId).map((batch) => batch.id))
  const batchOrder = new Map(batchesOfSession(state, sessionId).map((batch) => [batch.id, batch.order]))
  const stamp = (item) => (typeof item.lastAttemptAt === 'number' && Number.isFinite(item.lastAttemptAt)
    ? item.lastAttemptAt
    : (typeof item.queuedAt === 'number' && Number.isFinite(item.queuedAt) ? item.queuedAt : 0))
  return state.items
    .filter((item) => owned.has(item.batchId) && isHistoryItem(item))
    .sort((left, right) => {
      const byStamp = stamp(right) - stamp(left)
      if (byStamp !== 0) return byStamp
      const byBatch = (batchOrder.get(left.batchId) ?? 0) - (batchOrder.get(right.batchId) ?? 0)
      if (byBatch !== 0) return byBatch
      return left.order - right.order
    })
}

/**
 * Create one collision-resistant identifier without a uuid dependency.
 * @param {string} prefix - readable prefix for debugging.
 * @returns {string} identifier.
 */
export function makeId(prefix) {
  const cryptoObject = typeof globalThis !== 'undefined' ? globalThis.crypto : undefined
  if (cryptoObject !== undefined && typeof cryptoObject.randomUUID === 'function') {
    return `${prefix}_${cryptoObject.randomUUID().replace(/-/g, '').slice(0, 16)}`
  }
  const random = Math.random().toString(36).slice(2, 10)
  return `${prefix}_${Date.now().toString(36)}${random}`
}

/**
 * Build the document a fresh installation starts from. It holds no batches:
 * one is created for a Session the first time something is stashed there.
 * @param {number} [now] - creation timestamp (kept for a stable signature).
 * @param {string} [sessionId] - session that asked for the empty document.
 * @returns {object} empty document.
 */
export function createEmptyState(now = Date.now(), sessionId = '') {
  void now
  void sessionId
  return {
    version: SCHEMA_VERSION,
    batches: [],
    items: [],
    activeBatchId: '',
    panel: { open: false, x: null, y: null, w: null, h: null },
    button: { dx: 0, dy: 0 },
    paste: { mode: PASTE_ASK },
    retry: { enabled: false, times: RETRY_TIMES.default },
  }
}

/**
 * Coerce stored (possibly older or hand-edited) data into a valid document.
 * Unknown fields are dropped, invalid entries are skipped, and every batch's
 * item order is rewritten to a dense 0..n-1 sequence. Batches saved before the
 * per-Session split carry no session id and are dropped with their entries.
 * @param {unknown} raw - parsed stored value, or anything else.
 * @param {object} [deps] - injection seams.
 * @param {number} [deps.now] - clock for a freshly created batch.
 * @param {() => string} [deps.newId] - identifier factory.
 * @returns {{ state: object, changed: boolean }} normalized document and whether it differs.
 */
export function normalizeState(raw, deps = {}) {
  const now = deps.now ?? Date.now()
  const empty = createEmptyState(now)
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { state: empty, changed: true }
  }
  const source = /** @type {Record<string, unknown>} */ (raw)

  const batches = []
  const seenBatches = new Set()
  for (const candidate of Array.isArray(source.batches) ? source.batches : []) {
    if (typeof candidate !== 'object' || candidate === null) continue
    const batch = /** @type {Record<string, unknown>} */ (candidate)
    if (typeof batch.id !== 'string' || batch.id === '' || seenBatches.has(batch.id)) continue
    if (typeof batch.sessionId !== 'string' || batch.sessionId === '') continue
    seenBatches.add(batch.id)
    batches.push({
      id: batch.id,
      sessionId: batch.sessionId,
      name: typeof batch.name === 'string' ? batch.name : '',
      order: batches.length,
      createdAt: typeof batch.createdAt === 'number' ? batch.createdAt : now,
    })
  }

  const items = []
  const seenItems = new Set()
  const rawItems = Array.isArray(source.items) ? [...source.items] : []
  const orderOf = (item) => (typeof item.order === 'number' && Number.isFinite(item.order) ? item.order : 0)
  rawItems.sort((left, right) => orderOf(left ?? {}) - orderOf(right ?? {}))
  const perBatch = new Map()
  for (const candidate of rawItems) {
    if (typeof candidate !== 'object' || candidate === null) continue
    const item = /** @type {Record<string, unknown>} */ (candidate)
    if (typeof item.id !== 'string' || item.id === '' || seenItems.has(item.id)) continue
    if (typeof item.batchId !== 'string' || !seenBatches.has(item.batchId)) continue
    if (typeof item.text !== 'string') continue
    const images = normalizeImages(item.images)
    const files = normalizeFiles(item.files)
    // A stored entry with neither text nor a surviving attachment is nothing to send.
    if (item.text === '' && images.length === 0 && files.length === 0) continue
    seenItems.add(item.id)
    const status = STATUSES.includes(item.status) ? item.status : STATUS_PENDING
    const next = perBatch.get(item.batchId) ?? 0
    perBatch.set(item.batchId, next + 1)
    // A finished entry keeps no schedule: re-arming one by reloading a document
    // would send something the user already saw leave the list.
    const sendAt = status === STATUS_SENT ? null
      : (typeof item.sendAt === 'number' && Number.isFinite(item.sendAt) && item.sendAt > 0 ? item.sendAt : null)
    const normalized = { id: item.id, batchId: item.batchId, text: item.text, images, files, order: next, status, sendAt }
    if (status === STATUS_FAILED && typeof item.error === 'string') normalized.error = item.error
    // Send-history trail: keep only sane values, and omit them entirely when
    // absent so an old / untouched entry keeps its exact persisted shape.
    if (typeof item.attempts === 'number' && Number.isFinite(item.attempts) && item.attempts >= 1) {
      normalized.attempts = Math.min(1000, Math.round(item.attempts))
    }
    for (const field of ['queuedAt', 'lastAttemptAt']) {
      if (typeof item[field] === 'number' && Number.isFinite(item[field]) && item[field] > 0) {
        normalized[field] = item[field]
      }
    }
    if (status === STATUS_FAILED && item.stopped === true) normalized.stopped = true
    items.push(normalized)
  }

  const activeBatchId = typeof source.activeBatchId === 'string' && seenBatches.has(source.activeBatchId)
    ? source.activeBatchId
    : batches[0]?.id ?? ''

  const rawPanel = typeof source.panel === 'object' && source.panel !== null
    ? /** @type {Record<string, unknown>} */ (source.panel)
    : {}
  const panelSize = (value, range) => (typeof value === 'number' && Number.isFinite(value)
    ? Math.max(range.min, Math.min(range.max, Math.round(value)))
    : null)
  const panel = {
    open: rawPanel.open === true,
    x: typeof rawPanel.x === 'number' && Number.isFinite(rawPanel.x) ? rawPanel.x : null,
    y: typeof rawPanel.y === 'number' && Number.isFinite(rawPanel.y) ? rawPanel.y : null,
    w: panelSize(rawPanel.w, PANEL_WIDTH),
    h: panelSize(rawPanel.h, PANEL_HEIGHT),
  }

  const rawButton = typeof source.button === 'object' && source.button !== null
    ? /** @type {Record<string, unknown>} */ (source.button)
    : {}
  const nudge = (value) => (typeof value === 'number' && Number.isFinite(value)
    ? Math.max(BUTTON_OFFSET.min, Math.min(BUTTON_OFFSET.max, Math.round(value)))
    : 0)
  const button = { dx: nudge(rawButton.dx), dy: nudge(rawButton.dy) }

  const rawPaste = typeof source.paste === 'object' && source.paste !== null
    ? /** @type {Record<string, unknown>} */ (source.paste)
    : {}
  const paste = { mode: PASTE_MODES.includes(rawPaste.mode) ? rawPaste.mode : PASTE_ASK }

  const retry = normalizeRetry(source.retry)

  const state = { version: SCHEMA_VERSION, batches, items, activeBatchId, panel, button, paste, retry }
  const changed = JSON.stringify(serialize(state)) !== JSON.stringify(serialize(raw))
  return { state, changed }
}

/**
 * Project a document onto exactly the persisted field set, in a stable key
 * order, so equality checks and file diffs stay meaningful.
 *
 * Written defensively: normalization compares a stored document against this
 * projection, and that document may be anything a file or an older version put
 * there. A missing or wrong-typed section projects as its empty form instead of
 * throwing, so a damaged document can still be diagnosed rather than crashing
 * the load.
 * @param {object} state - document.
 * @returns {object} persistable document.
 */
export function serialize(state) {
  const source = typeof state === 'object' && state !== null ? state : {}
  const batches = Array.isArray(source.batches) ? source.batches : []
  const items = Array.isArray(source.items) ? source.items : []
  const isRow = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)
  const finiteOrNull = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null)
  return {
    version: SCHEMA_VERSION,
    // A stored document is untrusted input: null / primitive / array rows are
    // skipped rather than crashing the projection (normalization drops them too).
    batches: batches.filter(isRow).map((batch) => ({
      id: batch.id,
      sessionId: batch.sessionId,
      name: batch.name,
      order: batch.order,
      createdAt: batch.createdAt,
    })),
    items: items.filter(isRow).map((item) => {
      const row = {
        id: item.id,
        batchId: item.batchId,
        text: item.text,
        order: item.order,
        status: item.status,
        sendAt: typeof item.sendAt === 'number' && Number.isFinite(item.sendAt) ? item.sendAt : null,
      }
      const images = Array.isArray(item.images) ? item.images : []
      const cleanImages = images
        // A stored document is untrusted input: this projection must not throw
        // on a junk entry, or a damaged document would fail to load at all.
        .filter(isRow)
        .map((image) => {
          const stored = { id: image.id, mediaType: image.mediaType, data: image.data }
          if (typeof image.name === 'string') stored.name = image.name
          if (typeof image.width === 'number') stored.width = image.width
          if (typeof image.height === 'number') stored.height = image.height
          return stored
        })
      // Only a non-empty cleaned list is a persisted field: junk-only input
      // canonicalizes to the same omitted shape as a normalized empty list,
      // instead of leaking an empty `images: []` / `files: []` into the diff.
      if (cleanImages.length > 0) {
        row.images = cleanImages
      }
      if (typeof item.error === 'string') row.error = item.error
      const files = Array.isArray(item.files) ? item.files : []
      const cleanFiles = files
        .filter(isRow)
        .map((file) => {
          const stored = { id: file.id, name: file.name, size: file.size }
          if (typeof file.mediaType === 'string' && file.mediaType !== '') stored.mediaType = file.mediaType
          return stored
        })
      if (cleanFiles.length > 0) {
        row.files = cleanFiles
      }
      // History trail, in a stable order after the base fields. Optional: an
      // untouched / older entry serializes exactly as before.
      if (typeof item.attempts === 'number' && Number.isFinite(item.attempts) && item.attempts >= 1) {
        row.attempts = Math.min(1000, Math.round(item.attempts))
      }
      for (const field of ['queuedAt', 'lastAttemptAt']) {
        if (typeof item[field] === 'number' && Number.isFinite(item[field]) && item[field] > 0) {
          row[field] = item[field]
        }
      }
      if (item.status === STATUS_FAILED && item.stopped === true) row.stopped = true
      return row
    }),
    activeBatchId: source.activeBatchId,
    panel: {
      open: source.panel?.open === true,
      x: finiteOrNull(source.panel?.x),
      y: finiteOrNull(source.panel?.y),
      w: finiteOrNull(source.panel?.w),
      h: finiteOrNull(source.panel?.h),
    },
    button: {
      dx: typeof source.button?.dx === 'number' && Number.isFinite(source.button.dx) ? source.button.dx : 0,
      dy: typeof source.button?.dy === 'number' && Number.isFinite(source.button.dy) ? source.button.dy : 0,
    },
    // Only "ask" and "clip" can be a stored preference: "send" is an answer to
    // one question, never a setting (see PASTE_MODES).
    paste: { mode: source.paste?.mode === PASTE_CLIP ? PASTE_CLIP : PASTE_ASK },
    retry: normalizeRetry(source.retry),
  }
}

/**
 * Parse stored text into a document, falling back to a fresh one.
 * @param {string|null|undefined} text - stored JSON text.
 * @param {object} [deps] - normalization seams.
 * @returns {{ state: object, recoverable: boolean }} document and whether the text parsed.
 */
export function parseState(text, deps = {}) {
  if (typeof text !== 'string' || text.trim() === '') {
    return { state: createEmptyState(deps.now), recoverable: false }
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (_error) {
    return { state: createEmptyState(deps.now), recoverable: false }
  }
  return { state: normalizeState(parsed, deps).state, recoverable: true }
}

/**
 * Items of one batch in list order.
 * @param {object} state - document.
 * @param {string} batchId - owning batch.
 * @returns {object[]} ordered items.
 */
export function itemsOfBatch(state, batchId) {
  return state.items.filter((item) => item.batchId === batchId).sort((left, right) => left.order - right.order)
}

/**
 * Batches one Session owns, in list order.
 * @param {object} state - document.
 * @param {string} sessionId - session identity.
 * @returns {object[]} ordered batches.
 */
export function batchesOfSession(state, sessionId) {
  return state.batches
    .filter((batch) => batch.sessionId === sessionId)
    .sort((left, right) => left.order - right.order)
}

/**
 * The batch a Session's panel shows: the remembered one when it belongs to that
 * Session, otherwise the Session's first batch.
 * @param {object} state - document.
 * @param {string} sessionId - session identity.
 * @returns {object|undefined} the active batch, absent before anything is stashed.
 */
export function activeBatchOf(state, sessionId) {
  const own = batchesOfSession(state, sessionId)
  if (own.length === 0) return undefined
  return own.find((batch) => batch.id === state.activeBatchId) ?? own[0]
}

/**
 * The batch the panel shows, ignoring Sessions (whole-document view).
 * @param {object} state - document.
 * @returns {object|undefined} active batch.
 */
export function activeBatch(state) {
  return state.batches.find((batch) => batch.id === state.activeBatchId) ?? state.batches[0]
}

/**
 * Number of entries still waiting to be sent, across every batch or one Session.
 * @param {object} state - document.
 * @param {string} [sessionId] - limit the count to one Session.
 * @returns {number} pending count.
 */
export function pendingCount(state, sessionId) {
  const owned = sessionId === undefined
    ? undefined
    : new Set(batchesOfSession(state, sessionId).map((batch) => batch.id))
  return state.items.filter((item) => (owned === undefined || owned.has(item.batchId)) && item.status !== STATUS_SENT).length
}

/**
 * Whether a document still needs something sent.
 * @param {object} state - document.
 * @returns {boolean} whether any unsent entry exists.
 */
export function hasUnsent(state) {
  return state.items.some((item) => item.status !== STATUS_SENT)
}

/**
 * Ids one batch would send, in list order: everything not marked sent.
 * @param {object} state - document.
 * @param {string} batchId - batch to scan.
 * @returns {string[]} ordered ids.
 */
export function pendingIdsOfBatch(state, batchId) {
  return itemsOfBatch(state, batchId)
    .filter((item) => item.status !== STATUS_SENT)
    .map((item) => item.id)
}

/**
 * Ids a whole Session would send, batch by batch and then line by line, which
 * is the order the "send every batch" action promises.
 * @param {object} state - document.
 * @param {string} sessionId - session identity.
 * @returns {string[]} ordered ids.
 */
export function pendingIdsOfSession(state, sessionId) {
  return batchesOfSession(state, sessionId)
    .flatMap((batch) => pendingIdsOfBatch(state, batch.id))
}

/**
 * Entries of one Session that carry a schedule, earliest first.
 * @param {object} state - document.
 * @param {string} sessionId - session identity.
 * @returns {object[]} scheduled items, soonest first.
 */
export function scheduledOfSession(state, sessionId) {
  const owned = new Set(batchesOfSession(state, sessionId).map((batch) => batch.id))
  return state.items
    .filter((item) => owned.has(item.batchId) && typeof item.sendAt === 'number' && item.status !== STATUS_SENT)
    .sort((left, right) => left.sendAt - right.sendAt)
}

/**
 * Entries of one Session whose scheduled time has come, in schedule order.
 *
 * Only entries still waiting to be sent qualify: one already in flight belongs to
 * the running batch, and a finished one has no schedule left.
 * @param {object} state - document.
 * @param {string} sessionId - session identity.
 * @param {number} now - current epoch milliseconds.
 * @returns {object[]} due items, earliest first.
 */
export function dueItemsOfSession(state, sessionId, now) {
  return scheduledOfSession(state, sessionId)
    .filter((item) => item.status === STATUS_PENDING && item.sendAt <= now)
}

/**
 * The Session that owns a batch.
 * @param {object} state - document.
 * @param {string} batchId - batch id.
 * @returns {string|null} session id, or null when the batch is gone.
 */
export function sessionOfBatch(state, batchId) {
  const batch = state.batches.find((row) => row.id === batchId)
  return batch === undefined ? null : batch.sessionId
}

/**
 * The time one batch is armed for, if it is armed as a whole.
 *
 * "The whole batch" means every entry that would still be sent shares one
 * instant, which is exactly what the batch `⏰` button sets.
 * @param {object} state - document.
 * @param {string} batchId - batch to inspect.
 * @returns {number|null} the shared instant, or null when unarmed or mixed.
 */
export function batchScheduleOf(state, batchId) {
  const pending = itemsOfBatch(state, batchId).filter((item) => item.status !== STATUS_SENT)
  if (pending.length === 0) return null
  const first = pending[0].sendAt ?? null
  if (first === null) return null
  return pending.every((item) => (item.sendAt ?? null) === first) ? first : null
}

/**
 * Every scheduled entry of every Session, earliest first.
 *
 * The host prompt path can address a Session by identity, so a schedule is no
 * longer limited to the Session on screen.
 * @param {object} state - document.
 * @returns {object[]} scheduled items, soonest first.
 */
export function allScheduled(state) {
  return state.items
    .filter((item) => typeof item.sendAt === 'number' && item.status !== STATUS_SENT)
    .sort((left, right) => left.sendAt - right.sendAt)
}

/**
 * Every scheduled entry whose time has come, across all Sessions.
 * @param {object} state - document.
 * @param {number} now - current epoch milliseconds.
 * @returns {object[]} due items, earliest first.
 */
export function allDueItems(state, now) {
  return allScheduled(state).filter((item) => item.status === STATUS_PENDING && item.sendAt <= now)
}
