/**
 * Browser-seam tests for image ingest (src/client/image.js).
 *
 * `prepareImageFile` takes its decoder and encoder as options, and the existing
 * suite injects failing fakes. The functions that actually run in the browser
 * (createImageBitmap / <img> fallback / canvas re-encode) are private, so these
 * tests reach them through the public default seams with small, fully fake
 * browser globals. Every global is captured and restored around its test, so the
 * file is safe to import next to the rest of the suite in one process.
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import {
  IMAGE_QUALITY, base64ToBytes, bytesToBase64, prepareImageFile,
} from '../src/client/image.js'

/**
 * A file double the browser would hand in.
 * @param {number} size - byte count.
 * @param {string} [type] - media type.
 * @param {string} [name] - file name.
 * @returns {object} file-like object.
 */
function fileOf(size, type = 'image/jpeg', name = 'photo.jpg') {
  const bytes = new Uint8Array(size)
  for (let index = 0; index < size; index += 1) bytes[index] = index % 251
  return { type, name, size, arrayBuffer: async () => bytes.buffer }
}

/**
 * A decoded bitmap double that counts how often it was closed.
 * @param {number} width - natural width.
 * @param {number} height - natural height.
 * @returns {object} bitmap.
 */
function bitmapOf(width, height) {
  const bitmap = { width, height, closed: 0, close() { bitmap.closed += 1 } }
  return bitmap
}

/** @returns {Map<string, PropertyDescriptor|undefined>} the saved descriptors. */
function descriptorsOf(names) {
  return new Map(names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]))
}

/** @param {Map<string, PropertyDescriptor|undefined>} saved - descriptors to put back. */
function restoreDescriptors(saved) {
  for (const [name, descriptor] of saved) {
    if (descriptor === undefined) delete globalThis[name]
    else Object.defineProperty(globalThis, name, descriptor)
  }
}

/** Install one global for the duration of a callback. */
function setGlobal(name, value) {
  Object.defineProperty(globalThis, name, { configurable: true, writable: true, value })
}

/** Install globals for one test and restore the previous state afterwards. */
async function withGlobals(values, callback) {
  const saved = descriptorsOf(Object.keys(values))
  try {
    for (const [name, value] of Object.entries(values)) setGlobal(name, value)
    return await callback()
  } finally {
    restoreDescriptors(saved)
  }
}

/** Remove globals for one test and restore the previous state afterwards. */
async function withoutGlobals(names, callback) {
  const saved = descriptorsOf(names)
  try {
    for (const name of names) delete globalThis[name]
    return await callback()
  } finally {
    restoreDescriptors(saved)
  }
}

test('the default decoder prefers createImageBitmap and honours a custom maxSide', async () => {
  const file = fileOf(4000, 'image/jpeg', 'photo.jpg')
  const bitmap = bitmapOf(4000, 3000)
  const decoded = []
  let imageConstructed = 0
  class FakeImage {
    constructor() { imageConstructed += 1 }
  }

  const result = await withGlobals({
    createImageBitmap: async (blob) => { decoded.push(blob); return bitmap },
    Image: FakeImage,
  }, () => prepareImageFile(file, {
    name: 'photo.jpg',
    maxChars: 100,
    maxSide: 800,
    reencode: async (received, side) => {
      assert.equal(received, bitmap)
      assert.equal(side, 800, 'the caller maxSide is passed to the encoder')
      return { mediaType: 'image/jpeg', data: 'R'.repeat(60), width: 800, height: 600 }
    },
  }))

  assert.deepEqual(decoded, [file], 'the picked file is exactly what createImageBitmap receives')
  assert.equal(imageConstructed, 0, 'the element fallback is not used when createImageBitmap exists')
  assert.equal(result.reason, null)
  assert.equal(result.image.data, 'R'.repeat(60))
  assert.equal(result.image.mediaType, 'image/jpeg')
  assert.deepEqual([result.image.width, result.image.height], [800, 600])
  assert.equal(result.image.name, 'photo.jpg')
  assert.equal(bitmap.closed, 1, 'the decoded bitmap is closed after encoding')
})

test('without createImageBitmap the default decoder loads an image element and revokes its object URL', async () => {
  const file = fileOf(4000, 'image/png', 'scan.png')
  const created = []
  const revoked = []
  class FakeImage {
    constructor() {
      this.onload = null
      this.onerror = null
      this._src = ''
      created.push(this)
    }

    set src(value) {
      this._src = value
      queueMicrotask(() => { this.onload?.() })
    }

    get src() { return this._src }
  }

  const result = await withoutGlobals(['createImageBitmap'], () => withGlobals({
    Image: FakeImage,
    URL: {
      createObjectURL: (blob) => {
        assert.equal(blob, file)
        return 'blob:promptclip/1'
      },
      revokeObjectURL: (url) => { revoked.push(url) },
    },
  }, () => prepareImageFile(file, {
    name: 'scan.png',
    maxChars: 100,
    reencode: async (bitmap, side) => {
      assert.equal(bitmap, created[0], 'the loaded element is the bitmap handed to the encoder')
      assert.equal(side, 1280)
      return { mediaType: 'image/jpeg', data: 'S'.repeat(60), width: 640, height: 480 }
    },
  })))

  assert.equal(created.length, 1)
  assert.equal(created[0].src, 'blob:promptclip/1')
  assert.deepEqual(revoked, ['blob:promptclip/1'], 'the object URL is released once the element loaded')
  assert.equal(result.reason, null)
  assert.equal(result.image.mediaType, 'image/jpeg')
  assert.deepEqual([result.image.width, result.image.height], [640, 480])
})

test('an image element that fires onerror revokes its URL and keeps the original bytes', async () => {
  const file = fileOf(4000, 'image/png', 'broken.png')
  const originalChars = Math.ceil(4000 / 3) * 4
  const revoked = []
  class FailingImage {
    constructor() {
      this.onload = null
      this.onerror = null
      this._src = ''
    }

    set src(value) {
      this._src = value
      queueMicrotask(() => { this.onerror?.() })
    }
  }

  const result = await withoutGlobals(['createImageBitmap'], () => withGlobals({
    Image: FailingImage,
    URL: {
      createObjectURL: () => 'blob:promptclip/broken',
      revokeObjectURL: (url) => { revoked.push(url) },
    },
  }, () => prepareImageFile(file, { maxChars: 100 })))

  assert.deepEqual(revoked, ['blob:promptclip/broken'])
  assert.equal(result.reason, 'imageTooLarge', 'an undecodable oversized picture is reported, not thrown')
  assert.equal(result.image.data.length, originalChars, 'the original bytes survive so the caller decides')
  assert.equal(result.image.mediaType, 'image/png')
})

test('with no browser decoder available the original bytes are kept and reported too large', async () => {
  const file = fileOf(4000, 'image/png')
  const originalChars = Math.ceil(4000 / 3) * 4

  const none = await withoutGlobals(['createImageBitmap', 'Image', 'URL'], () => prepareImageFile(file, { maxChars: 100 }))
  assert.equal(none.reason, 'imageTooLarge')
  assert.equal(none.image.data.length, originalChars)

  // An image constructor without a URL helper must not be constructed and must
  // resolve as undecodable rather than throw.
  const noUrl = await withoutGlobals(['createImageBitmap', 'URL'], () => withGlobals({
    Image: class { constructor() { throw new Error('must not construct an image without a URL helper') } },
  }, () => prepareImageFile(file, { maxChars: 100 })))
  assert.equal(noUrl.reason, 'imageTooLarge')
  assert.equal(noUrl.image.data.length, originalChars)
})

test('a rejecting or empty createImageBitmap is treated as undecodable, never as a rejected ingest', async () => {
  const file = fileOf(4000, 'image/jpeg')
  const originalChars = Math.ceil(4000 / 3) * 4

  const rejected = await withGlobals({
    createImageBitmap: async () => { throw new Error('decode failed') },
    document: undefined,
  }, () => prepareImageFile(file, { maxChars: 100 }))
  assert.equal(rejected.reason, 'imageTooLarge')
  assert.equal(rejected.image.data.length, originalChars)
  assert.equal(rejected.image.mediaType, 'image/jpeg')

  const empty = await withGlobals({
    createImageBitmap: async () => null,
    document: undefined,
  }, () => prepareImageFile(file, { maxChars: 100 }))
  assert.equal(empty.reason, 'imageTooLarge')
  assert.equal(empty.image.data.length, originalChars)
})

test('the default canvas re-encoder paints white, scales to the bounded side, and returns JPEG bytes', async () => {
  const bitmap = bitmapOf(4000, 3000)
  const calls = []
  const context = {
    fillStyle: '',
    fillRect: (...args) => { calls.push(['fillRect', ...args, context.fillStyle]) },
    drawImage: (...args) => { calls.push(['drawImage', ...args]) },
  }
  const canvas = {
    width: 0,
    height: 0,
    getContext: (kind) => { calls.push(['getContext', kind]); return context },
    toBlob: (callback, mediaType, quality) => {
      calls.push(['toBlob', mediaType, quality])
      callback({ arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer })
    },
  }

  const result = await withGlobals({
    document: { createElement: (tag) => { calls.push(['createElement', tag]); return canvas } },
  }, () => prepareImageFile(fileOf(4000, 'image/jpeg'), { maxChars: 100, decode: async () => bitmap }))

  assert.equal(result.reason, null)
  assert.equal(result.image.mediaType, 'image/jpeg')
  assert.equal(result.image.data, 'AQID', 'the encoded bytes are stored as base64')
  assert.deepEqual([result.image.width, result.image.height], [1280, 960])
  assert.deepEqual([canvas.width, canvas.height], [1280, 960])
  assert.deepEqual(calls[0], ['createElement', 'canvas'])
  assert.deepEqual(calls[1], ['getContext', '2d'])
  assert.deepEqual(calls[2], ['fillRect', 0, 0, 1280, 960, '#ffffff'], 'a white fill keeps transparent pixels from turning black')
  assert.deepEqual(calls[3], ['drawImage', bitmap, 0, 0, 1280, 960])
  assert.deepEqual(calls[4], ['toBlob', 'image/jpeg', IMAGE_QUALITY])
  assert.equal(bitmap.closed, 1)
})

test('the canvas re-encoder uses naturalWidth/naturalHeight and never upscales a small picture', async () => {
  const bitmap = bitmapOf(undefined, undefined)
  bitmap.naturalWidth = 1000
  bitmap.naturalHeight = 500
  delete bitmap.width
  delete bitmap.height
  const canvas = {
    width: 0,
    height: 0,
    getContext: () => ({ fillRect() {}, drawImage() {} }),
    toBlob: (callback) => callback({ arrayBuffer: async () => new Uint8Array([65, 66, 67]).buffer }),
  }

  const result = await withGlobals({
    document: { createElement: () => canvas },
  }, () => prepareImageFile(fileOf(4000, 'image/png'), { maxChars: 100, decode: async () => bitmap }))

  assert.equal(result.reason, null)
  assert.deepEqual([canvas.width, canvas.height], [1000, 500], 'a picture smaller than the bound keeps its size')
  assert.deepEqual([result.image.width, result.image.height], [1000, 500])
  assert.equal(result.image.data, 'QUJD')
  assert.equal(bitmap.closed, 1)
})

test('a missing 2D context, a zero-size bitmap, or a null encoded blob keeps the original bytes', async () => {
  const originalChars = Math.ceil(4000 / 3) * 4
  const file = fileOf(4000, 'image/jpeg')

  // 1. getContext returns null: no drawing and no encoding is attempted.
  const noContext = {
    width: 0,
    height: 0,
    getContext: () => null,
    toBlob: () => { throw new Error('must not encode without a context') },
  }
  const first = await withGlobals({
    document: { createElement: () => noContext },
  }, () => prepareImageFile(file, { maxChars: 100, decode: async () => bitmapOf(4000, 3000) }))
  assert.equal(first.reason, 'imageTooLarge')
  assert.equal(first.image.data.length, originalChars)

  // 2. A decoded bitmap with a zero side never reaches the canvas.
  const zero = await withGlobals({
    document: { createElement: () => { throw new Error('must not create a canvas for a zero-size bitmap') } },
  }, () => prepareImageFile(file, { maxChars: 100, decode: async () => bitmapOf(0, 3000) }))
  assert.equal(zero.reason, 'imageTooLarge')
  assert.equal(zero.image.data.length, originalChars)

  // 3. toBlob answers null, but the bitmap is still closed.
  let bitmapClosed = 0
  const nullBlob = {
    width: 0,
    height: 0,
    getContext: () => ({ fillRect() {}, drawImage() {} }),
    toBlob: (callback) => callback(null),
  }
  const third = await withGlobals({
    document: { createElement: () => nullBlob },
  }, () => prepareImageFile(file, {
    maxChars: 100,
    decode: async () => ({ width: 400, height: 300, close() { bitmapClosed += 1 } }),
  }))
  assert.equal(third.reason, 'imageTooLarge')
  assert.equal(third.image.data.length, originalChars)
  assert.equal(bitmapClosed, 1, 'the bitmap is closed even when the canvas cannot encode')
})

test('a canvas whose drawing or encoding throws falls back to the original bytes', async () => {
  const originalChars = Math.ceil(4000 / 3) * 4
  const file = fileOf(4000, 'image/jpeg')

  const drawThrows = {
    width: 0,
    height: 0,
    getContext: () => ({ fillRect() {}, drawImage() { throw new Error('tainted canvas') } }),
    toBlob: () => { throw new Error('must not encode after a failed draw') },
  }
  const first = await withGlobals({
    document: { createElement: () => drawThrows },
  }, () => prepareImageFile(file, { maxChars: 100, decode: async () => bitmapOf(4000, 3000) }))
  assert.equal(first.reason, 'imageTooLarge')
  assert.equal(first.image.data.length, originalChars)

  const toBlobThrows = {
    width: 0,
    height: 0,
    getContext: () => ({ fillRect() {}, drawImage() {} }),
    toBlob: () => { throw new Error('encoder crashed') },
  }
  const second = await withGlobals({
    document: { createElement: () => toBlobThrows },
  }, () => prepareImageFile(file, { maxChars: 100, decode: async () => bitmapOf(4000, 3000) }))
  assert.equal(second.reason, 'imageTooLarge')
  assert.equal(second.image.data.length, originalChars)

  // The encoded blob itself cannot be read back.
  const unreadable = {
    width: 0,
    height: 0,
    getContext: () => ({ fillRect() {}, drawImage() {} }),
    toBlob: (callback) => callback({ arrayBuffer: async () => { throw new Error('blob detached') } }),
  }
  const third = await withGlobals({
    document: { createElement: () => unreadable },
  }, () => prepareImageFile(file, { maxChars: 100, decode: async () => bitmapOf(4000, 3000) }))
  assert.equal(third.reason, 'imageTooLarge')
  assert.equal(third.image.data.length, originalChars)
})

test('the per-image limit is inclusive: at the limit decoding is skipped, one character less asks the decoder', async () => {
  const file = fileOf(300, 'image/png', 'shot.png')
  const limit = Math.ceil(300 / 3) * 4
  assert.equal(limit, 400)
  let decodes = 0

  const atLimit = await prepareImageFile(file, {
    maxChars: limit,
    decode: async () => { decodes += 1; return null },
  })
  assert.equal(decodes, 0, 'a picture exactly at the limit is stored as-is without any browser decode')
  assert.equal(atLimit.reason, null)
  assert.equal(atLimit.image.data.length, limit)

  const below = await prepareImageFile(file, {
    maxChars: limit - 1,
    decode: async () => { decodes += 1; return null },
  })
  assert.equal(decodes, 1, 'one character over the caller limit goes through the decoder')
  assert.equal(below.reason, 'imageTooLarge')
  assert.equal(below.image.data.length, limit, 'the original bytes are still handed back for the caller to judge')
})

test('a small GIF still goes through the canvas and becomes the smaller JPEG it produces', async () => {
  const file = fileOf(1200, 'image/gif', 'anim.gif')
  const originalChars = Math.ceil(1200 / 3) * 4
  const bitmap = bitmapOf(320, 240)
  const encoded = []
  const canvas = {
    width: 0,
    height: 0,
    getContext: () => ({ fillRect() {}, drawImage() {} }),
    toBlob: (callback, mediaType, quality) => {
      encoded.push([mediaType, quality])
      callback({ arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer })
    },
  }

  const result = await withGlobals({
    document: { createElement: () => canvas },
  }, () => prepareImageFile(file, { decode: async () => bitmap }))

  assert.equal(result.reason, null)
  assert.equal(result.image.mediaType, 'image/jpeg', 'the GIF is stored as the static JPEG the canvas encodes')
  assert.equal(result.image.data, 'AQID')
  assert.ok(result.image.data.length < originalChars)
  assert.deepEqual([result.image.width, result.image.height], [320, 240])
  assert.deepEqual(encoded, [['image/jpeg', IMAGE_QUALITY]])
  assert.equal(bitmap.closed, 1)
})

test('a throwing URL.revokeObjectURL does not discard a loaded image', async () => {
  const file = fileOf(4000, 'image/png', 'scan.png')
  class FakeImage {
    constructor() { this.onload = null; this.onerror = null; this._src = '' }

    set src(value) {
      this._src = value
      queueMicrotask(() => { this.onload?.() })
    }
  }

  const result = await withoutGlobals(['createImageBitmap'], () => withGlobals({
    Image: FakeImage,
    URL: {
      createObjectURL: () => 'blob:promptclip/revoke-fails',
      revokeObjectURL: () => { throw new Error('revoke failed') },
    },
  }, () => prepareImageFile(file, {
    maxChars: 100,
    reencode: async () => ({ mediaType: 'image/jpeg', data: 'T'.repeat(60), width: 10, height: 10 }),
  })))

  assert.equal(result.reason, null, 'cleanup failing must not turn a loaded picture into a refusal')
  assert.equal(result.image.data, 'T'.repeat(60))
  assert.equal(result.image.mediaType, 'image/jpeg')
})

test('the base64 helpers fall back to Buffer when btoa and atob are unavailable', async () => {
  const bytes = new Uint8Array([0, 1, 2, 250, 251, 252, 253, 254, 255])
  await withoutGlobals(['btoa', 'atob'], () => {
    const base64 = bytesToBase64(bytes)
    assert.equal(base64, Buffer.from(bytes).toString('base64'))
    assert.deepEqual([...base64ToBytes(base64)], [...bytes])
    const big = new Uint8Array(100000).fill(65)
    assert.equal(bytesToBase64(big).length, Math.ceil(100000 / 3) * 4, 'a large payload is chunked, not spread into one call')
  })
})
