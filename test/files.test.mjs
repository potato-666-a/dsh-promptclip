/**
 * File records: what a non-image attachment is, and what may be added.
 *
 * Pictures live inside the document (image.js); a generic file keeps only a
 * record here and its bytes in IndexedDB, so everything in this module has to
 * be honest about a missing name, a missing id and the count limit.
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import {
  MAX_FILES_PER_ITEM, MAX_FILE_NAME_CHARS, cleanFileName, createFileRef, fileRecordOf,
  fileRefusal, normalizeFile, normalizeFiles,
} from '../src/client/files.js'

test('a file name is a bounded leaf, never a path', () => {
  assert.equal(cleanFileName('C:\\Users\\me\\notes.txt'), 'notes.txt')
  assert.equal(cleanFileName('/home/me/notes.txt'), 'notes.txt')
  assert.equal(cleanFileName('  spaced.txt  '), 'spaced.txt')
  assert.equal(cleanFileName(''), '')
  assert.equal(cleanFileName(undefined), '')
  assert.equal(cleanFileName(42), '')

  const long = `${'a'.repeat(400)}.txt`
  const cleaned = cleanFileName(long)
  assert.equal(cleaned.length, MAX_FILE_NAME_CHARS, 'a long name is cut to the limit')
  assert.ok(cleaned.endsWith('.txt'), 'and keeps its extension')
})

test('a file record carries exactly the fields the document needs', () => {
  const record = createFileRef({ name: 'notes.txt', size: 2048.4, mediaType: 'TEXT/Plain' })
  assert.match(record.id, /^f_/, 'a record with no id gets one')
  assert.equal(record.name, 'notes.txt')
  assert.equal(record.size, 2048, 'the byte count is rounded')
  assert.equal(record.mediaType, 'text/plain', 'the media type is lowercased')
  assert.equal('data' in record, false, 'no bytes are kept in the document')

  const given = createFileRef({ id: 'f_given', name: 'a.bin', size: 0, mediaType: '' })
  assert.equal(given.id, 'f_given', 'a given id wins')
  assert.equal(given.size, 0)
  assert.equal(given.mediaType, '')

  const odd = createFileRef({ name: 'x', size: -5, mediaType: undefined })
  assert.equal(odd.size, 0, 'a negative size is not a size')
  assert.equal(odd.mediaType, '')
})

test('a browser file becomes a record without its bytes', () => {
  const record = fileRecordOf({ name: 'report.pdf', size: 4096, type: 'application/pdf' })
  assert.equal(record.name, 'report.pdf')
  assert.equal(record.size, 4096)
  assert.equal(record.mediaType, 'application/pdf')
  assert.equal('data' in record, false)

  // A file object with nothing useful still yields a record rather than throwing;
  // fileRefusal() is what refuses it at the edge.
  const nameless = fileRecordOf({})
  assert.equal(nameless.name, '')
  assert.equal(nameless.size, 0)
  assert.equal(nameless.mediaType, '')
})

test('a stored record is coerced back, and a broken one dropped', () => {
  const stored = normalizeFile({ id: 'f_1', name: 'notes.txt', size: 12, mediaType: 'text/plain', extra: 'x' })
  assert.deepEqual(stored, { id: 'f_1', name: 'notes.txt', size: 12, mediaType: 'text/plain' })
  assert.equal('extra' in stored, false, 'unknown fields do not survive')

  assert.equal(normalizeFile({ name: 'no-id.txt' }), null, 'no id, no record')
  assert.equal(normalizeFile({ id: '', name: 'x.txt' }), null, 'an empty id is no id')
  assert.equal(normalizeFile({ id: 'f_1', name: '' }), null, 'no name means nothing can be shown')
  assert.equal(normalizeFile({ id: 'f_1' }), null)
  assert.equal(normalizeFile(null), null)
  assert.equal(normalizeFile('f_1'), null)
})

test('a stored list is deduped, capped and never throws', () => {
  assert.deepEqual(normalizeFiles(undefined), [])
  assert.deepEqual(normalizeFiles('not a list'), [])
  assert.deepEqual(normalizeFiles([null, 3, {}, 'f']), [])

  const two = normalizeFiles([
    { id: 'f_1', name: 'a.txt', size: 1 },
    { id: 'f_1', name: 'a again.txt', size: 1 },
    { id: 'f_2', name: 'b.txt', size: 2 },
  ])
  assert.deepEqual(two.map((file) => file.id), ['f_1', 'f_2'], 'the same id is kept once')

  const many = Array.from({ length: MAX_FILES_PER_ITEM + 5 }, (_value, index) => ({
    id: `f_${index}`, name: `file-${index}.txt`, size: index,
  }))
  const capped = normalizeFiles(many)
  assert.equal(capped.length, MAX_FILES_PER_ITEM, 'the list is capped')
  assert.equal(capped[0].id, 'f_0', 'and keeps the first ones')
})

test('a file is refused with a reason the panel can show', () => {
  assert.equal(fileRefusal({ name: 'a.txt' }), null, 'the first file always fits')
  assert.equal(fileRefusal({ name: 'a.txt' }, { count: MAX_FILES_PER_ITEM - 1 }), null, 'up to the limit')
  assert.equal(fileRefusal({ name: 'a.txt' }, { count: MAX_FILES_PER_ITEM }), 'tooManyFiles')
  assert.equal(fileRefusal({ name: 'a.txt' }, { count: MAX_FILES_PER_ITEM + 3 }), 'tooManyFiles')
  assert.equal(fileRefusal({ name: '' }), 'unreadableFile', 'a nameless file is not readable')
  assert.equal(fileRefusal({ name: '   ' }), 'unreadableFile', 'a whitespace-only name is not readable')
  assert.equal(fileRefusal({ name: '\t\n' }), 'unreadableFile')
  assert.equal(fileRefusal({ name: 'C:\\folder\\' }), 'unreadableFile', 'a path with no leaf has no name to show')
  assert.equal(fileRefusal({ name: '  a.txt  ' }), null, 'a name that cleans to a leaf is accepted')
  assert.equal(fileRefusal({}), 'unreadableFile')
  assert.equal(fileRefusal(null), 'unreadableFile')
  // The count limit is checked first: a full entry says so either way.
  assert.equal(fileRefusal({ name: '' }, { count: MAX_FILES_PER_ITEM }), 'tooManyFiles')
})
