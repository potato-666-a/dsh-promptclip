/**
 * Build the browser half: concatenate `src/client/*.js` into the single
 * `client.js` bundle the Client module loader expects.
 *
 * The bundle format is fixed by the Harness: one `window.__ModuleLoader__.load`
 * call whose factory receives `require` and returns `{ inject, apply }`. This
 * bundler therefore only resolves relative ES-module imports/exports and JSON
 * dictionaries — no dependency graph of its own, nothing installed.
 *
 * ## Why this script validates before it writes
 *
 * A profile can load a plugin through a `link:` entry, which means the running
 * app serves `client.js` straight off disk and reloads it on every change. A
 * bundle that does not parse is therefore not a "local build error" — it is a
 * plugin that fails to load on every reload, forever, in a live renderer. That
 * is how one stray character in a template literal took the whole app down.
 *
 * So the order here is: compose -> compile every module -> compile the whole
 * bundle -> write a temp file -> read it back -> rename over `client.js`.
 * Anything that fails leaves the previous bundle exactly where it was.
 *
 * Usage:
 *   node scripts/build-client.mjs            build (validated, atomic)
 *   node scripts/build-client.mjs --check     verify client.js matches src/
 *   node scripts/build-client.mjs --print     write the bundle to stdout
 */
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Script } from 'node:vm'

const here = dirname(fileURLToPath(import.meta.url))
const defaultRoot = resolve(here, '..')

/** `import <clause> from '<spec>'`, possibly spanning lines. */
const IMPORT_RE = /^import\s+([\s\S]*?)\s+from\s+['"]([^'"]+)['"]\s*;?\s*$/gm
/** `export { a, b } from './x.js'` — redundant once concatenated. */
const REEXPORT_RE = /^export\s*\{[^}]*\}\s*(?:from\s*['"][^'"]+['"])?\s*;?\s*$/gm
/** `export function|const|let|class` — the specifier is dropped. */
const EXPORT_DECL_RE = /^export\s+(?=(?:async\s+)?function|const|let|var|class)/gm

/**
 * Characters that only appear when a UTF-8 file was decoded as something else.
 *
 * Written with escapes on purpose: the detector's own file has to stay clean, or
 * the encoding sweep in `scripts/check.mjs` flags the detector.
 */
const MOJIBAKE_RE = /(?:\uFFFD)|(?:\u00E2\u20AC)|(?:\u00E2\u20AC\u2039)|(?:\u00C3\u00A2)|(?:\u00C2\u00BB)|(?:\u00C2\u00AB)/

/**
 * Count the backticks that actually delimit a template literal.
 * @param {string} source - JavaScript text.
 * @returns {number} unescaped backtick count.
 */
export function countBackticks(source) {
  let count = 0
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index]
    if (char === '\\') { index += 1; continue }
    if (char === '`') count += 1
  }
  return count
}

/**
 * Compile JavaScript without running it.
 *
 * Compiling is the cheapest complete answer to "is this file valid", and it
 * catches the exact class of bug that produced a live, unloadable bundle: a
 * backtick inside a template literal that closed the literal early, leaving
 * `css` + something that looks like a postfix operation.
 * @param {string} source - JavaScript text.
 * @param {string} label - name used in the thrown message.
 * @returns {void}
 */
export function compileOrThrow(source, label) {
  try {
    new Script(source, { filename: label })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const oddBackticks = countBackticks(source) % 2 === 1
    const hint = oddBackticks
      || /Invalid left-hand side|Unexpected token '`'|Unterminated template/.test(message)
      ? '\n  hint: a backtick inside a template literal (usually the CSS block) closed it early —'
      + '\n        escape it or drop it from the comment you are writing.'
      : ''
    throw new Error(`${label} does not compile: ${message}${hint}`)
  }
}

/**
 * Reject files that lost their encoding on the way in.
 *
 * A CJK-bearing file that was rewritten by a shell round trip turns into
 * mojibake, which still parses but ships broken strings to the UI (this
 * already happened once, to the drag handle glyph).
 * @param {string} source - file text.
 * @param {string} label - name used in the thrown message.
 * @returns {void}
 */
export function assertEncodingHygiene(source, label) {
  const hit = MOJIBAKE_RE.exec(source)
  if (hit === null) return
  const line = source.slice(0, hit.index).split('\n').length
  throw new Error(`${label}:${line} contains replacement or mojibake characters (${JSON.stringify(hit[0])}) —`
    + ' the file was probably rewritten through a shell with the wrong encoding')
}

/**
 * Reject module text whose template literals cannot be balanced.
 *
 * `compileOrThrow` already covers this, but only after the whole module is
 * assembled; an odd number of backticks is a much more specific diagnosis, so
 * it is reported first and by name.
 * @param {string} source - module text.
 * @param {string} label - name used in the thrown message.
 * @returns {void}
 */
export function assertBalancedBackticks(source, label) {
  const count = countBackticks(source)
  if (count % 2 === 0) return
  const cssAt = source.indexOf('const CSS_TEXT')
  const where = cssAt < 0 ? '' : ' (the CSS_TEXT template is the usual suspect)'
  throw new Error(`${label}: unbalanced backticks (${count}, expected an even number)${where}`)
}

/**
 * Turn one source file into a bundle chunk.
 * @param {string} file - absolute path.
 * @param {string} root - package root, for error labels.
 * @returns {{ body: string, deps: string[] }} chunk body and relative dependencies.
 */
export function compileModule(file, root = defaultRoot) {
  const label = relative(root, file)
  const text = readFileSync(file, 'utf8')
  assertEncodingHygiene(text, label)
  assertBalancedBackticks(text, label)
  const deps = []
  const aliases = []
  const dictionaries = []

  const stripped = text.replace(IMPORT_RE, (match, clause, spec) => {
    const trimmedClause = clause.trim()
    const trimmedSpec = spec.trim()
    if (!trimmedSpec.startsWith('.')) {
      throw new Error(`${label}: only relative imports are supported, found "${trimmedSpec}"`)
    }
    const target = resolve(dirname(file), trimmedSpec)
    deps.push(target)
    if (target.endsWith('.json')) {
      if (!/^[A-Za-z_$][\w$]*$/.test(trimmedClause)) {
        throw new Error(`${label}: JSON imports must bind one default name`)
      }
      const source = readFileSync(target, 'utf8')
      JSON.parse(source)
      dictionaries.push(`const ${trimmedClause} = (${source.trim()})`)
      return ''
    }
    if (trimmedClause.startsWith('{')) {
      const inner = trimmedClause.slice(1, trimmedClause.lastIndexOf('}'))
      for (const part of inner.split(',')) {
        const piece = part.trim()
        if (piece === '') continue
        const [original, alias] = piece.split(/\s+as\s+/)
        if (alias !== undefined) aliases.push(`const ${alias.trim()} = ${original.trim()}`)
      }
      return ''
    }
    throw new Error(`${label}: unsupported import clause "${trimmedClause}"`)
  })

  const body = stripped
    .replace(REEXPORT_RE, '')
    .replace(EXPORT_DECL_RE, '')
    .trim()
  const chunk = [...dictionaries, ...aliases, body].join('\n').trim()
  compileOrThrow(chunk, label)
  return { body: chunk, deps }
}

/**
 * Collect modules in dependency order.
 * @param {string} file - absolute path.
 * @param {Map<string, string>} chunks - file to compiled body.
 * @param {Set<string>} visiting - cycle guard.
 * @returns {string[]} ordered files.
 */
function collect(file, chunks, visiting = new Set()) {
  if (chunks.has(file)) return []
  if (visiting.has(file)) throw new Error(`import cycle at ${relative(defaultRoot, file)}`)
  visiting.add(file)
  const compiled = compileModule(file)
  const order = []
  for (const dep of compiled.deps) {
    if (dep.endsWith('.json')) continue
    order.push(...collect(dep, chunks, visiting))
  }
  chunks.set(file, compiled.body)
  order.push(file)
  return order
}

/**
 * Fail loudly when two modules declare the same top-level name.
 * @param {Map<string, string>} chunks - compiled bodies.
 * @returns {void}
 */
function assertUniqueDeclarations(chunks) {
  const owner = new Map()
  for (const [file, body] of chunks) {
    const pattern = /^(?:async\s+)?(?:function|const|let|var|class)\s+([A-Za-z_$][\w$]*)/gm
    for (const match of body.matchAll(pattern)) {
      const name = match[1]
      const previous = owner.get(name)
      if (previous !== undefined && previous !== file) {
        throw new Error(`duplicate top-level declaration "${name}" in ${relative(defaultRoot, file)} and ${relative(defaultRoot, previous)}`)
      }
      owner.set(name, file)
    }
  }
}

/**
 * Compose the whole bundle text.
 * @param {string} [root] - package root.
 * @returns {{ bundle: string, modules: number }} bundle text and module count.
 */
export function buildBundle(root = defaultRoot) {
  const packageName = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).name
  const chunks = new Map()
  const order = collect(join(root, 'src', 'client', 'index.js'), chunks)
  assertUniqueDeclarations(chunks)

  const body = order
    .map((file) => `// ---- ${relative(root, file).replace(/\\/g, '/')} ----\n${chunks.get(file)}`)
    .join('\n\n')

  const bundle = `/**
 * Generated by scripts/build-client.mjs — edit src/client/*.js instead.
 * Browser half of ${packageName}.
 */
window.__ModuleLoader__.load({
  id: ${JSON.stringify(packageName)},
  factory(require) {
    'use strict'
    const React = require('react')
    const ReactDOM = require('react-dom')
    const h = React.createElement

${body}

    return { inject, apply }
  },
})
`
  assertEncodingHygiene(bundle, 'client.js')
  compileOrThrow(bundle, 'client.js')
  return { bundle, modules: order.length }
}

/**
 * Replace a file in one step, so no reader ever sees a half-written bundle.
 *
 * The staged copy is written *beside* the target — same directory, same volume
 * — read back, compared and compiled, and only then renamed over it. `rename`
 * within one directory is atomic, which matters because the live app watches
 * this path. (Staging in the OS temp directory looks tidier but fails with
 * EXDEV as soon as the checkout lives on another drive.)
 * @param {string} target - absolute path to replace.
 * @param {string} content - exact text to install.
 * @returns {void}
 */
export function writeAtomic(target, content) {
  const temp = `${target}.staged-${process.pid}`
  try {
    writeFileSync(temp, content, 'utf8')
    const readBack = readFileSync(temp, 'utf8')
    if (readBack !== content) throw new Error('the staged bundle did not read back byte-identically')
    compileOrThrow(readBack, 'client.js (staged)')
    renameSync(temp, target)
  } finally {
    rmSync(temp, { force: true })
  }
}

/**
 * Build, verify, and (unless checking) install the bundle.
 * @param {string[]} argv - process arguments.
 * @returns {number} exit code.
 */
export function main(argv = process.argv.slice(2)) {
  const output = join(defaultRoot, 'client.js')
  const { bundle, modules } = buildBundle()

  if (argv.includes('--print')) {
    process.stdout.write(bundle)
    return 0
  }

  if (argv.includes('--check')) {
    let existing = ''
    try {
      existing = readFileSync(output, 'utf8')
    } catch (_error) {
      console.error('client.js is missing — run: node scripts/build-client.mjs')
      return 1
    }
    try {
      compileOrThrow(existing, 'client.js')
    } catch (error) {
      console.error(`client.js on disk is INVALID: ${error instanceof Error ? error.message : error}`)
      return 1
    }
    if (existing !== bundle) {
      console.error('client.js is out of date — run: node scripts/build-client.mjs')
      return 1
    }
    console.log(`client.js is up to date (${modules} modules, ${bufferSize(bundle)} bytes)`)
    return 0
  }

  writeAtomic(output, bundle)
  console.log(`wrote client.js (${modules} modules, ${bufferSize(bundle)} bytes) — compiled and verified before install`)
  return 0
}

/**
 * UTF-8 byte length, which is what the file will occupy.
 * @param {string} text - bundle text.
 * @returns {number} byte count.
 */
function bufferSize(text) {
  return Buffer.byteLength(text, 'utf8')
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main()
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error(`build refused: ${message}`)
    console.error('client.js was NOT touched — the previous bundle is still installed.')
    process.exitCode = 1
  }
}
