/**
 * One command that answers "is this plugin safe to leave in a live profile?".
 *
 * A `link:` install means the running app serves `client.js` off this checkout,
 * so a broken bundle is not a local mistake — it breaks the renderer on every
 * reload. This script therefore checks, in order:
 *
 *   1. the bundle on disk compiles and matches `src/` exactly;
 *   2. the module sources are free of encoding damage and unbalanced templates;
 *   3. the packaging invariants the host and the index both rely on;
 *   4. the whole test suite.
 *
 * Every step is in-process: no child processes, so it works in sandboxes that
 * forbid spawning.
 *
 * Usage: node scripts/check.mjs
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, extname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { assertEncodingHygiene, compileOrThrow, main as buildMain } from './build-client.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const failures = []

/**
 * Record one failed assertion.
 * @param {string} what - what is wrong.
 * @param {string} [fix] - how to fix it.
 * @returns {void}
 */
function fail(what, fix) {
  failures.push(fix === undefined ? what : `${what}\n      fix: ${fix}`)
}

// 1. Bundle on disk: compiles, matches src/.
const buildCode = buildMain(['--check'])
if (buildCode !== 0) fail('client.js is not a verified build of src/', 'node scripts/build-client.mjs')

let shipped = ''
try {
  shipped = readFileSync(join(root, 'client.js'), 'utf8')
  compileOrThrow(shipped, 'client.js')
  assertEncodingHygiene(shipped, 'client.js')
} catch (error) {
  fail(`client.js is unusable: ${error instanceof Error ? error.message : error}`, 'node scripts/build-client.mjs')
}

// 2. Encoding hygiene over every text file in the package, not just the modules
//    the builder compiles: a `?`-mangled em-dash in a test file survived three
//    released versions because nothing looked at it.
const TEXT_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.json', '.md', '.yml', '.yaml', '.css', '.svg'])
const SKIPPED_DIRECTORIES = new Set(['node_modules', '.git', 'tmp', '.npm', 'dist'])

/**
 * Every shippable text file under a directory.
 * @param {string} dir - directory to walk.
 * @returns {string[]} absolute paths.
 */
function textFiles(dir) {
  const found = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRECTORIES.has(entry.name)) found.push(...textFiles(join(dir, entry.name)))
      continue
    }
    if (TEXT_EXTENSIONS.has(extname(entry.name).toLowerCase())) found.push(join(dir, entry.name))
  }
  return found
}

for (const file of textFiles(root)) {
  const label = relative(root, file).replace(/\\/g, '/')
  try {
    assertEncodingHygiene(readFileSync(file, 'utf8'), label)
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error), 'rewrite that file as clean UTF-8')
  }
}

if (!shipped.includes('window.__ModuleLoader__.load')) {
  fail('client.js lost its module-loader handshake', 'node scripts/build-client.mjs')
}

// 3. Packaging invariants: the host and the plugin index both read these.
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
if (pkg.private === true) fail('package.json is private, so it cannot be published')
if (pkg.peerDependencies?.['@deepseek-ai/dsh'] === undefined) {
  fail('peerDependencies must declare @deepseek-ai/dsh', 'add "peerDependencies": { "@deepseek-ai/dsh": "^0.2.2-rc.5" }')
}
if (Object.keys(pkg.dependencies ?? {}).length > 0) {
  fail('dependencies must stay empty (the plugin ships no runtime packages)')
}
if (pkg.dsh?.bundle?.patch === undefined) fail('dsh.bundle.patch is missing, so the host cannot install the plugin')
if (pkg.dsh?.client === undefined) fail('dsh.client is missing, so the browser half never loads')
for (const file of ['client.js', 'index.js', 'cordis.patch.yml', 'icon.svg', 'locale/zh.json', 'locale/en.json']) {
  if (!existsSync(join(root, file))) fail(`${file} is missing but package.json advertises it`)
}
if (Array.isArray(pkg.files)) {
  for (const entry of ['client.js', 'index.js', 'cordis.patch.yml', 'locale', 'icon.svg']) {
    // "locale/*.json" and "locale" both ship the directory, so match on the base name.
    const listed = pkg.files.some((pattern) => pattern === entry || pattern.startsWith(`${entry}/`))
    if (!listed) fail(`package.json "files" does not include ${entry}`)
  }
}

// 4. Tests (they also re-check the bundle against a fresh build).
//    Importing the suite only registers it; `allDone` is what says how it went.
const { allDone } = await import('../test/run.mjs')
const reportedCode = await allDone
const testExitCode = reportedCode !== 0 ? reportedCode : (process.exitCode ?? 0)
if (testExitCode !== 0) fail('the test suite did not pass', 'node test/run.mjs')
if (shipped !== readFileSync(join(root, 'client.js'), 'utf8')) {
  fail('client.js changed while the checks were running', 'rerun node scripts/check.mjs')
}

if (failures.length > 0) {
  console.error(`\ncheck failed:\n  - ${failures.join('\n  - ')}`)
  process.exitCode = 1
} else if (buildCode === 0) {
  console.log('\nall checks passed')
}
