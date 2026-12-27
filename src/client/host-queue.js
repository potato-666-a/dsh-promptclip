/**
 * The host's own pending queue ("messages still waiting for their own turn").
 *
 * That queue is owned by the Host, not by a browser plugin: the page only gets
 * a projection of it (`InputState.queue`) and one verb,
 * `conversation.updateQueue(itemId, action)`, reachable through the Session
 * scope. So nothing here keeps a local copy of it. Every row the panel draws is
 * the Host's projection, which is why a delete looks instantaneous and cannot
 * disagree with what the Host is about to send.
 *
 * Reordering is deliberately absent. `QueueAction` offers exactly `edit`,
 * `remove` and `steer`; a move faked with remove-then-send would hand the Host a
 * different occurrence (new identity, new position, and a failed second call
 * silently drops the text). Reordering therefore stays in the clipboard, which
 * this plugin does own.
 *
 * Going the other way — back into the clipboard — is not a reorder of the host's
 * queue: it removes the occurrence and stores its content locally, where the
 * plugin owns the ordering again. That is what {@link stashQueueItem} does. The
 * content has to be readable back out of the projection first, which is why the
 * decision lives in {@link stashPayload}; a picture the projection names only by
 * reference is then read through `session.readAttachment` before the row is
 * dropped.
 */
import {
  MAX_DOC_IMAGE_CHARS, MAX_IMAGES_PER_ITEM, MAX_IMAGE_CHARS, bytesToBase64, isImageMediaType,
} from './image.js'

/** Longest one-line preview the panel shows for a queued message. */
export const QUEUE_PREVIEW_CHARS = 120

/**
 * The reasons a row cannot come back to the clipboard. These are skipped rather
 * than reported as failures: nothing was asked of the host, and nothing broke.
 * @type {string[]}
 */
export const STASH_BLOCKED_REASONS = Object.freeze(['files', 'unsupported', 'tooMany', 'tooLarge', 'storageFull', 'empty'])

/**
 * Whether a refusal reason means "this row cannot be carried", not "the move
 * failed".
 * @param {unknown} reason - a refusal reason.
 * @returns {boolean} true when the row is simply not carryable.
 */
export function isStashBlocked(reason) {
  return STASH_BLOCKED_REASONS.includes(/** @type {string} */ (reason))
}
/**
 * Collapse to one line and cut at {@link QUEUE_PREVIEW_CHARS}.
 * @param {string} text - message text, possibly multiline.
 * @returns {string} the preview.
 */
export function preview(text) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  return flat.length <= QUEUE_PREVIEW_CHARS
    ? flat
    : `${flat.slice(0, QUEUE_PREVIEW_CHARS - 1)}…`
}

/**
 * Base64 length (including padding) of `bytes` raw bytes.
 * @param {number} bytes - encoded byte length.
 * @returns {number} number of base64 characters.
 */
function base64Chars(bytes) {
  return Math.ceil(bytes / 3) * 4
}

/**
 * What one queued occurrence still carries, read back out of the host's
 * projection.
 *
 * The projection is the only view of a queued message this plugin has, so it is
 * also the only chance to keep its content before `remove` drops it. Two block
 * kinds survive that trip:
 *
 * - text blocks, joined the way they were read (one line per block);
 * - image blocks. A DSH 0.3+ queued message carries a durable reference
 *   (`{type: 'image', attachment}`) instead of inline bytes, while older queues
 *   inline the base64 `data`; both shapes are accepted here. An inline picture
 *   becomes a clipboard record directly. A referenced one stays a reference in
 *   the returned payload (its base64 size is known from `attachment.bytes`), and
 *   {@link stashQueueItem} reads its bytes through `session.readAttachment`.
 *
 * A file block does NOT: the host keeps only an attachment reference / upload
 * receipt, and the file bytes are not readable back through this path. Offering
 * a "move" for such a row would drop the file silently; so it is marked
 * uncarryable instead, and the panel says so.
 *
 * `blocked` names the reason a row cannot come back, or is undefined when it can:
 * `'files'` (a file block), `'unsupported'` (a block kind this plugin cannot
 * rebuild, or an image it cannot store), `'tooMany'` (more pictures than one
 * entry may hold, which would silently drop the rest), `'tooLarge'` (a picture
 * heavier than the clipboard's per-image budget, which the composer never
 * shrinks), `'empty'` (nothing left to store). `'storageFull'` is not a property
 * of the row — it depends on how much the document already holds — so it is
 * raised by {@link stashQueueItem}, which is the one that knows the budget.
 * @param {object} message - `InputState.queue` entry (a UserMessage).
 * @returns {{text: string, images: object[], files: number, carryable: boolean, blocked: string|undefined}} the payload; `images` holds `{mediaType, data, name?}` records and/or `{mediaType, attachment, name?}` references.
 */
export function stashPayload(message) {
  const blocks = Array.isArray(message?.content) ? message.content : []
  const texts = []
  const images = []
  let files = 0
  let unsupported = 0
  let tooLarge = 0
  for (const block of blocks) {
    const type = typeof block?.type === 'string' ? block.type : ''
    if (type === 'text') {
      texts.push(String(block.text ?? ''))
      continue
    }
    if (type === 'image') {
      const mediaType = typeof block.mediaType === 'string' ? block.mediaType.toLowerCase() : ''
      const data = typeof block.data === 'string' ? block.data : ''
      if (isImageMediaType(mediaType) && data !== '') {
        // The composer takes a picture as it is; the clipboard has a budget of
        // its own, and storing an oversized one would break the document's cap.
        if (data.length > MAX_IMAGE_CHARS) {
          tooLarge += 1
          continue
        }
        const image = { mediaType, data }
        if (typeof block.name === 'string' && block.name !== '') image.name = block.name
        images.push(image)
        continue
      }
      // DSH 0.3+: the queue keeps a durable attachment reference, not bytes.
      const attachment = block.attachment
      const refType = typeof attachment?.mediaType === 'string' ? attachment.mediaType.toLowerCase() : ''
      const refBytes = attachment?.bytes
      if (
        typeof attachment?.attachmentId === 'string' && attachment.attachmentId !== ''
        && isImageMediaType(refType)
        && typeof refBytes === 'number' && Number.isFinite(refBytes) && refBytes > 0
      ) {
        // The per-image budget can be checked from the reference alone, before
        // any bytes are read: base64 length is 4 * ceil(bytes / 3).
        if (base64Chars(refBytes) > MAX_IMAGE_CHARS) {
          tooLarge += 1
          continue
        }
        const image = { mediaType: refType, attachment }
        if (typeof attachment.name === 'string' && attachment.name !== '') image.name = attachment.name
        images.push(image)
        continue
      }
      unsupported += 1
      continue
    }
    if (type === 'file') {
      files += 1
      continue
    }
    unsupported += 1
  }
  const text = texts.join('\n').trim()
  let blocked
  if (files > 0) blocked = 'files'
  else if (unsupported > 0) blocked = 'unsupported'
  else if (tooLarge > 0) blocked = 'tooLarge'
  else if (images.length > MAX_IMAGES_PER_ITEM) blocked = 'tooMany'
  else if (text === '' && images.length === 0) blocked = 'empty'
  return {
    text,
    images,
    files,
    carryable: blocked === undefined,
    blocked,
  }
}

/**
 * Everything the panel needs from one queued occurrence.
 * @param {object} message - `InputState.queue` entry (a UserMessage).
 * @returns {{id: string, text: string, preview: string, editable: boolean, extraBlocks: number, stashable: boolean, stashBlocked: string|undefined}} the row.
 */
export function describeQueueItem(message) {
  const blocks = Array.isArray(message?.content) ? message.content : []
  const texts = blocks.filter((block) => block?.type === 'text').map((block) => String(block.text ?? ''))
  const payload = stashPayload(message)
  const extraBlocks = blocks.length - texts.length
  return {
    id: typeof message?.id === 'string' ? message.id : '',
    text: payload.text,
    preview: preview(payload.text),
    // Sending an edit replaces the whole content, so a message that also carries
    // an image or a file would lose it: those are remove-only.
    editable: extraBlocks === 0 && payload.text !== '',
    extraBlocks,
    // Whether the row can be moved back into the clipboard (`stashQueueItem`).
    stashable: payload.carryable,
    stashBlocked: payload.blocked,
  }
}

/**
 * The payload that replaces one queued occurrence's text.
 * @param {string} text - new text.
 * @returns {{kind: 'edit', content: {type: 'text', text: string}[]}} the action.
 */
export function editAction(text) {
  return { kind: 'edit', content: [{ type: 'text', text: String(text ?? '') }] }
}

/** The payload that drops one queued occurrence. */
export const REMOVE_ACTION = Object.freeze({ kind: 'remove' })

/**
 * Look a host service up without tripping the DI guard.
 *
 * Reading `ctx.sessions` directly is only legal inside a plugin that declared it
 * as an injected service; anywhere else Cordis throws
 * `cannot get property "sessions" without inject`, which — inside a render — took
 * the whole surface down to its error boundary. `ctx.get(name)` is the neutral
 * lookup: it answers `undefined` for a service this plugin may not address.
 * @param {object} ctx - the plugin's client context.
 * @param {string} name - service name.
 * @returns {object|undefined} the service, when this plugin may use it.
 */
function lookupService(ctx, name) {
  if (ctx === null || ctx === undefined) return undefined
  try {
    if (typeof ctx.get === 'function') {
      const service = ctx.get(name)
      if (service !== null && service !== undefined) return service
    }
  } catch {
    // Some hosts throw for a service this plugin may not address.
  }
  try {
    // A plain context (a test double, or a host that exposes services as
    // properties) answers directly. In Cordis this line throws for an
    // uninjected service, which is why it is last and guarded.
    const service = ctx[name]
    return service === null ? undefined : service
  } catch {
    return undefined
  }
}

/**
 * Resolve the Session-scoped face that owns the conversation verbs.
 *
 * `conversation` at the root is session-less by construction: its own error text
 * says to address a session through `ctx.sessions.scope(id)`.
 * @param {object} ctx - the plugin's client context.
 * @param {string} sessionId - which session to address.
 * @returns {object|undefined} the face, or undefined when this deployment has none.
 */
export function resolveSessionFace(ctx, sessionId) {
  if (ctx === null || ctx === undefined || typeof sessionId !== 'string' || sessionId === '') return undefined
  const sessions = lookupService(ctx, 'sessions')
  if (sessions === null || sessions === undefined || typeof sessions.scope !== 'function') return undefined
  const scoped = sessions.scope(sessionId)
  if (scoped === null || scoped === undefined) return undefined
  const face = typeof scoped.get === 'function' ? scoped.get('conversation') : scoped.conversation
  return face === null || face === undefined ? undefined : face
}

/**
 * Resolve the Session-scoped conversation face that owns `updateQueue`.
 * @param {object} ctx - the plugin's client context.
 * @param {string} sessionId - which session's queue to act on.
 * @returns {object|undefined} the conversation face, or undefined when this
 * deployment does not expose one.
 */
export function resolveConversation(ctx, sessionId) {
  const face = resolveSessionFace(ctx, sessionId)
  return typeof face?.updateQueue === 'function' ? face : undefined
}

/**
 * Read the error out of a RemoteResult's failure branch.
 *
 * The conversation face rejects on business failures, but the Session-level verb
 * underneath resolves to `{ ok: true, value }` or `{ ok: false, error }`. If a
 * deployment ever hands that shape through, a refusal must not read as success.
 * @param {unknown} error - the failure payload.
 * @returns {string} one line describing it.
 */
function describeFailure(error) {
  if (error === null || error === undefined) return 'refused'
  if (typeof error === 'string') return error
  if (typeof error === 'object') {
    const code = typeof error.code === 'string' ? error.code : ''
    const message = typeof error.message === 'string' ? error.message : ''
    const both = [code, message].filter((part) => part !== '').join(': ')
    if (both !== '') return both
  }
  return String(error)
}

/**
 * Build the prompt content blocks for one entry.
 *
 * Attachments first, then the text: that is the exact order the composer's own
 * `serializeAttachments()` produces (`[...attachmentBlocks, {type:'text'}]`), so
 * a message sent from the clipboard is indistinguishable from one the user
 * typed and pasted themselves. A caption-less entry simply has no text block.
 * @param {string} text - entry text (may be blank).
 * @param {object[]} attachmentBlocks - picture and file blocks, in order.
 * @returns {object[]} content blocks.
 */
function contentBlocks(text, attachmentBlocks) {
  const blocks = [...attachmentBlocks]
  const body = String(text ?? '')
  if (body.trim() !== '') blocks.push({ type: 'text', text: body })
  return blocks
}

/**
 * The face the surface uses to admit a prompt into a Session, without the
 * composer.
 *
 * This is what lets a scheduled entry reach a Session that is not on screen. Two
 * verbs are used:
 *
 * - text-only entries go through `conversation.send(text)`, which submits one
 *   queued turn through the Session's own `prompt` call, so the Host resumes the
 *   Session, a running turn receives it in its own inbox instead of being
 *   interrupted, and no draft is touched;
 * - entries that carry attachments need the content blocks, so they go through
 *   the Session's `prompt(blocks, 'queue')` — the very call `send` wraps.
 *
 * A picture goes inline as `{type:'image', mediaType, data}`: that is the shape
 * the Host accepts from a browser (`PromptContentPart`) and promotes to its own
 * durable attachment, and the bytes are already in the document.
 *
 * A generic file has no inline form — the Host takes one only by receipt — so it
 * is staged first with `fileUpload.upload(sessionId, blob, name)` and referenced
 * as `{type:'file', receiptId}`, exactly what the composer sends. That needs the
 * file's bytes back from IndexedDB (see file-store.js); when they are gone (or
 * the deployment has no uploader) the entry fails with a reason the panel shows
 * instead of going out silently without its file.
 *
 * Business failures reject (the face mirrors them into `promptError`), so nothing
 * here can mistake a refusal for a delivery.
 * @param {object} ctx - the plugin's client context.
 * @param {object} [options] - seams.
 * @param {object} [options.files] - file byte store (file-store.js).
 * @returns {{canAddress: () => boolean, available: (sessionId: string) => boolean, send: Function}} the port.
 */
export function createHostPromptPort(ctx, options = {}) {
  const fileStore = options.files
  const canAddress = () => typeof lookupService(ctx, 'sessions')?.scope === 'function'

  /**
   * The Session object that owns `prompt`, reached the way `conversation.send`
   * reaches it internally. Bindings exist per Session, so this also answers for a
   * Session that is not the one on screen.
   * @param {string} sessionId - Session identity.
   * @returns {object|undefined} the session.
   */
  const resolveSession = (sessionId) => {
    const sessions = lookupService(ctx, 'sessions')
    if (sessions === undefined || typeof sessions.binding !== 'function') return undefined
    const binding = sessions.binding(sessionId)
    return binding === undefined || binding === null ? undefined : binding.session
  }

  /**
   * The content block for one stored picture.
   * @param {object} image - stored image.
   * @returns {object} an inline image block.
   */
  const imageBlock = (image) => ({ type: 'image', mediaType: image.mediaType, data: image.data })

  /**
   * Stage one stored file with the Host's uploader and turn it into its block.
   *
   * `upload` resolves to `{ok: true, value: {receiptId, file}}` (a RemoteResult),
   * so the receipt is read out of the value branch: a failure branch is a
   * refusal, never a block with an undefined receipt.
   * @param {string} sessionId - Session the bytes belong to.
   * @param {object} file - stored file record.
   * @returns {Promise<{block?: object, reason?: string}>} the block, or why not.
   */
  const stageFile = async (sessionId, file) => {
    const uploader = lookupService(ctx, 'fileUpload')
    if (uploader === undefined || uploader === null || typeof uploader.upload !== 'function') {
      return { reason: 'filesUnsupported' }
    }
    const blob = fileStore === undefined || typeof fileStore.get !== 'function'
      ? undefined
      : await fileStore.get(file.id)
    if (blob === undefined) return { reason: 'fileMissing' }
    try {
      const result = await uploader.upload(
        sessionId,
        blobOfBlob(blob, file.mediaType),
        typeof file.name === 'string' ? file.name : '',
      )
      if (result !== null && typeof result === 'object' && result.ok === true) {
        const receiptId = result.value?.receiptId
        if (typeof receiptId === 'string' && receiptId !== '') return { block: { type: 'file', receiptId } }
        return { reason: 'sendFailed' }
      }
      return { reason: 'sendFailed', detail: describeFailure(result?.error) }
    } catch (error) {
      return { reason: 'sendFailed', detail: error instanceof Error ? error.message : String(error) }
    }
  }

  /**
   * @param {string} sessionId - Session to admit the prompt into.
   * @param {string} text - prompt text.
   * @param {object[]} [images] - pictures to attach, in order.
   * @param {object[]} [files] - file records to attach, in order.
   * @returns {Promise<{ok: boolean, reason?: string, detail?: string}>} outcome.
   */
  const send = async (sessionId, text, images, files) => {
    try {
      const imageList = Array.isArray(images) ? images : []
      const fileList = Array.isArray(files) ? files : []
      const face = resolveSessionFace(ctx, sessionId)
      if (imageList.length === 0 && fileList.length === 0) {
        if (face === undefined || typeof face.send !== 'function') return { ok: false, reason: 'unavailable' }
        try {
          const result = await face.send(String(text ?? ''))
          // The conversation face normally rejects on failure, but the
          // Session-level verb underneath resolves a RemoteResult. If that
          // shape ever reaches us, a refusal must not be mistaken for success.
          if (result !== null && typeof result === 'object' && result.ok === false) {
            return { ok: false, reason: 'refused', detail: describeFailure(result.error) }
          }
          return { ok: true }
        } catch (error) {
          return {
            ok: false,
            reason: 'refused',
            detail: error instanceof Error ? error.message : String(error),
          }
        }
      }
      const session = resolveSession(sessionId)
      if (session === undefined || typeof session.prompt !== 'function') {
        return { ok: false, reason: imageList.length > 0 ? 'imagesUnsupported' : 'filesUnsupported' }
      }
      // Stage every file first: a block list that cannot be completed must not
      // reach `prompt`, or the message would go out missing an attachment.
      const staged = []
      for (const file of fileList) {
        const outcome = await stageFile(sessionId, file)
        if (outcome.block === undefined) {
          const refusal = { ok: false, reason: outcome.reason ?? 'sendFailed' }
          if (outcome.detail !== undefined) refusal.detail = outcome.detail
          return refusal
        }
        staged.push(outcome.block)
      }
      try {
        const blocks = contentBlocks(text, [...imageList.map(imageBlock), ...staged])
        const result = await session.prompt(blocks, 'queue')
        if (result !== null && typeof result === 'object' && result.ok === false) {
          return { ok: false, reason: 'refused', detail: describeFailure(result.error) }
        }
        return { ok: true }
      } catch (error) {
        return {
          ok: false,
          reason: 'refused',
          detail: error instanceof Error ? error.message : String(error),
        }
      }
    } catch (error) {
      // Resolution and byte-store collaborators are host seams too. The port's
      // contract is an outcome, never a rejection: one unreachable Session or a
      // rejected IndexedDB read must fail this entry, not strand the send driver
      // or the scheduler that awaited it.
      return {
        ok: false,
        reason: 'sendFailed',
        detail: error instanceof Error ? error.message : String(error),
      }
    }
  }

  return {
    canAddress,
    available: (sessionId) => {
      const face = resolveSessionFace(ctx, sessionId)
      if (typeof face?.send !== 'function') return false
      // A session that cannot take content blocks can still take text, so the
      // port stays available; `/send` decides per entry whether it needs more.
      return true
    },
    send,
  }
}

/**
 * The blob handed to `fileUpload.upload`: the stored bytes with the record's
 * media type, because a Blob read back from IndexedDB keeps whatever type it was
 * stored with and a record may have named a different one.
 * @param {Blob} blob - stored bytes.
 * @param {string} mediaType - record's media type.
 * @returns {Blob} blob to upload.
 */
function blobOfBlob(blob, mediaType) {
  if (typeof mediaType !== 'string' || mediaType === '') return blob
  if (blob.type === mediaType) return blob
  return new Blob([blob], { type: mediaType })
}

/**
 * The face the surface uses to act on the host queue.
 *
 * Every call answers instead of throwing: a queue edit is a side conversation
 * with the Host, and a refusal belongs in the panel, not in the renderer's
 * unhandled-rejection log.
 * @param {object} ctx - the plugin's client context.
 * @returns {{available: (sessionId: string) => boolean, edit: Function, remove: Function, readImage: Function}} the port.
 */
export function createHostQueuePort(ctx) {
  /**
   * @param {string} sessionId - session whose queue is addressed.
   * @param {string} itemId - queued occurrence identity.
   * @param {object} action - one QueueAction.
   * @returns {Promise<{ok: boolean, reason?: string, detail?: string}>} outcome.
   */
  const apply = async (sessionId, itemId, action) => {
    const conversation = resolveConversation(ctx, sessionId)
    if (conversation === undefined) return { ok: false, reason: 'unavailable' }
    if (typeof itemId !== 'string' || itemId === '') return { ok: false, reason: 'stale' }
    try {
      const result = await conversation.updateQueue(itemId, action)
      if (result !== null && typeof result === 'object' && result.ok === false) {
        return { ok: false, reason: 'refused', detail: describeFailure(result.error) }
      }
      return { ok: true }
    } catch (error) {
      return {
        ok: false,
        reason: 'refused',
        detail: error instanceof Error ? error.message : String(error),
      }
    }
  }

  /**
   * Read the bytes of a durable image reference in a queued row.
   *
   * Since DSH 0.3 a queued message's picture block is `{type:'image', attachment}`
   * with no inline data, so moving that row back into the clipboard needs the
   * Session's own reader — `session.readAttachment`, the same one the
   * conversation uses for its image history. No host URL and no `fetch` is
   * involved, and the reference is passed through exactly as the projection
   * gave it.
   * @param {string} sessionId - session owning the queued picture.
   * @param {object} attachment - `ImageAttachmentRef` from the queue projection.
   * @returns {Promise<{ok: boolean, attachment?: object, data?: Uint8Array, reason?: string, detail?: string}>} bytes or why not.
   */
  const readImage = async (sessionId, attachment) => {
    const sessions = lookupService(ctx, 'sessions')
    if (sessions === undefined || typeof sessions.binding !== 'function') return { ok: false, reason: 'unavailable' }
    let session
    try {
      session = sessions.binding(sessionId)?.session
    } catch (_error) {
      session = undefined
    }
    if (session === undefined || session === null || typeof session.readAttachment !== 'function') {
      return { ok: false, reason: 'unavailable' }
    }
    try {
      const result = await session.readAttachment(attachment)
      if (result === null || typeof result !== 'object' || result.ok !== true) {
        return { ok: false, reason: 'refused', detail: describeFailure(result?.error) }
      }
      const data = result.value?.data
      if (!(data instanceof Uint8Array) && !Array.isArray(data) && !(data instanceof ArrayBuffer)) {
        return { ok: false, reason: 'refused', detail: 'image bytes missing' }
      }
      return { ok: true, attachment: result.value?.attachment ?? attachment, data }
    } catch (error) {
      return { ok: false, reason: 'refused', detail: error instanceof Error ? error.message : String(error) }
    }
  }

  return {
    available: (sessionId) => resolveConversation(ctx, sessionId) !== undefined,
    edit: (sessionId, itemId, text) => apply(sessionId, itemId, editAction(text)),
    remove: (sessionId, itemId) => apply(sessionId, itemId, REMOVE_ACTION),
    readImage,
  }
}

/**
 * Move one queued occurrence back into the clipboard.
 *
 * Pictures first: inline bytes are already in the payload, while durable
 * references (DSH 0.3+) are read through the port's `readImage` before anything
 * is removed. A failed read therefore leaves the row in the queue untouched.
 *
 * Then the order is `remove` first, then `addItem`, and only when the host said
 * yes: a refused removal must leave the row exactly where it was rather than
 * copy it into the clipboard as well. The opposite failure — removed, then
 * nothing stored — cannot happen for a carryable payload, because `addItem`
 * refuses only an empty entry and {@link stashPayload} has already ruled that
 * out; if the store ever answers without an id anyway, it is reported as
 * `stashFailed` instead of being counted as a move.
 *
 * Nothing here retries and nothing reorders: the entry lands at the end of the
 * clipboard's active batch (the store appends), which is the only honest
 * position for something the host was holding out of sight.
 * @param {{remove: Function, readImage?: Function}} hostQueue - the host queue port.
 * @param {string} sessionId - session whose queue is addressed.
 * @param {object} message - the `InputState.queue` entry being moved.
 * @param {Function} addItem - `(text, images, files) => id|undefined` (the store's).
 * @param {object} [options] - seams.
 * @param {number} [options.usedChars] - base64 characters the document's pictures
 * already take, so a row that would break the document's cap is refused before
 * the host is asked to drop it.
 * @returns {Promise<{ok: boolean, itemId?: string, chars?: number, reason?: string, detail?: string}>} outcome.
 */
export async function stashQueueItem(hostQueue, sessionId, message, addItem, options = {}) {
  if (typeof hostQueue?.remove !== 'function') return { ok: false, reason: 'unavailable' }
  const id = typeof message?.id === 'string' ? message.id : ''
  if (id === '') return { ok: false, reason: 'stale' }
  const payload = stashPayload(message)
  if (!payload.carryable) return { ok: false, reason: payload.blocked ?? 'unsupported' }
  const images = []
  let chars = 0
  for (const image of payload.images) {
    if (typeof image.data === 'string') {
      images.push(image)
      chars += image.data.length
      continue
    }
    // A durable reference: read the bytes now, while the row is still queued.
    if (typeof hostQueue.readImage !== 'function') return { ok: false, reason: 'unavailable' }
    const read = await hostQueue.readImage(sessionId, image.attachment)
    if (read?.ok !== true) {
      return { ok: false, reason: read?.reason ?? 'refused', detail: read?.detail }
    }
    let data
    try {
      const bytes = read.data instanceof Uint8Array ? read.data : new Uint8Array(read.data)
      data = bytesToBase64(bytes)
    } catch (error) {
      return { ok: false, reason: 'refused', detail: error instanceof Error ? error.message : String(error) }
    }
    const mediaType = String(read.attachment?.mediaType ?? image.mediaType ?? '').toLowerCase()
    if (!isImageMediaType(mediaType) || data === '') return { ok: false, reason: 'unsupported' }
    if (data.length > MAX_IMAGE_CHARS) return { ok: false, reason: 'tooLarge' }
    const record = { mediaType, data }
    const name = read.attachment?.name ?? image.name
    if (typeof name === 'string' && name !== '') record.name = name
    images.push(record)
    chars += data.length
  }
  const used = Number.isFinite(options?.usedChars) ? options.usedChars : 0
  if (chars > 0 && used + chars > MAX_DOC_IMAGE_CHARS) return { ok: false, reason: 'storageFull' }
  const removed = await hostQueue.remove(sessionId, id)
  if (removed?.ok !== true) {
    return { ok: false, reason: removed?.reason ?? 'refused', detail: removed?.detail }
  }
  const stored = await addItem(payload.text, images, [])
  if (typeof stored !== 'string' || stored === '') return { ok: false, reason: 'stashFailed' }
  return { ok: true, itemId: stored, chars }
}

/**
 * Move every queued occurrence that can come back into the clipboard, in queue
 * order.
 *
 * One row that cannot come back must not stop the others: a row carrying a file
 * is counted as `skipped` (nothing was sent to the host for it), a row the host
 * refuses is counted as `failed`, and the rest still move. The loop walks the
 * projection this render was built from; the ids stay valid even though the
 * projection itself only refreshes after the host answers, so later rows are not
 * skipped because an earlier one moved.
 * @param {{remove: Function}} hostQueue - the host queue port.
 * @param {string} sessionId - session whose queue is addressed.
 * @param {object[]} messages - `InputState.queue` entries, in queue order.
 * @param {Function} addItem - `(text, images, files) => id|undefined` (the store's).
 * @param {object} [options] - seams.
 * @param {number} [options.usedChars] - base64 characters the document's pictures
 * already take; every picture moved in this run is added to it, so a row that
 * would break the document's cap is refused instead of stored past it.
 * @returns {Promise<{moved: number, skipped: number, failed: number, results: object[]}>} the tally.
 */
export async function stashQueueItems(hostQueue, sessionId, messages, addItem, options = {}) {
  // Snapshot the projection: the port may be backed by the very array it was
  // handed (a live store projection that `remove` splices in place), and
  // iterating that array while the loop removes from it would silently skip the
  // row right after each successful move.
  const list = Array.isArray(messages) ? [...messages] : []
  const results = []
  let usedChars = Number.isFinite(options?.usedChars) ? options.usedChars : 0
  let moved = 0
  let skipped = 0
  let failed = 0
  for (const message of list) {
    const result = await stashQueueItem(hostQueue, sessionId, message, addItem, { usedChars })
    results.push({ id: typeof message?.id === 'string' ? message.id : '', ...result })
    if (result.ok === true) {
      moved += 1
      usedChars += result.chars ?? 0
    } else if (isStashBlocked(result.reason)) skipped += 1
    else failed += 1
  }
  return { moved, skipped, failed, results }
}
