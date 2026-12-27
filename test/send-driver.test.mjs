import assert from 'node:assert/strict'
import test from 'node:test'
import { createSendDriver } from '../src/client/send-driver.js'
import { createPromptClipStore } from '../src/client/store.js'

/** A one-pixel PNG, enough to be a well-formed image record. */
const PIXEL_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

/**
 * An image record the store will accept.
 * @param {string} [id] - identity.
 * @returns {object} image record.
 */
function picture(id) {
  return { id: id ?? 'img_1', mediaType: 'image/png', data: PIXEL_PNG, width: 1, height: 1 }
}

/**
 * Composer stand-in that fails the test if anything touches it.
 * @returns {object} port.
 */
function forbiddenComposer() {
  const refuse = () => { throw new Error('an entry with a picture must not use the composer text box') }
  return { getState: () => ({ phase: 'plain', draft: '', queue: [] }), setDraft: refuse, submit: refuse }
}

/**
 * Session port stand-in.
 * @param {{ ok: boolean, reason?: string }|Array<{ ok: boolean, reason?: string }|Error>} outcome - what admission answers (an array is consumed per call; its last item repeats).
 * @returns {object} port with a record of calls.
 */
function fakeHostPrompt(outcome) {
  const calls = []
  const scripted = Array.isArray(outcome) ? [...outcome] : undefined
  return {
    calls,
    send: async (sessionId, text, images, files) => {
      calls.push({ sessionId, text, images, files })
      const next = scripted === undefined
        ? outcome
        : (scripted.length > 1 ? scripted.shift() : scripted[0])
      if (next instanceof Error) throw next
      return next
    },
  }
}

/**
 * Composer stand-in: records submissions and settles like the real input
 * machine —accepted text clears the draft, a refusal keeps it.
 * @param {'accept'|'reject'} mode - settlement style.
 * @returns {object} port.
 */
function fakeComposer(mode) {
  let state = { phase: 'plain', draft: '', queue: [] }
  const submitted = []
  return {
    submitted,
    getState: () => state,
    setDraft: (text) => { state = { ...state, draft: text } },
    submit: () => {
      submitted.push(state.draft)
      state = { ...state, phase: 'sending' }
      setTimeout(() => {
        state = mode === 'accept'
          ? { phase: 'plain', draft: '', queue: [] }
          : { phase: 'plain', draft: state.draft, queue: [] }
      }, 15)
    },
  }
}

/**
 * Composer that rejects a chosen number of submissions per entry, then accepts.
 * The failures are remembered per text, so one entry can fail while later ones
 * succeed — the shape a real transient refusal has.
 * @param {Record<string, number>} failures - remaining refusals per submitted text.
 * @returns {object} port with the submission record.
 */
function flakyComposer(failures) {
  const remaining = { ...failures }
  let state = { phase: 'plain', draft: '', queue: [] }
  const submitted = []
  return {
    submitted,
    getState: () => state,
    setDraft: (text) => { state = { ...state, draft: text } },
    submit: () => {
      const text = state.draft
      submitted.push(text)
      state = { ...state, phase: 'sending' }
      setTimeout(() => {
        const left = remaining[text] ?? 0
        if (left > 0) {
          remaining[text] = left - 1
          state = { phase: 'plain', draft: text, queue: [] }
        } else {
          state = { phase: 'plain', draft: '', queue: [] }
        }
      }, 15)
    },
  }
}

/**
 * @param {string[]} texts - entries to seed.
 * @returns {{ store: object, ids: string[] }} seeded store.
 */
function seed(texts) {
  let counter = 0
  const store = createPromptClipStore({ newId: (prefix) => `${prefix}${++counter}` })
  return { store, ids: texts.map((text) => store.addItem(text, 'session-a')) }
}

/**
 * Wait for a condition to hold.
 * @param {() => boolean} predicate - condition.
 * @param {number} [timeoutMs] - budget.
 * @returns {Promise<void>} resolution.
 */
async function until(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error('condition never held')
}

test('a batch is delivered one entry at a time, in list order', async () => {
  const { store, ids } = seed(['first', 'second', 'third'])
  const driver = createSendDriver({ store })
  const composer = fakeComposer('accept')
  driver.setPort(composer)

  const result = await driver.sendItems(ids)
  assert.deepEqual(composer.submitted, ['first', 'second', 'third'])
  assert.deepEqual(result.sent, ids)
  assert.deepEqual(result.failed, [])
  assert.deepEqual(store.getSnapshot().items.map((item) => item.status), ['sent', 'sent', 'sent'])
  assert.equal(driver.getSnapshot().active, false)
})

test('a refused entry is marked failed with its reason and keeps the text', async () => {
  const { store, ids } = seed(['kept', 'still-pending'])
  const driver = createSendDriver({ store })
  driver.setPort(fakeComposer('reject'))

  const result = await driver.sendItems(ids)
  const items = store.getSnapshot().items
  assert.deepEqual(result.failed, [ids[0], ids[1]])
  assert.equal(items[0].status, 'failed')
  assert.equal(items[0].error, 'sendFailed')
  assert.equal(items[0].text, 'kept')
  assert.equal(items[1].status, 'failed')
})

test('without a composer every entry fails loudly instead of disappearing', async () => {
  const { store, ids } = seed(['one', 'two'])
  const driver = createSendDriver({ store })
  const result = await driver.sendItems(ids)
  assert.deepEqual(result.failed, ids)
  assert.deepEqual(store.getSnapshot().items.map((item) => item.error), ['noComposer', 'noComposer'])
  assert.deepEqual(store.getSnapshot().items.map((item) => item.text), ['one', 'two'])
})

test('stopping mid-batch leaves the rest pending and their text intact', async () => {
  const { store, ids } = seed(['first', 'second', 'third'])
  const driver = createSendDriver({ store })
  const composer = fakeComposer('accept')
  driver.setPort(composer)

  const done = driver.sendItems(ids)
  await until(() => composer.submitted.length === 1)
  driver.requestStop()
  const result = await done

  assert.deepEqual(result.sent, [ids[0]])
  assert.deepEqual(result.skipped, [ids[1], ids[2]])
  const items = store.getSnapshot().items
  assert.deepEqual(items.map((item) => item.status), ['sent', 'pending', 'pending'])
  assert.deepEqual(items.map((item) => item.text), ['first', 'second', 'third'])
})

test('a stop request while waiting for a busy composer skips the entry instead of failing it', async () => {
  const { store, ids } = seed(['waits for the composer', 'never started'])
  const driver = createSendDriver({ store })
  const writes = []
  driver.setPort({
    getState: () => ({ phase: 'submitting', draft: '', queue: [] }),
    setDraft: (text) => { writes.push(text) },
    submit: () => { writes.push('submit') },
  })

  const done = driver.sendItems(ids)
  await until(() => driver.getSnapshot().currentId === ids[0])
  driver.requestStop()
  const result = await done

  assert.deepEqual(result, { sent: [], failed: [], skipped: ids })
  const items = store.getSnapshot().items
  assert.deepEqual(items.map((item) => item.status), ['pending', 'pending'], 'a stopped wait is not a failure')
  assert.deepEqual(items.map((item) => item.error), [undefined, undefined], 'no failure reason is stamped on it')
  assert.deepEqual(items.map((item) => item.text), ['waits for the composer', 'never started'])
  assert.deepEqual(writes, [], 'the stopped batch never touched the composer')
})

test('entries already sent are skipped by a repeated batch send', async () => {
  const { store, ids } = seed(['first'])
  const driver = createSendDriver({ store })
  const composer = fakeComposer('accept')
  driver.setPort(composer)
  await driver.sendItems(ids)
  await driver.sendItems(ids)
  assert.deepEqual(composer.submitted, ['first'])
})

test('auto-retry resends a transiently refused entry in its original place', async () => {
  const { store, ids } = seed(['first', 'second', 'third'])
  store.setRetry({ enabled: true, times: 2 })
  const notices = []
  const driver = createSendDriver({ store, onNotice: (reason) => notices.push(reason) })
  const composer = flakyComposer({ first: 1 })
  driver.setPort(composer)

  const result = await driver.sendItems(ids)

  assert.deepEqual(composer.submitted, ['first', 'first', 'second', 'third'], 'the retry happens before the next entry, keeping queue order')
  assert.deepEqual(result, { sent: ids, failed: [], skipped: [] })
  assert.deepEqual(store.getSnapshot().items.map((item) => item.status), ['sent', 'sent', 'sent'])
  assert.deepEqual(notices, [], 'a recovered send never reports a failure')
})

test('an entry that exhausts its retries is marked failed and later entries still go', async () => {
  const { store, ids } = seed(['stubborn', 'later-a', 'later-b'])
  store.setRetry({ enabled: true, times: 2 })
  const notices = []
  const driver = createSendDriver({ store, onNotice: (reason) => notices.push(reason) })
  const composer = flakyComposer({ stubborn: 99 })
  driver.setPort(composer)

  const result = await driver.sendItems(ids)

  assert.deepEqual(composer.submitted, ['stubborn', 'stubborn', 'stubborn', 'later-a', 'later-b'], 'one first attempt plus exactly two retries')
  assert.deepEqual(result.sent, [ids[1], ids[2]], 'the failure never blocks the rest of the queue')
  assert.deepEqual(result.failed, [ids[0]])
  assert.deepEqual(result.skipped, [])
  const [failed, laterA, laterB] = store.getSnapshot().items
  assert.equal(failed.status, 'failed')
  assert.equal(failed.error, 'sendFailed', 'the final reason is kept for the row')
  assert.equal(failed.text, 'stubborn', 'the text is never lost')
  assert.equal(failed.sendAt, null)
  assert.equal(laterA.status, 'sent')
  assert.equal(laterB.status, 'sent')
  assert.deepEqual(notices, ['sendFailed'], 'only the final failure is reported')
  assert.equal(driver.getSnapshot().active, false)
})

test('the configured count is the number of extra attempts; off means none', async () => {
  const one = seed(['flaky', 'after'])
  one.store.setRetry({ enabled: true, times: 1 })
  const composer = flakyComposer({ flaky: 99 })
  const driver = createSendDriver({ store: one.store })
  driver.setPort(composer)
  const result = await driver.sendItems(one.ids)
  assert.deepEqual(composer.submitted, ['flaky', 'flaky', 'after'], 'one retry means two submissions in total')
  assert.deepEqual(result.failed, [one.ids[0]])
  assert.deepEqual(result.sent, [one.ids[1]])

  const off = seed(['flaky', 'after'])
  off.store.setRetry({ enabled: false, times: 5 })
  const noRetryComposer = flakyComposer({ flaky: 1 })
  const offDriver = createSendDriver({ store: off.store })
  offDriver.setPort(noRetryComposer)
  const offResult = await offDriver.sendItems(off.ids)
  assert.deepEqual(noRetryComposer.submitted, ['flaky', 'after'], 'with the switch off a refusal is final at once')
  assert.deepEqual(offResult.failed, [off.ids[0]])
  assert.deepEqual(offResult.sent, [off.ids[1]])
})

test('attachment admissions retry transient refusals and report the final one', async () => {
  let counter = 0
  const store = createPromptClipStore({ newId: (prefix) => `${prefix}${++counter}` })
  const a = store.addItem('first picture', 'session-a', [picture('img_a')])
  const b = store.addItem('second picture', 'session-a', [picture('img_b')])
  store.setRetry({ enabled: true, times: 2 })
  const hostPrompt = fakeHostPrompt([new Error('host hiccup'), { ok: false, reason: 'sendFailed' }, { ok: true }, { ok: true }])
  const driver = createSendDriver({ store, hostPrompt })
  driver.setPort(forbiddenComposer())

  const result = await driver.sendItems([a, b])

  assert.deepEqual(hostPrompt.calls.map((call) => call.text), ['first picture', 'first picture', 'first picture', 'second picture'])
  assert.deepEqual(result, { sent: [a, b], failed: [], skipped: [] })
  assert.deepEqual(store.getSnapshot().items.map((item) => item.status), ['sent', 'sent'])
})

test('a permanent attachment refusal is not retried even when auto-retry is on', async () => {
  let counter = 0
  const store = createPromptClipStore({ newId: (prefix) => `${prefix}${++counter}` })
  const id = store.addItem('gone file', 'session-a', [], [{ id: 'f_gone', name: 'gone.txt', size: 3 }])
  store.setRetry({ enabled: true, times: 3 })
  const hostPrompt = fakeHostPrompt({ ok: false, reason: 'fileMissing' })
  const driver = createSendDriver({ store, hostPrompt })
  driver.setPort(forbiddenComposer())

  const result = await driver.sendItems([id])

  assert.equal(hostPrompt.calls.length, 1, 'a file that is gone will not come back by retrying')
  assert.deepEqual(result.failed, [id])
  assert.equal(store.getSnapshot().items[0].error, 'fileMissing')
})

test('a timed send never overwrites a draft the user is typing', async () => {
  const { store, ids } = seed(['scheduled text'])
  const driver = createSendDriver({ store })
  const composer = fakeComposer('accept')
  composer.setDraft('用户正在打草稿')
  driver.setPort(composer)

  const result = await driver.sendItems(ids, { onlyIfIdle: true })

  assert.deepEqual(result.sent, [])
  assert.deepEqual(result.failed, [], 'a busy composer is not a failure, it is a postponement')
  assert.deepEqual(result.skipped, ids)
  assert.deepEqual(composer.submitted, [], 'nothing was submitted')
  assert.equal(composer.getState().draft, '用户正在打草稿', 'the draft survived')
  const item = store.getSnapshot().items[0]
  assert.equal(item.status, 'pending', 'the entry waits for the next attempt')
  assert.equal(item.text, 'scheduled text')
})

test('a timed send waits while the composer is still sending', async () => {
  const { store, ids } = seed(['scheduled text'])
  const driver = createSendDriver({ store })
  const busy = {
    getState: () => ({ phase: 'submitting', draft: '', queue: [] }),
    setDraft: () => { throw new Error('must not write into a busy composer') },
    submit: () => { throw new Error('must not submit from a busy composer') },
  }
  driver.setPort(busy)

  const result = await driver.sendItems(ids, { onlyIfIdle: true })

  assert.deepEqual(result.skipped, ids)
  assert.equal(store.getSnapshot().items[0].status, 'pending')
})

test('a timed send with no composer skips instead of failing the entry', async () => {
  const { store, ids } = seed(['scheduled text'])
  const driver = createSendDriver({ store })

  const result = await driver.sendItems(ids, { onlyIfIdle: true })

  assert.deepEqual(result.skipped, ids)
  assert.deepEqual(result.failed, [])
  assert.equal(store.getSnapshot().items[0].status, 'pending')
})

test('an entry with a picture is admitted by the session, never the composer text box', async () => {
  let counter = 0
  const store = createPromptClipStore({ newId: (prefix) => `${prefix}${++counter}` })
  const id = store.addItem('看这张图', 'session-a', [picture()])
  const hostPrompt = fakeHostPrompt({ ok: true })
  const driver = createSendDriver({ store, hostPrompt })
  driver.setPort(forbiddenComposer())

  const result = await driver.sendItems([id])

  assert.deepEqual(result.sent, [id])
  assert.equal(hostPrompt.calls.length, 1)
  assert.equal(hostPrompt.calls[0].sessionId, 'session-a', 'the entry is delivered to the session it was stashed in')
  assert.equal(hostPrompt.calls[0].text, '看这张图')
  assert.equal(hostPrompt.calls[0].images.length, 1, 'the picture travels with the text')
  assert.equal(store.getSnapshot().items[0].status, 'sent')
})

test('a caption-less entry still goes through the session, with its picture alone', async () => {
  let counter = 0
  const store = createPromptClipStore({ newId: (prefix) => `${prefix}${++counter}` })
  const id = store.addItem('', 'session-a', [picture()])
  const hostPrompt = fakeHostPrompt({ ok: true })
  const driver = createSendDriver({ store, hostPrompt })
  driver.setPort(forbiddenComposer())

  const result = await driver.sendItems([id])

  assert.deepEqual(result.sent, [id])
  assert.equal(hostPrompt.calls[0].text, '')
  assert.equal(hostPrompt.calls[0].images.length, 1)
})

test('a host that cannot admit pictures fails the entry without losing it', async () => {
  let counter = 0
  const store = createPromptClipStore({ newId: (prefix) => `${prefix}${++counter}` })
  const id = store.addItem('看这张图', 'session-a', [picture()])
  const driver = createSendDriver({ store })
  driver.setPort(forbiddenComposer())

  const result = await driver.sendItems([id])

  assert.deepEqual(result.failed, [id])
  const item = store.getSnapshot().items[0]
  assert.equal(item.error, 'imagesUnsupported')
  assert.equal(item.text, '看这张图')
  assert.equal(item.images.length, 1, 'the picture is still there to retry with')
})

test('a refused admission is reported as a plain send failure', async () => {
  let counter = 0
  const store = createPromptClipStore({ newId: (prefix) => `${prefix}${++counter}` })
  const id = store.addItem('看这张图', 'session-a', [picture()])
  const driver = createSendDriver({ store, hostPrompt: fakeHostPrompt({ ok: false, reason: 'refused' }) })
  driver.setPort(forbiddenComposer())

  const result = await driver.sendItems([id])

  assert.deepEqual(result.failed, [id])
  assert.equal(store.getSnapshot().items[0].error, 'sendFailed')
})

test('an entry with a file is admitted by the session, never the composer text box', async () => {
  let counter = 0
  const store = createPromptClipStore({ newId: (prefix) => `${prefix}${++counter}` })
  const file = { id: 'f_1', name: 'notes.txt', size: 12, mediaType: 'text/plain' }
  const id = store.addItem('看这个文件', 'session-a', [], [file])
  const hostPrompt = fakeHostPrompt({ ok: true })
  const driver = createSendDriver({ store, hostPrompt })
  driver.setPort(forbiddenComposer())

  const result = await driver.sendItems([id])

  assert.deepEqual(result.sent, [id])
  assert.equal(hostPrompt.calls.length, 1)
  assert.equal(hostPrompt.calls[0].sessionId, 'session-a')
  assert.equal(hostPrompt.calls[0].text, '看这个文件')
  assert.deepEqual(hostPrompt.calls[0].files, [file], 'the file record travels with the entry')
  assert.equal(hostPrompt.calls[0].images.length, 0)
  assert.equal(store.getSnapshot().items[0].status, 'sent')
})

test('a caption-less entry with only a file still goes through the session', async () => {
  let counter = 0
  const store = createPromptClipStore({ newId: (prefix) => `${prefix}${++counter}` })
  const file = { id: 'f_1', name: 'notes.txt', size: 12, mediaType: 'text/plain' }
  const id = store.addItem('', 'session-a', [], [file])
  const hostPrompt = fakeHostPrompt({ ok: true })
  const driver = createSendDriver({ store, hostPrompt })
  driver.setPort(forbiddenComposer())

  const result = await driver.sendItems([id])

  assert.deepEqual(result.sent, [id])
  assert.equal(hostPrompt.calls[0].text, '')
  assert.deepEqual(hostPrompt.calls[0].files, [file])
})

test('an entry whose file bytes are gone fails with that reason and keeps the record', async () => {
  let counter = 0
  const store = createPromptClipStore({ newId: (prefix) => `${prefix}${++counter}` })
  const file = { id: 'f_1', name: 'notes.txt', size: 12, mediaType: 'text/plain' }
  const id = store.addItem('see attached', 'session-a', [], [file])
  const driver = createSendDriver({ store, hostPrompt: fakeHostPrompt({ ok: false, reason: 'fileMissing' }) })
  driver.setPort(forbiddenComposer())

  const result = await driver.sendItems([id])

  assert.deepEqual(result.failed, [id])
  const item = store.getSnapshot().items[0]
  assert.equal(item.error, 'fileMissing', 'the reason the panel can explain is kept verbatim')
  assert.deepEqual(item.files, [file], 'the record is still there to retry with')
  assert.equal(item.text, 'see attached')
})

test('an ordinary send still takes over the composer, as before', async () => {
  const { store, ids } = seed(['from the panel'])
  const driver = createSendDriver({ store })
  const composer = fakeComposer('accept')
  composer.setDraft('旧草稿')
  driver.setPort(composer)

  const result = await driver.sendItems(ids)

  assert.deepEqual(result.sent, ids, 'a click is a deliberate instruction, so it replaces the draft')
  assert.deepEqual(composer.submitted, ['from the panel'])
})

test('a composer that finishes a submission into a claimed command chip is picked up, not timed out', async () => {
  // DSH 0.3 adds `claimed`: a slash-command chip sits in the composer and is
  // editable, not in flight. A batch waiting for the composer must treat that
  // as idle; waiting only for `plain` would sit out the whole 20s budget.
  const { store, ids } = seed(['waits for the chip'])
  const driver = createSendDriver({ store })
  let state = { phase: 'sending', draft: '', queue: [] }
  const submitted = []
  const composer = {
    getState: () => state,
    setDraft: (text) => { state = { phase: 'plain', draft: text, queue: [] } },
    submit: () => {
      submitted.push(state.draft)
      state = { phase: 'sending', draft: state.draft, queue: [] }
      setTimeout(() => { state = { phase: 'plain', draft: '', queue: [] } }, 10)
    },
  }
  setTimeout(() => { state = { phase: 'claimed', draft: '/goal keep working', queue: [] } }, 30)
  driver.setPort(composer)

  const started = Date.now()
  const result = await driver.sendItems(ids)

  assert.deepEqual(result.sent, ids)
  assert.deepEqual(submitted, ['waits for the chip'], 'setDraft replaces the chip, then submit sends the entry')
  assert.ok(Date.now() - started < 5000, 'claimed ends the idle wait at once instead of waiting out the 20s budget')
})

test('a timed send leaves a claimed command chip to its user', async () => {
  const { store, ids } = seed(['scheduled'])
  const driver = createSendDriver({ store })
  let state = { phase: 'claimed', draft: '/goal keep working', queue: [] }
  const submitted = []
  driver.setPort({
    getState: () => state,
    setDraft: (text) => { state = { phase: 'plain', draft: text, queue: [] } },
    submit: () => { submitted.push(state.draft) },
  })

  const result = await driver.sendItems(ids, { onlyIfIdle: true })

  assert.deepEqual(result.skipped, ids, 'a claimed chip is a draft the user is working on')
  assert.deepEqual(submitted, [])
  assert.equal(state.phase, 'claimed')
  assert.equal(state.draft, '/goal keep working')
})

test('a successful send records one attempt and its queue timestamp in the history trail', async () => {
  const { store, ids } = seed(['正常发送'])
  const driver = createSendDriver({ store })
  driver.setPort(fakeComposer('accept'))

  const result = await driver.sendItems(ids)

  assert.deepEqual(result.sent, ids)
  const item = store.getSnapshot().items[0]
  assert.equal(item.status, 'sent')
  assert.equal(item.attempts, 1)
  assert.equal(typeof item.queuedAt, 'number', 'entering the queue is timestamped')
  assert.equal(item.lastAttemptAt, item.queuedAt)
  assert.equal('stopped' in item, false)
  assert.equal('error' in item, false)
})

test('auto-retry keeps one history entry and counts every attempt (success after retry, exhausted failure)', async () => {
  // Recovered on the second attempt: attempts = 2, final status sent.
  const first = seed(['瞬时失败'])
  first.store.setRetry({ enabled: true, times: 2 })
  const driverA = createSendDriver({ store: first.store })
  driverA.setPort(flakyComposer({ 瞬时失败: 1 }))
  await driverA.sendItems(first.ids)
  let item = first.store.getSnapshot().items[0]
  assert.equal(item.status, 'sent')
  assert.equal(item.attempts, 2, 'one refusal + one successful retry')
  assert.equal('error' in item, false)
  assert.equal('stopped' in item, false)

  // Exhausted: attempts = 1 + 2 retries, final status failed, reason kept.
  const second = seed(['一直失败'])
  second.store.setRetry({ enabled: true, times: 2 })
  const driverB = createSendDriver({ store: second.store })
  driverB.setPort(flakyComposer({ 一直失败: 99 }))
  await driverB.sendItems(second.ids)
  item = second.store.getSnapshot().items[0]
  assert.equal(item.status, 'failed')
  assert.equal(item.attempts, 3)
  assert.equal(item.error, 'sendFailed')
  assert.equal('stopped' in item, false, 'an exhausted budget is a failure, not a user stop')
})

test('a Stop during retry marks the entry stopped while entries skipped before their turn keep no history trail', async () => {
  const { store, ids } = seed(['重试中被停止', '还没轮到'])
  store.setRetry({ enabled: true, times: 2 })
  const driver = createSendDriver({ store })
  const composer = flakyComposer({ 重试中被停止: 99 })
  driver.setPort(composer)

  const done = driver.sendItems(ids)
  await until(() => composer.submitted.length === 1)
  driver.requestStop()
  const result = await done

  assert.deepEqual(result.failed, [ids[0]])
  assert.deepEqual(result.skipped, [ids[1]])
  const [stopped, skipped] = store.getSnapshot().items
  assert.equal(stopped.status, 'failed')
  assert.equal(stopped.stopped, true, 'the history shows 已停止 rather than a plain failure')
  assert.equal(stopped.error, 'sendFailed', 'the last failure reason is still kept')
  assert.equal(stopped.attempts, 1)
  assert.equal(typeof stopped.queuedAt, 'number')
  assert.equal(skipped.status, 'pending')
  assert.equal('attempts' in skipped, false, 'an entry that never entered the queue is not in history')
  assert.equal('queuedAt' in skipped, false)
})

test('a missing composer is a failed history attempt; a stopped idle wait is not', async () => {
  const missing = seed(['没有输入框'])
  const driver = createSendDriver({ store: missing.store })
  await driver.sendItems(missing.ids)
  const failed = missing.store.getSnapshot().items[0]
  assert.equal(failed.status, 'failed')
  assert.equal(failed.error, 'noComposer')
  assert.equal(failed.attempts, 1)
  assert.equal(typeof failed.queuedAt, 'number')

  // Stop while still waiting for the composer to become idle: never attempted.
  const { store, ids } = seed(['等输入框', '后续'])
  const waiting = createSendDriver({ store })
  waiting.setPort({
    getState: () => ({ phase: 'submitting', draft: '', queue: [] }),
    setDraft: () => {},
    submit: () => {},
  })
  const done = waiting.sendItems(ids)
  await until(() => waiting.getSnapshot().currentId === ids[0])
  waiting.requestStop()
  await done
  for (const item of store.getSnapshot().items) {
    assert.equal(item.status, 'pending')
    assert.equal('attempts' in item, false)
    assert.equal('queuedAt' in item, false)
  }
})
