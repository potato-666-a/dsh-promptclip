import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const here = new URL('../', import.meta.url)
const read = (relative) => readFileSync(new URL(relative, here), 'utf8')
const zh = JSON.parse(read('locale/zh.json'))
const en = JSON.parse(read('locale/en.json'))
const ui = read('src/client/ui.js')

test('both dictionaries are flat dotted keys with identical key sets', () => {
  for (const [name, dict] of [['zh', zh], ['en', en]]) {
    for (const [key, value] of Object.entries(dict)) {
      assert.equal(typeof value, 'string', `${name}.${key} must be a string`)
      assert.ok(key.includes('.') || key === key.toLowerCase(), `${name}.${key} must be a flat dotted key`)
    }
  }
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort())
})

test('every literal key the surface asks for is translated', () => {
  const used = new Set()
  // Also catches parameterized calls, `t('panel.defaultBatch', { index })`.
  for (const match of ui.matchAll(/\bt\('([A-Za-z][\w.]*)'[,)]/g)) used.add(match[1])
  assert.ok(used.size > 5, 'expected the surface to use several keys')
  for (const key of used) {
    assert.equal(typeof zh[key], 'string', `missing zh translation for ${key}`)
    assert.equal(typeof en[key], 'string', `missing en translation for ${key}`)
  }
})

test('every named placeholder in one dictionary is in the other too', () => {
  const names = (text) => [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort()
  for (const key of Object.keys(zh)) {
    assert.deepEqual(names(zh[key]), names(en[key]), `${key}: placeholders differ between zh and en`)
  }
})

test('the failure reasons and statuses the UI composes are translated', () => {
  const reasons = ['noComposer', 'timeout', 'writeFailed', 'sendFailed']
  const statuses = [
    'statusPending', 'statusSending', 'statusRetrying', 'statusWaiting', 'statusInterrupted',
    'statusSent', 'statusFailed', 'statusStopped', 'statusExpired',
  ]
  for (const key of [...reasons, ...statuses]) {
    assert.equal(typeof zh[`panel.${key}`], 'string', `missing zh panel.${key}`)
    assert.equal(typeof en[`panel.${key}`], 'string', `missing en panel.${key}`)
  }
})

/**
 * Values the surface composes into a key at run time instead of writing the
 * whole key inside a `t('...')` call, so the literal scan above cannot see them.
 */
const COMPOSED_PANEL_SUFFIXES = [
  // The row status chip's history-aware status table (statusInfoOf).
  'statusPending', 'statusSending', 'statusRetrying', 'statusWaiting', 'statusInterrupted',
  'statusSent', 'statusFailed', 'statusStopped', 'statusExpired',
  // `t(\`panel.${item.error}\`)`: the send driver's fail() reasons and the scheduler's notices.
  'noComposer', 'writeFailed', 'timeout', 'sendFailed', 'filesUnsupported', 'fileMissing', 'imagesUnsupported', 'scheduleMissed',
  // `t(\`panel.${attachNotice}\`)`: the image and file intake refusals.
  'fileNotStored', 'tooManyFiles', 'unreadableFile', 'tooManyImages', 'emptyImage', 'imageTooLarge', 'storageFull', 'unsupportedMediaType', 'unreadableImage',
]

test('the keys the surface composes at run time are all translated', () => {
  for (const suffix of COMPOSED_PANEL_SUFFIXES) {
    const key = `panel.${suffix}`
    assert.equal(typeof zh[key], 'string', `missing zh translation for the composed key ${key}`)
    assert.equal(typeof en[key], 'string', `missing en translation for the composed key ${key}`)
  }

  // The queue section looks its notice text up through QUEUE_REASON_KEYS, whose
  // values are literals in the reason table — never arguments of a `t('...')` call.
  const table = [...ui.matchAll(/([a-zA-Z]+):\s*'(queue\.[\w.]+)'/g)]
  const reasons = table.map((match) => match[1])
  for (const reason of ['stale', 'refused', 'unavailable', 'files', 'unsupported', 'tooMany', 'tooLarge', 'storageFull', 'empty', 'stashFailed']) {
    assert.ok(reasons.includes(reason), `expected ${reason} in the queue reason table`)
  }
  for (const [, reason, key] of table) {
    assert.equal(typeof zh[key], 'string', `missing zh translation for queue reason ${reason} (${key})`)
    assert.equal(typeof en[key], 'string', `missing en translation for queue reason ${reason} (${key})`)
  }
})

test('every dictionary value is a real translation: non-empty, balanced, and in its language', () => {
  const cjk = /[\u3400-\u9fff]/
  // `meta.detail` points at a documentation file, so its path reads the same in either language.
  const languageNeutral = new Set(['meta.detail'])
  for (const [language, dict, otherLanguage] of [['zh', zh, 'en'], ['en', en, 'zh']]) {
    for (const [key, value] of Object.entries(dict)) {
      const where = `${language}.${key}`
      assert.ok(value.trim().length > 0, `${where} is empty`)
      assert.equal(value, value.trim(), `${where} has stray surrounding whitespace`)
      assert.notEqual(value, key, `${where} was left as its own key`)
      assert.equal(
        (value.match(/\{/g) ?? []).length,
        (value.match(/\}/g) ?? []).length,
        `${where} has an unbalanced placeholder`,
      )
      if (language === 'zh' && !languageNeutral.has(key)) {
        assert.match(value, cjk, `${where} carries no Chinese text`)
      }
      if (language === 'en') {
        assert.doesNotMatch(value, cjk, `${where} still holds untranslated Chinese (${otherLanguage} copy leaked)`)
      }
    }
  }
})
