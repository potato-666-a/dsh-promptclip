/**
 * The long-paste question: what a big paste into the composer does.
 *
 * The question exists because a long paste is usually a whole prompt the user
 * wants to keep for later, not to spend on right now. Three answers, and only
 * one of them sends:
 *
 *   - **just paste** — put the text in the composer exactly as a plain paste
 *     would, sending nothing. Closing the question must never swallow the text:
 *     the paste was intercepted before the composer could see it.
 *   - **stash** — a clipboard entry, the plugin's whole point.
 *   - **send** — one queued turn, right now.
 *
 * ## "Send" is an answer, never a setting
 *
 * Sending spends tokens and cannot be taken back, so it is asked every single
 * time and is never remembered. A remembered `send` turns *every* later long
 * paste into an immediate submission with no visible way back — and that is not
 * hypothetical: a stored document carried `{"paste":{"mode":"send"}}`, and
 * pasting a log into the composer "just sent it". `PASTE_MODES` in the model
 * therefore holds only the two safe preferences, so an old `send` normalizes
 * back to "ask" on load.
 *
 * Pure decisions, no DOM: the file is a unit of its own so the rule can be
 * tested without a renderer.
 */
import { PASTE_CLIP } from './model.js'

/** A paste longer than this many characters is treated as a long prompt. */
export const PASTE_LONG_CHARS = 600
/** A paste with this many lines is treated as a long prompt even when short. */
export const PASTE_LONG_LINES = 8

/** The answer "put it in the composer, send nothing". */
export const PASTE_JUST_PASTE = 'paste'

/**
 * Whether a paste is long enough to be worth asking about.
 * @param {string} text - pasted text.
 * @returns {boolean} true for a long paste.
 */
export function isLongPaste(text) {
  if (typeof text !== 'string') return false
  return text.length >= PASTE_LONG_CHARS || text.split('\n').length >= PASTE_LONG_LINES
}

/**
 * What a long paste does on its own, given the stored preference.
 *
 * Only two outcomes are possible: ask, or stash it silently. There is no
 * preference that sends, because "send" is never remembered.
 * @param {string} mode - stored preference (`state.paste.mode`).
 * @returns {'ask'|'stash'} the plan.
 */
export function longPastePlan(mode) {
  return mode === PASTE_CLIP ? 'stash' : 'ask'
}

/**
 * Carry out the answer to the long-paste question.
 *
 * @param {string} choice - 'paste' (just paste it), 'clip' (stash it) or 'send'.
 * @param {object} deps - what the answer acts on.
 * @param {string} deps.text - the pasted text.
 * @param {boolean} [deps.remember] - whether the "remember" box was ticked.
 * @param {object} deps.store - the clipboard store.
 * @param {string} deps.sessionId - Session the paste belongs to.
 * @param {object} [deps.driver] - send driver (used only by 'send').
 * @param {() => void} [deps.insert] - puts the text into the composer ('paste').
 * @returns {'paste'|'clip'|'send'} what happened.
 */
export function resolveLongPaste(choice, deps) {
  const { text, store, sessionId } = deps
  const remember = deps.remember === true
  if (choice === PASTE_JUST_PASTE) {
    if (typeof deps.insert === 'function') deps.insert()
    return PASTE_JUST_PASTE
  }
  if (choice === PASTE_CLIP) {
    // "Remember" can only ever mean "stash long pastes from now on".
    if (remember) store.setPasteMode(PASTE_CLIP)
    store.addItem(text, sessionId)
    return PASTE_CLIP
  }
  // "Send it now": one shot, never remembered, whatever the box said.
  const id = store.addItem(text, sessionId)
  const driver = deps.driver
  if (id !== undefined && driver !== undefined && typeof driver.sendItems === 'function') {
    void driver.sendItems([id])
  }
  return 'send'
}
