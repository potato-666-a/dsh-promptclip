import assert from 'node:assert/strict'
import test from 'node:test'

import {
  IMAGE_MAX_SIDE, MAX_IMAGE_CHARS, MAX_IMAGES_PER_ITEM, base64OfDataUrl, base64ToBytes,
  bytesToBase64, collectImages, createImageRef, dataUrlOfImage, formatBytes, imageBytes, imageChars,
  imageRefusal, isImageMediaType, normalizeImage, normalizeImages, prepareImageFile, totalImageChars,
} from '../src/client/image.js'

/**
 * A file double the browser would hand in: a Blob with a name.
 * @param {number} size - byte count.
 * @param {string} [type] - media type.
 * @param {string} [name] - file name.
 * @returns {object} file-like object.
 */
function fileOf(size, type = 'image/png', name = 'shot.png') {
  const bytes = new Uint8Array(size)
  for (let index = 0; index < size; index += 1) bytes[index] = index % 251
  return { type, name, size, arrayBuffer: async () => bytes.buffer }
}

test('base64 survives a round trip in both directions', () => {
  const bytes = new Uint8Array([0, 1, 2, 250, 251, 252, 253, 254, 255])
  const base64 = bytesToBase64(bytes)
  assert.equal(base64, Buffer.from(bytes).toString('base64'))
  assert.deepEqual([...base64ToBytes(base64)], [...bytes])
  // A large payload must not go through one apply() call.
  const big = new Uint8Array(200000).fill(65)
  assert.equal(bytesToBase64(big).length, Math.ceil(200000 / 3) * 4)
  assert.deepEqual([...base64ToBytes(bytesToBase64(big))].slice(0, 3), [65, 65, 65])
})

test('an image turns into the src, the bytes, and the prompt block it needs', async () => {
  const file = fileOf(300, 'image/png', 'chart.png')
  const image = createImageRef({
    mediaType: 'image/png',
    data: bytesToBase64(new Uint8Array(await file.arrayBuffer())),
    name: 'chart.png',
    width: 640.4,
    height: 480,
  })
  assert.equal(image.mediaType, 'image/png')
  assert.equal(image.name, 'chart.png')
  assert.equal(image.width, 640, 'a display size is a whole number of pixels')
  assert.equal(image.height, 480)
  assert.match(image.id, /^img_/)
  assert.equal(dataUrlOfImage(image), `data:image/png;base64,${image.data}`)
  assert.equal(base64OfDataUrl(dataUrlOfImage(image)), image.data)
  assert.equal(base64OfDataUrl('not a data url'), '')
  assert.equal(imageChars(image), image.data.length)
  assert.equal(imageBytes(image), Math.round((image.data.length * 3) / 4))
})

test('only the media types the host accepts as prompt images are accepted', () => {
  for (const type of ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'IMAGE/PNG']) {
    assert.equal(isImageMediaType(type), true, type)
  }
  for (const type of ['image/bmp', 'image/tiff', 'text/plain', 'application/pdf', '', undefined, null, 7]) {
    assert.equal(isImageMediaType(type), false, String(type))
  }
})

test('a damaged image is dropped, never carried into a document', () => {
  assert.equal(normalizeImage(null), null)
  assert.equal(normalizeImage({}), null)
  assert.equal(normalizeImage({ mediaType: 'image/png' }), null, 'no bytes')
  assert.equal(normalizeImage({ mediaType: 'image/bmp', data: 'AAAA' }), null, 'unsupported type')
  const kept = normalizeImage({ id: 'k1', mediaType: 'IMAGE/JPEG', data: 'AAAA', name: 'a.jpg', width: 10 })
  assert.equal(kept.id, 'k1')
  assert.equal(kept.mediaType, 'image/jpeg', 'the stored type is normalized to lower case')
  assert.equal(normalizeImages([null, { mediaType: 'x' }, kept]).length, 1)
  assert.equal(normalizeImages('nope').length, 0)
})

test('one entry cannot collect more pictures than the cap', () => {
  const many = Array.from({ length: MAX_IMAGES_PER_ITEM + 3 }, (_, index) => ({
    id: `i${index}`, mediaType: 'image/png', data: 'AAAA',
  }))
  assert.equal(normalizeImages(many).length, MAX_IMAGES_PER_ITEM)
  assert.equal(imageRefusal({ mediaType: 'image/png', data: 'AAAA' }, { usedChars: 0, count: MAX_IMAGES_PER_ITEM }), 'tooManyImages')
})

test('a picture is refused for a reason that names the budget it broke', () => {
  const small = { mediaType: 'image/png', data: 'A'.repeat(100) }
  assert.equal(imageRefusal(small, { usedChars: 0, count: 0 }), null)
  assert.equal(imageRefusal({ mediaType: 'image/png', data: '' }, { usedChars: 0 }), 'emptyImage')
  assert.equal(imageRefusal({ mediaType: 'image/png', data: 'A'.repeat(MAX_IMAGE_CHARS + 1) }, { usedChars: 0 }), 'imageTooLarge')
  assert.equal(imageRefusal(small, { usedChars: 2499950 }), 'storageFull')
})

test('sizes are described in the unit a person reads', () => {
  assert.equal(formatBytes(0), '0 B')
  assert.equal(formatBytes(512), '512 B')
  assert.equal(formatBytes(2048), '2 KB')
  assert.equal(formatBytes(3 * 1024 * 1024), '3.0 MB')
  assert.equal(formatBytes(-1), '0 B')
})

test('a whole entry can be summed without touching the store', () => {
  const items = [
    { images: [{ mediaType: 'image/png', data: 'A'.repeat(10) }] },
    { images: [{ mediaType: 'image/png', data: 'B'.repeat(20) }, { mediaType: 'image/png', data: 'C'.repeat(30) }] },
    { text: 'no pictures' },
    null,
  ]
  assert.equal(totalImageChars(items), 60)
  assert.equal(totalImageChars(undefined), 0)
})

test('a small screenshot keeps its exact bytes instead of being re-encoded', async () => {
  let reencoded = false
  const result = await prepareImageFile(fileOf(1200, 'image/png', 'ui.png'), {
    name: 'ui.png',
    decode: async () => { throw new Error('must not decode a file that already fits') },
    reencode: async () => { reencoded = true; return null },
  })
  assert.equal(result.reason, null)
  assert.equal(result.image.mediaType, 'image/png')
  assert.equal(result.image.name, 'ui.png')
  assert.equal(reencoded, false)
})

test('a heavy picture is shrunk to the bounded side and re-encoded', async () => {
  const result = await prepareImageFile(fileOf(4000, 'image/jpeg', 'photo.jpg'), {
    maxChars: 2000,
    decode: async () => ({ width: 4000, height: 3000, close() {} }),
    reencode: async (bitmap, side) => {
      assert.equal(side, IMAGE_MAX_SIDE)
      assert.equal(bitmap.width, 4000)
      return { mediaType: 'image/jpeg', data: 'D'.repeat(900), width: 1280, height: 960 }
    },
  })
  assert.equal(result.reason, null)
  assert.equal(result.image.data.length, 900)
  assert.equal(result.image.width, 1280)
  assert.equal(result.image.height, 960, 'the shrink rewrites the recorded dimensions')
})

test('a picture that stays too large is reported, and still handed back', async () => {
  const result = await prepareImageFile(fileOf(4000, 'image/jpeg'), {
    maxChars: 100,
    decode: async () => null,
    reencode: async () => null,
  })
  assert.equal(result.reason, 'imageTooLarge')
  assert.notEqual(result.image, null, 'the caller decides, so the bytes are not thrown away')

  const grown = await prepareImageFile(fileOf(4000, 'image/jpeg'), {
    maxChars: 100,
    decode: async () => ({ width: 100, height: 100, close() {} }),
    reencode: async () => ({ mediaType: 'image/jpeg', data: 'E'.repeat(9000), width: 100, height: 100 }),
  })
  assert.equal(grown.reason, 'imageTooLarge', 'a re-encode that grows the file is not kept')
  assert.equal(grown.image.data.length, Math.ceil(4000 / 3) * 4, 'the original bytes survive a useless re-encode')
})

test('failing decoder and encoder seams keep the original bytes instead of rejecting', async () => {
  const original = Math.ceil(4000 / 3) * 4
  const decodeThrows = await prepareImageFile(fileOf(4000, 'image/jpeg', 'photo.jpg'), {
    maxChars: 100,
    decode: async () => { throw new Error('decoder seam failed') },
    reencode: async () => { throw new Error('must not be called after a failed decode') },
  })
  assert.equal(decodeThrows.reason, 'imageTooLarge')
  assert.equal(decodeThrows.image.data.length, original, 'a failed decode falls back to the original')

  // When the original already fits, a failed decode is not a refusal at all.
  const smallGif = await prepareImageFile(fileOf(1200, 'image/gif', 'anim.gif'), {
    maxChars: 5000,
    decode: async () => { throw new Error('decoder seam failed') },
  })
  assert.equal(smallGif.reason, null)
  assert.equal(smallGif.image.mediaType, 'image/gif')
  assert.equal(smallGif.image.data.length, Math.ceil(1200 / 3) * 4)

  let closed = 0
  const reencodeThrows = await prepareImageFile(fileOf(4000, 'image/jpeg'), {
    maxChars: 100,
    decode: async () => ({ width: 4000, height: 3000, close() { closed += 1 } }),
    reencode: async () => { throw new Error('canvas seam failed') },
  })
  assert.equal(reencodeThrows.reason, 'imageTooLarge')
  assert.equal(reencodeThrows.image.data.length, original, 'a failed re-encode keeps the original')
  assert.equal(closed, 1, 'the decoded bitmap is closed even when re-encoding throws')
})

test('a malformed re-encode result is ignored and a close failure is harmless', async () => {
  const original = Math.ceil(4000 / 3) * 4
  const malformedResults = [
    null,
    {},
    { mediaType: 'image/jpeg', data: '' },
    { mediaType: 'text/plain', data: 'A'.repeat(10) },
    { mediaType: 42, data: 'AAAA' },
  ]
  for (const malformed of malformedResults) {
    const result = await prepareImageFile(fileOf(4000, 'image/jpeg'), {
      maxChars: 100,
      decode: async () => ({ width: 4000, height: 3000, close() { throw new Error('close failed') } }),
      reencode: async () => malformed,
    })
    assert.equal(result.reason, 'imageTooLarge', `malformed result ${JSON.stringify(malformed)} is not adopted`)
    assert.equal(result.image.data.length, original, 'the original bytes survive a malformed re-encode')
    assert.equal(result.image.mediaType, 'image/jpeg')
  }
})

test('a file that cannot be an image is refused by name', async () => {
  assert.equal((await prepareImageFile(fileOf(10, 'text/plain'))).reason, 'unsupportedMediaType')
  assert.equal((await prepareImageFile({ type: 'image/png' })).reason, 'unreadableImage')
  assert.equal((await prepareImageFile(undefined)).reason, 'unsupportedMediaType')
  const broken = { type: 'image/png', arrayBuffer: async () => { throw new Error('io') } }
  assert.equal((await prepareImageFile(broken)).reason, 'unreadableImage')
})

test('a batch keeps the pictures that fit and names the first refusal', async () => {
  const { images, reason } = await collectImages([
    fileOf(300, 'image/png', 'a.png'),
    fileOf(300, 'application/zip', 'b.zip'),
    fileOf(300, 'image/png', 'c.png'),
  ], { usedChars: 0 })
  assert.equal(images.length, 2)
  assert.deepEqual(images.map((image) => image.name), ['a.png', 'c.png'])
  assert.equal(reason, 'unsupportedMediaType')
})

test('the document budget stops a batch before it is stored', async () => {
  const { images, reason } = await collectImages([fileOf(300, 'image/png')], { usedChars: 2499999 })
  assert.equal(images.length, 0)
  assert.equal(reason, 'storageFull')
})
