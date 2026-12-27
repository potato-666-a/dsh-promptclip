/**
 * Scheduled delivery for the prompt clipboard.
 *
 * One timer, not one per entry: `sync()` finds the earliest scheduled entry and
 * arms a single timer for it. Everything else is derived from the store, so
 * adding, editing, deleting or sending an entry simply re-runs `sync()` and the
 * timer moves with it.
 *
 * Two transports, chosen by what the host offers:
 *
 *   - **Host prompt** (`ISession.prompt(content, 'queue')`, addressed by Session
 *     id). This is the preferred one: it reaches a Session that is not on screen,
 *     it never touches the composer, so it cannot overwrite what the user is
 *     typing, and a running turn simply receives it in its own inbox. A schedule
 *     therefore fires while you are looking at another Session.
 *   - **Composer** (the ▶ button's driver, `onlyIfIdle`). The fallback for a
 *     deployment without the prompt verb: delivery has to go through the mounted
 *     composer, so it only fires for the Session on screen and waits for that
 *     Session to be opened otherwise.
 *
 * What it deliberately does not do:
 *
 *   - It never resurrects a stale schedule. A time that passed more than
 *     {@link SCHEDULE_CATCHUP_MS} ago marks the entry `failed` with
 *     `scheduleMissed` instead of sending an instruction hours late.
 *   - It owns no queue of its own: on the minute it hands the entries to the
 *     transport, and anything that could not be delivered stays armed for one
 *     more attempt {@link SCHEDULE_RETRY_MS} later. A refusal normally clears the
 *     schedule, but with auto-retry on, a transient host failure keeps the entry
 *     pending for up to the configured number of retries before it is marked
 *     failed — later entries are attempted first in the meantime.
 *
 * ## Why a schedule does not depend on the window being looked at
 *
 * The timer lives in the renderer, and a renderer that is not being looked at is
 * not on time: Chromium throttles timers in a hidden or minimised window to one
 * tick a minute, freezes a backgrounded page outright, and a suspended machine
 * runs nothing at all. So the moment the timer fires is *not* the moment the
 * schedule was for, and a scheduler that trusted its own punctuality would call
 * every such send "late" — the bug behind "定时只有在剪切板窗口开着的时候才发".
 *
 * Two mechanisms keep that from mattering:
 *
 *   - {@link wake} is called when the page becomes visible or focused again (and
 *     on `pageshow`), and delivers anything that came due meanwhile without
 *     waiting for the throttled timer.
 *   - The catch-up window {@link SCHEDULE_CATCHUP_MS} is generous enough that a
 *     late-but-alive fire is honoured instead of reported as missed, while still
 *     refusing to send an instruction hours after its time.
 *
 * Pure date arithmetic is separated from the timer so the whole timeline,
 * including reloads, busy composers and throttled timers, can be tested with a
 * fake clock.
 */
import { isRetryableFailure } from './model.js'

/**
 * How late a schedule may be and still be honoured.
 *
 * This has to cover the ways a renderer can silently stop running on time — a
 * hidden window ticks at most once a minute, a frozen page not at all, and a
 * suspended machine resumes with every elapsed timer firing at once — while
 * staying well short of "hours late". The old value of one minute was below the
 * hidden-window tick interval, so a perfectly healthy schedule set in a window
 * the user had switched away from was reported as expired instead of sent.
 */
export const SCHEDULE_CATCHUP_MS = 15 * 60000

/**
 * The name this window had before it was widened. Kept as an alias so anything
 * that imported it (tests, notes) still names the same idea.
 */
export const SCHEDULE_GRACE_MS = SCHEDULE_CATCHUP_MS

/** Retry interval while the composer is busy with something else. */
export const SCHEDULE_RETRY_MS = 5000

/** Largest delay a browser timer accepts before it fires immediately. */
export const MAX_TIMER_MS = 2147483647

/**
 * How many times a host delivery is retried while the transport says it cannot
 * address the Session yet (a cold Session being resumed, for instance) before the
 * entry is reported as missed instead of retried forever.
 */
export const MAX_HOST_ATTEMPTS = 12

/** Matches the clock values an `<input type="time">` produces. */
const CLOCK_RE = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/

/**
 * Parse a wall-clock time into an instant.
 *
 * The value names a time of day, so the answer is the next time that clock reads
 * that way: today when it is still ahead, tomorrow when it has already passed.
 * @param {string} value - "HH:MM" (also "H:MM" and "HH:MM:SS").
 * @param {number} now - current epoch milliseconds.
 * @returns {number|null} epoch milliseconds, or null when the text is not a time.
 */
export function parseClock(value, now) {
  if (typeof value !== 'string') return null
  const match = CLOCK_RE.exec(value.trim())
  if (match === null) return null
  const hours = Number(match[1])
  const minutes = Number(match[2])
  const seconds = match[3] === undefined ? 0 : Number(match[3])
  if (hours > 23 || minutes > 59 || seconds > 59) return null
  const reference = new Date(now)
  const candidate = new Date(reference.getFullYear(), reference.getMonth(), reference.getDate(), hours, minutes, seconds, 0)
  const at = candidate.getTime()
  return at <= now ? at + 86400000 : at
}

/**
 * Format an instant as the 24-hour clock the picker shows.
 * @param {number} at - epoch milliseconds.
 * @returns {string} "HH:MM", or an empty string for a missing or invalid instant.
 */
export function formatClock(at) {
  if (typeof at !== 'number' || !Number.isFinite(at)) return ''
  const date = new Date(at)
  const hours = String(date.getHours()).padStart(2, '0')
  const minutes = String(date.getMinutes()).padStart(2, '0')
  return `${hours}:${minutes}`
}

/**
 * Milliseconds until an instant has passed.
 * @param {number} at - epoch milliseconds.
 * @param {number} now - current epoch milliseconds.
 * @returns {number} delay in milliseconds; zero or negative means due.
 */
export function msUntil(at, now) {
  if (typeof at !== 'number' || !Number.isFinite(at)) return Number.POSITIVE_INFINITY
  return at - now
}

/**
 * Delay to hand a browser timer: never negative, never beyond what the timer
 * accepts. A clamped timer fires early and `sync()` re-arms it, which is why the
 * clamp is safe.
 * @param {number} at - target instant.
 * @param {number} now - current instant.
 * @returns {number} non-negative delay.
 */
export function timerDelay(at, now) {
  const delay = msUntil(at, now)
  if (!Number.isFinite(delay)) return MAX_TIMER_MS
  return Math.max(0, Math.min(MAX_TIMER_MS, Math.ceil(delay)))
}

/**
 * What a schedule means right now.
 * @param {number} at - scheduled instant.
 * @param {number} now - current instant.
 * @param {number} [graceMs] - how late is still acceptable.
 * @returns {'wait'|'due'|'missed'} verdict.
 */
export function classify(at, now, graceMs = SCHEDULE_CATCHUP_MS) {
  const delay = msUntil(at, now)
  if (!Number.isFinite(delay)) return 'wait'
  if (delay > 0) return 'wait'
  return -delay > graceMs ? 'missed' : 'due'
}

/**
 * Create the scheduler.
 * @param {object} options - scheduler options.
 * @param {object} options.store - prompt clipboard store.
 * @param {object} options.driver - send driver (needs `sendItems`).
 * @param {() => number} [options.now] - clock.
 * @param {Function} [options.setTimer] - setTimeout seam.
 * @param {Function} [options.clearTimer] - clearTimeout seam.
 * @param {(event: object) => void} [options.onFire] - fired-schedule report (tests, logs).
 * @returns {object} scheduler.
 */
export function createScheduler(options) {
  const store = options.store
  const driver = options.driver
  const hostPrompt = options.hostPrompt
  const now = options.now ?? (() => Date.now())
  const setTimer = options.setTimer ?? ((fn, delay) => setTimeout(fn, delay))
  const clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle))
  const onFire = options.onFire
  const SCHEDULE_MISSED = 'scheduleMissed'
  const SEND_FAILED = 'sendFailed'
  /** Refusal reasons specific enough to keep (the panel has copy for each). */
  const SELF_EXPLAINING_REASONS = new Set(['filesUnsupported', 'fileMissing', 'imagesUnsupported'])

  /** Session whose composer is mounted, or null. */
  let liveSession = null
  let handle
  let armedKey = ''
  let firing = false
  let disposed = false
  /** When delivery was last attempted, so a busy composer is retried, not spun. */
  let lastAttemptAt = 0
  /** Per-entry count of "the transport could not address this yet" outcomes. */
  const attempts = new Map()
  /** Per-entry count of automatic retries already spent on transient refusals. */
  const retryAttempts = new Map()
  const unsubscribe = store.subscribe(() => { sync() })

  /**
   * Whether entries can be delivered by Session identity instead of through the
   * composer, which is what removes the "that Session must be open" limit.
   * @returns {boolean} true when the host exposes the prompt verb.
   */
  const hostMode = () => hostPrompt !== undefined
    && typeof hostPrompt.send === 'function'
    && (typeof hostPrompt.canAddress === 'function' ? hostPrompt.canAddress() === true : true)

  /** @returns {void} */
  const disarm = () => {
    if (handle !== undefined) clearTimer(handle)
    handle = undefined
    armedKey = ''
  }

  /**
   * Delay to use for one schedule: never sooner than {@link SCHEDULE_RETRY_MS}
   * after a failed attempt, so a busy composer cannot turn into a hot loop.
   * @param {number} at - scheduled instant.
   * @returns {number} non-negative delay.
   */
  const delayFor = (at) => {
    const base = timerDelay(at, now())
    if (lastAttemptAt === 0) return base
    const backoff = Math.max(0, lastAttemptAt + SCHEDULE_RETRY_MS - now())
    return Math.max(base, backoff)
  }

  /**
   * Deliver entries one by one through the host prompt verb.
   *
   * Each entry becomes its own queued turn, in list order, which is the same
   * promise the ▶ button makes; the Host resumes the Session itself, so no
   * composer and no visible Session is involved.
   * @param {object[]} due - entries whose time has come, earliest first.
   * @returns {Promise<{sent: string[], failed: string[], skipped: string[]}>} outcome.
   */
  const deliverViaHost = async (due) => {
    const sent = []
    const failed = []
    const skipped = []
    const retries = typeof store.retryTimes === 'function' ? store.retryTimes() : 0
    for (const item of due) {
      // This tick is a real attempt: it enters the persisted send-history trail
      // (attempt count, first queue time, last attempt time) and shows as
      // sending / retrying until it settles into sent, failed or waiting.
      if (typeof store.noteAttempt === 'function') store.noteAttempt(item.id)
      const sessionId = store.sessionOfBatch(item.batchId)
      let outcome
      try {
        outcome = sessionId === null || sessionId === undefined || typeof hostPrompt.send !== 'function'
          ? { ok: false, reason: 'unavailable' }
          : await hostPrompt.send(sessionId, item.text, item.images, item.files)
      } catch (error) {
        // A port that rejects must fail this one entry, not reject `fire` and
        // leave every later schedule without a timer.
        outcome = {
          ok: false,
          reason: SEND_FAILED,
          detail: error instanceof Error ? error.message : String(error),
        }
      }
      if (outcome?.ok === true) {
        attempts.delete(item.id)
        retryAttempts.delete(item.id)
        store.setItemStatus(item.id, 'sent')
        sent.push(item.id)
        continue
      }
      if (outcome?.reason === 'unavailable') {
        const tries = (attempts.get(item.id) ?? 0) + 1
        attempts.set(item.id, tries)
        if (tries >= MAX_HOST_ATTEMPTS) {
          attempts.delete(item.id)
          store.setItemStatus(item.id, 'failed', SCHEDULE_MISSED)
          failed.push(item.id)
        } else {
          // Still armed for the next tick: return to pending so the due query
          // and the history's "waiting to retry" state both see it that way.
          store.setItemStatus(item.id, 'pending')
          skipped.push(item.id)
        }
        continue
      }
      // A refusal is about this entry, not about timing: report it and stop
      // carrying the schedule, exactly like a refused manual send. A reason the
      // panel can explain (a file whose bytes are gone, an environment that
      // cannot stage files) is kept verbatim instead of the generic one.
      attempts.delete(item.id)
      const reason = typeof outcome?.reason === 'string' && SELF_EXPLAINING_REASONS.has(outcome.reason)
        ? outcome.reason
        : SEND_FAILED
      // A transient refusal (the host threw or answered with a generic failure)
      // earns the configured retries. Leave the entry pending and armed: this
      // pass moves on to the later entries, and `sync` brings this one back
      // after SCHEDULE_RETRY_MS. Only an exhausted budget marks it failed.
      const tried = retryAttempts.get(item.id) ?? 0
      if (isRetryableFailure(reason) && tried < retries) {
        retryAttempts.set(item.id, tried + 1)
        store.setItemStatus(item.id, 'pending')
        skipped.push(item.id)
        continue
      }
      retryAttempts.delete(item.id)
      store.setItemStatus(item.id, 'failed', reason)
      failed.push(item.id)
    }
    return { sent, failed, skipped }
  }

  /**
   * Hand every entry whose time has come to whichever transport is available.
   * @returns {Promise<void>} completion after the transport settles.
   */
  const fire = async () => {
    // Take the armed timer down explicitly. When this call came from the timer
    // itself the handle is already spent and clearing it is a no-op; when it came
    // from `wake`/`flushDue` the timer is still live, and dropping the handle
    // without clearing it would leave a second, uncancellable one behind — it
    // could not be disarmed any more, and `dispose` would not reach it.
    const pending = handle
    handle = undefined
    armedKey = ''
    if (pending !== undefined) clearTimer(pending)
    if (firing || disposed) return
    const host = hostMode()
    let ids = []
    let result = { sent: [], failed: [], skipped: [] }
    firing = true
    try {
      if (host || liveSession !== null) {
        // Settle before deciding what to send, not only when arming. This is the
        // one function that delivers, and it can be entered arbitrarily late: a
        // frozen page or a suspended machine resumes hours behind its timers, and
        // a wake-up call arrives whenever the user comes back. An entry whose
        // moment is long gone is reported there, never delivered here.
        if (host) settleMissedAnywhere()
        else settleMissed(liveSession)
        const due = host ? store.allDueItems(now()) : store.dueItems(liveSession, now())
        ids = due.map((item) => item.id)
        if (due.length > 0) {
          lastAttemptAt = now()
          // `onlyIfIdle`: never overwrite a draft the user is writing. A refusal
          // leaves the entry armed and the retry loop comes back in a moment.
          result = host
            ? await deliverViaHost(due)
            : await driver.sendItems(ids, { onlyIfIdle: true })
        }
      }
    } finally {
      firing = false
    }
    if (ids.length > 0 && onFire !== undefined) onFire({ at: now(), sessionId: host ? null : liveSession, transport: host ? 'host' : 'composer', ids, result })
    if (disposed) return
    // Whatever is still due was not delivered: the transport was busy, or the
    // Session is not addressable yet. `sync` schedules the retry with the
    // backoff above. This also re-arms after a call that found nothing to do
    // (a stray wake-up) and after one that could not address anything at all —
    // without it, consuming the timer here would silently drop the schedule.
    sync()
  }

  /**
   * Drop schedules that expired while the page was away, so nothing fires hours
   * late, and report why on the entry itself.
   * @param {string} sessionId - session on screen.
   * @returns {void}
   */
  const settleMissed = (sessionId) => {
    const at = now()
    for (const item of store.scheduled(sessionId)) {
      if (item.status !== 'pending') continue
      if (classify(item.sendAt, at) !== 'missed') continue
      store.setItemStatus(item.id, 'failed', SCHEDULE_MISSED)
    }
  }

  /**
   * The same, for every Session the document knows about.
   * @returns {void}
   */
  const settleMissedAnywhere = () => {
    const at = now()
    for (const item of store.allScheduled()) {
      if (item.status !== 'pending') continue
      if (classify(item.sendAt, at) !== 'missed') continue
      store.setItemStatus(item.id, 'failed', SCHEDULE_MISSED)
    }
  }

  /**
   * Re-arm for the earliest schedule the scheduler is responsible for.
   * @returns {void}
   */
  function sync() {
    if (disposed) return
    const host = hostMode()
    if (!host && liveSession === null) {
      disarm()
      return
    }
    if (host) settleMissedAnywhere()
    else settleMissed(liveSession)
    const scheduled = host ? store.allScheduled() : store.scheduled(liveSession)
    if (firing) return
    if (scheduled.length === 0) {
      disarm()
      return
    }
    const earliest = scheduled[0]
    const key = `${earliest.id}:${earliest.sendAt}`
    if (key === armedKey && handle !== undefined) return
    disarm()
    armedKey = key
    handle = setTimer(() => { void fire() }, delayFor(earliest.sendAt))
  }

  return {
    /**
     * Tell the scheduler which Session's composer is mounted.
     *
     * The empty string is a real key, not "nothing": a brand-new session has no
     * id yet, and the clipboard stores what you stash there under that empty key.
     * Treating it as "no session" made a schedule set in a fresh session show its
     * badge and never fire. With the host prompt transport this only selects the
     * fallback path, because delivery no longer needs a composer at all.
     * @param {string|null} sessionId - session identity as the surface reports it.
     * @returns {void}
     */
    setLiveSession: (sessionId) => {
      const next = typeof sessionId === 'string' ? sessionId : null
      if (next === liveSession) {
        sync()
        return
      }
      liveSession = next
      disarm()
      sync()
    },

    /** @returns {string|null} the Session the scheduler is serving. */
    liveSession: () => liveSession,

    /** @returns {boolean} whether delivery goes by Session id instead of the composer. */
    usesHost: () => hostMode(),

    /** Re-arm from the current document. @returns {void} */
    sync,

    /** Run anything due now, without waiting for the timer. @returns {Promise<void>} completion. */
    flushDue: () => fire(),

    /**
     * The user is looking at the window again: `visibilitychange` (to visible),
     * `focus` and `pageshow` all land here.
     *
     * A hidden or minimised window ticks at most once a minute, a frozen page not
     * at all, and a machine that was asleep resumes with a pile of overdue
     * timers. Delivering on this signal is what makes a schedule fire when the
     * user comes back, instead of depending on the timer it armed while nobody
     * was watching. It is the same call as {@link flushDue}, named for the
     * moment it is used at.
     * @returns {Promise<void>} completion.
     */
    wake: () => fire(),

    /** Stop the timer and detach from the store. @returns {void} */
    dispose: () => {
      disposed = true
      unsubscribe()
      disarm()
    },
  }
}
