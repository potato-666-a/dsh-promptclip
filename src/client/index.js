/**
 * Client entry for dsh-promptclip.
 *
 * Wires the pieces together: locale dictionaries, the store (batches and
 * entries), persistence, the send driver, and the composer-overlay slot that
 * renders the surface.
 *
 * Storage: browser storage only, under the document origin the Desktop app
 * keeps stable across restarts (`dsh-app://app`). The clipboard is composer
 * data, not DSH configuration: nothing here reads or writes the profile, a
 * Host settings namespace, or another plugin's data.
 */
import zhDictionary from '../../locale/zh.json'
import enDictionary from '../../locale/en.json'
import { parseState, serialize } from './model.js'
import { createFileStore } from './file-store.js'
import { createHostPromptPort, createHostQueuePort } from './host-queue.js'
import { createScheduler } from './schedule.js'
import { createSendDriver } from './send-driver.js'
import { createLocalStorageBackend, createPersistence } from './storage.js'
import { createPromptClipStore } from './store.js'
import { PromptClipSurface } from './ui.js'

/** Locale namespace this plugin's copy lives under. */
export const NS = 'promptclip'

/** Browser-storage key; the clipboard's only durable store. */
export const LOCAL_STORAGE_KEY = 'dsh.promptclip.v1'

/** Composer slot the toggle and panel render into (inside the input card). */
export const SLOT = 'conversation.input.overlay'

/** Required browser services. */
export const inject = ['slots', 'conversation', 'locale']

/**
 * Browser preferences registration plus the clip surface.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 */
export function apply(ctx) {
  // A UI plugin that throws during start-up leaves the host retrying a broken
  // entry. Nothing here is worth taking the renderer down for: report it once
  // and let the rest of the app keep working without a clipboard.
  try {
    start(ctx)
  } catch (error) {
    console.error('[promptclip] failed to start; the composer is unaffected', error)
  }
}

/**
 * The real start-up.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 */
function start(ctx) {
  ctx.effect(
    () => ctx.locale.register(NS, { zh: zhDictionary, en: enDictionary }),
    'promptclip: dictionaries',
  )

  /** Live persistence handle and the "writes may start" gate. */
  const holder = { persistence: undefined, ready: false }

  const store = createPromptClipStore({
    onChange: (state) => {
      if (!holder.ready) return
      holder.persistence?.schedule(JSON.stringify(serialize(state)))
    },
  })

  /**
   * The bytes of clipboard files.
   *
   * Pictures travel inside the document (base64, see image.js); a generic file
   * does not fit there and cannot be sent inline, so its bytes wait in
   * IndexedDB under the id the document's record carries, and are staged with
   * `fileUpload.upload` when the entry is sent.
   */
  const files = createFileStore()
  // Snapshot the stored file ids before start-up reads anything: the orphan
  // sweep below may only delete bytes that were already there when the plugin
  // loaded, never a file the user picked while start-up was still in flight.
  // (The restore is now immediate, so that window is short — but it exists.)
  const storedAtStart = files.keys()

  /**
   * Admission of a prompt by Session identity, without the composer.
   *
   * This is what lets a timed entry reach a Session that is not on screen: the
   * Host resumes the Session and queues the prompt behind whatever is running, so
   * no draft is touched and no window has to be looking at it. The driver needs it
   * as well, for entries that carry pictures or files: a text box cannot deliver
   * those.
   */
  const hostPrompt = createHostPromptPort(ctx, { files })

  const driver = createSendDriver({ store, hostPrompt })

  /**
   * Scheduled delivery. One timer for everything armed, delivered through the
   * host prompt when the deployment offers it and through the composer otherwise;
   * it is disposed with the plugin.
   */
  const scheduler = createScheduler({
    store,
    driver,
    hostPrompt,
    onFire: (event) => {
      // One line per automatic delivery: the only trace a timed send leaves
      // besides its status, and what to look for when one did not happen.
      console.info('[promptclip] scheduled send', new Date(event.at).toISOString(), event.transport, event.ids, event.result)
    },
  })
  ctx.effect(() => () => scheduler.dispose(), 'promptclip: scheduler disposal')

  /**
   * The host's own pending queue, reached through the Session scope.
   *
   * Resolved lazily on every call: the service appears and disappears with the
   * session, and a port captured at start-up would go stale after a switch.
   */
  const hostQueue = createHostQueuePort(ctx)

  /**
   * Adopt one backend with the document it already holds.
   * @param {object} backend - storage backend.
   * @param {string|null} text - stored document.
   * @returns {void}
   */
  /**
   * Drop the bytes of files the document no longer references.
   *
   * Runs once per loaded document: an entry deleted while the page was elsewhere
   * (or dropped by normalization, e.g. an entry that lost its batch) must not
   * leave its bytes in IndexedDB forever. Doing it at load time rather than on
   * every change keeps it clear of a file that is being added right now — `put`
   * lands before the entry that references it is committed.
   * @returns {Promise<void>} completion.
   */
  const releaseOrphanFiles = async () => {
    const referenced = new Set(
      store.getSnapshot().items.flatMap((item) => (item.files ?? []).map((file) => file.id)),
    )
    const stored = await storedAtStart
    const orphans = stored.filter((id) => !referenced.has(id))
    if (orphans.length > 0) await files.remove(orphans)
  }

  const attach = (backend, text) => {
    if (typeof text === 'string' && text !== '') store.replaceDocument(parseState(text).state)
    holder.persistence = createPersistence({
      backend,
      onError: () => {},
      onExternal: (incoming) => { store.replaceDocument(parseState(incoming).state) },
    })
    holder.ready = true
    void releaseOrphanFiles()
  }

  /**
   * Restore the document from browser storage, then persist every change there.
   *
   * There is no Host settings namespace to wait for: the plugin never asks DSH
   * to serve or store anything on its behalf, so no `configForms` service is
   * injected and no fallback timer is needed.
   * @returns {void}
   */
  const chooseBackend = () => {
    const local = createLocalStorageBackend(LOCAL_STORAGE_KEY)
    void local.read().then((text) => { attach(local, text) })
    ctx.effect(() => () => { holder.persistence?.dispose() }, 'promptclip: persistence disposal')
  }

  chooseBackend()

  // A hidden or minimised window is not on time: Chromium throttles its timers to
  // one tick a minute, freezes a backgrounded page outright, and a suspended
  // machine runs nothing at all. So the moment a schedule fires is not the moment
  // it was set for, and the panel being closed has nothing to do with it — the
  // timer lives here, in the plugin, not in the panel. These three signals are
  // how a schedule that came due while nobody was looking is delivered as soon
  // as there is someone to deliver it for, instead of waiting for a throttled
  // timer to catch up (which is what made it look like the clipboard window had
  // to be open for a timed send to happen).
  ctx.effect(() => {
    const wake = () => { void scheduler.wake() }
    const onVisibility = () => { if (document.visibilityState !== 'hidden') wake() }
    document.addEventListener('visibilitychange', onVisibility)
    globalThis.addEventListener('focus', wake)
    globalThis.addEventListener('pageshow', wake)
    wake()
    return () => {
      document.removeEventListener('visibilitychange', onVisibility)
      globalThis.removeEventListener('focus', wake)
      globalThis.removeEventListener('pageshow', wake)
    }
  }, 'promptclip: scheduler wake-up')

  // Flush a pending debounced write when the page is hidden or unloaded.
  ctx.effect(() => {
    const flush = () => { void holder.persistence?.flush() }
    globalThis.addEventListener('pagehide', flush)
    document.addEventListener('visibilitychange', flush)
    return () => {
      globalThis.removeEventListener('pagehide', flush)
      document.removeEventListener('visibilitychange', flush)
      void holder.persistence?.flush()
    }
  }, 'promptclip: flush on hide')

  /** Stable face the surface calls, so a late backend is still reachable. */
  const persistenceFace = {
    flush: async () => { await holder.persistence?.flush() },
    kind: () => holder.persistence?.kind?.() ?? 'local',
  }

  /**
   * Human-readable name of the Session whose composer hosts the panel. The
   * window title carries it ("<session title> — DeepSeek Harness"); an untitled
   * Session falls back to the localized "this session".
   * @param {string} sessionId - session identity, unused beyond a stable label.
   * @returns {string} display label, possibly empty.
   */
  const labelOf = (sessionId) => {
    void sessionId
    const title = typeof document === 'undefined' ? '' : document.title ?? ''
    const marker = ' — '
    const cut = title.indexOf(marker)
    const head = (cut >= 0 ? title.slice(0, cut) : title).trim()
    return head === 'DeepSeek Harness' ? '' : head
  }

  ctx.slots.inject(SLOT, () => {
    try {
      return ctx.slots.register({
        name: SLOT,
        id: 'promptclip',
        order: 20,
        locale: NS,
        inject: (sessionId) => ({
          sessionId: typeof sessionId === 'string' ? sessionId : '',
          sessionLabel: () => labelOf(sessionId),
          clipStore: store,
          clipFiles: files,
          clipDriver: driver,
          clipPersistence: persistenceFace,
          hostQueue,
          clipScheduler: scheduler,
        }),
      }, PromptClipSurface)
    } catch (error) {
      // A half-registered slot renders `undefined` as an element type, which is
      // React error #130 in the middle of the conversation. Better to have no
      // slot at all.
      console.error('[promptclip] could not register the composer overlay; the rest of the app is unaffected', error)
      return () => {}
    }
  })
}
