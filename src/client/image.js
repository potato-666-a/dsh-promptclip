/**
 * Images in the clipboard: what one image is, how a picked file becomes one,
 * and the byte budget that keeps a browser-local document inside its quota.
 *
 * The plugin keeps its document in browser storage (one JSON string), so an
 * image cannot stay a `File`: it is stored as base64 plus its media type, which
 * is also exactly the shape a prompt image block wants
 * (`{ type: 'image', mediaType, data }`), so sending needs no re-encoding.
 *
 * Everything here is pure except {@link prepareImageFile}, which takes its
 * browser seams as options so the decision logic stays unit-testable.
 */

/**
 * Media types the Host accepts as prompt images. Anything else must be
 * re-encoded before it is stored, or refused.
 * @type {string[]}
 */
export const IMAGE_MEDIA_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']

/** Longest side an image is downscaled to before it is stored. */
export const IMAGE_MAX_SIDE = 1280

/** Re-encode quality for a photo-like image that has to shrink. */
export const IMAGE_QUALITY = 0.82

/** Base64 characters one image may take (about 600 KB of bytes). */
export const MAX_IMAGE_CHARS = 800000

/** Base64 characters all images in the document may take together. */
export const MAX_DOC_IMAGE_CHARS = 2500000

/** How many images one entry may carry. */
export const MAX_IMAGES_PER_ITEM = 8

/**
 * Whether a media type is one the Host can take as a prompt image.
 * @param {unknown} mediaType - MIME type.
 * @returns {boolean} true when it is supported.
 */
export function isImageMediaType(mediaType) {
  return typeof mediaType === 'string' && IMAGE_MEDIA_TYPES.includes(mediaType.toLowerCase())
}

/**
 * Base64 characters an image occupies.
 * @param {object} image - stored image.
 * @returns {number} character count, 0 for a damaged entry.
 */
export function imageChars(image) {
  return typeof image?.data === 'string' ? image.data.length : 0
}

/**
 * Read one usage counter from a caller's context.
 *
 * Missing, non-numeric, NaN and negative values count as zero (a damaged
 * context must not make every picture look refused), while an infinite value
 * keeps its meaning: infinite usage leaves no room and an infinite count is
 * already over the cap. Treating Infinity as zero would let a full or
 * overflowed budget silently accept more images.
 * @param {unknown} value - raw counter.
 * @returns {number} a non-negative usage figure, possibly Infinity.
 */
function usageOf(value) {
  return typeof value === 'number' && !Number.isNaN(value) ? Math.max(0, value) : 0
}

/**
 * Rough decoded size in bytes, for display.
 * @param {object} image - stored image.
 * @returns {number} byte estimate.
 */
export function imageBytes(image) {
  return Math.round((imageChars(image) * 3) / 4)
}

/**
 * Format a byte count for a caption.
 * @param {number} bytes - byte count.
 * @returns {string} human-readable size.
 */
export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/**
 * The `src` a thumbnail needs.
 * @param {object} image - stored image.
 * @returns {string} data URL.
 */
export function dataUrlOfImage(image) {
  return `data:${image.mediaType};base64,${image.data}`
}

/**
 * The base64 body of a data URL.
 * @param {string} dataUrl - `data:<type>;base64,<body>`.
 * @returns {string} the body, or '' when the URL is not a base64 data URL.
 */
export function base64OfDataUrl(dataUrl) {
  if (typeof dataUrl !== 'string') return ''
  const comma = dataUrl.indexOf(',')
  if (comma < 0 || !dataUrl.slice(0, comma).includes('base64')) return ''
  return dataUrl.slice(comma + 1)
}

/**
 * Bytes to base64 without blowing the call stack on a large image.
 * @param {Uint8Array} bytes - raw bytes.
 * @returns {string} base64 text.
 */
export function bytesToBase64(bytes) {
  let binary = ''
  const chunk = 0x8000
  for (let index = 0; index < bytes.length; index += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(index, index + chunk))
  }
  return typeof btoa === 'function' ? btoa(binary) : Buffer.from(binary, 'binary').toString('base64')
}

/**
 * Base64 text back to bytes.
 * @param {string} base64 - base64 text.
 * @returns {Uint8Array} raw bytes.
 */
export function base64ToBytes(base64) {
  const binary = typeof atob === 'function' ? atob(base64) : Buffer.from(base64, 'base64').toString('binary')
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return bytes
}

/**
 * A storeable image record.
 * @param {object} input - fields.
 * @param {string} input.mediaType - one of {@link IMAGE_MEDIA_TYPES}.
 * @param {string} input.data - base64 body (no data URL prefix).
 * @param {string} [input.name] - original file name.
 * @param {number} [input.width] - natural width.
 * @param {number} [input.height] - natural height.
 * @param {string} [input.id] - identity, generated when omitted.
 * @returns {object} image record.
 */
export function createImageRef(input) {
  const image = {
    id: typeof input.id === 'string' && input.id !== '' ? input.id : makeImageId(),
    mediaType: String(input.mediaType ?? ''),
    data: String(input.data ?? ''),
  }
  if (typeof input.name === 'string' && input.name !== '') image.name = input.name
  if (Number.isFinite(input.width) && input.width > 0) image.width = Math.round(input.width)
  if (Number.isFinite(input.height) && input.height > 0) image.height = Math.round(input.height)
  return image
}

/**
 * Identifier for a stored image.
 * @returns {string} identifier.
 */
function makeImageId() {
  const cryptoObject = typeof globalThis === 'undefined' ? undefined : globalThis.crypto
  if (cryptoObject !== undefined && typeof cryptoObject.randomUUID === 'function') {
    return `img_${cryptoObject.randomUUID().replace(/-/g, '').slice(0, 16)}`
  }
  return `img_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
}

/**
 * Coerce one stored value into an image record, or drop it.
 *
 * A damaged image must not cost the whole document: an entry whose picture can
 * no longer be decoded keeps its text and loses only that picture.
 * @param {unknown} raw - stored value.
 * @returns {object|null} image record, or null when it is unusable.
 */
export function normalizeImage(raw) {
  if (typeof raw !== 'object' || raw === null) return null
  const source = /** @type {Record<string, unknown>} */ (raw)
  const mediaType = typeof source.mediaType === 'string' ? source.mediaType.toLowerCase() : ''
  if (!isImageMediaType(mediaType)) return null
  if (typeof source.data !== 'string' || source.data === '') return null
  const image = createImageRef({
    id: typeof source.id === 'string' ? source.id : undefined,
    mediaType,
    data: source.data,
    name: typeof source.name === 'string' ? source.name : undefined,
    width: typeof source.width === 'number' ? source.width : undefined,
    height: typeof source.height === 'number' ? source.height : undefined,
  })
  return image
}

/**
 * Coerce a stored image list.
 * @param {unknown} raw - stored value.
 * @returns {object[]} valid images, capped at {@link MAX_IMAGES_PER_ITEM}.
 */
export function normalizeImages(raw) {
  if (!Array.isArray(raw)) return []
  const images = []
  for (const candidate of raw) {
    const image = normalizeImage(candidate)
    if (image === null) continue
    images.push(image)
    if (images.length >= MAX_IMAGES_PER_ITEM) break
  }
  return images
}

/**
 * Base64 characters every image in a document occupies.
 * @param {object[]} items - document entries.
 * @returns {number} total characters.
 */
export function totalImageChars(items) {
  let total = 0
  for (const item of Array.isArray(items) ? items : []) {
    if (!Array.isArray(item?.images)) continue
    for (const image of item.images) total += imageChars(image)
  }
  return total
}

/**
 * Why an image cannot be added, or null when it fits.
 * @param {object} image - candidate image.
 * @param {object} context - current usage.
 * @param {number} context.usedChars - characters already stored.
 * @param {number} [context.count] - images already on the entry.
 * @returns {string|null} a stable reason key.
 */
export function imageRefusal(image, context) {
  const used = usageOf(context?.usedChars)
  const count = usageOf(context?.count)
  if (count >= MAX_IMAGES_PER_ITEM) return 'tooManyImages'
  if (imageChars(image) === 0) return 'emptyImage'
  if (imageChars(image) > MAX_IMAGE_CHARS) return 'imageTooLarge'
  if (used + imageChars(image) > MAX_DOC_IMAGE_CHARS) return 'storageFull'
  return null
}

/**
 * Turn a picked file into a storeable image, shrinking it when it is too heavy.
 *
 * A screenshot is usually stored as-is (re-encoding a UI screenshot to JPEG
 * makes text fuzzy for no gain), while a camera photo is downscaled to
 * {@link IMAGE_MAX_SIDE} and re-encoded. Re-encoding is best-effort: when the
 * browser cannot decode the file, or the result is not smaller, the original
 * bytes are kept and the caller decides via {@link imageRefusal}.
 * @param {File|Blob} file - picked or pasted file.
 * @param {object} [options] - browser seams and limits.
 * @param {string} [options.name] - file name to remember.
 * @param {number} [options.maxSide] - longest side after scaling.
 * @param {number} [options.maxChars] - characters a single image may take.
 * @param {(blob: Blob) => Promise<object|null>} [options.decode] - image decoder.
 * @param {(bitmap: object, side: number) => Promise<{data: string, mediaType: string, width: number, height: number}|null>} [options.reencode] - canvas step.
 * @returns {Promise<{image: object|null, reason: string|null}>} the record, or why not.
 */
export async function prepareImageFile(file, options = {}) {
  const mediaType = typeof file?.type === 'string' ? file.type.toLowerCase() : ''
  if (!isImageMediaType(mediaType)) return { image: null, reason: 'unsupportedMediaType' }
  const name = typeof options.name === 'string' ? options.name : ''
  if (typeof file.arrayBuffer !== 'function') return { image: null, reason: 'unreadableImage' }

  let data
  try {
    data = bytesToBase64(new Uint8Array(await file.arrayBuffer()))
  } catch {
    return { image: null, reason: 'unreadableImage' }
  }
  const maxSide = Number.isFinite(options.maxSide) ? options.maxSide : IMAGE_MAX_SIDE
  const maxChars = Number.isFinite(options.maxChars) ? options.maxChars : MAX_IMAGE_CHARS

  let image = createImageRef({ mediaType, data, name })
  if (imageChars(image) <= maxChars && mediaType !== 'image/gif') {
    // Small enough already: keep the exact bytes (a PNG screenshot stays crisp).
    return { image, reason: null }
  }

  const decode = options.decode ?? defaultDecode
  const reencode = options.reencode ?? defaultReencode
  // The seams are best-effort like the browser defaults: a decoder or canvas
  // that throws must not reject a whole ingest batch, it just leaves the
  // original bytes in place for the caller's budget check to judge.
  let bitmap = null
  try {
    bitmap = await decode(file)
  } catch {
    bitmap = null
  }
  if (bitmap === null || bitmap === undefined) {
    return { image, reason: imageChars(image) <= maxChars ? null : 'imageTooLarge' }
  }
  try {
    let shrunk = null
    try {
      shrunk = await reencode(bitmap, maxSide)
    } catch {
      shrunk = null
    }
    // Only adopt a complete, supported image record: a malformed seam result
    // must never replace the original with an empty or unsendable candidate.
    const shrunkType = typeof shrunk?.mediaType === 'string' ? shrunk.mediaType : ''
    if (typeof shrunk?.data === 'string' && shrunk.data !== '' && isImageMediaType(shrunkType)) {
      const candidate = createImageRef({
        mediaType: shrunkType.toLowerCase(),
        data: shrunk.data,
        name,
        width: shrunk.width,
        height: shrunk.height,
      })
      if (imageChars(candidate) < imageChars(image)) image = candidate
    }
  } finally {
    try {
      if (typeof bitmap.close === 'function') bitmap.close()
    } catch {
      // A cleanup failure in the decoder must not discard usable bytes.
    }
  }
  if (imageChars(image) <= maxChars) return { image, reason: null }
  return { image, reason: 'imageTooLarge' }
}

/**
 * Decode a file for drawing.
 * @param {Blob} file - image file.
 * @returns {Promise<object|null>} decoded bitmap, when the browser can.
 */
async function defaultDecode(file) {
  try {
    if (typeof createImageBitmap === 'function') return await createImageBitmap(file)
    return await decodeWithImageElement(file)
  } catch {
    return null
  }
}

/**
 * Fallback decoder for browsers without `createImageBitmap`.
 * @param {Blob} file - image file.
 * @returns {Promise<object|null>} an `<img>` element once it loads.
 */
function decodeWithImageElement(file) {
  return new Promise((resolve) => {
    if (typeof Image !== 'function' || typeof URL === 'undefined') {
      resolve(null)
      return
    }
    const url = URL.createObjectURL(file)
    const element = new Image()
    const finish = (result) => {
      try {
        if (typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(url)
      } catch {
        // Releasing the object URL is cleanup only; the loaded image stays valid.
      }
      resolve(result)
    }
    element.onload = () => finish(element)
    element.onerror = () => finish(null)
    element.src = url
  })
}

/**
 * Draw a decoded image at a bounded size and encode it as JPEG.
 * @param {object} bitmap - decoded image.
 * @param {number} side - longest side to fit.
 * @returns {Promise<{data: string, mediaType: string, width: number, height: number}|null>} encoded image.
 */
async function defaultReencode(bitmap, side) {
  try {
    if (typeof document === 'undefined') return null
    const width = bitmap.width ?? bitmap.naturalWidth
    const height = bitmap.height ?? bitmap.naturalHeight
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null
    const scale = Math.min(1, side / Math.max(width, height))
    const targetWidth = Math.max(1, Math.round(width * scale))
    const targetHeight = Math.max(1, Math.round(height * scale))
    const canvas = document.createElement('canvas')
    canvas.width = targetWidth
    canvas.height = targetHeight
    const context = canvas.getContext('2d')
    if (context === null) return null
    // JPEG has no alpha: paint white first so a transparent PNG does not turn black.
    context.fillStyle = '#ffffff'
    context.fillRect(0, 0, targetWidth, targetHeight)
    context.drawImage(bitmap, 0, 0, targetWidth, targetHeight)
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', IMAGE_QUALITY))
    if (blob === null || blob === undefined) return null
    return {
      mediaType: 'image/jpeg',
      data: bytesToBase64(new Uint8Array(await blob.arrayBuffer())),
      width: targetWidth,
      height: targetHeight,
    }
  } catch {
    return null
  }
}

/**
 * Prepare a picked batch of files, keeping the ones that fit.
 *
 * A batch is accepted picture by picture: one oversized screenshot must not
 * throw away the four that were fine. The first refusal is reported so the panel
 * can say why the batch came up short.
 * @param {Array<File|Blob>} files - picked, dropped or pasted files.
 * @param {object} context - current usage.
 * @param {number} context.usedChars - characters already stored.
 * @param {number} [context.count] - images already on the target entry.
 * @param {object} [options] - passed to {@link prepareImageFile}.
 * @returns {Promise<{images: object[], reason: string|null}>} accepted images and the first refusal.
 */
export async function collectImages(files, context, options = {}) {
  const list = Array.isArray(files) ? files : []
  const images = []
  let used = usageOf(context?.usedChars)
  const baseCount = usageOf(context?.count)
  let reason = null
  for (const file of list) {
    const prepared = await prepareImageFile(file, { ...options, name: file?.name })
    if (prepared.image === null) {
      if (reason === null) reason = prepared.reason
      continue
    }
    const refusal = imageRefusal(prepared.image, { usedChars: used, count: baseCount + images.length })
    if (refusal !== null) {
      if (reason === null) reason = refusal
      continue
    }
    used += imageChars(prepared.image)
    images.push(prepared.image)
  }
  return { images, reason }
}
