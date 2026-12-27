/**
 * Files in the clipboard: what a non-image attachment is and how it is recorded.
 *
 * Pictures are stored *inside* the document as base64 (see image.js) because a
 * shrunken picture is small and the Host accepts an image inline in a prompt.
 * A generic file is neither: it may be megabytes, and the Host only accepts a
 * file by *receipt* — its bytes are staged through `fileUpload.upload` when the
 * entry is sent. So the document keeps only the record below (id, name, size,
 * media type) and the bytes wait in IndexedDB under that id (file-store.js).
 *
 * That is the same split the DSH composer itself makes: a draft keeps a browser
 * attachment object, and the prompt carries a receipt naming it.
 *
 * Pure: no DOM, no storage. The one browser-facing step (turning a `File` into a
 * record) reads only three fields, so it needs no seam.
 */

/** How many files one entry may carry. */
export const MAX_FILES_PER_ITEM = 8

/** Longest file name kept (the Host sanitizes further; this only bounds the document). */
export const MAX_FILE_NAME_CHARS = 200

/**
 * Identifier for a stored file.
 * @returns {string} identifier.
 */
function makeFileId() {
  const cryptoObject = typeof globalThis === 'undefined' ? undefined : globalThis.crypto
  if (cryptoObject !== undefined && typeof cryptoObject.randomUUID === 'function') {
    return `f_${cryptoObject.randomUUID().replace(/-/g, '').slice(0, 16)}`
  }
  return `f_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
}

/**
 * Trim a name to something that fits the document, keeping a plausible leaf.
 * @param {unknown} raw - candidate name.
 * @returns {string} a bounded, non-empty-when-possible name.
 */
export function cleanFileName(raw) {
  if (typeof raw !== 'string') return ''
  // Browsers hand over a bare file name; a path prefix would be meaningless in a
  // clipboard document (and the Host sanitizes it away anyway).
  const leaf = raw.replace(/^.*[\\/]/, '').trim()
  if (leaf.length <= MAX_FILE_NAME_CHARS) return leaf
  const dot = leaf.lastIndexOf('.')
  const extension = dot > 0 && leaf.length - dot <= 16 ? leaf.slice(dot) : ''
  return `${leaf.slice(0, MAX_FILE_NAME_CHARS - extension.length)}${extension}`
}

/**
 * A storeable file record.
 * @param {object} input - fields.
 * @param {string} [input.id] - identity, generated when omitted.
 * @param {string} [input.name] - original file name.
 * @param {number} [input.size] - byte length.
 * @param {string} [input.mediaType] - browser MIME type, may be empty.
 * @returns {object} file record.
 */
export function createFileRef(input) {
  const size = Number.isFinite(input.size) && input.size > 0 ? Math.round(input.size) : 0
  return {
    id: typeof input.id === 'string' && input.id !== '' ? input.id : makeFileId(),
    name: cleanFileName(input.name),
    size,
    mediaType: typeof input.mediaType === 'string' ? input.mediaType.toLowerCase() : '',
  }
}

/**
 * Turn a browser `File` into a record, keeping its bytes aside.
 * @param {File} file - picked, dropped or pasted file.
 * @returns {object} file record.
 */
export function fileRecordOf(file) {
  return createFileRef({
    name: typeof file?.name === 'string' ? file.name : '',
    size: typeof file?.size === 'number' ? file.size : 0,
    mediaType: typeof file?.type === 'string' ? file.type : '',
  })
}

/**
 * Coerce one stored value into a file record, or drop it.
 * @param {unknown} raw - stored value.
 * @returns {object|null} file record, or null when it is unusable.
 */
export function normalizeFile(raw) {
  if (typeof raw !== 'object' || raw === null) return null
  const source = /** @type {Record<string, unknown>} */ (raw)
  if (typeof source.id !== 'string' || source.id === '') return null
  // No bytes in the record, so a name is the only thing that makes it readable.
  const name = cleanFileName(source.name)
  if (name === '') return null
  return createFileRef({
    id: source.id,
    name,
    size: typeof source.size === 'number' ? source.size : 0,
    mediaType: typeof source.mediaType === 'string' ? source.mediaType : '',
  })
}

/**
 * Coerce a stored file list.
 * @param {unknown} raw - stored value.
 * @returns {object[]} valid records, capped at {@link MAX_FILES_PER_ITEM}.
 */
export function normalizeFiles(raw) {
  if (!Array.isArray(raw)) return []
  const files = []
  const seen = new Set()
  for (const candidate of raw) {
    const file = normalizeFile(candidate)
    if (file === null || seen.has(file.id)) continue
    seen.add(file.id)
    files.push(file)
    if (files.length >= MAX_FILES_PER_ITEM) break
  }
  return files
}

/**
 * Why a file cannot be added, or null when it fits.
 * @param {object} file - candidate record.
 * @param {object} [context] - current usage.
 * @param {number} [context.count] - files already on the entry.
 * @returns {string|null} a stable reason key the UI localizes.
 */
export function fileRefusal(file, context = {}) {
  const count = Number.isFinite(context.count) ? context.count : 0
  if (count >= MAX_FILES_PER_ITEM) return 'tooManyFiles'
  // Name validity follows the same rule that builds a stored record: trim and
  // keep the leaf, so a whitespace-only or path-only name (which would clean
  // to '') cannot slip past this edge only to be dropped on normalization.
  if (typeof file?.name !== 'string' || cleanFileName(file.name) === '') return 'unreadableFile'
  return null
}
