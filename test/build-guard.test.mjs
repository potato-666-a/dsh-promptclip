import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import vm from 'node:vm'

import {
  assertBalancedBackticks,
  assertEncodingHygiene,
  buildBundle,
  compileOrThrow,
  writeAtomic,
} from '../scripts/build-client.mjs'

/** The bundle that ships, read once. */
const SHIPPED = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

/** A scratch directory for the write tests. */
function scratch() {
  return mkdtempSync(join(tmpdir(), 'promptclip-guard-'))
}

test('the compiler accepts valid code and names the file it rejects', () => {
  compileOrThrow('const value = 1\nfunction read() { return value }\n', 'ok.js')

  assert.throws(() => compileOrThrow('const value = `\n', 'broken.js'), /broken\.js does not compile/)
  assert.throws(
    () => compileOrThrow('const css = `a` b `\n', 'broken.js'),
    /broken\.js does not compile[\s\S]*template literal/,
    'a stray backtick should be reported with the template-literal hint',
  )
})

test('an odd number of backticks is reported as such, before the parser', () => {
  assertBalancedBackticks('const css = `a { color: red }`\n', 'fine.js')
  assertBalancedBackticks('const a = 1 // no templates at all\n', 'fine.js')

  assert.throws(() => assertBalancedBackticks('const CSS_TEXT = `a ` b `\n', 'ui.js'), /unbalanced backticks \(3/)
  assert.throws(
    () => assertBalancedBackticks('const CSS_TEXT = `a ` b `\n', 'ui.js'),
    /CSS_TEXT template is the usual suspect/,
  )
  // An escaped backtick is not a delimiter.
  assertBalancedBackticks('const css = `a \\` b`\n', 'escaped.js')
})

test('mojibake and replacement characters are refused', () => {
  assertEncodingHygiene('const text = "\u6307\u4ee4"\n', 'ok.js')
  assert.throws(() => assertEncodingHygiene('const t = "\uFFFD\uFFFD"\n', 'bad.js'), /bad\.js:1 contains replacement/)
  assert.throws(() => assertEncodingHygiene('const t = "\u00e2\u20ac\u2122"\n', 'bad.js'), /mojibake/)
})

test('the shipped bundle compiles and is clean of mojibake', () => {
  compileOrThrow(SHIPPED, 'client.js')
  assertEncodingHygiene(SHIPPED, 'client.js')
  assert.ok(SHIPPED.includes('window.__ModuleLoader__.load'), 'the bundle keeps the loader handshake')
})

test('the shipped bundle is exactly what src/ produces right now', () => {
  const { bundle, modules } = buildBundle()
  assert.ok(modules >= 7, `expected the whole module graph, got ${modules}`)
  assert.equal(
    SHIPPED.length,
    bundle.length,
    'client.js is stale — run: node scripts/build-client.mjs',
  )
  assert.equal(SHIPPED, bundle, 'client.js is stale — run: node scripts/build-client.mjs')
})

test('an install never leaves a half-written or invalid bundle behind', () => {
  const dir = scratch()
  try {
    const target = join(dir, 'client.js')
    writeFileSync(target, 'const good = 1\n', 'utf8')

    // A refused install keeps the previous file, byte for byte.
    assert.throws(() => writeAtomic(target, 'const broken = `\n'), /does not compile/)
    assert.equal(readFileSync(target, 'utf8'), 'const good = 1\n')
    assert.deepEqual(readdirSync(dir), ['client.js'], 'no staged file may survive a refused install')

    // A good install replaces it and still leaves nothing behind.
    writeAtomic(target, 'const better = 2\n')
    assert.equal(readFileSync(target, 'utf8'), 'const better = 2\n')
    assert.deepEqual(readdirSync(dir), ['client.js'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the bundle evaluates against a minimal loader shell', () => {
  let definition
  const noop = () => {}
  const sandbox = {
    console,
    addEventListener: noop,
    removeEventListener: noop,
    document: { addEventListener: noop, removeEventListener: noop, body: {} },
    localStorage: { getItem: () => null, setItem: noop },
    window: { __ModuleLoader__: { load: (next) => { definition = next } } },
  }
  sandbox.globalThis = sandbox
  vm.createContext(sandbox)
  vm.runInContext(SHIPPED, sandbox)
  assert.equal(definition.id, 'dsh-promptclip')
  assert.equal(typeof definition.factory, 'function')
})
