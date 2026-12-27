/**
 * Render tests: the surface must build its whole element tree without throwing.
 *
 * The other bundle tests stub `createElement` so that it returns plain objects,
 * which means no component body ever runs — a panel that throws on render can
 * pass every one of them and still make the plugin vanish behind its error
 * boundary in the running app. These tests use a `createElement` that invokes
 * function components immediately (and instantiates class components), so the
 * real surface, toggle, panel, rows and batch pickers all execute against
 * stubbed hooks.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

const CODE = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const SESSION = 'render-session'

/** The stylesheet the bundle ships, so layout rules can be asserted directly. */
const CSS_TEXT = (() => {
  const match = CODE.match(/const CSS_TEXT = `([\s\S]*?)`\n/)
  return match === null ? '' : match[1]
})()

/** Every element the tree produced, in visit order, as `<name>` strings. */
const rendered = []
/** The same visits with their props, so a button's label can be asserted. */
const seen = []

/**
 * Load the shipped bundle and wire it to a fake host.
 * @returns {object} the surface component and the face it was handed.
 */
function makeSurface() {
  let definition
  const noop = () => {}
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    crypto: globalThis.crypto,
    addEventListener: noop,
    removeEventListener: noop,
    localStorage: { getItem: () => null, setItem: noop },
    document: {
      addEventListener: noop,
      removeEventListener: noop,
      querySelector: () => null,
      body: {},
      createElement: () => ({ style: {}, classList: { add: noop, remove: noop }, appendChild: noop }),
    },
    window: { __ModuleLoader__: { load: (next) => { definition = next } } },
  }
  sandbox.globalThis = sandbox
  vm.createContext(sandbox)
  vm.runInContext(CODE, sandbox)

  let depth = 0
  const reactStub = {
    Fragment: 'Fragment',
    createElement: (type, props, ...children) => {
      const name = typeof type === 'function' ? (type.name || 'anonymous') : String(type)
      rendered.push(`${'  '.repeat(depth)}<${name}>`)
      seen.push({ name, props: props ?? {}, children })
      if (typeof type !== 'function') return { type, props, children }
      depth += 1
      try {
        // A class renders through its instance, a function by being called.
        if (/^class[\s{]/.test(Function.prototype.toString.call(type))) {
          const instance = new type({ ...(props ?? {}), children })
          return typeof instance.render === 'function' ? instance.render() : null
        }
        return type({ ...(props ?? {}), children })
      } finally {
        depth -= 1
      }
    },
    cloneElement: (element) => element,
    isValidElement: (value) => value !== null && typeof value === 'object' && 'type' in value,
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, noop],
    useEffect: noop,
    useLayoutEffect: noop,
    useRef: (value) => ({ current: value }),
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
    useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
    Component: class {
      constructor(props) {
        this.props = props
        this.state = {}
      }

      setState(next) {
        this.state = { ...this.state, ...next }
      }
    },
  }
  const client = definition.factory((name) => {
    if (name === 'react') return reactStub
    if (name === 'react-dom') return { createPortal: (element) => element }
    throw new Error(`unexpected module request: ${name}`)
  })

  const record = { slots: [], effects: [] }
  const ctx = {
    effect: (callback, label) => { record.effects.push({ label, dispose: callback() }); return noop },
    inject: () => noop,
    locale: { register: () => noop, bind: (namespace) => (key) => `${namespace}.${key}` },
    slots: {
      inject: (_key, callback) => { callback(); return noop },
      register: (options, component) => { record.slots.push({ options, component }); return noop },
    },
  }
  client.apply(ctx)
  const face = record.slots[0].options.inject(SESSION)
  face.t = (key) => String(key)
  return { surface: record.slots[0].component, face, record }
}

/**
 * Render the panel with a given document state.
 * @param {object} face - injected face.
 * @param {Function} surface - the surface component.
 * @param {Function} [prepare] - mutates the store before rendering.
 * @param {object} [extras] - further slot props (the host's input projection, a
 * queue port), merged over the injected face the way the host merges them.
 * @returns {string[]} the element lines produced.
 */
function renderPanel(face, surface, prepare, extras) {
  rendered.length = 0
  seen.length = 0
  // Visibility is document state, so the panel is opened explicitly here.
  face.clipStore.setPanelOpen(true)
  if (prepare !== undefined) prepare(face)
  surface(extras === undefined ? face : { ...face, ...extras })
  return [...rendered]
}

/** The host's `InputState` projection, with the given queue. */
function inputStateWith(queue) {
  return { draft: '', attachmentIds: [], draftRev: 0, phase: 'plain', occurrences: [], queue }
}

test('the panel renders with the batch picker and rows, for every schedule state', () => {
  const { surface, face } = makeSurface()
  const states = [
    ['an empty batch', undefined],
    ['three pending entries', (target) => {
      for (const text of ['一', '二', '三']) target.clipStore.addItem(text, SESSION)
    }],
    ['a batch armed for one time', (target) => {
      const batchId = target.clipStore.activeBatch(SESSION).id
      target.clipStore.scheduleBatch(batchId, Date.now() + 600000)
    }],
    ['a batch whose single row is armed', (target) => {
      const item = target.clipStore.getSnapshot().items[0]
      target.clipStore.scheduleItem(item.id, Date.now() + 300000)
    }],
  ]
  for (const [label, prepare] of states) {
    const lines = renderPanel(face, surface, prepare)
    assert.ok(lines.some((line) => line.includes('<ClipPanel>')), `${label}: the panel must render`)
    assert.equal(
      lines.filter((line) => line.includes('<SurfaceBoundary>')).length,
      1,
      `${label}: nothing may fall through to the error boundary`,
    )
  }
  const rows = renderPanel(face, surface)
  assert.equal(rows.filter((line) => line.includes('<ClipRow>')).length, 3, 'every entry renders a row')
})

test('the armed batch button is sized by its label, never clipped by the icon box', () => {
  // The button is a 24 px icon box until it is armed, and then it holds "⏰ 11:06".
  // A fixed width there spills the clock over the panel's border, which is exactly
  // what shipped once — so the rule that widens it is part of the contract.
  const armed = CSS_TEXT.match(/\.pc-batch-schedule\.is-armed\s*\{([^}]*)\}/)
  assert.ok(armed !== null, 'the armed state has a rule of its own')
  assert.match(armed[1], /width:\s*auto/, 'the armed button grows to fit the clock')
  assert.match(armed[1], /padding/, 'and keeps padding so the text is not against the edge')

  const base = CSS_TEXT.match(/\.pc-batch-schedule\s*\{([^}]*)\}/)
  assert.ok(base !== null, 'the batch button has its own base rule')
  assert.match(base[1], /white-space:\s*nowrap/, 'the clock is never broken across lines')
  assert.match(base[1], /flex:\s*0\s+0\s+auto/, 'a narrow header may not squeeze the button')

  const row = CSS_TEXT.match(/\.pc-sched-badge\s*\{([^}]*)\}/)
  assert.ok(row !== null, 'a row badge has a rule')
  assert.doesNotMatch(row[1], /flex:\s*0\s+0\s+auto/, 'a row badge shrinks instead of pushing the row wider')
  assert.match(row[1], /text-overflow:\s*ellipsis/, 'and truncates when the panel is narrow')
})

test('the batch schedule button is rendered in the header, armed and unarmed', () => {
  const { surface, face } = makeSurface()
  const at = new Date(2026, 11, 15, 9, 30).getTime()
  face.clipStore.addItem('一', SESSION)
  const batchId = face.clipStore.activeBatch(SESSION).id

  /** The header's batch button: the one icon button carrying the batch class. */
  const batchButtons = () => seen
    .filter((entry) => entry.name === 'button')
    .filter((entry) => String(entry.props.className ?? '').includes('pc-batch-schedule'))

  renderPanel(face, surface)
  const unarmed = batchButtons()
  assert.equal(unarmed.length, 1, 'exactly one icon button sits in the header')
  assert.deepEqual(unarmed[0].children, ['\u23f0\ufe0e'], 'unarmed: a bare clock, in text presentation')
  assert.equal(unarmed[0].props.title, 'panel.scheduleBatch')

  // No translation is available in the bundle test, so the armed label is the
  // clock itself: `⏰︎ 09:30`.
  face.clipStore.scheduleBatch(batchId, at)
  renderPanel(face, surface)
  const armed = batchButtons()
  assert.equal(armed.length, 1)
  assert.deepEqual(armed[0].children, ['\u23f0\ufe0e 09:30'], 'armed: the minute it will go out')
  assert.equal(armed[0].props.title, 'panel.unscheduleBatch')
  assert.ok(String(armed[0].props.className).includes('is-armed'), 'armed state is visible')
})

test('an unnamed batch is numbered by its position, and a renamed batch keeps its own name', () => {
  const { surface, face } = makeSurface()
  // The host's `t` fills `{placeholders}`; this stub echoes the params so the
  // label a chip shows can be asserted without loading the locale files.
  face.t = (key, params) => (params === undefined ? String(key) : `${key}:${JSON.stringify(params)}`)

  /** The visible text child of every batch chip, in list order. */
  const chipLabels = () => seen
    .filter((entry) => entry.name === 'button')
    .filter((entry) => String(entry.props.className ?? '').includes('pc-chip-label'))
    .map((entry) => entry.children[0])

  // The default batch is created the first time this session stashes something.
  face.clipStore.addItem('一', SESSION)
  renderPanel(face, surface)
  assert.deepEqual(
    chipLabels(),
    ['panel.defaultBatch:{"index":1}'],
    'the batch created on first use is 批次1, never "untitled"',
  )

  face.clipStore.createBatch(SESSION)
  renderPanel(face, surface)
  assert.deepEqual(
    chipLabels(),
    ['panel.defaultBatch:{"index":1}', 'panel.defaultBatch:{"index":2}'],
    'a second unnamed batch counts up in place',
  )

  const second = face.clipStore.batches(SESSION)[1]
  face.clipStore.renameBatch(second.id, '发布')
  renderPanel(face, surface)
  assert.deepEqual(
    chipLabels(),
    ['panel.defaultBatch:{"index":1}', '发布'],
    'a renamed batch shows its own name, the unnamed one keeps its number',
  )
})

test('a picture is drawn as a thumbnail, a file as a chip, and one picker takes both', () => {
  const { surface, face } = makeSurface()
  const picture = { id: 'img1', mediaType: 'image/png', data: 'QUJD', name: 'chart.png', width: 640, height: 480 }
  const file = { id: 'file-1', name: 'notes.txt', size: 2048, mediaType: 'text/plain' }
  face.clipStore.addItem('look at this', SESSION, [picture], [file])

  const lines = renderPanel(face, surface)
  assert.ok(lines.some((line) => line.includes('<ClipRow>')), 'the entry still renders as a row')

  const images = seen.filter((entry) => entry.name === 'img')
  assert.equal(images.length, 1, 'one picture, one <img>')
  assert.equal(images[0].props.src, 'data:image/png;base64,QUJD')
  assert.equal(images[0].props.alt, 'chart.png')
  assert.equal(images[0].props.loading, 'lazy', 'a long clipboard does not decode every thumbnail at once')

  const removeButtons = seen.filter((entry) => String(entry.props.className ?? '') === 'pc-thumb-x')
  assert.equal(removeButtons.length, 1, 'a pending entry can drop its picture')

  // The file is a chip: its name and size, no bytes decoded and no thumbnail.
  const chips = seen.filter((entry) => String(entry.props.className ?? '') === 'pc-file')
  assert.equal(chips.length, 1, 'one file, one chip')
  assert.ok(chips[0].props.title.includes('notes.txt'), 'the chip names the file')
  assert.ok(chips[0].props.title.includes('2 KB'), 'and its size')

  const chipNames = seen.filter((entry) => String(entry.props.className ?? '') === 'pc-file-name')
  assert.deepEqual(chipNames[0].children, ['notes.txt'])
  const chipSizes = seen.filter((entry) => String(entry.props.className ?? '') === 'pc-file-size')
  assert.deepEqual(chipSizes[0].children, ['2 KB'])
  const chipRemove = seen.filter((entry) => String(entry.props.className ?? '') === 'pc-file-x')
  assert.equal(chipRemove.length, 1, 'and it can be dropped on its own')
  assert.equal(chipRemove[0].props['aria-label'], 'panel.removeFile')

  const pickers = seen.filter((entry) => entry.name === 'input' && entry.props.type === 'file')
  assert.equal(pickers.length, 1, 'the add box has exactly one file input')
  assert.equal('accept' in pickers[0].props, false, 'any file is allowed, exactly like the composer picker')
  assert.equal(pickers[0].props.multiple, true)

  // The picker lives inside a label, so no button and no id plumbing is needed.
  const labels = seen.filter((entry) => entry.name === 'label')
  assert.equal(labels.length >= 1, true)
  const pickLabel = labels.find((entry) => entry.props.title === 'panel.addFilesHint')
  assert.notEqual(pickLabel, undefined, 'the picker label carries the hint title')
  assert.equal(pickLabel.children[1], 'panel.addFiles', 'the label says "file", not "image"')
})

test('picking a file keeps it: the live FileList is snapshotted before the input resets', async () => {
  const { surface, face } = makeSurface()
  renderPanel(face, surface)
  const picker = seen.find((entry) => entry.name === 'input' && entry.props.type === 'file')

  // A browser `<input type=file>`: setting `value = ''` EMPTIES `files` in place
  // (it is a live FileList). Resetting the input before reading the list — which
  // is what this handler used to do — made picking a file silently do nothing.
  const live = { 0: { name: 'notes.txt', size: 5, type: 'text/plain' }, length: 1 }
  let value = 'C:\\fakepath\\notes.txt'
  const input = {
    get files() { return live },
    get value() { return value },
    set value(next) {
      value = next
      if (next === '') { delete live[0]; live.length = 0 }
    },
  }
  picker.props.onChange({ target: input })
  await new Promise((resolve) => setTimeout(resolve, 60))

  assert.equal(input.value, '', 'the input is still reset, so the same file can be picked again')
  const kept = await face.clipFiles.keys()
  assert.equal(kept.length, 1, 'and the bytes were taken before the reset emptied the list')
})

test('the long-paste preference is shown in the footer and can be switched back', () => {
  const { surface, face } = makeSurface()
  /** The footer's preference button: the one mini button in the panel. */
  const prefButton = () => seen
    .filter((entry) => entry.name === 'button')
    .filter((entry) => String(entry.props.className ?? '').includes('pc-btn-mini'))

  renderPanel(face, surface)
  const asking = prefButton()
  assert.equal(asking.length, 1, 'one control, in the add-row footer')
  assert.deepEqual(asking[0].children, ['panel.pastePrefAsk'])
  assert.equal(asking[0].props.title, 'panel.pastePrefHint')

  // Clicking it switches to "stash long pastes"; the stored preference says so,
  // and the label now reads the other way round.
  asking[0].props.onClick()
  assert.equal(JSON.parse(face.clipStore.toJSON()).paste.mode, 'clip')
  renderPanel(face, surface)
  const stashing = prefButton()
  assert.deepEqual(stashing[0].children, ['panel.pastePrefClip'])
  assert.ok(String(stashing[0].props['aria-label']).includes('panel.pastePrefClip'))

  stashing[0].props.onClick()
  assert.equal(JSON.parse(face.clipStore.toJSON()).paste.mode, 'ask', 'and clicking again asks again')
})

test('the footer wraps instead of pushing its controls past the panel edge', () => {
  const footer = CSS_TEXT.match(/\.pc-footer\s*\{([^}]*)\}/)
  assert.ok(footer !== null, 'the footer has its own rule')
  assert.match(footer[1], /flex-wrap:\s*wrap/, 'a narrow panel wraps the row instead of overflowing')
})

test('a caption-less entry renders its picture and no empty text line', () => {
  const { surface, face } = makeSurface()
  face.clipStore.addItem('', SESSION, [{ id: 'img2', mediaType: 'image/jpeg', data: 'QUJD' }])
  renderPanel(face, surface)
  const texts = seen.filter((entry) => String(entry.props.className ?? '').startsWith('pc-text'))
  assert.equal(texts.length, 0, 'an empty caption draws no text element at all')
  assert.equal(seen.filter((entry) => entry.name === 'img').length, 1)
})

test('the panel scrolls its body instead of clipping a long list', () => {
  // The panel clips: nothing inside may spill past its rounded box.
  const panel = CSS_TEXT.match(/\.pc-panel\s*\{([^}]*)\}/)
  assert.ok(panel !== null, 'the panel has its own rule')
  assert.match(panel[1], /overflow:\s*hidden/, 'the panel box is closed')

  // The body is the one scroller, and it is allowed to shrink in a flex column —
  // without min-height: 0 it measures as its content and never scrolls.
  const body = CSS_TEXT.match(/\.pc-body\s*\{([^}]*)\}/)
  assert.ok(body !== null, 'the scrolling body has its own rule')
  assert.match(body[1], /overflow-y:\s*auto/, 'a long list scrolls with the wheel')
  assert.match(body[1], /min-height:\s*0/, 'and the flex child is allowed to shrink')
  assert.match(body[1], /flex:\s*1\s+1\s+auto/, 'it takes the height the panel gives it')
  assert.match(body[1], /overscroll-behavior:\s*contain/, 'reaching the end does not scroll the page behind')

  // No nested scroller: children keep their height and the inner list stops
  // scrolling itself, so a shrinking row list cannot cut its own last row.
  const child = CSS_TEXT.match(/\.pc-body\s*>\s*\*\s*\{([^}]*)\}/)
  assert.ok(child !== null, 'the body pins its children')
  assert.match(child[1], /flex:\s*0\s+0\s+auto/, 'children never shrink inside the scrolling body')
  const inner = CSS_TEXT.match(/\.pc-body\s+\.pc-list\s*\{([^}]*)\}/)
  assert.ok(inner !== null, 'the inner list stops scrolling itself')
  assert.match(inner[1], /overflow:\s*visible/)

  // The resize grip sits inside the corner it is drawn in.
  const grip = CSS_TEXT.match(/\.pc-resize\s*\{([^}]*)\}/)
  assert.ok(grip !== null, 'the resize grip has its own rule')
  assert.match(grip[1], /position:\s*absolute/, 'anchored to the panel')
  assert.match(grip[1], /cursor:\s*nwse-resize/, 'and says it can be dragged')
  assert.match(grip[1], /touch-action:\s*none/, 'a drag is not a browser gesture')
})

test('expanding a long sent bucket cannot crush the batch row', () => {
  // The panel is a max-height flex column and its children default to
  // flex-shrink: 1. `.pc-batches` hides its overflow, which gives it a zero
  // automatic minimum, so dozens of sent rows used to shrink that row down to
  // a sliver and cut the active batch chip in half. Only the body may give up
  // height; every sibling keeps its natural size and the body scrolls.
  const pinned = CSS_TEXT.match(/\.pc-panel\s*>\s*:not\(\.pc-body\)\s*\{([^}]*)\}/)
  assert.ok(pinned !== null, 'the panel pins every direct child except the body')
  assert.match(pinned[1], /flex:\s*0\s+0\s+auto/, 'so the batch row cannot shrink at the panel ceiling')
  const body = CSS_TEXT.match(/\.pc-body\s*\{([^}]*)\}/)
  assert.ok(body !== null, 'the scrolling body still has its rule')
  assert.match(body[1], /flex:\s*1\s+1\s+auto/, 'and the body is the child that takes the shrink')
})

test('the scrolling body opts out of browser scroll anchoring while rows reorder', () => {
  // A drag inserts and moves rows inside `.pc-body` while it is scrolled.
  // Chromium's scroll anchoring reacts to those DOM moves by changing scrollTop
  // behind the drag loop's back (observed: 92 -> 0 mid auto-scroll). The loop
  // then sees no change, skips applyDrag and the lifted tall row stays one slot
  // short until the pointer moves again. The body is the only scroller while
  // dragging, so disabling anchoring there keeps scrollTop owned by the loop.
  const body = CSS_TEXT.match(/\.pc-body\s*\{([^}]*)\}/)
  assert.ok(body !== null, 'the scrolling body has its own rule')
  assert.match(body[1], /overflow-anchor:\s*none/, 'row reorders during a drag must not move the scroll position')
})

test('the resize grip is rendered, and double-clicking it forgets the size', () => {
  const { surface, face } = makeSurface()
  renderPanel(face, surface)
  const grips = seen.filter((entry) => String(entry.props.className ?? '') === 'pc-resize')
  assert.equal(grips.length, 1, 'exactly one grip in the panel corner')
  assert.equal(grips[0].props['aria-label'], 'panel.resize')
  assert.equal(typeof grips[0].props.onPointerDown, 'function', 'dragging it resizes the panel')
  assert.equal(typeof grips[0].props.onDoubleClick, 'function', 'double-clicking resets it')

  face.clipStore.setPanelSize(520, 480)
  renderPanel(face, surface)
  const sized = seen.filter((entry) => String(entry.props.className ?? '') === 'pc-resize')[0]
  sized.props.onDoubleClick()
  const panel = face.clipStore.getSnapshot().panel
  assert.equal(panel.w, null, 'the stored width is forgotten')
  assert.equal(panel.h, null, 'and the stored height with it')
})

test('a stored panel size is applied as width and an explicit height', () => {
  const { surface, face } = makeSurface()
  face.clipStore.setPanelSize(600, 300)
  renderPanel(face, surface)
  const panel = seen.find((entry) => String(entry.props.className ?? '') === 'pc-panel')
  assert.equal(panel.props.style.width, '600px')
  assert.equal(panel.props.style.maxHeight, '300px', 'the dragged height is used exactly as given')
  assert.equal(panel.props.style.height, '300px', 'and actually fixes the panel height, so a vertical drag can grow it')
})

test('the picture styles keep every overlay inside its own box', () => {
  const thumb = CSS_TEXT.match(/\.pc-thumb\s*\{([^}]*)\}/)
  assert.ok(thumb !== null, 'a thumbnail has its own rule')
  assert.match(thumb[1], /overflow:\s*hidden/, 'the picture is cropped to the tile')
  assert.match(thumb[1], /box-sizing:\s*border-box/)

  const close = CSS_TEXT.match(/\.pc-thumb-x\s*\{([^}]*)\}/)
  assert.ok(close !== null, 'the remove button has its own rule')
  assert.match(close[1], /position:\s*absolute/, 'it sits on the tile...')
  assert.match(close[1], /right:\s*2px|top:\s*2px/, '...inside its edges, so nothing spills')

  const preview = CSS_TEXT.match(/\.pc-preview-backdrop\s*\{([^}]*)\}/)
  assert.ok(preview !== null, 'the zoom overlay has its own rule')
  assert.match(preview[1], /position:\s*fixed/)
  assert.match(preview[1], /inset:\s*0/)
})

/** The two shapes a queued message can be projected as here. */
const QUEUE_TEXT = { id: 'q1', role: 'user', content: [{ type: 'text', text: 'first' }] }
const QUEUE_WITH_FILE = {
  id: 'q2',
  role: 'user',
  content: [{ type: 'text', text: 'with a file' }, { type: 'file', receiptId: 'r1' }],
}

/** A queue port that records removals; `edit` exists because the section asks. */
function queuePort(removes, answer = { ok: true }) {
  return {
    edit: async () => ({ ok: true }),
    remove: async (sessionId, itemId) => {
      removes.push({ sessionId, itemId })
      return answer
    },
  }
}

test('each queued row can go back to the clipboard, and a row with a file cannot', () => {
  const { surface, face } = makeSurface()
  const removes = []
  const extras = {
    hostQueue: queuePort(removes),
    useInput: (selector) => selector(inputStateWith([QUEUE_TEXT, QUEUE_WITH_FILE])),
  }
  renderPanel(face, surface, undefined, extras)

  const stashButtons = seen
    .filter((entry) => entry.name === 'button')
    .filter((entry) => String(entry.props.className ?? '').includes('pc-queue-stash'))
  assert.equal(stashButtons.length, 2, 'one way back per row')
  assert.deepEqual(stashButtons[0].children, ['↺'])
  assert.equal(stashButtons[0].props.title, 'queue.toStash')
  assert.equal(stashButtons[0].props.disabled, false)
  assert.equal(stashButtons[1].props.disabled, true, 'a row whose content cannot be rebuilt is not offered')
  assert.equal(stashButtons[1].props.title, 'queue.reasonFiles', 'and says why')

  // The edit button of the same row explains itself in new words: a picture is
  // movable now, a file is not.
  const editButtons = seen
    .filter((entry) => entry.name === 'button')
    .filter((entry) => String(entry.props.className ?? '') === 'pc-btn pc-btn-icon')
    .filter((entry) => entry.props['aria-label'] === 'queue.edit')
  assert.equal(editButtons.length, 2)
  assert.equal(editButtons[1].props.title, 'queue.editBlocked')
})

test('clicking the way back removes the row from the host and stores it', async () => {
  const { surface, face } = makeSurface()
  const removes = []
  const extras = {
    hostQueue: queuePort(removes),
    useInput: (selector) => selector(inputStateWith([QUEUE_TEXT])),
  }
  renderPanel(face, surface, undefined, extras)
  const stashButton = seen
    .filter((entry) => entry.name === 'button')
    .find((entry) => String(entry.props.className ?? '').includes('pc-queue-stash'))
  assert.notEqual(stashButton, undefined)

  stashButton.props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 20))

  assert.deepEqual(removes, [{ sessionId: SESSION, itemId: 'q1' }], 'the host is asked to drop the occurrence')
  const items = face.clipStore.items(SESSION)
  assert.equal(items.length, 1, 'and its content is now a clipboard entry')
  assert.equal(items[0].text, 'first')
  assert.equal(items[0].status, 'pending', 'stashed, not sent: nothing left the browser')
})

test('one button moves every row that can come back, in queue order', async () => {
  const { surface, face } = makeSurface()
  const removes = []
  const extras = {
    hostQueue: queuePort(removes),
    useInput: (selector) => selector(inputStateWith([
      QUEUE_TEXT,
      QUEUE_WITH_FILE,
      { id: 'q3', role: 'user', content: [{ type: 'text', text: 'third' }] },
    ])),
  }
  renderPanel(face, surface, undefined, extras)
  const allButton = seen
    .filter((entry) => entry.name === 'button')
    .find((entry) => String(entry.props.className ?? '').includes('pc-queue-all'))
  assert.notEqual(allButton, undefined, 'the section header carries the bulk action')
  assert.deepEqual(allButton.children, ['queue.toStashAll'])
  assert.equal(allButton.props.disabled, false)

  allButton.props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 20))

  assert.deepEqual(removes.map((call) => call.itemId), ['q1', 'q3'], 'the row carrying a file is skipped, never removed')
  // `Array.from` in this realm: `items()` answers an array owned by the vm the
  // bundle runs in, and `deepEqual` refuses a foreign Array prototype.
  const stashed = Array.from(face.clipStore.items(SESSION), (item) => item.text)
  assert.deepEqual(stashed, ['first', 'third'], 'queue order is kept')
})

test('an empty batch disables every send control and shows the empty notice', () => {
  const { surface, face } = makeSurface()
  renderPanel(face, surface)

  const badge = seen.find((entry) => String(entry.props.className ?? '') === 'pc-badge')
  assert.deepEqual(badge.children, ['0'], 'the header count starts at zero')

  const sendBatch = seen.find((entry) => entry.name === 'button' && entry.children[0] === 'panel.sendBatch')
  assert.notEqual(sendBatch, undefined, 'the batch send button is rendered')
  assert.equal(sendBatch.props.disabled, true, 'nothing to send: the batch send button is off')
  const batchSchedule = seen.find((entry) => String(entry.props.className ?? '').includes('pc-batch-schedule'))
  assert.equal(batchSchedule.props.disabled, true, 'and so is the batch schedule button')
  const sendAll = seen.find((entry) => String(entry.props.className ?? '').includes('pc-btn-wide'))
  assert.equal(sendAll.props.disabled, true, 'no other batch has anything to send either')
  assert.deepEqual(sendAll.children, ['panel.sendAll'])
  const add = seen.find((entry) => entry.name === 'button' && entry.children[0] === 'panel.add')
  assert.notEqual(add, undefined, 'the footer add button is rendered')
  assert.equal(add.props.disabled, true, 'an empty draft cannot be added')

  const empty = seen.find((entry) => String(entry.props.className ?? '') === 'pc-empty')
  assert.notEqual(empty, undefined, 'the body explains that nothing is stashed')
  assert.deepEqual(empty.children, ['panel.empty'])
  assert.equal(seen.filter((entry) => entry.name === 'ClipRow').length, 0, 'no row is rendered')
  assert.equal(seen.some((entry) => String(entry.props.className ?? '').startsWith('pc-list')), false, 'no list is rendered')
  assert.equal(seen.some((entry) => String(entry.props.className ?? '') === 'pc-sent'), false, 'and no sent section')
})

test('a running send turns the header button into Stop and locks the row and batch controls', () => {
  const { surface, face } = makeSurface()
  face.clipStore.addItem('一', SESSION)
  face.clipStore.addItem('二', SESSION)
  const stops = []
  const busyDriver = {
    subscribe: () => () => {},
    getSnapshot: () => ({ active: true, currentId: null, stopRequested: false }),
    requestStop: () => { stops.push('stop') },
  }
  renderPanel(face, surface, undefined, { clipDriver: busyDriver })

  const stop = seen.find((entry) => entry.name === 'button' && entry.children[0] === 'panel.stop')
  assert.notEqual(stop, undefined, 'the primary header button reads Stop while the run is active')
  assert.equal(stop.props.disabled, false, 'and the Stop button stays clickable, or no click could ever reach requestStop')
  stop.props.onClick()
  assert.deepEqual(stops, ['stop'], 'the header path asks the driver to stop the run')

  const sendAll = seen.find((entry) => String(entry.props.className ?? '').includes('pc-btn-wide'))
  assert.deepEqual(sendAll.children, ['panel.sending'], 'the all-batches button reports the run')
  assert.equal(sendAll.props.disabled, true, 'the footer stays a status line while the header Stop is the way out')

  const batchSchedule = seen.find((entry) => String(entry.props.className ?? '').includes('pc-batch-schedule'))
  assert.equal(batchSchedule.props.disabled, true, 'a batch cannot be armed mid-send')
  const deleteBatch = seen.find((entry) => entry.name === 'button' && entry.props.title === 'panel.deleteBatch')
  assert.equal(deleteBatch.props.disabled, true, 'the active batch cannot be deleted mid-send')

  for (const label of ['panel.edit', 'panel.schedule', 'panel.sendOne', 'panel.delete']) {
    const buttons = seen.filter((entry) => entry.name === 'button' && entry.props['aria-label'] === label)
    assert.equal(buttons.length, 2, `every row keeps its ${label} button while sending`)
    assert.ok(buttons.every((entry) => entry.props.disabled === true), `${label} is disabled for every row`)
  }
  assert.equal(seen.filter((entry) => String(entry.props.className ?? '') === 'pc-grip').length, 0, 'rows cannot be dragged mid-send')
})

test('a queued message section stays read-only without a queue port and vanishes with an empty queue', () => {
  const { surface, face } = makeSurface()
  // An older face carries no `hostQueue` port at all: the projection is still
  // there, so the section renders, but nothing in it may be acted on.
  renderPanel(face, surface, undefined, {
    hostQueue: undefined,
    useInput: (selector) => selector(inputStateWith([QUEUE_TEXT])),
  })

  assert.notEqual(
    seen.find((entry) => String(entry.props.className ?? '') === 'pc-queue'),
    undefined,
    'the queue is still listed so the user can see it',
  )
  const note = seen.find((entry) => String(entry.props.className ?? '') === 'pc-queue-note')
  assert.deepEqual(note.children, ['queue.reasonUnavailable'], 'the section says the host cannot be changed here')

  const bulk = seen.find((entry) => String(entry.props.className ?? '').includes('pc-queue-all'))
  assert.equal(bulk.props.disabled, true, 'no bulk move without a port')
  assert.equal(bulk.props.title, 'queue.toStashAllHint')
  const stash = seen.find((entry) => String(entry.props.className ?? '').includes('pc-queue-stash'))
  assert.equal(stash.props.disabled, true, 'a single row cannot be moved back either')
  assert.equal(stash.props.title, 'queue.toStash')
  const edit = seen.find((entry) => entry.name === 'button' && entry.props['aria-label'] === 'queue.edit')
  assert.equal(edit.props.disabled, true, 'the row cannot be edited without a port')
  assert.equal(edit.props.title, 'queue.edit')
  const remove = seen.find((entry) => entry.name === 'button' && entry.props['aria-label'] === 'queue.remove')
  assert.equal(remove.props.disabled, true, 'the row cannot be removed without a port')
  const counted = seen.find((entry) => String(entry.props.className ?? '') === 'pc-tiny' && entry.children[0] === 'panel.queued 1')
  assert.notEqual(counted, undefined, 'the footer still counts the queued messages')

  renderPanel(face, surface, undefined, { useInput: (selector) => selector(inputStateWith([])) })
  assert.equal(seen.some((entry) => String(entry.props.className ?? '') === 'pc-queue'), false, 'an empty queue draws no section at all')
  assert.equal(
    seen.some((entry) => String(entry.props.className ?? '') === 'pc-tiny' && entry.children[0] === 'panel.queued 0'),
    false,
    'and the footer does not count zero',
  )

  renderPanel(face, surface)
  assert.equal(
    seen.some((entry) => String(entry.props.className ?? '') === 'pc-queue'),
    false,
    'a face without the input projection draws no queue section',
  )
})

test('a sent entry moves into the collapsed sent section, out of the pending list', () => {
  const { surface, face } = makeSurface()
  const first = face.clipStore.addItem('one', SESSION)
  face.clipStore.addItem('two', SESSION)
  face.clipStore.setItemStatus(first, 'sent')
  renderPanel(face, surface)

  const badge = seen.find((entry) => String(entry.props.className ?? '') === 'pc-badge')
  assert.deepEqual(badge.children, ['1'], 'the pending count ignores the sent entry')

  const rows = seen.filter((entry) => entry.name === 'ClipRow')
  assert.equal(rows.length, 1, 'only the pending entry is listed as a row')
  assert.equal(rows[0].props.item.text, 'two')
  assert.equal(
    seen.some((entry) => String(entry.props.className ?? '').includes('pc-list-sent')),
    false,
    'the sent bucket starts collapsed',
  )

  const head = seen.find((entry) => String(entry.props.className ?? '') === 'pc-sent-head')
  assert.notEqual(head, undefined, 'the collapsed section has a header button')
  assert.equal(head.props.type, 'button')
  assert.equal(head.props['aria-expanded'], false, 'and announces itself as collapsed')
  assert.equal(typeof head.props.onClick, 'function', 'clicking it toggles the bucket')
  const arrow = head.children.find((child) => child?.props?.className === 'pc-sent-arrow')
  assert.deepEqual(arrow.children, ['▸'], 'the arrow points at the hidden bucket')
  assert.equal(arrow.props['aria-hidden'], true)
  const title = head.children.find((child) => child !== arrow)
  assert.deepEqual(title.children, ['panel.sentSection（1）'], 'the header counts what it hides')
})

test('a failed entry shows its failure status and localized reason banner', () => {
  const { surface, face } = makeSurface()
  const id = face.clipStore.addItem('will fail', SESSION)
  face.clipStore.setItemStatus(id, 'failed', 'timeout')
  renderPanel(face, surface)

  const row = seen.find((entry) => entry.name === 'div' && String(entry.props.className ?? '').split(' ').includes('pc-row'))
  assert.notEqual(row, undefined, 'the failed entry is still listed as a row')
  assert.ok(String(row.props.className).split(' ').includes('is-failed'), 'the row is marked as failed')

  const status = seen.find((entry) => String(entry.props.className ?? '').startsWith('pc-status'))
  assert.deepEqual(status.children, ['panel.statusFailed'], 'the status chip names the failure')
  assert.equal(status.props.className, 'pc-status is-failed', 'and carries its class')

  const banner = seen.find((entry) => String(entry.props.className ?? '') === 'pc-error')
  assert.notEqual(banner, undefined, 'the reason is shown next to the entry')
  assert.deepEqual(banner.children, ['panel.timeout'], 'the reason is localized through the panel key')
})

test('the drag handle moves a row with the arrow keys and ignores other keys', () => {
  const { surface, face } = makeSurface()
  const first = face.clipStore.addItem('a', SESSION)
  const second = face.clipStore.addItem('b', SESSION)
  const third = face.clipStore.addItem('c', SESSION)

  const grips = () => seen.filter((entry) => String(entry.props.className ?? '') === 'pc-grip')
  const rowIds = () => seen
    .filter((entry) => entry.name === 'div' && typeof entry.props['data-item-id'] === 'string')
    .map((entry) => entry.props['data-item-id'])

  renderPanel(face, surface)
  const handles = grips()
  assert.equal(handles.length, 3, 'every pending row has a drag handle')
  assert.equal(handles[0].props.role, 'button')
  assert.equal(handles[0].props.title, 'panel.dragHint')
  assert.equal(handles[0].props['aria-label'], 'panel.reorder')
  assert.equal(typeof handles[0].props.onPointerDown, 'function', 'the pointer gesture is armed')
  assert.deepEqual(rowIds(), [first, second, third])

  handles[0].props.onKeyDown({ key: 'ArrowDown', preventDefault() {} })
  renderPanel(face, surface)
  assert.deepEqual(rowIds(), [second, first, third], 'ArrowDown moves the row one place down')

  // The moved row is now second; its own handle moves it back up.
  grips()[1].props.onKeyDown({ key: 'ArrowUp', preventDefault() {} })
  renderPanel(face, surface)
  assert.deepEqual(rowIds(), [first, second, third], 'ArrowUp moves it back where it was')

  let prevented = false
  grips()[0].props.onKeyDown({ key: 'Enter', preventDefault: () => { prevented = true } })
  renderPanel(face, surface)
  assert.deepEqual(rowIds(), [first, second, third], 'any other key leaves the order alone')
  assert.equal(prevented, false, 'and is not swallowed')
})

test('header, row and send-all buttons hand the right entries to the driver', () => {
  const { surface, face } = makeSurface()
  const first = face.clipStore.addItem('A', SESSION)
  const second = face.clipStore.addItem('B', SESSION)
  const batch1 = face.clipStore.activeBatch(SESSION).id
  face.clipStore.createBatch(SESSION)
  const third = face.clipStore.addItem('C', SESSION)
  face.clipStore.setActiveBatch(batch1)

  const calls = []
  const fakeDriver = {
    subscribe: () => () => {},
    getSnapshot: () => ({ active: false, currentId: null, stopRequested: false }),
    sendItems: (ids) => { calls.push(Array.from(ids)); return Promise.resolve() },
    requestStop: () => {},
  }
  renderPanel(face, surface, undefined, { clipDriver: fakeDriver })

  const rows = seen.filter((entry) => entry.name === 'div' && entry.props['data-item-id'] !== undefined)
  assert.deepEqual(rows.map((entry) => entry.props['data-item-id']), [first, second], 'only the active batch is listed')
  const badge = seen.find((entry) => entry.props.className === 'pc-badge')
  assert.deepEqual(badge.children, ['3'], 'the header badge counts every pending entry in this session')

  const sendOne = seen.filter((entry) => entry.name === 'button' && entry.props['aria-label'] === 'panel.sendOne')
  assert.equal(sendOne.length, 2)
  sendOne[0].props.onClick()
  assert.deepEqual(calls, [[first]], 'the row button sends only that row')

  const sendBatch = seen.find((entry) => entry.name === 'button' && entry.children[0] === 'panel.sendBatch')
  assert.equal(sendBatch.props.disabled, false)
  sendBatch.props.onClick()
  assert.deepEqual(calls[1], [first, second], 'the header button sends the active batch in row order')

  const sendAll = seen.find((entry) => String(entry.props.className ?? '').includes('pc-btn-wide'))
  assert.equal(sendAll.props.disabled, false, 'another batch has pending entries, so send-all is available')
  sendAll.props.onClick()
  assert.deepEqual(calls[2], [first, second, third], 'send-all walks every batch in batch order')
})

test('an empty active batch with another batch pending disables only the batch-scoped send controls', () => {
  const { surface, face } = makeSurface()
  const first = face.clipStore.addItem('A', SESSION)
  face.clipStore.createBatch(SESSION)
  assert.equal(face.clipStore.items(SESSION).length, 0, 'the newly created active batch is empty')
  const calls = []
  const fakeDriver = {
    subscribe: () => () => {},
    getSnapshot: () => ({ active: false, currentId: null, stopRequested: false }),
    sendItems: (ids) => { calls.push(Array.from(ids)); return Promise.resolve() },
    requestStop: () => {},
  }
  renderPanel(face, surface, undefined, { clipDriver: fakeDriver })

  const badge = seen.find((entry) => String(entry.props.className ?? '') === 'pc-badge')
  assert.deepEqual(badge.children, ['1'], 'the badge still counts the pending entry in the other batch')
  assert.equal(seen.some((entry) => entry.props['data-item-id'] !== undefined), false, 'no row is rendered in the empty active batch')
  const empty = seen.find((entry) => String(entry.props.className ?? '') === 'pc-empty')
  assert.notEqual(empty, undefined, 'the empty notice explains the empty active batch')

  const sendBatch = seen.find((entry) => entry.name === 'button' && entry.children[0] === 'panel.sendBatch')
  assert.equal(sendBatch.props.disabled, true, 'an empty active batch cannot be sent, even though another batch has work')
  const batchSchedule = seen.find((entry) => String(entry.props.className ?? '').includes('pc-batch-schedule'))
  assert.equal(batchSchedule.props.disabled, true, 'and there is nothing in the active batch to schedule')
  const sendAll = seen.find((entry) => String(entry.props.className ?? '').includes('pc-btn-wide'))
  assert.equal(sendAll.props.disabled, false, 'send-all is still available for the other batch')
  sendAll.props.onClick()
  assert.deepEqual(calls, [[first]], 'send-all reaches the pending entry in the other batch')
})

test('batch chips switch the list, + creates a batch, and deleting the active batch falls back', () => {
  const { surface, face } = makeSurface()
  const first = face.clipStore.addItem('A', SESSION)
  const batch1 = face.clipStore.activeBatch(SESSION).id
  const batch2 = face.clipStore.createBatch(SESSION)
  const second = face.clipStore.addItem('B', SESSION)
  face.clipStore.setActiveBatch(batch1)
  const rowIds = () => seen
    .filter((entry) => entry.name === 'div' && entry.props['data-item-id'] !== undefined)
    .map((entry) => entry.props['data-item-id'])
  const chipLabels = () => seen.filter((entry) => entry.name === 'button' && entry.props.className === 'pc-chip-label')

  renderPanel(face, surface)
  assert.equal(chipLabels().length, 2)
  assert.deepEqual(chipLabels().map((entry) => entry.props['aria-selected']), [true, false])
  assert.deepEqual(rowIds(), [first], 'the active batch owns the visible rows')
  assert.equal(seen.filter((entry) => entry.name === 'button' && entry.props['aria-label'] === 'panel.renameBatch').length, 1,
    'only the active batch offers rename')

  chipLabels()[1].props.onClick()
  assert.equal(face.clipStore.activeBatch(SESSION).id, batch2, 'clicking a chip makes that batch active')
  renderPanel(face, surface)
  assert.deepEqual(chipLabels().map((entry) => entry.props['aria-selected']), [false, true])
  assert.deepEqual(rowIds(), [second], 'and the list switches with it')

  const addChip = seen.find((entry) => entry.props.className === 'pc-chip pc-chip-add')
  assert.notEqual(addChip, undefined, 'the + chip is rendered')
  addChip.props.onClick()
  assert.equal(face.clipStore.batches(SESSION).length, 3, '+ appends a batch and makes it current')
  renderPanel(face, surface)
  assert.deepEqual(rowIds(), [], 'the new batch starts empty')
  assert.notEqual(seen.find((entry) => entry.props.className === 'pc-empty'), undefined, 'the empty notice explains the blank list')

  const deleteBatch = seen.find((entry) => entry.name === 'button' && entry.props['aria-label'] === 'panel.deleteBatch')
  assert.notEqual(deleteBatch, undefined, 'the active batch carries a delete control')
  deleteBatch.props.onClick()
  assert.equal(face.clipStore.batches(SESSION).length, 2)
  assert.equal(face.clipStore.activeBatch(SESSION).id, batch1, 'deleting the current empty batch falls back to an earlier sibling')
  renderPanel(face, surface)
  assert.deepEqual(rowIds(), [first], 'and the fallback batch is shown')
  assert.deepEqual(chipLabels().map((entry) => entry.props['aria-selected']), [true, false])
})

test('the clock buttons arm and disarm individual rows and the whole batch', () => {
  const { surface, face } = makeSurface()
  const a = face.clipStore.addItem('A', SESSION)
  const b = face.clipStore.addItem('B', SESSION)
  const batchId = face.clipStore.activeBatch(SESSION).id
  const at = new Date(2026, 11, 15, 9, 30).getTime()
  face.clipStore.scheduleBatch(batchId, at)
  const batchButton = () => seen.find((entry) => String(entry.props.className ?? '').includes('pc-batch-schedule'))
  const rowBadges = () => seen.filter((entry) => entry.props.className === 'pc-sched-badge')
  const rowClocks = (label) => seen.filter((entry) => entry.name === 'button' && entry.props['aria-label'] === label)

  renderPanel(face, surface)
  assert.deepEqual(batchButton().children, ['\u23f0\ufe0e 09:30'], 'an armed batch shows its clock')
  assert.match(String(batchButton().props.className), /is-armed/)
  assert.equal(rowBadges().length, 2, 'every armed row carries its own badge')
  assert.equal(rowClocks('panel.unschedule').length, 2)
  batchButton().props.onClick()
  assert.equal(face.clipStore.getSnapshot().items.every((item) => (item.sendAt ?? null) === null), true,
    'clicking the armed batch clock clears every schedule in the batch')
  renderPanel(face, surface)
  assert.deepEqual(batchButton().children, ['\u23f0\ufe0e'], 'the batch clock returns to its unarmed glyph')
  assert.equal(rowBadges().length, 0)

  face.clipStore.scheduleItem(a, at)
  face.clipStore.scheduleItem(b, at)
  renderPanel(face, surface)
  assert.equal(rowBadges().length, 2)
  const unschedule = rowClocks('panel.unschedule')
  assert.equal(unschedule[0].props.className, 'pc-btn pc-btn-icon is-armed')
  unschedule[0].props.onClick()
  const items = face.clipStore.getSnapshot().items
  assert.equal(items.find((item) => item.id === a).sendAt ?? null, null, 'the clicked row loses its schedule')
  assert.equal(items.find((item) => item.id === b).sendAt, at, 'the other row keeps its own schedule')
  renderPanel(face, surface)
  assert.equal(rowBadges().length, 1)
  assert.equal(rowClocks('panel.unschedule').length, 1)
  assert.equal(rowClocks('panel.schedule').length, 1)
})

test('every send failure reason is shown through its localized panel key', () => {
  const reasons = ['filesUnsupported', 'fileMissing', 'imagesUnsupported', 'sendFailed', 'noComposer', 'timeout', 'writeFailed']
  for (const reason of reasons) {
    const { surface, face } = makeSurface()
    const id = face.clipStore.addItem(`fail ${reason}`, SESSION)
    face.clipStore.setItemStatus(id, 'failed', reason)
    renderPanel(face, surface)
    const banner = seen.find((entry) => entry.props.className === 'pc-error')
    assert.notEqual(banner, undefined, `${reason}: the row shows a banner`)
    assert.deepEqual(banner.children, [`panel.${reason}`], `${reason}: localized through panel.<reason>`)
    for (const label of ['panel.edit', 'panel.schedule', 'panel.sendOne', 'panel.delete']) {
      const button = seen.find((entry) => entry.name === 'button' && entry.props['aria-label'] === label)
      assert.equal(button.props.disabled, false, `${reason}: a failed row keeps its ${label} action available`)
    }
  }
})

test('pictures beyond the first three collapse behind a +N tile and attachment removal updates the entry and its bytes', () => {
  const { surface, face } = makeSurface()
  const images = Array.from({ length: 5 }, (_unused, index) => ({
    id: `img-${index + 1}`,
    name: `pic${index + 1}.png`,
    mediaType: 'image/png',
    data: 'QUJD',
  }))
  const files = [
    { id: 'file-1', name: 'notes.txt', size: 10, mediaType: 'text/plain' },
    { id: 'file-2', name: 'data.bin', size: 20, mediaType: 'application/octet-stream' },
  ]
  const id = face.clipStore.addItem('with attachments', SESSION, images, files)
  const removed = []
  const fakeFiles = {
    put: async () => true,
    remove: (ids) => { removed.push(...(Array.isArray(ids) ? ids : [ids])); return Promise.resolve(true) },
  }
  renderPanel(face, surface, undefined, { clipFiles: fakeFiles })

  const thumbs = seen.filter((entry) => entry.props.className === 'pc-thumb')
  assert.equal(thumbs.length, 3, 'the row shows three picture buttons')
  assert.match(thumbs[0].props.title, /pic1\.png/)
  const more = seen.find((entry) => entry.props.className === 'pc-thumb-more')
  assert.notEqual(more, undefined, 'the remaining pictures are collapsed behind one tile')
  assert.deepEqual(more.children, ['+2'])
  assert.match(more.props.title, /pic4\.png/)
  assert.match(more.props.title, /pic5\.png/)
  assert.equal(seen.filter((entry) => entry.props.className === 'pc-thumb-x').length, 3)
  assert.equal(seen.filter((entry) => entry.props.className === 'pc-file-x').length, 2)

  seen.filter((entry) => entry.props.className === 'pc-thumb-x')[0].props.onClick()
  let stored = face.clipStore.getSnapshot().items.find((item) => item.id === id)
  assert.deepEqual(Array.from(stored.images, (image) => image.id), ['img-2', 'img-3', 'img-4', 'img-5'], 'the clicked picture is gone')
  seen.filter((entry) => entry.props.className === 'pc-file-x')[0].props.onClick()
  stored = face.clipStore.getSnapshot().items.find((item) => item.id === id)
  assert.deepEqual(Array.from(stored.files, (file) => file.id), ['file-2'], 'the clicked file chip is gone')
  assert.deepEqual(removed, ['file-1'], 'and its stored bytes are released immediately')

  renderPanel(face, surface, undefined, { clipFiles: fakeFiles })
  assert.equal(seen.find((entry) => entry.props.className === 'pc-thumb-more').children[0], '+1')
  assert.equal(seen.filter((entry) => entry.props.className === 'pc-file-x').length, 1)
  seen.filter((entry) => entry.props.className === 'pc-file-x')[0].props.onClick()
  stored = face.clipStore.getSnapshot().items.find((item) => item.id === id)
  assert.equal(stored.files.length, 0, 'the last file can be removed too')
  assert.deepEqual(removed, ['file-1', 'file-2'])
})

test('deleting a row or a batch forgets the file bytes its entries referenced', () => {
  const { surface, face } = makeSurface()
  const file = (id) => [{ id, name: `${id}.txt`, size: 4, mediaType: 'text/plain' }]
  const one = face.clipStore.addItem('one', SESSION, undefined, file('f1'))
  face.clipStore.createBatch(SESSION)
  face.clipStore.addItem('two', SESSION, undefined, file('f2'))
  const removed = []
  const fakeFiles = {
    remove: (ids) => { removed.push(...(Array.isArray(ids) ? ids : [ids])); return Promise.resolve(true) },
  }
  renderPanel(face, surface, undefined, { clipFiles: fakeFiles })

  const deleteBatch = seen.find((entry) => entry.name === 'button' && entry.props['aria-label'] === 'panel.deleteBatch')
  deleteBatch.props.onClick()
  assert.equal(face.clipStore.getSnapshot().items.some((item) => item.id === one), true, 'the first batch survives')
  assert.deepEqual(removed, ['f2'], 'dropping the active batch releases its file bytes')

  renderPanel(face, surface, undefined, { clipFiles: fakeFiles })
  const deleteRow = seen.find((entry) => entry.name === 'button' && entry.props['aria-label'] === 'panel.delete')
  deleteRow.props.onClick()
  assert.equal(face.clipStore.getSnapshot().items.length, 0)
  assert.deepEqual(removed, ['f2', 'f1'], 'dropping the last row releases its file bytes too')
})

test('attachment remove controls disappear while a send locks the row', () => {
  const { surface, face } = makeSurface()
  face.clipStore.addItem('locked', SESSION, [{ id: 'img-1', mediaType: 'image/png', data: 'QUJD' }], [
    { id: 'file-1', name: 'notes.txt', size: 10, mediaType: 'text/plain' },
  ])
  const busyDriver = {
    subscribe: () => () => {},
    getSnapshot: () => ({ active: true, currentId: null, stopRequested: false }),
    requestStop: () => {},
  }
  renderPanel(face, surface, undefined, { clipDriver: busyDriver })

  assert.equal(seen.filter((entry) => entry.props.className === 'pc-thumb').length, 1, 'the picture stays visible')
  assert.equal(seen.filter((entry) => entry.props.className === 'pc-file').length, 1, 'so does the file chip')
  assert.equal(seen.filter((entry) => entry.props.className === 'pc-thumb-x').length, 0, 'but a locked picture offers no remove button')
  assert.equal(seen.filter((entry) => entry.props.className === 'pc-file-x').length, 0, 'and neither does a locked file chip')
})

test('queued rows can be removed through the host port, and non-text rows cannot be edited', async () => {
  const { surface, face } = makeSurface()
  const removes = []
  const extras = {
    hostQueue: queuePort(removes),
    useInput: (selector) => selector(inputStateWith([QUEUE_TEXT, QUEUE_WITH_FILE])),
  }
  renderPanel(face, surface, undefined, extras)

  const editButtons = seen
    .filter((entry) => entry.name === 'button' && entry.props['aria-label'] === 'queue.edit')
  assert.equal(editButtons.length, 2)
  assert.equal(editButtons[0].props.disabled, false, 'a text row can be edited')
  assert.equal(editButtons[1].props.disabled, true, 'a file row cannot be edited, only removed')
  const removeButtons = seen
    .filter((entry) => entry.name === 'button' && entry.props['aria-label'] === 'queue.remove')
  assert.equal(removeButtons.length, 2)
  assert.equal(removeButtons.every((entry) => entry.props.disabled === false), true)

  removeButtons[0].props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(removes, [{ sessionId: SESSION, itemId: 'q1' }], 'the host is asked to drop that queue row')
  assert.equal(face.clipStore.items(SESSION).length, 0, 'removing from the queue does not stash it as an entry')
})

test('the panel clamps stored geometry into the viewport and uses an automatic height until one is stored', () => {
  const { surface, face } = makeSurface()
  const panelStyle = () => seen.find((entry) => String(entry.props.className ?? '') === 'pc-panel').props.style

  face.clipStore.setPanelPosition(99999, -99999)
  renderPanel(face, surface)
  assert.equal(panelStyle().left, '596px', 'an off-screen right position is clamped to the left edge of the viewport')
  assert.equal(panelStyle().top, '44px', 'and an off-screen top stays below the window drag strip')
  assert.equal(panelStyle().width, '420px')
  assert.equal(panelStyle().maxHeight, '420px', 'the automatic height never grows past the height it was placed with')
  assert.equal(panelStyle().height, undefined, 'an automatic panel takes its height from the content')

  face.clipStore.setPanelSize(600, null)
  renderPanel(face, surface)
  assert.equal(panelStyle().width, '600px', 'a stored width applies on its own')
  assert.equal(panelStyle().left, '416px', 'the wider panel is clamped with its own width')
  assert.equal(panelStyle().maxHeight, '420px', 'without a stored height the automatic ceiling stays')
  assert.equal(panelStyle().height, undefined, 'and it is still content-sized')

  face.clipStore.setPanelPosition(100, 120)
  renderPanel(face, surface)
  assert.equal(panelStyle().left, '100px')
  assert.equal(panelStyle().top, '120px')

  face.clipStore.setPanelSize(460, 330)
  renderPanel(face, surface)
  assert.equal(panelStyle().height, '330px', 'a stored height is fixed so a drag can grow or shrink the panel')
  assert.equal(panelStyle().maxHeight, '330px')
})

test('the footer names local storage only when the clipboard is stored locally', () => {
  const { surface, face } = makeSurface()
  const storageLabel = () => seen.find((entry) => entry.props.className === 'pc-tiny' && entry.children[0] === 'panel.storageLocal')

  renderPanel(face, surface, undefined, { clipPersistence: { kind: () => 'local' } })
  assert.notEqual(storageLabel(), undefined, 'a local browser store is named in the footer')

  renderPanel(face, surface, undefined, { clipPersistence: { kind: () => 'settings' } })
  assert.equal(storageLabel(), undefined, 'another backend never claims to be local')

  renderPanel(face, surface, undefined, { clipPersistence: undefined })
  assert.equal(storageLabel(), undefined, 'and a face without persistence still renders without a label')
})

test('the heading shows the session label and falls back when it is blank', () => {
  const { surface, face } = makeSurface()
  const target = () => seen.find((entry) => entry.props.className === 'pc-target')

  renderPanel(face, surface, undefined, { sessionLabel: '设计评审' })
  assert.deepEqual(target().children, ['panel.target 设计评审'])
  assert.equal(target().props.title, '设计评审')

  renderPanel(face, surface, undefined, { sessionLabel: () => '' })
  assert.deepEqual(target().children, ['panel.target panel.unknownSession'])
  assert.equal(target().props.title, 'panel.unknownSession')
})

test('an incomplete slot face renders nothing instead of throwing into the composer', () => {
  const { surface, face } = makeSurface()
  const errors = []
  const originalError = console.error
  console.error = (...args) => { errors.push(args) }
  try {
    assert.equal(surface({}), null, 'no store and no driver: nothing is drawn')
    assert.equal(surface({ clipStore: face.clipStore }), null, 'a store without a driver is incomplete')
    assert.equal(surface({ clipStore: face.clipStore, clipDriver: { subscribe: () => () => {} } }), null,
      'a driver without a snapshot is incomplete too')
  } finally {
    console.error = originalError
  }
  assert.equal(errors.length, 1, 'the incomplete face is complained about once, not on every render')
})

test('long text, file names and prompt previews stay inside their boxes', () => {
  const rule = (selector) => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const match = CSS_TEXT.match(new RegExp(`^${escaped}\\s*\\{([^}]*)\\}`, 'm'))
    assert.ok(match !== null, `${selector} has a rule`)
    return match[1]
  }
  const text = rule('.pc-text')
  assert.match(text, /white-space:\s*pre-wrap/, 'line breaks in a long paste are preserved')
  assert.match(text, /word-break:\s*break-word/, 'an unbroken URL wraps instead of widening the panel')
  assert.match(text, /max-height:\s*108px/, 'a long entry is capped at six lines')
  assert.match(text, /overflow:\s*hidden/)
  assert.match(rule('.pc-text.is-sent'), /text-decoration:\s*line-through/, 'a sent row reads as struck through')
  assert.match(rule('.pc-qrow .pc-text'), /max-height:\s*54px/, 'queued rows use a shorter three-line cap')

  const file = rule('.pc-file')
  assert.match(file, /max-width:\s*100%/, 'a long file name cannot push past the panel')
  assert.match(file, /min-width:\s*0/)
  const fileName = rule('.pc-file-name')
  assert.match(fileName, /text-overflow:\s*ellipsis/)
  assert.match(fileName, /white-space:\s*nowrap/)
  const fileSize = rule('.pc-file-size')
  assert.match(fileSize, /flex:\s*0\s+0\s+auto/, 'the size never shrinks away')

  const prompt = rule('.pc-prompt')
  assert.match(prompt, /width:\s*min\(420px,\s*calc\(100vw - 32px\)\)/, 'the question fits a narrow window')
  assert.match(prompt, /max-height:\s*70vh/, 'and a short window')
  assert.match(prompt, /overflow:\s*auto/, 'long content scrolls inside it')
  const promptText = rule('.pc-prompt-text')
  assert.match(promptText, /white-space:\s*pre-wrap/)
  assert.match(promptText, /word-break:\s*break-word/)
  assert.match(promptText, /max-height:\s*30vh/, 'the preview is bounded even for a huge paste')
  assert.match(promptText, /overflow:\s*auto/)

  const chipLabel = rule('.pc-chip-label')
  assert.match(chipLabel, /max-width:\s*132px/, 'a long batch name stays a chip, not a second header')
  assert.match(chipLabel, /text-overflow:\s*ellipsis/)
  const batches = rule('.pc-batches')
  assert.match(batches, /overflow-x:\s*auto/, 'many batches scroll sideways instead of growing the panel')
  const input = rule('.pc-add-input, .pc-edit-input')
  assert.match(input, /max-height:\s*180px/, 'a tall draft scrolls inside its own textarea')
  assert.match(input, /resize:\s*vertical/, 'and can only be resized vertically')
})

test('drag, send, failure and drop states each have a visible cue', () => {
  const rule = (selector) => {
    const match = CSS_TEXT.match(new RegExp(`${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`))
    assert.ok(match !== null, `${selector} has a rule`)
    return match[1]
  }
  assert.match(rule('.pc-row.is-sending'), /border-color:/, 'a sending row has a coloured border')
  assert.match(rule('.pc-row.is-failed'), /border-color:/, 'a failed row has an error border')
  assert.match(rule('.pc-row.is-drag-source'), /background:/, 'the lifted row is tinted')
  assert.match(rule('.pc-row.is-drop-above'), /box-shadow:\s*inset\s+0\s+3px\s+0\s+0/, 'the drop line sits above the target row')
  assert.match(rule('.pc-row.is-drop-below'), /box-shadow:\s*inset\s+0\s+-3px\s+0\s+0/, 'and below the last row')
  assert.match(rule('.pc-grip'), /touch-action:\s*none/, 'a touch drag does not scroll the list instead')
  assert.match(rule('.pc-grip:focus-visible'), /outline:/, 'keyboard focus on the handle is visible')
  assert.match(rule('.pc-add-drop.is-over'), /outline-color:/, 'dropping files over the add box is highlighted')
  assert.match(rule('.pc-btn:disabled'), /opacity:\s*\.5/, 'disabled controls are dimmed')
  assert.match(rule('.pc-btn:disabled'), /cursor:\s*default/, 'and do not invite a click')

  const panel = rule('.pc-panel')
  assert.match(panel, /position:\s*fixed/)
  assert.match(panel, /z-index:\s*1200/)
  assert.match(panel, /overflow:\s*hidden/, 'the panel clips everything to its rounded box')
  const header = rule('.pc-header')
  assert.match(header, /cursor:\s*grab/, 'the whole top strip advertises the panel drag')
  assert.match(header, /margin:\s*-10px\s+-12px\s+0/, 'the drag strip extends over the panel padding')
  assert.match(header, /padding:\s*10px\s+12px\s+0/, 'and covers the padding above and beside the title')
  assert.doesNotMatch(rule('.pc-grabber'), /cursor:/, 'the drag cue is no longer limited to the title block')
  assert.match(rule('.pc-header > .pc-btn'), /flex:\s*0\s+0\s+auto/, 'header buttons never share the title drag')
  assert.match(rule('.pc-close'), /flex:\s*0\s+0\s+auto/, 'the close button cannot be squeezed')
})

test('the whole header strip starts a panel drag while its buttons keep their own gestures', () => {
  const { surface, face } = makeSurface()
  face.clipStore.addItem('顶栏拖拽', SESSION)
  renderPanel(face, surface)
  const header = seen.find((entry) => String(entry.props.className ?? '') === 'pc-header')
  assert.notEqual(header, undefined, 'the panel has a header strip')
  assert.equal(typeof header.props.onPointerDown, 'function', 'pressing anywhere on the header starts the panel drag')
  const grabber = seen.find((entry) => String(entry.props.className ?? '') === 'pc-grabber')
  assert.notEqual(grabber, undefined, 'the title block still exists as a layout group')
  assert.equal(grabber.props.onPointerDown, undefined, 'the title block is no longer the only drag target')
  const buttons = header.children.filter((child) => child?.type === 'button')
  assert.equal(buttons.length, 3, 'schedule, send/stop and close stay inside the header')
  assert.equal(buttons.every((button) => typeof button.props.onClick === 'function'), true, 'each header button keeps its click handler')
  const close = buttons.find((button) => button.props['aria-label'] === 'button.close')
  assert.equal(typeof close?.props.onPointerDown, 'function', 'the close button keeps its early pointer-down handling')
})

test('the toggle, prompt and image preview stack in that order over the panel', () => {
  const zIndexOf = (selector) => {
    const match = CSS_TEXT.match(new RegExp(`${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`))
    assert.ok(match !== null, `${selector} has a rule`)
    const z = match[1].match(/z-index:\s*(\d+)/)
    assert.ok(z !== null, `${selector} has a z-index`)
    return Number(z[1])
  }
  const panel = zIndexOf('.pc-panel')
  const toggle = zIndexOf('.pc-toggle')
  const prompt = zIndexOf('.pc-prompt-backdrop')
  const preview = zIndexOf('.pc-preview-backdrop')
  assert.ok(panel < toggle && toggle < prompt && prompt < preview,
    `stacking order is panel < toggle < prompt < preview (got ${panel}, ${toggle}, ${prompt}, ${preview})`)

  for (const selector of ['.pc-prompt-backdrop', '.pc-preview-backdrop']) {
    const match = CSS_TEXT.match(new RegExp(`${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`))
    assert.match(match[1], /position:\s*fixed/)
    assert.match(match[1], /inset:\s*0/, `${selector} covers the whole window`)
    assert.match(match[1], /app-region:\s*no-drag/, `${selector} is clickable outside the window drag strip`)
  }
  const previewImage = CSS_TEXT.match(/\.pc-preview-image\s*\{([^}]*)\}/)
  assert.match(previewImage[1], /max-width:\s*min\(92vw,\s*960px\)/, 'a large picture scales down to the window')
  assert.match(previewImage[1], /max-height:\s*86vh/)
  const toggleRule = CSS_TEXT.match(/\.pc-toggle\s*\{([^}]*)\}/)
  assert.match(toggleRule[1], /position:\s*fixed/)
  assert.match(toggleRule[1], /touch-action:\s*none/, 'dragging the toggle is a pointer gesture, not a scroll')
})
