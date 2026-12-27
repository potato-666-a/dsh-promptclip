import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

/** The bundle text, read once. */
const CODE = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

/**
 * Evaluate the built bundle against a minimal browser shell.
 * @param {object} [options] - shell options.
 * @param {Map<string,string>} [options.storage] - preloaded browser storage.
 * @param {boolean} [options.noStorage] - omit localStorage entirely.
 * @returns {object} the `{ id, factory }` the module loader received.
 */
function loadBundle(options = {}) {
  let definition
  const noop = () => {}
  const store = options.storage ?? new Map()
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    crypto: globalThis.crypto,
    addEventListener: noop,
    removeEventListener: noop,
    document: { addEventListener: noop, removeEventListener: noop, body: {} },
    window: { __ModuleLoader__: { load: (next) => { definition = next } } },
  }
  if (options.noStorage !== true) {
    sandbox.localStorage = {
      getItem: (key) => (store.has(key) ? store.get(key) : null),
      setItem: (key, value) => { store.set(key, value) },
    }
  }
  sandbox.globalThis = sandbox
  vm.createContext(sandbox)
  vm.runInContext(CODE, sandbox)
  return { definition, storage: store }
}

/** React stand-in. */
function reactStub() {
  return {
    Fragment: 'Fragment',
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect: () => {},
    useRef: (value) => ({ current: value }),
    useCallback: (fn) => fn,
    useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
    /** Error boundaries are the one thing React still does with classes. */
    Component: class Component {
      constructor(props) {
        this.props = props
        this.state = {}
      }

      setState(next) {
        this.state = { ...this.state, ...next }
      }
    },
  }
}

/**
 * Compose the factory.
 * @param {object} definition - loader definition.
 * @returns {object} client module exports.
 */
function instantiate(definition) {
  return definition.factory((name) => {
    if (name === 'react') return reactStub()
    if (name === 'react-dom') return { createPortal: (element) => element }
    throw new Error(`unexpected module request: ${name}`)
  })
}

/** Context stand-in recording registrations. */
function makeContext() {
  const record = { effects: [], locale: [], slots: [], injects: [] }
  const ctx = {
    effect: (callback, label) => {
      const disposer = callback()
      record.effects.push({ label, dispose: disposer })
      return () => { if (typeof disposer === 'function') disposer() }
    },
    inject: (names, callback) => {
      record.injects.push({ names, callback })
      return () => {}
    },
    locale: {
      register: (namespace, dictionaries) => {
        record.locale.push({ namespace, dictionaries })
        return () => {}
      },
      bind: (namespace) => (key) => `${namespace}.${key}`,
    },
    slots: {
      inject: (_key, callback) => { callback(); return () => {} },
      register: (options, component) => {
        record.slots.push({ options, component })
        return () => {}
      },
    },
  }
  return { ctx, record }
}

/** @param {number} [turns] - macrotask turns. @returns {Promise<void>} settlement. */
const settle = async (turns = 3) => {
  for (let index = 0; index < turns; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

/** Snapshot of one stored document. */
const STORED = JSON.stringify({
  version: 2,
  batches: [{ id: 'b1', sessionId: 's1', name: 'first', order: 0, createdAt: 1 }],
  items: [{ id: 'i1', batchId: 'b1', text: 'restored', order: 0, status: 'pending' }],
  activeBatchId: 'b1',
  panel: { open: true, x: 40, y: 60 },
})

/** Release every effect the plugin registered. */
const release = (record) => {
  for (const effect of record.effects) {
    if (typeof effect.dispose === 'function') effect.dispose()
  }
}

test('the bundle registers its inject list, dictionaries, and slot', () => {
  const { definition } = loadBundle()
  assert.equal(definition.id, 'dsh-promptclip')
  const client = instantiate(definition)
  assert.deepEqual([...client.inject], ['slots', 'conversation', 'locale'])
  assert.equal(typeof client.apply, 'function')

  const { ctx, record } = makeContext()
  client.apply(ctx)

  assert.equal(record.locale.length, 1)
  assert.equal(record.locale[0].namespace, 'promptclip')
  assert.ok(record.locale[0].dictionaries.zh['panel.title'].length > 0)
  assert.ok(record.locale[0].dictionaries.en['panel.title'].length > 0)

  assert.equal(record.slots.length, 1)
  const [registration] = record.slots
  assert.equal(registration.options.name, 'conversation.input.overlay')
  assert.equal(registration.options.id, 'promptclip')
  assert.equal(registration.options.locale, 'promptclip')
  assert.equal(typeof registration.component, 'function')
  const face = registration.options.inject()
  assert.equal(typeof face.clipStore.getSnapshot, 'function')
  assert.equal(typeof face.clipDriver.sendItems, 'function')
  assert.equal(typeof face.clipPersistence.flush, 'function')
  release(record)
})

test('the clipboard restores from browser storage, writes there, and injects no Host settings service', async () => {
  const storage = new Map([['dsh.promptclip.v1', STORED]])
  const { definition } = loadBundle({ storage })
  const client = instantiate(definition)
  const { ctx, record } = makeContext()
  client.apply(ctx)
  const face = record.slots[0].options.inject('s1')

  await settle()

  // The plugin owns no settings namespace: it never asks DSH for `configForms`
  // (or any other optional service), so there is no settings document to read,
  // write or migrate and no 4-second fallback wait.
  assert.deepEqual(record.injects, [], 'no optional Host service is injected')
  assert.deepEqual([...face.clipStore.items('s1').map((item) => item.text)], ['restored'])
  assert.equal(face.clipStore.getSnapshot().panel.open, true)
  assert.equal(face.clipPersistence.kind(), 'local')

  face.clipStore.addItem('local write', 's1')
  await face.clipPersistence.flush()
  const written = JSON.parse(storage.get('dsh.promptclip.v1'))
  assert.deepEqual([...written.items.map((item) => item.text)], ['restored', 'local write'])
  assert.deepEqual({ ...written.panel }, { open: true, x: 40, y: 60, w: null, h: null })
  release(record)
})

test('without browser storage the panel still works in memory and never throws', async () => {
  // A hardened renderer without localStorage: reads answer null, writes answer
  // false, the document lives for the page's lifetime, and start-up is clean.
  const { definition } = loadBundle({ noStorage: true })
  const client = instantiate(definition)
  const { ctx, record } = makeContext()
  const logged = quietly(() => client.apply(ctx))
  const face = record.slots[0].options.inject('s1')
  await settle()

  assert.deepEqual(logged, [], 'a missing storage is not an error')
  assert.equal(face.clipPersistence.kind(), 'local')
  const added = face.clipStore.addItem('kept for this page', 's1')
  assert.equal(typeof added, 'string')
  assert.deepEqual([...face.clipStore.items('s1').map((item) => item.text)], ['kept for this page'])
  await face.clipPersistence.flush()
  assert.deepEqual([...face.clipStore.items('s1').map((item) => item.text)], ['kept for this page'])
  release(record)
})

/** Run a function with console.error silenced, collecting what it logged. */
function quietly(callback) {
  const logged = []
  const original = console.error
  console.error = (...args) => logged.push(args[0])
  try {
    callback()
  } finally {
    console.error = original
  }
  return logged
}

test('the surface shows nothing rather than crashing on an incomplete face', () => {
  const { definition } = loadBundle()
  const client = instantiate(definition)
  const { ctx, record } = makeContext()
  client.apply(ctx)
  const component = record.slots[0].component
  const t = (key) => key

  const logged = quietly(() => {
    assert.equal(component({ t }), null, 'no face at all must render nothing')
    assert.equal(component({ t, clipStore: { subscribe: () => () => {}, getSnapshot: () => ({}) } }), null,
      'half a face must render nothing')
    assert.equal(component({ t }), null, 'and it keeps refusing on every later render')
  })
  assert.equal(logged.length, 1, 'it says so once, not once per render')
  release(record)
})

test('a complete face is wrapped in an error boundary that cannot loop', () => {
  const { definition } = loadBundle()
  const client = instantiate(definition)
  const { ctx, record } = makeContext()
  client.apply(ctx)
  const component = record.slots[0].component
  const face = record.slots[0].options.inject('s1')
  const t = (key) => key

  const element = component({ ...face, t })
  assert.notEqual(element, null)
  assert.equal(typeof element.type, 'function', 'the slot receives a real element type, never undefined')
  assert.equal(element.props.retry, 'panel.retry')

  const Boundary = element.type
  // Compared field-wise: the bundle runs in its own realm, so its objects do not
  // share this realm's prototypes.
  assert.equal(Boundary.getDerivedStateFromError().failed, true)

  // Passes its children straight through while nothing has failed.
  const boundary = new Boundary({ message: 'panel.crashed', retry: 'panel.retry', children: 'surface' })
  assert.equal(boundary.render(), 'surface')

  quietly(() => {
    boundary.state = { failed: true }
    const fallback = boundary.render()
    assert.equal(fallback.type, 'div')
    assert.equal(fallback.children.find((child) => child?.type === 'button')?.type, 'button', 'the fallback offers a retry')

    // The reason a child threw is shown next to the notice: it is the only trace
    // a render fault leaves for the user, and the only one a bug report carries.
    boundary.state = { failed: true, reason: 'cannot get property "sessions" without inject' }
    const explained = boundary.render()
    const text = explained.children.filter((child) => child?.type === 'span').map((child) => child.children).join(' ')
    assert.ok(text.includes('without inject'), 'the failure reason reaches the notice')

    for (let attempt = 0; attempt < 3; attempt += 1) {
      boundary.componentDidCatch(new Error('boom'), { componentStack: '' })
    }
  })

  assert.equal(component({ ...face, t }), null, 'after repeated failures the surface stays quiet for good')
  release(record)
})

test('the surface is handed a host-queue port that resolves lazily and fails soft', async () => {
  const { definition } = loadBundle()
  const client = instantiate(definition)
  const { ctx, record } = makeContext()
  client.apply(ctx)
  const face = record.slots[0].options.inject('s1')

  assert.equal(typeof face.hostQueue?.remove, 'function')
  assert.equal(typeof face.hostQueue?.edit, 'function')
  assert.equal(face.hostQueue.available('s1'), false, 'this host serves no sessions service')
  // Answers come back from the bundle's realm, so compare fields, not shapes.
  const refused = await face.hostQueue.remove('s1', 'm1')
  assert.equal(refused.ok, false)
  assert.equal(refused.reason, 'unavailable')

  // The port resolves the session scope per call, not at start-up: a service
  // that appears later is used from then on.
  const calls = []
  ctx.sessions = {
    scope: () => ({ get: (name) => (name === 'conversation'
      ? { updateQueue: async (itemId, action) => { calls.push({ itemId, kind: action.kind, text: action.content?.[0]?.text }) } }
      : undefined) }),
  }
  assert.equal(face.hostQueue.available('s1'), true)
  assert.equal((await face.hostQueue.remove('s1', 'm1')).ok, true)
  assert.equal((await face.hostQueue.edit('s1', 'm2', 'edited')).ok, true)
  assert.deepEqual(calls, [
    { itemId: 'm1', kind: 'remove', text: undefined },
    { itemId: 'm2', kind: 'edit', text: 'edited' },
  ])
  release(record)
})

test('the face carries a scheduler the surface can drive, and it is disposed on unload', () => {
  const { definition } = loadBundle()
  const client = instantiate(definition)
  const { ctx, record } = makeContext()
  client.apply(ctx)
  const face = record.slots[0].options.inject('s1')

  assert.equal(typeof face.clipScheduler?.setLiveSession, 'function')
  assert.equal(typeof face.clipScheduler?.sync, 'function')
  assert.equal(typeof face.clipScheduler?.dispose, 'function')
  assert.equal(face.clipScheduler.liveSession(), null, 'nothing is armed before a session is declared')

  // Declaring the session is what arms the timer, so the surface must be the only
  // thing that does it — and it must hand the session back when it goes away.
  const at = Date.now() + 60000
  const id = face.clipStore.addItem('timed', 's1')
  face.clipStore.scheduleItem(id, at)
  face.clipScheduler.setLiveSession('s1')
  assert.equal(face.clipScheduler.liveSession(), 's1')
  face.clipScheduler.setLiveSession(null)
  assert.equal(face.clipScheduler.liveSession(), null)

  const labels = record.effects.map((effect) => effect.label)
  assert.ok(labels.includes('promptclip: scheduler disposal'), `expected a disposal effect, got ${labels.join(', ')}`)
  release(record)
})

test('the scheduler delivers by session id when the host offers the conversation send verb', async () => {
  const { definition } = loadBundle()
  const client = instantiate(definition)
  const { ctx, record } = makeContext()
  client.apply(ctx)
  const face = record.slots[0].options.inject('s1')

  assert.equal(face.clipScheduler.usesHost(), false, 'no sessions service yet: the composer is the only way')

  // The conversation face is the whole transport: `send(text)` admits a queued turn
  // into that session, addressed by id, with no composer and no visible session.
  const sent = []
  ctx.sessions = {
    scope: (sessionId) => ({ get: (name) => (name === 'conversation' ? { send: async (text) => { sent.push({ sessionId, text }) } } : undefined) }),
  }
  assert.equal(face.clipScheduler.usesHost(), true)

  // Armed while a DIFFERENT session is on screen: the host path must not care.
  face.clipScheduler.setLiveSession('another-session')
  const id = face.clipStore.addItem('background delivery', 's1')
  face.clipStore.scheduleItem(id, Date.now() - 1)
  await face.clipScheduler.flushDue()

  assert.deepEqual(sent, [{ sessionId: 's1', text: 'background delivery' }])
  assert.equal(face.clipStore.getSnapshot().items[0].status, 'sent')
  release(record)
})

test('a host that refuses the slot or the dictionaries does not break start-up', () => {
  const { definition } = loadBundle()
  const client = instantiate(definition)
  const base = () => ({
    effect: (callback, label) => { void callback; void label; return () => {} },
    inject: () => () => {},
  })

  const slotRefused = {
    ...base(),
    locale: { register: () => () => {}, bind: () => (key) => key },
    slots: {
      inject: (_key, callback) => { callback(); return () => {} },
      register: () => { throw new Error('host refused the slot') },
    },
  }
  quietly(() => assert.doesNotThrow(() => client.apply(slotRefused)))

  const localeRefused = {
    ...base(),
    locale: { register: () => { throw new Error('no locale service') }, bind: () => (key) => key },
    slots: { inject: () => () => {}, register: () => () => {} },
  }
  quietly(() => assert.doesNotThrow(() => client.apply(localeRefused)))
})

/** package.json, read once: the Host and the plugin index both trust these fields. */
const PACKAGE = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

test('package.json declares the host contract and every advertised entry exists', () => {
  assert.equal(PACKAGE.name, 'dsh-promptclip')
  assert.equal(PACKAGE.type, 'module')
  assert.equal(PACKAGE.private, undefined, 'the package must stay publishable')
  assert.deepEqual(PACKAGE.dependencies, {}, 'the browser half ships no runtime packages')
  // DSH's loader checks `engines.dsh` alone when it is present, but other
  // tooling (and people reading the manifest) look at peerDependencies. Both
  // now name the same two verified lines — 0.2.2-rc.5 and 0.3.0-rc.4 — so the
  // baseline is still accepted and the newer release is not reported as a
  // "peer only ^0.2.2-rc.5" mismatch. The next major (0.4) stays refused until
  // it is tested.
  assert.equal(PACKAGE.peerDependencies['@deepseek-ai/dsh'], PACKAGE.engines.dsh, 'peer mirrors the engines range')
  assert.equal(PACKAGE.engines.dsh, '^0.2.2-rc.5 || ^0.3.0-rc.4', 'accepts both verified DSH lines')
  assert.equal(PACKAGE.dsh.bundle.patch, './cordis.patch.yml', 'the host installs the patch it is told about')
  assert.equal(PACKAGE.dsh.client.platform, 'web')
  assert.equal(PACKAGE.dsh.client.immediately, true, 'the browser half loads without waiting for a click')
  assert.deepEqual(PACKAGE.dsh.client.inject, [
    '@deepseek-ai/dsh-client-locale',
    '@deepseek-ai/dsh-client-ui-conversation',
  ], 'only the two client rows the plugin actually uses; no settings UI dependency')

  // Every entry the manifest advertises must be in the repository, or an install
  // would hand the Host a path that does not resolve.
  for (const relative of [PACKAGE.exports['.'], PACKAGE.exports['./client'], PACKAGE.exports['./icon'], PACKAGE.dsh.bundle.patch, 'locale/zh.json', 'locale/en.json']) {
    assert.doesNotThrow(() => readFileSync(new URL(relative, new URL('../', import.meta.url))), `${relative} is advertised but missing`)
  }
  for (const entry of ['client.js', 'index.js', 'cordis.patch.yml', 'icon.svg']) {
    assert.ok(PACKAGE.files.includes(entry), `package.json "files" must ship ${entry}`)
  }
  assert.ok(
    PACKAGE.files.some((entry) => entry === 'locale/*.json' || entry === 'locale'),
    'package.json "files" must ship the dictionaries',
  )
})

test('client.js ships no debug leftovers, no settings scope, and no transport of its own', () => {
  // console.log, debugger and TODO markers are development scaffolding: a plugin
  // that prints to the user's console on every render is a bug report waiting to happen.
  for (const [label, pattern] of [
    ['console.log', /console\.log\(/],
    ['debugger', /\bdebugger\b/],
    ['TODO marker', /\bTODO\b/],
    ['FIXME marker', /\bFIXME\b/],
    ['settingsScope', /settingsScope/],
    ['settings backend', /createSettingsBackend/],
    ['configForms lookup', /configForms\s*\.\s*get\s*\(/],
    ['settings UI module', /dsh-client-ui-settings/],
    ['legacy unnamedBatch key', /unnamedBatch/],
  ]) {
    assert.doesNotMatch(CODE, pattern, `${label} must not ship in client.js`)
  }

  // The bundle is self-contained: it talks to the Host only through the injected
  // services, so it carries no network primitives and evaluates no strings.
  for (const [label, pattern] of [
    ['fetch', /fetch\s*\(/],
    ['XMLHttpRequest', /XMLHttpRequest/],
    ['WebSocket', /WebSocket/],
    ['importScripts', /importScripts/],
    ['eval', /\beval\s*\(/],
    ['new Function', /new Function\s*\(/],
  ]) {
    assert.doesNotMatch(CODE, pattern, `client.js must not use ${label}`)
  }

  // The only modules the loader may be asked for are the two React entries the
  // Host provides; anything else would fail the factory's require at load time.
  const required = [...new Set([...CODE.matchAll(/require\('([^']+)'\)/g)].map((match) => match[1]))].sort()
  assert.deepEqual(required, ['react', 'react-dom'])

  // The unnamed batch is numbered through a locale key, never a hard-coded label.
  assert.ok(CODE.includes('panel.defaultBatch'))
})
