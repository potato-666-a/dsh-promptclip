/**
 * Send driver: walks a list of entries and delivers each one through the real
 * composer.
 *
 * It owns no queue of its own — it writes the text into the composer and lets
 * the composer submit it, so a busy agent ends up in DSH's native queue with
 * the same delivery mode the user's Enter key would use. The composer is
 * reached through a small port interface, which keeps this module free of
 * React, DOM, and service types (and unit-testable with a fake port).
 */
import { STATUS_PENDING, STATUS_SENDING, STATUS_SENT, isRetryableFailure } from './model.js'

/** How long one entry may wait for the composer to become free. */
export const IDLE_TIMEOUT_MS = 20000
/** How long one submitted entry may take to settle. */
export const SETTLE_TIMEOUT_MS = 90000
/** Poll interval while waiting on the composer. */
export const POLL_MS = 120
/**
 * Pause before re-attempting a failed entry. Long enough for a transient
 * refusal (or a composer that just settled) to clear, short enough that a
 * retried entry still finishes before the user gives up on the batch.
 */
export const RETRY_BACKOFF_MS = 200
/** Phases in which the composer owns an in-flight submission. */
const BUSY_PHASES = new Set(['sending', 'submitting', 'adjudicating'])
/**
 * Phases in which the editor accepts a new draft.
 *
 * DSH 0.3 adds `claimed`: a slash-command chip sits in the composer and its
 * arguments can still be edited — nothing is in flight. `setDraft` replaces the
 * whole draft and drops the chip, so a batch entry takes over the composer
 * exactly as it does over typed text. Waiting only for `plain` would leave the
 * panel hanging on a composer that never becomes plain until the user deletes
 * the chip.
 */
const IDLE_PHASES = new Set(['plain', 'claimed'])
/**
 * Failure reasons a host-prompt refusal may carry that the panel can explain
 * itself; anything else is reported as the generic "send did not complete".
 */
const FAILURE_REASONS = new Set(['filesUnsupported', 'fileMissing', 'imagesUnsupported'])

/**
 * Whether an entry carries anything the composer's text box cannot deliver.
 * @param {object} item - clipboard entry.
 * @returns {boolean} true when it has pictures or files.
 */
function hasAttachments(item) {
  const images = Array.isArray(item?.images) ? item.images.length : 0
  const files = Array.isArray(item?.files) ? item.files.length : 0
  return images > 0 || files > 0
}

/** @returns {Promise<void>} one macrotask, so editor state can publish. */
const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

/**
 * @param {number} ms - delay.
 * @returns {Promise<void>} resolved after the delay.
 */
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Create the driver.
 * @param {object} options - driver options.
 * @param {object} options.store - prompt clipboard store.
 * @param {object} [options.hostPrompt] - prompt-by-session port, needed by entries with pictures.
 * @param {(message: string) => void} [options.onNotice] - human-readable progress sink.
 * @returns {object} driver.
 */
export function createSendDriver(options) {
  const store = options.store
  const hostPrompt = options.hostPrompt
  const onNotice = options.onNotice
  const listeners = new Set()
  let port
  let active = false
  let currentId = null
  let stopRequested = false
  let snapshot = { active: false, currentId: null, stopRequested: false }

  const publish = () => {
    snapshot = { active, currentId, stopRequested }
    for (const listener of [...listeners]) listener()
  }

  /**
   * Mark one entry failed and report why.
   * @param {string} id - entry id.
   * @param {string} reason - stable reason key, localized by the UI.
   * @param {boolean} [stopped] - whether the user's Stop ended this attempt.
   * @returns {void}
   */
  const fail = (id, reason, stopped = false) => {
    store.setItemStatus(id, 'failed', reason, { stopped })
    if (onNotice !== undefined) onNotice(reason)
  }

  /**
   * Wait until the composer reports a condition.
   * @param {(state: object) => boolean} predicate - condition.
   * @param {number} timeoutMs - budget.
   * @returns {Promise<boolean>} whether the condition held.
   */
  const waitFor = async (predicate, timeoutMs) => {
    if (port === undefined) return false
    if (predicate(port.getState())) return true
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (stopRequested && active) return predicate(port.getState())
      await delay(POLL_MS)
      if (predicate(port.getState())) return true
    }
    return predicate(port.getState())
  }

  /**
   * Wait for one submitted text to settle.
   * @param {object} composer - port the submission went through.
   * @param {string} text - submitted text.
   * @returns {Promise<'sent'|'failed'|'timeout'>} settlement.
   */
  const waitSettled = async (composer, text) => {
    const deadline = Date.now() + SETTLE_TIMEOUT_MS
    let sawBusy = false
    while (Date.now() < deadline) {
      const state = composer.getState()
      if (state === undefined) return 'failed'
      if (BUSY_PHASES.has(state.phase)) {
        sawBusy = true
      } else if (state.draft !== text) {
        return 'sent'
      } else if (sawBusy) {
        return 'failed'
      }
      await delay(POLL_MS)
    }
    return 'timeout'
  }

  /**
   * Make one delivery attempt for one entry, without recording a failure.
   * Success is final and written to the store here; failure is returned so the
   * caller can decide whether another attempt is allowed.
   * @param {object} item - clipboard entry.
   * @returns {Promise<{kind: 'sent'|'failed'|'skipped', reason?: string}>} outcome.
   */
  const attemptItem = async (item) => {
    const id = item.id
    // An entry that carries pictures or files cannot go through the
    // composer's text box: writing the text would post it without them. It
    // is admitted the way the composer itself admits a
    // prompt-with-attachments — through the Session's `prompt`, queued — so
    // it still lands in DSH's own queue behind a running turn instead of
    // interrupting it.
    if (hasAttachments(item)) {
      // The entry enters the send queue here: this is a real attempt, so it
      // belongs in 发送历史 even if the host later refuses it.
      store.noteAttempt(id)
      const sessionId = store.sessionOfBatch(item.batchId)
      let outcome
      try {
        outcome = hostPrompt === undefined || typeof hostPrompt.send !== 'function' || sessionId === undefined
          ? { ok: false, reason: 'unavailable' }
          : await hostPrompt.send(sessionId, item.text, item.images, item.files)
      } catch {
        // A throwing host port is a failed attempt, not a failed batch: later
        // entries still get their turn and a retry may well succeed.
        outcome = { ok: false, reason: 'sendFailed' }
      }
      if (outcome?.ok === true) {
        store.setItemStatus(id, STATUS_SENT)
        return { kind: 'sent' }
      }
      if (outcome?.reason === 'unavailable') {
        return { kind: 'failed', reason: Array.isArray(item.files) && item.files.length > 0 ? 'filesUnsupported' : 'imagesUnsupported' }
      }
      if (FAILURE_REASONS.has(outcome?.reason)) {
        // A reason the panel can explain (a file whose bytes are gone, an
        // environment that cannot stage files) is kept verbatim and never retried.
        return { kind: 'failed', reason: outcome.reason }
      }
      return { kind: 'failed', reason: 'sendFailed' }
    }

    const composer = port
    if (composer === undefined) {
      store.noteAttempt(id)
      return { kind: 'failed', reason: 'noComposer' }
    }

    try {
      const idle = await waitFor((state) => IDLE_PHASES.has(state.phase), IDLE_TIMEOUT_MS)
      // A stop request cuts the idle wait short on purpose: the entry never
      // went in flight, so it stays queued (skipped, still pending with its
      // text intact) instead of being reported as a timeout it never hit.
      if (stopRequested) return { kind: 'skipped' }
      if (!idle) {
        store.noteAttempt(id)
        return { kind: 'failed', reason: 'timeout' }
      }

      // Past the idle wait and the Stop check, this entry is really being
      // attempted; record its history trail before touching the composer.
      store.noteAttempt(id)
      composer.setDraft(item.text)
      await tick()
      const written = await waitFor((state) => state.draft === item.text, 5000)
      if (!written) return { kind: 'failed', reason: 'writeFailed' }

      composer.submit()
      const settlement = await waitSettled(composer, item.text)
      if (settlement === 'sent') {
        store.setItemStatus(id, STATUS_SENT)
        return { kind: 'sent' }
      }
      return { kind: 'failed', reason: settlement === 'timeout' ? 'timeout' : 'sendFailed' }
    } catch {
      // A port that throws is a failed attempt, not a dead batch. Whatever the
      // composer did, the finally below restores any row still marked sending.
      return { kind: 'failed', reason: 'sendFailed' }
    }
  }

  const driver = {
    /** @returns {object} current driver state (stable reference until it changes). */
    getSnapshot: () => snapshot,

    /**
     * @param {() => void} listener - change callback.
     * @returns {() => void} disposer.
     */
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },

    /**
     * Attach the live composer for the current session.
     * @param {object} next - composer port.
     * @returns {void}
     */
    setPort: (next) => { port = next },

    /** Detach the composer (session switch, panel unmount). @returns {void} */
    clearPort: () => { port = undefined },

    /** Ask the running batch to stop after the entry in flight settles. @returns {void} */
    requestStop: () => {
      if (!active) return
      stopRequested = true
      publish()
    },

    /**
     * Send entries in list order.
     *
     * `onlyIfIdle` is what a scheduled delivery asks for: it refuses to run while
     * the composer still holds a draft, because writing into that draft would
     * throw away something the user was in the middle of typing. The caller sees
     * the entries as skipped and comes back later.
     * @param {string[]} ids - entry ids, in order.
     * @param {object} [options] - delivery options.
     * @param {boolean} [options.onlyIfIdle] - refuse while a draft is present.
     * @returns {Promise<{ sent: string[], failed: string[], skipped: string[] }>} outcome.
     */
    sendItems: async (ids, options) => {
      const result = { sent: [], failed: [], skipped: [] }
      if (active) return result
      if (options?.onlyIfIdle === true) {
        const state = port === undefined ? undefined : port.getState()
        const holdsDraft = state === undefined
          || !IDLE_PHASES.has(state.phase)
          || (typeof state.draft === 'string' && state.draft !== '')
        if (holdsDraft) {
          result.skipped.push(...ids)
          return result
        }
      }
      active = true
      stopRequested = false
      publish()
      try {
        // Read the preference once per batch: changing the setting mid-run
        // applies to the next run, not halfway through this one.
        const retries = typeof store.retryTimes === 'function' ? store.retryTimes() : 0
        for (const id of ids) {
          if (stopRequested) {
            result.skipped.push(id)
            continue
          }
          const item = store.getSnapshot().items.find((candidate) => candidate.id === id)
          if (item === undefined || item.status === STATUS_SENT) continue
          // Retry this entry before moving on, so a recovered send keeps its
          // place in the queue. The extra attempts are bounded: when they run
          // out the entry is marked failed and the following entries still go.
          const attempts = 1 + Math.max(0, retries)
          let lastReason = ''
          let sent = false
          let skipped = false
          let stoppedMid = false
          for (let attempt = 0; attempt < attempts; attempt += 1) {
            if (stopRequested) {
              if (attempt === 0) skipped = true
              else stoppedMid = true
              break
            }
            currentId = id
            publish()
            const outcome = await attemptItem(item)
            if (outcome.kind === 'sent') {
              sent = true
              break
            }
            if (outcome.kind === 'skipped') {
              if (attempt === 0) skipped = true
              break
            }
            lastReason = outcome.reason ?? 'sendFailed'
            const mayRetry = attempt < attempts - 1 && isRetryableFailure(lastReason) && !stopRequested
            if (!mayRetry) {
              // Stop arriving while the entry was still retrying, or cutting
              // the in-flight attempt short, is reported as 已停止 rather than
              // an ordinary failure. A budget that genuinely ran out is not.
              if (stopRequested && attempt < attempts - 1) stoppedMid = true
              break
            }
            await delay(RETRY_BACKOFF_MS)
          }
          if (sent) {
            result.sent.push(id)
          } else if (skipped) {
            // A first attempt cut short by Stop never entered the queue.
            result.skipped.push(id)
          } else {
            // Exhausted attempts, a permanent reason, or Stop arriving between
            // attempts: the entry failed for `lastReason` and keeps its text.
            fail(id, lastReason === '' ? 'sendFailed' : lastReason, stoppedMid)
            result.failed.push(id)
          }
        }
      } finally {
        store.releaseSending()
        const unsettled = store.getSnapshot().items.filter((item) => item.status === STATUS_SENDING)
        for (const item of unsettled) store.setItemStatus(item.id, STATUS_PENDING)
        active = false
        currentId = null
        stopRequested = false
        publish()
      }
      return result
    },
  }

  return driver
}
