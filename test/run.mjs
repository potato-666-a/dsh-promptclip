/**
 * Run every test file in one process.
 *
 * `node --test` spawns one child per file, which some sandboxes forbid (EPERM on
 * spawn). Importing the files keeps the suite runnable there as well.
 *
 * Importing this module only *registers* the tests; the runner executes them
 * later, while the event loop drains. Anything that wants to know how they went
 * must await {@link allDone} instead of reading `process.exitCode` right after
 * the import — that read happens before a single test has run, which is exactly
 * how a gate ends up announcing success over a red suite.
 */
import './model.test.mjs'
import './image.test.mjs'
import './files.test.mjs'
import './file-store.test.mjs'
import './paste.test.mjs'
import './drag-geometry.test.mjs'
import './host-queue.test.mjs'
import './store.test.mjs'
import './storage.test.mjs'
import './send-driver.test.mjs'
import './schedule.test.mjs'
import './locale.test.mjs'
import './bundle.test.mjs'
import './render.test.mjs'
import './build-guard.test.mjs'
import './features-model-store.test.mjs'
import './features-image-files.test.mjs'
import './features-queue-schedule.test.mjs'
import './functional-edge-cases.test.mjs'
import './functional-image-browser.test.mjs'
import './resilience-regressions.test.mjs'

/**
 * Resolves with the suite's exit code once every test has finished.
 *
 * The timing here is fiddly and was measured, not guessed: the runner settles
 * `process.exitCode` *after* its own `beforeExit` work, so reading it inside the
 * handler still returns 0. One `setImmediate` later it is final.
 * @type {Promise<number>}
 */
export const allDone = new Promise((resolve) => {
  process.once('beforeExit', () => {
    setImmediate(() => { resolve(process.exitCode ?? 0) })
  })
})
