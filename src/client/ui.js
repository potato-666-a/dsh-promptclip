/**
 * The clip surface: the tiny toggle in the composer's overlay anchor plus the
 * floating panel it opens. React only — every state change goes through the
 * store and every send goes through the driver.
 */
import {
  PANEL_HEIGHT, PANEL_WIDTH, PASTE_ASK, PASTE_CLIP,
  RETRY_TIMES, STATUS_FAILED, STATUS_PENDING, STATUS_SENDING, STATUS_SENT,
  historyOfSession, historyOutcome,
} from './model.js'
import { dragPlacement, edgeScrollStep } from './drag-geometry.js'
import { describeQueueItem, isStashBlocked, stashQueueItem, stashQueueItems } from './host-queue.js'
import { fileRecordOf, fileRefusal } from './files.js'
import {
  collectImages, dataUrlOfImage, formatBytes, imageBytes, isImageMediaType,
} from './image.js'
import { PASTE_JUST_PASTE, isLongPaste, longPastePlan, resolveLongPaste } from './paste.js'
import { formatClock, parseClock } from './schedule.js'

/** Panel width ceiling; narrower windows shrink it instead of overflowing. */
const PANEL_MAX_WIDTH = 420
/** Gap between the panel and the window edges. */
const EDGE = 8
/**
 * Smallest allowed panel top. DSH paints a window-drag strip across the top of
 * the frame; keeping the panel below it avoids parking the header on the
 * window caption even though the panel opts out of the region itself.
 */
const TOP_EDGE = 44

/**
 * Toggle glyph: a clipboard outline. It is decorative — the button carries the
 * localized accessible name — so a picture is enough and no caption is needed.
 * @type {object}
 */
const CLIP_ICON = h('svg', {
  className: 'pc-icon',
  width: 14,
  height: 14,
  viewBox: '0 0 16 16',
  fill: 'none',
  stroke: 'currentColor',
  'stroke-width': 1.3,
  'stroke-linecap': 'round',
  'stroke-linejoin': 'round',
  'aria-hidden': true,
  focusable: 'false',
},
h('rect', { x: 3.2, y: 2.8, width: 9.6, height: 11, rx: 1.6 }),
h('path', { d: 'M6.1 2.8V2.2h3.8v.6' }),
h('path', { d: 'M5.9 6.6h4.2M5.9 9.4h2.6' }))

/**
 * The clock that marks a scheduled entry.
 *
 * `⏰` on its own is an emoji on Windows: a red alarm clock, which reads like an
 * unread badge next to the blue clock text. The trailing U+FE0E asks for the
 * *text* presentation, so it inherits `currentColor` and matches the panel.
 * @type {string}
 */
export const CLOCK_GLYPH = '\u23f0\ufe0e'

/** Styles scoped to the plugin's own class prefix, using host theme tokens. */
const CSS_TEXT = `
.pc-anchor {
  position: absolute; right: 10px; bottom: 4px; width: 22px; height: 20px;
  pointer-events: none; -webkit-app-region: no-drag; app-region: no-drag;
}
.pc-probe { display: block; width: 1px; height: 1px; }
.pc-toggle {
  display: inline-flex; align-items: center; justify-content: center; gap: 3px;
  position: fixed; z-index: 1210; pointer-events: auto;
  height: 20px; min-width: 22px; padding: 0 3px; box-sizing: border-box;
  border-radius: 999px; border: 1px solid transparent;
  background: transparent;
  color: var(--dsw-alias-label-tertiary, rgba(127,127,127,.9)); font-size: 10px; line-height: 1;
  font-family: var(--dsw-font-family, inherit);
  cursor: grab; touch-action: none;
  opacity: .85; transition: opacity .12s ease, background .12s ease, border-color .12s ease;
  -webkit-app-region: no-drag; app-region: no-drag;
}
.pc-toggle:active { cursor: grabbing; }
.pc-icon { display: block; }
.pc-toggle:hover {
  opacity: 1; color: var(--dsw-alias-label-secondary, inherit);
  background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,.14));
  border-color: var(--dsw-alias-border-l2, rgba(127,127,127,.28));
}
.pc-toggle[aria-expanded="true"] {
  opacity: 1; color: var(--dsw-alias-brand-primary, rgba(80,140,220,.95));
  background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,.14));
  border-color: var(--dsw-alias-brand-primary, rgba(80,140,220,.9));
}
.pc-toggle-count {
  font-variant-numeric: tabular-nums; font-weight: 600;
  color: var(--dsw-alias-brand-primary, rgba(80,140,220,.95));
}
.pc-panel {
  /* One accent for every "you are moving this" cue. The theme token
     --dsw-alias-brand-primary resolves to near-white in the dark theme, which
     would vanish on a light panel, so the accent is fixed here instead. */
  --pc-accent: #4a90e2;
  --pc-accent-soft: rgba(74,144,226,.16);
  position: fixed; z-index: 1200; display: flex; flex-direction: column; gap: 8px;
  box-sizing: border-box; padding: 10px 12px 12px; border-radius: var(--dsw-radius-lg, 12px);
  /* Nothing outside this box: the panel is sized by its own ceiling (or by the
     size the user dragged out), and the .pc-body strip below scrolls inside it.
     Without this a long list pushed the footer and the sent bucket out of
     reach — the panel has no scrollbar of its own to bring them back. */
  overflow: hidden;
  user-select: none; -webkit-user-select: none;
  /* Electron app-regions are geometry, not stacking: DSH draws a window-drag
     strip across the top of the frame, and anything floating over it swallows
     real mouse input (window drag) no matter its z-index or DOM position. */
  -webkit-app-region: no-drag; app-region: no-drag;
  background: var(--dsw-alias-bg-layer-1, #ffffff);
  border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.28));
  box-shadow: 0 12px 32px rgba(0,0,0,.18);
  color: var(--dsw-alias-label-primary, inherit);
  font-size: var(--dsw-font-xs-13-font-size, 13px); font-family: var(--dsw-font-family, inherit);
}
.pc-header {
  display: flex; align-items: flex-start; gap: 8px; user-select: none;
  /* The whole top strip moves the panel: stretch the header over the panel's
     top/side padding as well, so empty space to the right of the title and the
     padding above the buttons are part of the drag surface too. */
  margin: -10px -12px 0; padding: 10px 12px 0;
  cursor: grab; touch-action: none;
}
.pc-header:active { cursor: grabbing; }
.pc-grabber { flex: 1 1 auto; min-width: 0; }
.pc-heading { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 0 1 auto; }
.pc-heading-line { display: flex; align-items: center; gap: 6px; }
.pc-target {
  font-size: 11px; line-height: 14px; color: var(--dsw-alias-label-tertiary, rgba(127,127,127,.9));
  max-width: 260px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.pc-close { flex: 0 0 auto; }
/* Batch chips: one row that scrolls sideways instead of widening the panel. */
.pc-batchbar { display: flex; align-items: center; gap: 8px; min-width: 0; }
.pc-batches {
  flex: 1 1 auto; min-width: 0;
  display: flex; align-items: center; gap: 4px; overflow-x: auto; overflow-y: hidden;
  padding-bottom: 2px; scrollbar-width: thin;
}
.pc-chip {
  display: inline-flex; align-items: center; gap: 2px; flex: 0 0 auto;
  height: 22px; padding: 0 4px; border-radius: 6px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.28));
  background: transparent; color: var(--dsw-alias-label-secondary, inherit);
  font-size: 11px; line-height: 1;
}
.pc-chip.is-active {
  border-color: var(--dsw-alias-brand-primary, rgba(80,140,220,.9));
  background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,.12));
}
.pc-chip-label {
  border: 0; background: transparent; color: inherit; font: inherit;
  padding: 0 3px; max-width: 132px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  cursor: pointer;
}
.pc-chip-action {
  border: 0; background: transparent; color: inherit; font: inherit; cursor: pointer;
  padding: 0 2px; opacity: .7; line-height: 1;
}
.pc-chip-action:hover { opacity: 1; }
.pc-chip-add { cursor: pointer; padding: 0 6px; }
.pc-chip-add:hover { border-color: var(--dsw-alias-brand-primary, rgba(80,140,220,.9)); }
.pc-chip-input {
  flex: 0 0 auto; height: 22px; width: 110px; padding: 0 5px;
  border-radius: 6px; font: inherit; font-size: 11px;
  border: 1px solid var(--dsw-alias-brand-primary, rgba(80,140,220,.9));
  background: var(--dsw-alias-bg-layer-1, #fff); color: var(--dsw-alias-label-primary, inherit);
  -webkit-app-region: no-drag;
}
/* Footer row that carries the whole-session send action. */
.pc-footer-bottom { padding-top: 2px; border-top: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.2)); }
.pc-btn-wide { width: 100%; justify-content: center; }
/* Automatic retry preference sits at the end of the batch-chip row: outside the
   scrolling body (always reachable), without taking a row of its own. The chip
   strip gives up width first and scrolls sideways when batches multiply. */
.pc-retry-row {
  flex: 0 0 auto;
  display: flex; align-items: center; gap: 4px;
  padding-bottom: 2px; white-space: nowrap;
  font-size: 11px; color: var(--dsw-alias-label-secondary, rgba(127,127,127,.95));
}
.pc-retry-toggle { display: inline-flex; align-items: center; gap: 4px; cursor: pointer; user-select: none; }
.pc-retry-check { margin: 0; width: 13px; height: 13px; cursor: pointer; accent-color: var(--pc-accent); }
.pc-retry-check:focus-visible, .pc-retry-times:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary, rgba(80,140,220,.9)); outline-offset: 1px;
}
.pc-retry-times {
  height: 21px; padding: 0 3px; border-radius: 5px; font: inherit; font-size: 11px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.35));
  background: var(--dsw-alias-bg-layer-1, rgba(127,127,127,.08));
  color: var(--dsw-alias-label-primary, inherit); color-scheme: dark light;
}
.pc-retry-times:disabled { opacity: .45; cursor: default; }
.pc-retry-hint { opacity: .6; cursor: help; font-size: 12px; line-height: 1; }
/* Collapsed 发送历史 bucket: every entry that entered the send queue. */
.pc-sent { display: flex; flex-direction: column; gap: 4px; }
.pc-sent-head {
  display: flex; align-items: center; gap: 4px; align-self: flex-start;
  border: 0; background: transparent; color: var(--dsw-alias-label-tertiary, rgba(127,127,127,.9));
  font: inherit; font-size: 11px; cursor: pointer; padding: 2px 0;
}
.pc-sent-head:hover { color: var(--dsw-alias-label-secondary, inherit); }
.pc-sent-arrow { font-size: 9px; }
.pc-history-alert {
  font-size: 10px; line-height: 15px; padding: 0 5px; border-radius: 999px;
  color: var(--dsw-alias-state-error-primary, #d05656);
  background: rgba(208, 86, 86, .12);
}
.pc-history-meta {
  display: flex; flex-wrap: wrap; align-items: center; gap: 2px 6px;
  font-size: 10px; line-height: 14px; color: var(--dsw-alias-label-tertiary, rgba(127,127,127,.9));
}
.pc-batch-tag {
  max-width: 96px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  padding: 0 4px; border-radius: 4px; background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,.12));
}
.pc-history-time { font-variant-numeric: tabular-nums; }
/* The host's own pending queue: what it will send once this turn ends. */
.pc-queue {
  display: flex; flex-direction: column; gap: 4px; padding-top: 5px;
  border-top: 1px dashed var(--dsw-alias-border-l2, rgba(127,127,127,.24));
}
.pc-queue-head { display: flex; align-items: center; gap: 6px; }
.pc-queue-all { flex: 0 0 auto; }
.pc-queue-note { color: var(--dsw-alias-label-tertiary, rgba(127,127,127,.9)); font-size: 10px; line-height: 15px; }
.pc-qrow .pc-text { max-height: 54px; }
.pc-qrow .pc-ord { background: transparent; border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.3)); }
/* Scheduled delivery: the picker sits under the entry's text. */
.pc-sched-row { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; padding-top: 2px; }
.pc-sched-input {
  height: 24px; padding: 0 5px; border-radius: var(--dsw-radius-sm, 6px); font: inherit; font-size: 12px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.3));
  background: var(--dsw-alias-bg-base, transparent); color: var(--dsw-alias-label-primary, inherit);
  color-scheme: dark light;
}
.pc-sched-input:focus { outline: none; border-color: var(--pc-accent); }
.pc-sched-badge {
  flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  font-size: 10px; line-height: 16px; padding: 0 5px; border-radius: 999px;
  font-variant-numeric: tabular-nums; color: var(--pc-accent);
  background: var(--pc-accent-soft);
}
.pc-btn.is-armed { color: var(--pc-accent); border-color: var(--pc-accent); }
/* The batch button is a 24px icon button until it is armed, and then it carries a
   clock. "⏰ 11:06" must widen the button: inside a fixed 24px box the label
   spilled over the panel's own border. */
.pc-batch-schedule {
  flex: 0 0 auto; display: inline-flex; align-items: center; justify-content: center;
  gap: 3px; white-space: nowrap;
}
.pc-batch-schedule.is-armed { width: auto; min-width: 24px; padding: 0 7px; }
/* Header controls keep their own width; a squeezed button pushes its label out. */
.pc-header > .pc-btn { flex: 0 0 auto; }
/* The batch bar: the same picker, pinned under the header for the whole batch. */
.pc-sched-batch {
  padding: 4px 10px 6px; border-bottom: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.22));
  font-variant-numeric: tabular-nums;
}
.pc-title { font-weight: 600; color: var(--dsw-alias-label-primary, inherit); }
.pc-badge {
  padding: 0 6px; border-radius: 999px; font-size: 11px; line-height: 18px;
  background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,.14));
  color: var(--dsw-alias-label-secondary, inherit); font-variant-numeric: tabular-nums;
}
.pc-spacer { flex: 1; }
.pc-btn {
  height: 24px; padding: 0 9px; border-radius: var(--dsw-radius-sm, 6px); cursor: pointer;
  border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.28));
  background: var(--dsw-alias-bg-layer-2, rgba(127,127,127,.06));
  color: var(--dsw-alias-label-primary, inherit); font-size: 12px; line-height: 1;
}
.pc-btn:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,.16)); }
.pc-btn:disabled { opacity: .5; cursor: default; }
.pc-btn-primary {
  border-color: transparent; background: var(--dsw-alias-button-primary-fill, #2f7fe0); color: var(--dsw-alias-label-primary-foreground, #ffffff);
}
.pc-btn-icon { width: 24px; padding: 0; }
.pc-add { display: flex; flex-direction: column; gap: 6px; }
/* Pictures on an entry, and pictures waiting to become one. Everything sits
   inside its own box: nothing here may paint outside the panel. */
.pc-images { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; }
.pc-thumb-wrap { position: relative; display: inline-flex; flex: 0 0 auto; }
.pc-thumb {
  width: 44px; height: 44px; padding: 0; box-sizing: border-box; overflow: hidden;
  border-radius: 6px; border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.3));
  background: var(--dsw-alias-bg-layer-2, rgba(127,127,127,.06)); cursor: zoom-in; display: block;
}
.pc-thumb:hover { border-color: var(--dsw-alias-brand-primary, #4a90e2); }
.pc-thumb img { width: 100%; height: 100%; object-fit: cover; display: block; }
.pc-thumb.is-static { cursor: default; }
.pc-thumb-x {
  position: absolute; top: 2px; right: 2px; width: 14px; height: 14px; padding: 0; box-sizing: border-box;
  border: 0; border-radius: 4px; cursor: pointer; font-size: 9px; line-height: 14px; text-align: center;
  color: #ffffff; background: rgba(0,0,0,.55);
}
.pc-thumb-x:hover { background: rgba(0,0,0,.75); }
.pc-thumb-more {
  display: inline-flex; align-items: center; justify-content: center; flex: 0 0 auto;
  width: 44px; height: 44px; border-radius: 6px; font-size: 11px; line-height: 1;
  border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.3));
  color: var(--dsw-alias-label-secondary, inherit); background: transparent; cursor: pointer;
}
/* Attached files that are not pictures: a name, its size, and a way out. The
   name is the only part that may grow, and it is the only part that truncates,
   so the chip never widens past the panel and never pushes the row's buttons. */
.pc-files { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; }
.pc-file {
  display: inline-flex; align-items: center; gap: 4px; box-sizing: border-box;
  max-width: 100%; min-width: 0; height: 22px; padding: 0 2px 0 6px;
  border-radius: var(--dsw-radius-sm, 6px);
  border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.3));
  background: var(--dsw-alias-bg-layer-2, rgba(127,127,127,.06));
  font-size: 11px; line-height: 1; color: var(--dsw-alias-label-primary, inherit);
}
.pc-file-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pc-file-size {
  flex: 0 0 auto; white-space: nowrap;
  color: var(--dsw-alias-label-tertiary, rgba(127,127,127,.9)); font-variant-numeric: tabular-nums;
}
.pc-file-x {
  flex: 0 0 auto; width: 16px; height: 16px; padding: 0; box-sizing: border-box;
  border: 0; border-radius: 4px; cursor: pointer; font-size: 9px; line-height: 16px;
  text-align: center; color: var(--dsw-alias-label-tertiary, rgba(127,127,127,.9));
  background: transparent;
}
.pc-file-x:hover { color: var(--dsw-alias-label-primary, inherit); background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,.16)); }
.pc-pick {
  display: inline-flex; align-items: center; gap: 4px; height: 24px; padding: 0 9px; box-sizing: border-box;
  border-radius: var(--dsw-radius-sm, 6px); cursor: pointer; font-size: 12px; line-height: 1;
  border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.28));
  background: var(--dsw-alias-bg-layer-2, rgba(127,127,127,.06));
  color: var(--dsw-alias-label-primary, inherit);
}
.pc-pick:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,.16)); }
.pc-pick input { display: none; }
.pc-add-drop { border-radius: 8px; outline: 1px dashed transparent; outline-offset: 2px; }
.pc-add-drop.is-over { outline-color: var(--dsw-alias-brand-primary, #4a90e2); }
.pc-preview-backdrop {
  position: fixed; inset: 0; z-index: 1310; display: flex; align-items: center; justify-content: center;
  background: rgba(0,0,0,.62); -webkit-app-region: no-drag; app-region: no-drag;
}
.pc-preview-image {
  max-width: min(92vw, 960px); max-height: 86vh; border-radius: 10px;
  box-shadow: 0 16px 48px rgba(0,0,0,.45); display: block;
}
.pc-add-input, .pc-edit-input {
  width: 100%; box-sizing: border-box; resize: vertical; min-height: 54px; max-height: 180px;
  padding: 6px 8px; border-radius: var(--dsw-radius-sm, 6px);
  border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.3));
  background: var(--dsw-alias-bg-base, transparent); color: var(--dsw-alias-label-primary, inherit);
  font-family: inherit; font-size: 12px; line-height: 1.5;
}
.pc-add-input:focus, .pc-edit-input:focus { outline: none; border-color: var(--dsw-alias-brand-primary, #4a90e2); }
.pc-list { display: flex; flex-direction: column; gap: 4px; overflow-y: auto; overscroll-behavior: contain; }
/* The one scrolling region: the pending list, the host queue, the send-all row
   and the sent bucket all live here, so a long panel scrolls with the wheel
   instead of growing past its box. min-height: 0 is what lets a flex child
   actually shrink; without it this box would measure as its content and the
   panel's overflow: hidden would clip the tail instead. */
.pc-body {
  flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; gap: 8px;
  overflow-y: auto; overscroll-behavior: contain; scrollbar-width: thin; padding-right: 2px;
  /* Drag reordering inserts and moves rows while the list is scrolled. Chromium's
     scroll anchoring reacts to those DOM moves by teleporting scrollTop (seen:
     92 -> 0 mid auto-scroll), which the drag loop never wrote and cannot observe.
     The body is the only scroll container during a drag, so opt it out. */
  overflow-anchor: none;
}
/* Children keep their own height: a shrinking child (the pending list defaults to
   flex-shrink: 1) would scroll inside the scrolling body instead — a nested
   scroller that cuts the last row it holds and traps the wheel. */
.pc-body > * { flex: 0 0 auto; }
/* Likewise, every direct child of the panel except the body keeps its natural
   height. With the default flex-shrink: 1, expanding the sent bucket makes the
   body's content very tall, and the batch row (overflow hidden gives it a zero
   automatic minimum) would be crushed into a clipped sliver while the body
   took only part of the shrink. Pinning the siblings leaves the body as the
   one thing that gives up height, so the header, batch chips and composer
   stay whole and the body scrolls instead. */
.pc-panel > :not(.pc-body) { flex: 0 0 auto; }
/* One scroll container per panel: the inner list no longer scrolls itself. */
.pc-body .pc-list { overflow: visible; }
.pc-body::-webkit-scrollbar { width: 8px; }
.pc-body::-webkit-scrollbar-thumb {
  background: var(--dsw-alias-border-l2, rgba(127,127,127,.4)); border-radius: 4px;
}
.pc-body::-webkit-scrollbar-track { background: transparent; }
/* Resize grip in the bottom-right corner: drag to resize, double-click to go
   back to the automatic size. */
.pc-resize {
  position: absolute; right: 2px; bottom: 2px; width: 14px; height: 14px;
  display: flex; align-items: flex-end; justify-content: flex-end;
  cursor: nwse-resize; touch-action: none; opacity: .55;
  color: var(--dsw-alias-label-tertiary, rgba(127,127,127,.8));
  -webkit-app-region: no-drag; app-region: no-drag;
}
.pc-resize:hover { opacity: 1; }
.pc-resize svg { display: block; pointer-events: none; }
.pc-row {
  display: flex; align-items: flex-start; gap: 6px; padding: 5px 6px; border-radius: var(--dsw-radius-sm, 6px);
  border: 1px solid transparent; background: var(--dsw-alias-bg-layer-2, rgba(127,127,127,.05));
}
.pc-row:hover { border-color: var(--dsw-alias-border-l2, rgba(127,127,127,.28)); }
.pc-row.is-sending { border-color: var(--dsw-alias-state-business-primary, #4a90e2); }
.pc-row.is-failed { border-color: var(--dsw-alias-state-error-primary, #d05656); }
.pc-row.is-drag-source {
  border-color: var(--pc-accent);
  background: var(--pc-accent-soft);
}
.pc-row.is-drop-above { box-shadow: inset 0 3px 0 0 var(--pc-accent); }
.pc-row.is-drop-below { box-shadow: inset 0 -3px 0 0 var(--pc-accent); }
.pc-ord-wrap { display: flex; align-items: center; gap: 4px; flex: 0 0 auto; }
.pc-grip {
  display: flex; align-items: center; justify-content: center; box-sizing: border-box;
  width: 13px; height: 18px; flex: 0 0 auto; padding: 0;
  color: var(--dsw-alias-label-tertiary, rgba(127,127,127,.65));
  border-radius: 4px; cursor: grab; touch-action: none;
}
.pc-grip:hover { color: var(--dsw-alias-label-secondary, inherit); background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,.14)); }
.pc-grip:active { cursor: grabbing; }
.pc-grip:focus-visible { outline: 1px solid var(--pc-accent); outline-offset: 1px; }
.pc-grip svg { display: block; }
.pc-ord {
  flex: 0 0 auto; box-sizing: border-box; min-width: 17px; height: 17px; padding: 0 3px;
  border-radius: 999px; text-align: center; font-size: 10px; line-height: 17px; font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-secondary, rgba(127,127,127,.9));
  background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,.14));
}
.pc-row.is-drag-source .pc-ord { color: var(--pc-accent); }
.pc-text {
  flex: 1; min-width: 0; white-space: pre-wrap; word-break: break-word;
  font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-primary, inherit);
  max-height: 108px; overflow: hidden;
}
.pc-text.is-sent { color: var(--dsw-alias-label-tertiary, rgba(127,127,127,.8)); text-decoration: line-through; }
.pc-row-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.pc-error { color: var(--dsw-alias-state-error-primary, #d05656); font-size: 11px; line-height: 15px; }
.pc-status {
  flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  font-size: 10px; line-height: 16px; padding: 0 5px; border-radius: 999px;
  color: var(--dsw-alias-label-tertiary, rgba(127,127,127,.9));
  background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,.12));
}
.pc-status.is-sent { color: var(--dsw-alias-state-success-primary, #3ba55d); }
.pc-status.is-failed { color: var(--dsw-alias-state-error-primary, #d05656); }
.pc-status.is-sending { color: var(--dsw-alias-state-business-primary, #4a90e2); }
.pc-status.is-waiting { color: var(--dsw-alias-state-warning-primary, #c58a2b); }
.pc-status.is-interrupted { color: var(--dsw-alias-state-warning-primary, #c58a2b); }
.pc-tiny { color: var(--dsw-alias-label-tertiary, rgba(127,127,127,.9)); font-size: 11px; line-height: 16px; }
.pc-footer { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; row-gap: 4px; }
/* A footer text button: the long-paste preference. Small enough to sit beside,
   but it wraps instead of pushing anything past the panel's border. */
.pc-btn-mini { height: 20px; padding: 0 6px; font-size: 11px; white-space: nowrap; }
.pc-empty { color: var(--dsw-alias-label-tertiary, rgba(127,127,127,.9)); font-size: 12px; padding: 8px 2px; }
/* Long-paste question. */
.pc-prompt-backdrop {
  position: fixed; inset: 0; z-index: 1300; display: flex; align-items: center; justify-content: center;
  background: rgba(0,0,0,.28);
  -webkit-app-region: no-drag; app-region: no-drag;
}
.pc-prompt {
  width: min(420px, calc(100vw - 32px)); max-height: 70vh; overflow: auto;
  display: flex; flex-direction: column; gap: 10px; padding: 14px 16px 16px;
  box-sizing: border-box; border-radius: var(--dsw-radius-lg, 12px);
  background: var(--dsw-alias-bg-layer-1, #fff);
  border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.28));
  box-shadow: 0 18px 44px rgba(0,0,0,.28);
  color: var(--dsw-alias-label-primary, inherit);
  font-size: var(--dsw-font-xs-13-font-size, 13px); font-family: var(--dsw-font-family, inherit);
}
.pc-prompt-title { font-weight: 600; }
.pc-prompt-meta { font-size: 11px; color: var(--dsw-alias-label-tertiary, rgba(127,127,127,.9)); }
.pc-prompt-text {
  margin: 0; padding: 8px 10px; max-height: 30vh; overflow: auto; white-space: pre-wrap; word-break: break-word;
  border-radius: 8px; font-size: 12px; line-height: 1.5;
  background: var(--dsw-alias-bg-layer-2, rgba(127,127,127,.08));
  border: 1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.18));
}
.pc-prompt-remember { display: flex; align-items: center; gap: 6px; font-size: 12px; cursor: pointer; }
.pc-prompt-actions { display: flex; align-items: center; gap: 8px; justify-content: flex-end; }
`

/** Status → locale key for the row chip. */
const STATUS_LABEL = {
  [STATUS_PENDING]: 'statusPending',
  [STATUS_SENDING]: 'statusSending',
  [STATUS_SENT]: 'statusSent',
  [STATUS_FAILED]: 'statusFailed',
}

/** Status → chip class. */
const STATUS_CLASS = {
  [STATUS_PENDING]: '',
  [STATUS_SENDING]: 'is-sending',
  [STATUS_SENT]: 'is-sent',
  [STATUS_FAILED]: 'is-failed',
}

/**
 * Finer status presentation for a row: the four lifecycle states plus the
 * history-only outcomes (stopped, expired, retrying, waiting to retry,
 * interrupted). Used for pending rows too, so a scheduled retry or a stopped
 * failure reads the same wherever it appears.
 * @param {object} item - entry.
 * @returns {{ key: string, cls: string }} locale key and chip classes.
 */
function statusInfoOf(item) {
  if (item.status === STATUS_FAILED) {
    if (item.stopped === true) return { key: 'statusStopped', cls: 'is-failed is-stopped' }
    if (item.error === 'scheduleMissed') return { key: 'statusExpired', cls: 'is-failed is-expired' }
    return { key: 'statusFailed', cls: 'is-failed' }
  }
  if (item.status === STATUS_SENDING) {
    return (item.attempts ?? 0) > 1
      ? { key: 'statusRetrying', cls: 'is-sending is-retrying' }
      : { key: 'statusSending', cls: 'is-sending' }
  }
  if (item.status === STATUS_PENDING && (item.attempts ?? 0) > 0) {
    return typeof item.sendAt === 'number'
      ? { key: 'statusWaiting', cls: 'is-waiting' }
      : { key: 'statusInterrupted', cls: 'is-interrupted' }
  }
  return { key: STATUS_LABEL[item.status] ?? 'statusPending', cls: STATUS_CLASS[item.status] ?? '' }
}

/**
 * Compact stamp for a history row: clock time today, date + time otherwise.
 * @param {number|undefined} at - epoch milliseconds.
 * @param {number} [now] - clock seam.
 * @returns {string} display text, or '' when there is no usable timestamp.
 */
function historyTimeText(at, now = Date.now()) {
  if (typeof at !== 'number' || !Number.isFinite(at) || at <= 0) return ''
  const date = new Date(at)
  const today = new Date(now)
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  if (date.getFullYear() === today.getFullYear() && date.getMonth() === today.getMonth() && date.getDate() === today.getDate()) {
    return `${hh}:${mm}`
  }
  const day = `${date.getMonth() + 1}/${date.getDate()}`
  return date.getFullYear() === today.getFullYear() ? `${day} ${hh}:${mm}` : `${date.getFullYear()}/${day} ${hh}:${mm}`
}

/**
 * Full timestamp for the history row's hover title.
 * @param {number|undefined} at - epoch milliseconds.
 * @returns {string} title text, or '' when absent.
 */
function historyTitleText(at) {
  if (typeof at !== 'number' || !Number.isFinite(at) || at <= 0) return ''
  const date = new Date(at)
  const pad = (value) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/**
 * Attempt/retry note for a history row, e.g. "共尝试 2 次后成功".
 * @param {object} item - history entry.
 * @param {(key: string, params?: object) => string} t - translator.
 * @returns {string} note text, or '' when one attempt says nothing extra.
 */
function historyAttemptNote(item, t) {
  const attempts = typeof item.attempts === 'number' && Number.isFinite(item.attempts) ? Math.round(item.attempts) : 0
  const outcome = historyOutcome(item)
  if (outcome === 'missed') return t('panel.historyNotAttempted')
  if (outcome === 'waiting') {
    return attempts > 1 ? t('panel.historyAttemptsWaiting', { n: attempts }) : t('panel.historyWaiting')
  }
  if (outcome === 'interrupted') {
    return attempts > 0 ? t('panel.historyAttemptsInterrupted', { n: attempts }) : ''
  }
  // A failure or a user stop is worth counting even when it happened on the
  // very first attempt; a single successful send says nothing extra.
  if (attempts <= 1) {
    if (outcome === 'failed' && attempts === 1) return t('panel.historyAttemptsFailed', { n: 1 })
    if (outcome === 'stopped' && attempts === 1) return t('panel.historyAttemptsStopped', { n: 1 })
    return ''
  }
  if (outcome === 'sent') return t('panel.historyAttemptsSent', { n: attempts })
  if (outcome === 'stopped') return t('panel.historyAttemptsStopped', { n: attempts })
  if (outcome === 'sending' || outcome === 'retrying') return t('panel.historyAttemptsTrying', { n: attempts })
  return t('panel.historyAttemptsFailed', { n: attempts })
}

/**
 * Clamp one coordinate into the viewport.
 * @param {number} value - raw coordinate.
 * @param {number} min - lower bound.
 * @param {number} max - upper bound.
 * @returns {number} clamped value.
 */
function clamp(value, min, max) {
  return Math.max(min, Math.min(Math.max(min, max), value))
}

/** The drag handle: six dots, drawn as circles so no font can mangle it. */
const GRIP_ICON = h('svg', { width: 8, height: 12, viewBox: '0 0 8 12', 'aria-hidden': true },
  [0, 1, 2].flatMap((row) => [2, 6].map((x) => h('circle', {
    key: `${x}-${row}`,
    cx: x,
    cy: 2 + row * 4,
    r: 1.25,
    fill: 'currentColor',
  }))))

/**
 * Which gap a drop would fall into.
 *
 * Measured against the rows' own boxes instead of `elementFromPoint`, so the
 * answer stays right above the dragged row, in the gaps between rows, over the
 * last row, and past the end of the list — the four places a pointer actually
 * spends time during a drag. The maths lives in `drag-geometry.js` so it can be
 * tested without a browser; a drag in progress uses `dragTargetIndex`, which
 * measures the lifted row by its centre against the rows that stay.
 */

/**
 * Default panel geometry next to the toggle.
 * @param {DOMRect|undefined} anchor - toggle bounds.
 * @param {number} width - panel width.
 * @param {number} height - panel height budget.
 * @returns {{ x: number, y: number }} viewport position.
 */
function placePanel(anchor, width, height) {
  const viewportWidth = globalThis.innerWidth ?? 1024
  const viewportHeight = globalThis.innerHeight ?? 800
  if (anchor === undefined) {
    return { x: clamp(viewportWidth - width - EDGE, EDGE, viewportWidth - width - EDGE), y: viewportHeight - height - EDGE }
  }
  const x = clamp(anchor.right - width, EDGE, viewportWidth - width - EDGE)
  const above = anchor.top - height - 10
  const y = above >= TOP_EDGE ? above : clamp(anchor.bottom + 10, TOP_EDGE, viewportHeight - height - EDGE)
  return { x, y }
}

/**
 * The pictures of one entry, as thumbnails.
 *
 * A thumbnail is a real `<img>` with a data URL rather than a CSS background:
 * the browser then decodes lazily and the alt text is available to a screen
 * reader. Removal is only offered where the caller can act on it — a sent entry
 * keeps its picture as a record.
 * @param {object} props - strip props.
 * @returns {object|null} React element, or null when there is nothing to show.
 */
function ImageStrip(props) {
  const { images, t, onPreview, onRemove, limit } = props
  const list = Array.isArray(images) ? images : []
  if (list.length === 0) return null
  const shown = list.slice(0, Number.isFinite(limit) ? limit : 3)
  const hidden = list.length - shown.length
  const captionOf = (image) => `${image.name !== undefined ? image.name : t('panel.image')} · ${formatBytes(imageBytes(image))}`
  return h('div', { className: 'pc-images' },
    shown.map((image) => h('span', { className: 'pc-thumb-wrap', key: image.id },
      h('button', {
        type: 'button',
        className: `pc-thumb${typeof onPreview === 'function' ? '' : ' is-static'}`,
        title: captionOf(image),
        'aria-label': t('panel.imagePreview'),
        onClick: typeof onPreview === 'function' ? () => onPreview(image) : undefined,
      }, h('img', { src: dataUrlOfImage(image), alt: image.name ?? t('panel.image'), loading: 'lazy' })),
      typeof onRemove === 'function'
        ? h('button', {
          type: 'button',
          className: 'pc-thumb-x',
          title: t('panel.removeImage'),
          'aria-label': t('panel.removeImage'),
          onClick: () => onRemove(image.id),
        }, '✕')
        : null)),
    hidden > 0
      ? h('button', {
        type: 'button',
        className: 'pc-thumb-more',
        title: list.slice(shown.length).map(captionOf).join('\n'),
        'aria-label': t('panel.imagePreview'),
        onClick: () => { if (typeof onPreview === 'function') onPreview(list[shown.length]) },
      }, `+${hidden}`)
      : null)
}

/**
 * The files of one entry that are not pictures, as a row of chips.
 *
 * Only the record is here (name, size); the bytes live in IndexedDB until the
 * entry is sent, which is why a chip can be drawn without decoding anything.
 * @param {object} props - strip props.
 * @returns {object|null} React element, or null when there is nothing to show.
 */
function FileStrip(props) {
  const { files, t, onRemove } = props
  const list = Array.isArray(files) ? files : []
  if (list.length === 0) return null
  return h('div', { className: 'pc-files' },
    list.map((file) => {
      const name = file.name !== undefined && file.name !== '' ? file.name : t('panel.file')
      return h('span', { className: 'pc-file', key: file.id, title: `${name} · ${formatBytes(file.size)}` },
        h('span', { className: 'pc-file-name' }, name),
        h('span', { className: 'pc-file-size' }, formatBytes(file.size)),
        typeof onRemove === 'function'
          ? h('button', {
            type: 'button',
            className: 'pc-file-x',
            title: t('panel.removeFile'),
            'aria-label': t('panel.removeFile'),
            onClick: () => onRemove(file.id),
          }, '✕')
          : null)
    }))
}

/**
 * A picture at full size over the panel, closed by Escape or a click outside.
 * @param {object} props - preview props.
 * @returns {object} React element.
 */
function ImagePreview(props) {
  const { image, t, onClose } = props
  React.useEffect(() => {
    const onKeyDown = (event) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      onClose()
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => document.removeEventListener('keydown', onKeyDown, true)
  }, [onClose])
  return h('div', {
    className: 'pc-preview-backdrop',
    role: 'dialog',
    'aria-modal': true,
    'aria-label': t('panel.imagePreview'),
    onClick: onClose,
  }, h('img', {
    className: 'pc-preview-image',
    src: dataUrlOfImage(image),
    alt: image.name ?? t('panel.image'),
    onClick: (event) => event.stopPropagation(),
  }))
}

/**
 * One draggable, editable row.
 *
 * The gesture itself lives in the list (`startRowDrag`): only the list can see
 * every row's box, and those boxes are what decide where a drop lands.
 * @param {object} props - row props.
 * @returns {object} React element.
 */
function ClipRow(props) {
  const {
    item, index, t, onDelete, onEdit, onSend, onRequeue, sending, disabled,
    ordinal, canDrag, dragging, dropAbove, dropBelow, onGripDown, onNudge, onSchedule,
    onPreviewImage, onRemoveImage, onRemoveFile, historyRow, batchLabel,
  } = props
  const [editing, setEditing] = React.useState(false)
  const [draftText, setDraftText] = React.useState(item.text)
  const [scheduling, setScheduling] = React.useState(false)
  const [clock, setClock] = React.useState('')

  React.useEffect(() => {
    if (!editing) setDraftText(item.text)
  }, [editing, item.text])

  const save = () => {
    setEditing(false)
    if (draftText.trim() !== '' && draftText !== item.text) onEdit(item.id, draftText)
  }

  /**
   * Open the time picker, prefilled with five minutes from now: far enough away
   * to be a real schedule, soon enough to be obvious what the value means.
   * @returns {void}
   */
  const beginSchedule = () => {
    if (typeof onSchedule !== 'function') return
    if (typeof item.sendAt === 'number') {
      onSchedule(item.id, null)
      return
    }
    setClock(formatClock(Date.now() + 5 * 60000))
    setScheduling(true)
  }

  /**
   * Commit the picked time, refusing text that is not a clock value.
   * @returns {void}
   */
  const confirmSchedule = () => {
    const at = parseClock(clock, Date.now())
    if (at === null) return
    onSchedule(item.id, at)
    setScheduling(false)
  }

  const rowClass = ['pc-row']
  if (dragging) rowClass.push('is-drag-source')
  if (dropAbove) rowClass.push('is-drop-above')
  if (dropBelow) rowClass.push('is-drop-below')
  if (item.status === STATUS_SENDING) rowClass.push('is-sending')
  if (item.status === STATUS_FAILED) rowClass.push('is-failed')
  if (item.status === STATUS_FAILED && item.stopped === true) rowClass.push('is-stopped')
  if (historyRow === true) rowClass.push('is-history')
  const statusInfo = statusInfoOf(item)
  const historyAttempt = historyRow === true ? historyAttemptNote(item, t) : ''
  const historyStamp = historyRow === true ? (item.lastAttemptAt ?? item.queuedAt) : undefined
  const historyTime = historyRow === true ? historyTimeText(historyStamp) : ''

  return h('div', {
    className: rowClass.join(' '),
    'data-item-id': item.id,
    'data-item-index': index,
  },
  ordinal === undefined
    ? null
    : h('div', { className: 'pc-ord-wrap' },
      canDrag
        ? h('span', {
          className: 'pc-grip',
          role: 'button',
          tabIndex: 0,
          title: t('panel.dragHint'),
          'aria-label': t('panel.reorder'),
          onPointerDown: onGripDown,
          onKeyDown: (event) => {
            if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
            event.preventDefault()
            onNudge(event.key === 'ArrowUp' ? -1 : 1)
          },
        }, GRIP_ICON)
        : null,
      h('span', { className: 'pc-ord', title: t('panel.reorder'), 'aria-hidden': true }, String(ordinal))),
  h('div', { className: 'pc-row-main' },
    editing
      ? h('textarea', {
        className: 'pc-edit-input',
        value: draftText,
        autoFocus: true,
        onChange: (event) => setDraftText(event.target.value),
        onBlur: save,
        onKeyDown: (event) => {
          if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault()
            save()
          } else if (event.key === 'Escape') {
            event.preventDefault()
            setDraftText(item.text)
            setEditing(false)
          }
        },
      })
      : item.text === ''
        ? null
        : h('div', {
          className: `pc-text${item.status === STATUS_SENT ? ' is-sent' : ''}`,
          title: t('panel.editHint'),
          onDoubleClick: () => { if (!sending && !disabled && historyRow !== true) setEditing(true) },
        }, item.text),
    h(ImageStrip, {
      images: item.images,
      t,
      onPreview: onPreviewImage,
      onRemove: item.status === STATUS_PENDING && !sending && !disabled && historyRow !== true && typeof onRemoveImage === 'function'
        ? (imageId) => onRemoveImage(item.id, imageId)
        : undefined,
    }),
    h(FileStrip, {
      files: item.files,
      t,
      onRemove: item.status === STATUS_PENDING && !sending && !disabled && historyRow !== true && typeof onRemoveFile === 'function'
        ? (fileId) => onRemoveFile(item.id, fileId)
        : undefined,
    }),
    item.status === STATUS_FAILED && typeof item.error === 'string'
      ? h('div', { className: 'pc-error' }, t(`panel.${item.error}`))
      : null,
    historyRow === true
      ? h('div', { className: 'pc-history-meta', title: historyTitleText(historyStamp) },
        batchLabel !== undefined && batchLabel !== ''
          ? h('span', { className: 'pc-batch-tag', title: `${t('panel.historyBatch')}: ${batchLabel}` }, batchLabel)
          : null,
        historyTime !== '' ? h('span', { className: 'pc-history-time' }, historyTime) : null,
        historyAttempt !== '' ? h('span', { className: 'pc-history-attempt' }, historyAttempt) : null)
      : null,
    scheduling
      ? h('div', { className: 'pc-sched-row' },
        h('input', {
          type: 'time',
          className: 'pc-sched-input',
          value: clock,
          autoFocus: true,
          onChange: (event) => setClock(event.target.value),
          onKeyDown: (event) => {
            if (event.key === 'Enter') {
              event.preventDefault()
              confirmSchedule()
            } else if (event.key === 'Escape') {
              event.preventDefault()
              setScheduling(false)
            }
          },
        }),
        h('button', {
          type: 'button',
          className: 'pc-btn',
          disabled: parseClock(clock, Date.now()) === null,
          onClick: confirmSchedule,
        }, t('panel.scheduleConfirm')),
        h('button', { type: 'button', className: 'pc-btn', onClick: () => setScheduling(false) }, t('panel.scheduleCancel')),
        h('span', { className: 'pc-tiny' }, t('panel.scheduleNote')))
      : null,
  ),
  typeof item.sendAt === 'number'
    ? h('span', { className: 'pc-sched-badge', title: t('panel.scheduleHint') }, `${CLOCK_GLYPH} ${formatClock(item.sendAt)}`)
    : null,
  h('span', { className: `pc-status ${statusInfo.cls}` }, t(`panel.${statusInfo.key}`)),
  h('button', {
    type: 'button',
    className: 'pc-btn pc-btn-icon',
    title: t('panel.edit'),
    'aria-label': t('panel.edit'),
    disabled: sending || disabled || historyRow === true || item.status === STATUS_SENT,
    onClick: () => setEditing(true),
  }, '✎'),
  typeof onSchedule === 'function'
    ? h('button', {
      type: 'button',
      className: `pc-btn pc-btn-icon${typeof item.sendAt === 'number' ? ' is-armed' : ''}`,
      title: typeof item.sendAt === 'number' ? t('panel.unschedule') : t('panel.schedule'),
      'aria-label': typeof item.sendAt === 'number' ? t('panel.unschedule') : t('panel.schedule'),
      disabled: sending || disabled,
      onClick: beginSchedule,
    }, CLOCK_GLYPH)
    : null,
  (item.status === STATUS_SENT || (historyRow === true && (item.status === STATUS_FAILED || item.status === STATUS_PENDING)))
    && typeof onRequeue === 'function'
    ? h('button', {
      type: 'button',
      className: 'pc-btn pc-btn-icon',
      title: t('panel.requeue'),
      'aria-label': t('panel.requeue'),
      disabled: sending,
      onClick: () => onRequeue(item.id),
    }, '↺')
    : null,
  item.status !== STATUS_SENT && (historyRow === true || !(typeof onRequeue === 'function' && item.status === STATUS_SENT))
    ? h('button', {
      type: 'button',
      className: 'pc-btn pc-btn-icon',
      title: t('panel.sendOne'),
      'aria-label': t('panel.sendOne'),
      disabled: sending || disabled || item.status === STATUS_SENT,
      onClick: () => onSend(item.id),
    }, '▶')
    : null,
  h('button', {
    type: 'button',
    className: 'pc-btn pc-btn-icon',
    title: t('panel.delete'),
    'aria-label': t('panel.delete'),
    disabled: sending,
    onClick: () => onDelete(item.id),
  }, '✕'))
}

/**
 * The long-paste question: paste it as normal, stash it in the clipboard, or
 * send it right away — with an opt-in for remembering "stash it".
 * @param {object} props - prompt props.
 * @returns {object} React element.
 */
function PastePrompt(props) {
  const { text, t, remember, setRemember, onCancel, onChoose } = props
  const lines = text.split('\n').length

  React.useEffect(() => {
    const onKeyDown = (event) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      onCancel()
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => document.removeEventListener('keydown', onKeyDown, true)
  }, [onCancel])

  const preview = text.length > 240 ? `${text.slice(0, 240)}…` : text

  return ReactDOM.createPortal(
    h('div', { className: 'pc-prompt-backdrop' },
      h('div', {
        className: 'pc-prompt',
        role: 'dialog',
        'aria-label': t('paste.title'),
      },
      h('div', { className: 'pc-prompt-title' }, t('paste.title')),
      h('div', { className: 'pc-prompt-meta' }, `${text.length} ${t('paste.chars')} · ${lines} ${t('paste.lines')}`),
      h('pre', { className: 'pc-prompt-text' }, preview),
      h('label', { className: 'pc-prompt-remember' },
        h('input', {
          type: 'checkbox',
          checked: remember,
          onChange: (event) => setRemember(event.target.checked),
        }),
        h('span', null, t('paste.remember'))),
      h('div', { className: 'pc-prompt-actions' },
        h('button', { type: 'button', className: 'pc-btn', onClick: onCancel }, t('paste.cancel')),
        h('button', { type: 'button', className: 'pc-btn', onClick: () => onChoose(PASTE_CLIP) }, t('paste.toClip')),
        h('button', { type: 'button', className: 'pc-btn pc-btn-primary', onClick: () => onChoose('send') }, t('paste.send'))))),
    document.body)
}

/**
 * Locale key for every refusal the queue section can be handed, by reason.
 *
 * The host port answers `{reason, detail}` and the stash helpers answer in the
 * same shape (`files`, `unsupported`, `tooMany`, `empty`, `stashFailed`), so one
 * table turns any of them into the one line the section shows. An unknown reason
 * falls back to "refused" at the call site rather than rendering a raw key.
 * @type {Record<string, string>}
 */
const QUEUE_REASON_KEYS = {
  stale: 'queue.reasonStale',
  refused: 'queue.reasonRefused',
  unavailable: 'queue.reasonUnavailable',
  files: 'queue.reasonFiles',
  unsupported: 'queue.reasonUnsupported',
  tooMany: 'queue.reasonTooMany',
  tooLarge: 'queue.reasonTooLarge',
  storageFull: 'queue.reasonStorageFull',
  empty: 'queue.reasonEmpty',
  stashFailed: 'queue.reasonStashFailed',
}

/**
 * The notice text for a bulk move that left rows behind.
 * @param {{moved: number, skipped: number, failed: number}} tally - the counts.
 * @param {Function} t - translator.
 * @returns {string} one line.
 */
function stashTallyText(tally, t) {
  const parts = []
  if (tally.moved > 0) parts.push(`${t('queue.movedCount')} ${tally.moved}`)
  if (tally.skipped > 0) parts.push(`${t('queue.skippedCount')} ${tally.skipped}`)
  if (tally.failed > 0) parts.push(`${t('queue.failedCount')} ${tally.failed}`)
  return parts.join('，')
}

/**
 * The host's pending queue, listed and editable in place.
 *
 * These are messages the composer already handed to DSH that are still waiting
 * for their own turn. They are not clipboard entries, so they are drawn from the
 * host's projection and acted on through `conversation.updateQueue`: after a
 * change the row disappears or updates because the host said so, never because
 * this component decided it did.
 *
 * Only `edit` and `remove` exist in the host's vocabulary; there is no move, and
 * faking one by removing and re-sending would lose the original occurrence. The
 * header says so rather than offering a grip that cannot work.
 *
 * What the header does offer is the way back into the clipboard, where this
 * plugin owns the ordering: `↺` removes one occurrence and stores its content
 * again, and the header button does the same for every row that can come back.
 * The content is read out of the projection before `remove` drops it, so a row
 * whose content cannot be rebuilt — one carrying a file, whose bytes the host
 * never keeps — keeps its button disabled and says why; the bulk action skips
 * such rows and reports how many it skipped.
 * @param {object} props - section props.
 * @returns {object|null} React element, or null when nothing is queued.
 */
function QueueSection(props) {
  const { items, hostQueue, sessionId, t, onToStash, onToStashAll } = props
  const [editingId, setEditingId] = React.useState(undefined)
  const [draftText, setDraftText] = React.useState('')
  const [busyId, setBusyId] = React.useState(undefined)
  const [busyAll, setBusyAll] = React.useState(false)
  const [problem, setProblem] = React.useState(undefined)
  /** What the last "all rows" move did, when it could not move every row. */
  const [tally, setTally] = React.useState(undefined)
  const rows = (Array.isArray(items) ? items : []).map(describeQueueItem).filter((row) => row.id !== '')
  if (rows.length === 0) return null
  const canAct = typeof hostQueue?.edit === 'function' && typeof hostQueue?.remove === 'function'
  const canStash = typeof onToStash === 'function' && typeof onToStashAll === 'function'
  const busy = busyId !== undefined || busyAll

  /**
   * @param {object} result - what the port answered.
   * @returns {void}
   */
  const report = (result) => {
    if (result?.ok === true) return
    setProblem({ reason: result?.reason ?? 'refused', detail: result?.detail })
  }

  /**
   * @param {object} row - the queue row.
   * @returns {Promise<void>} completion of the host call.
   */
  const remove = async (row) => {
    if (!canAct || busy) return
    setBusyId(row.id)
    setProblem(undefined)
    const result = await hostQueue.remove(sessionId, row.id)
    setBusyId(undefined)
    report(result)
  }

  /**
   * @param {object} row - the queue row.
   * @returns {Promise<void>} completion of the host call.
   */
  const save = async (row) => {
    if (!canAct || busy) return
    if (draftText.trim() === '' || draftText === row.text) {
      setEditingId(undefined)
      return
    }
    setBusyId(row.id)
    setProblem(undefined)
    const result = await hostQueue.edit(sessionId, row.id, draftText)
    setBusyId(undefined)
    if (result?.ok === true) setEditingId(undefined)
    else report(result)
  }

  /**
   * Move one row back into the clipboard: the owner of `onToStash` removes the
   * occurrence from the host and stores its content, in that order.
   * @param {object} row - the queue row.
   * @returns {Promise<void>} completion of the move.
   */
  const stash = async (row) => {
    if (!canAct || !canStash || busy) return
    setBusyId(row.id)
    setProblem(undefined)
    setTally(undefined)
    const result = await onToStash(row.id)
    setBusyId(undefined)
    report(result)
  }

  /**
   * Move every row that can come back. Rows the host refuses or the projection
   * cannot give back are counted in a notice instead of failing the whole move:
   * the ones that did come back already have, and must not look undone.
   * @returns {Promise<void>} completion of the move.
   */
  const stashAll = async () => {
    if (!canAct || !canStash || busy) return
    setBusyAll(true)
    setProblem(undefined)
    setTally(undefined)
    const result = await onToStashAll()
    setBusyAll(false)
    if (result?.ok !== true) {
      report(result)
      return
    }
    if (result.skipped > 0 || result.failed > 0) setTally(result)
  }

  const cancel = () => {
    setEditingId(undefined)
    setDraftText('')
  }

  return h('div', { className: 'pc-queue' },
    h('div', { className: 'pc-queue-head' },
      h('span', { className: 'pc-tiny' }, `${t('queue.title')}（${rows.length}）`),
      h('span', { className: 'pc-spacer' }),
      h('button', {
        type: 'button',
        className: 'pc-btn pc-btn-mini pc-queue-all',
        title: t('queue.toStashAllHint'),
        'aria-label': t('queue.toStashAll'),
        disabled: !canAct || !canStash || busy,
        onClick: () => { void stashAll() },
      }, t('queue.toStashAll'))),
    h('div', { className: 'pc-queue-note' }, canAct ? t('queue.note') : t('queue.reasonUnavailable')),
    rows.map((row, index) => h('div', {
      key: row.id,
      className: 'pc-row pc-qrow',
      'data-queue-id': row.id,
    },
    h('span', { className: 'pc-ord', title: t('queue.position'), 'aria-hidden': true }, String(index + 1)),
    h('div', { className: 'pc-row-main' },
      editingId === row.id
        ? h('textarea', {
          className: 'pc-edit-input',
          value: draftText,
          autoFocus: true,
          onChange: (event) => setDraftText(event.target.value),
          onKeyDown: (event) => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault()
              void save(row)
            } else if (event.key === 'Escape') {
              event.preventDefault()
              cancel()
            }
          },
        })
        : h('div', { className: 'pc-text', title: row.text }, row.preview),
      row.editable || editingId === row.id
        ? null
        : h('div', { className: 'pc-tiny' }, t(row.stashable ? 'queue.notTextImages' : 'queue.notText'))),
    editingId === row.id
      ? null
      : h('button', {
        type: 'button',
        className: 'pc-btn pc-btn-icon pc-queue-stash',
        title: row.stashable
          ? t('queue.toStash')
          : t(QUEUE_REASON_KEYS[row.stashBlocked] ?? 'queue.reasonUnsupported'),
        'aria-label': t('queue.toStash'),
        disabled: !canAct || !canStash || !row.stashable || busy,
        onClick: () => { void stash(row) },
      }, '↺'),
    editingId === row.id
      ? h('button', {
        type: 'button',
        className: 'pc-btn pc-btn-icon',
        title: t('queue.save'),
        'aria-label': t('queue.save'),
        disabled: busy,
        onClick: () => { void save(row) },
      }, '✓')
      : h('button', {
        type: 'button',
        className: 'pc-btn pc-btn-icon',
        title: row.editable ? t('queue.edit') : t('queue.editBlocked'),
        'aria-label': t('queue.edit'),
        disabled: !canAct || !row.editable || busy,
        onClick: () => {
          setEditingId(row.id)
          setDraftText(row.text)
          setProblem(undefined)
        },
      }, '✎'),
    editingId === row.id
      ? h('button', {
        type: 'button',
        className: 'pc-btn pc-btn-icon',
        title: t('queue.cancel'),
        'aria-label': t('queue.cancel'),
        onClick: cancel,
      }, '↩')
      : h('button', {
        type: 'button',
        className: 'pc-btn pc-btn-icon',
        title: t('queue.remove'),
        'aria-label': t('queue.remove'),
        disabled: !canAct || busy,
        onClick: () => { void remove(row) },
      }, '✕'))),
    tally === undefined
      ? null
      : h('div', { className: 'pc-tiny' }, stashTallyText(tally, t)),
    problem === undefined
      ? null
      : h('div', { className: 'pc-error', title: problem.detail ?? '' }, t(QUEUE_REASON_KEYS[problem.reason] ?? 'queue.reasonRefused')))
}

/**
 * The panel: batch header, add box, entry rows, and the send controls.
 * @param {object} props - panel props.
 * @returns {object} React element.
 */
function ClipPanel(props) {
  const { state, driverState, t, persistenceKind, queuedCount, anchor, onClose, actions, sessionLabel } = props
  const { queueItems, hostQueue, sessionId } = props
  const batches = actions.batches()
  const batch = actions.activeBatch()
  const allItems = actions.items()
  const items = allItems.filter((item) => item.status !== STATUS_SENT)
  // 发送历史 is session-wide: every entry that ever entered a send attempt,
  // across all batches of this Session, with its current outcome.
  const historyItems = historyOfSession(state, sessionId)
  const historyProblems = historyItems.filter((item) => {
    const outcome = historyOutcome(item)
    return outcome === 'failed' || outcome === 'stopped' || outcome === 'missed' || outcome === 'interrupted'
  }).length
  const historyBatchName = (batchId) => {
    const index = batches.findIndex((row) => row.id === batchId)
    if (index < 0) return ''
    const row = batches[index]
    return row.name !== '' ? row.name : t('panel.defaultBatch', { index: index + 1 })
  }
  // The badge/toggle count every pending entry in the Session, but "send this
  // batch" and its schedule only act on the active batch. An empty active batch
  // must not borrow another batch's count and render an enabled no-op button.
  const pendingBatch = items.length
  const pending = actions.pending()
  const pendingAll = actions.pendingAll()
  /** Whether a long paste in the composer goes straight into the clipboard. */
  const pasteStashes = state.paste?.mode === PASTE_CLIP
  const retryPref = state.retry ?? { enabled: false, times: RETRY_TIMES.default }
  const retryEnabled = retryPref.enabled === true
  const retryTimes = Number.isFinite(retryPref.times) ? retryPref.times : RETRY_TIMES.default
  const [draftText, setDraftText] = React.useState('')
  /** Pictures picked but not yet stashed: they belong to the next entry. */
  const [draftImages, setDraftImages] = React.useState([])
  /** Files (anything that is not a picture) picked but not yet stashed. */
  const [draftFiles, setDraftFiles] = React.useState([])
  /** Why the last attachment batch came up short, as a locale key. */
  const [attachNotice, setAttachNotice] = React.useState(null)
  /** The picture shown over the panel, when one is open. */
  const [preview, setPreview] = React.useState(null)
  const [dropActive, setDropActive] = React.useState(false)
  const fileInput = React.useRef(undefined)
  /** Bumped on every ingest, so a slow decode cannot land on the wrong entry. */
  const ingestToken = React.useRef(0)
  const [renaming, setRenaming] = React.useState(undefined)
  const renameCancelled = React.useRef(false)
  const [historyOpen, setHistoryOpen] = React.useState(false)
  const [batchScheduling, setBatchScheduling] = React.useState(false)
  const [batchClock, setBatchClock] = React.useState('')
  const [position, setPosition] = React.useState(undefined)
  /**
   * The size being dragged out right now, or undefined. The store keeps the
   * settled size, so a reload reopens the panel the size it was left; this state
   * only paints the frames in between.
   */
  const [resize, setResize] = React.useState(undefined)
  const viewportWidth = globalThis.innerWidth ?? 1024
  const viewportHeight = globalThis.innerHeight ?? 800
  const width = resize !== undefined
    ? resize.w
    : (state.panel.w !== null
      ? clamp(state.panel.w, PANEL_WIDTH.min, Math.max(PANEL_WIDTH.min, viewportWidth - 2 * EDGE))
      : Math.min(PANEL_MAX_WIDTH, viewportWidth - 2 * EDGE))
  const heightBudget = resize !== undefined
    ? resize.h
    : (state.panel.h !== null
      ? clamp(state.panel.h, PANEL_HEIGHT.min, Math.max(PANEL_HEIGHT.min, viewportHeight - TOP_EDGE - EDGE))
      : Math.min(420, Math.round(viewportHeight * 0.6)))
  /**
   * The panel's `max-height`: it may never grow past the height it was placed
   * with. The old automatic "+120 slack" let a long panel extend over the
   * composer and the toggle that anchors it — clicking the composer then hit the
   * send-all button drawn on top of it. A size the user dragged out is applied
   * exactly as given (including as an explicit height below).
   */
  const panelMaxHeight = heightBudget
  const explicitHeight = resize !== undefined || state.panel.h !== null
  const resizeState = React.useRef(undefined)
  const dragState = React.useRef(undefined)
  const panelRef = React.useRef(undefined)
  /** The pending list: the rows a drag measures against. */
  const listRef = React.useRef(undefined)
  /** The scrolling body: what edge auto-scroll moves while a row is dragged. */
  const scrollRef = React.useRef(undefined)
  const rowDrag = React.useRef(undefined)
  /** `{ id, insert }` while a row is being dragged: the source row and the gap. */
  const [rowDragView, setRowDragView] = React.useState(undefined)

  // A row (or the whole panel) can disappear mid-gesture: never leak listeners.
  React.useEffect(() => () => { rowDrag.current?.() }, [])

  const geometry = position
    ?? (state.panel.x !== null && state.panel.y !== null
      ? { x: clamp(state.panel.x, EDGE, (globalThis.innerWidth ?? 1024) - width - EDGE), y: clamp(state.panel.y, TOP_EDGE, (globalThis.innerHeight ?? 800) - heightBudget - EDGE) }
      : placePanel(anchor, width, heightBudget))

  React.useEffect(() => {
    const onKeyDown = (event) => {
      if (event.key !== 'Escape') return
      // A long-paste question owns Escape while it is up, and the row editor
      // cancels the edit; anywhere else in the panel collapse wins.
      if (document.querySelector('.pc-prompt') !== null) return
      // The picture preview and a time picker are layers above the panel: their
      // own Escape handler closes just that layer. Without these guards the
      // panel's capture listener ran first and collapsed the whole panel too.
      if (preview !== null) return
      const target = event.target
      if (target !== null && target !== undefined
        && (target.classList?.contains('pc-edit-input') === true
          || target.classList?.contains('pc-chip-input') === true
          || target.classList?.contains('pc-sched-input') === true)) return
      event.stopPropagation()
      onClose()
    }
    const onResize = () => setPosition(undefined)
    document.addEventListener('keydown', onKeyDown, true)
    globalThis.addEventListener('resize', onResize)
    return () => {
      document.removeEventListener('keydown', onKeyDown, true)
      globalThis.removeEventListener('resize', onResize)
    }
  }, [onClose, preview])

  const startDrag = (event) => {
    if (event.button !== 0) return
    // The whole header strip drags the panel, but it holds buttons: pressing
    // one must reach that button, not turn the press into a panel drag.
    const origin = event.target
    const header = event.currentTarget
    if (origin !== null && origin !== undefined
      && typeof origin.closest === 'function' && origin.closest('button, input, select, textarea, a') !== null) return
    // A disabled button may route pointerdown to the header instead of itself;
    // its rectangle still belongs to the button, not the drag surface. The
    // padding above/beside it stays draggable because buttons start below it.
    if (origin === header && header !== null && typeof header.querySelectorAll === 'function') {
      for (const control of header.querySelectorAll('button, input, select, textarea, a')) {
        const box = control.getBoundingClientRect()
        if (event.clientX >= box.left && event.clientX <= box.right && event.clientY >= box.top && event.clientY <= box.bottom) return
      }
    }
    const rect = panelRef.current?.getBoundingClientRect()
    if (rect === undefined) return
    dragState.current = { pointerX: event.clientX, pointerY: event.clientY, baseX: rect.left, baseY: rect.top }
    setPosition({ x: rect.left, y: rect.top })

    const onMove = (moveEvent) => {
      const drag = dragState.current
      if (drag === undefined) return
      setPosition({
        x: clamp(drag.baseX + (moveEvent.clientX - drag.pointerX), EDGE, (globalThis.innerWidth ?? 1024) - width - EDGE),
        y: clamp(drag.baseY + (moveEvent.clientY - drag.pointerY), TOP_EDGE, (globalThis.innerHeight ?? 800) - 80),
      })
    }
    const onUp = () => {
      dragState.current = undefined
      globalThis.removeEventListener('pointermove', onMove)
      globalThis.removeEventListener('pointerup', onUp)
      const settled = panelRef.current?.getBoundingClientRect()
      if (settled !== undefined) actions.setPanelPosition(Math.round(settled.left), Math.round(settled.top))
    }
    globalThis.addEventListener('pointermove', onMove)
    globalThis.addEventListener('pointerup', onUp)
  }

  /**
   * Resize the panel by dragging its corner grip.
   *
   * The size is bounded by the space to the right of and below the panel, not
   * just by the model's own limits: a panel dragged wider than the window would
   * push its own header buttons off screen and there is nothing left to grab it
   * by. Double-clicking the grip forgets the stored size and goes back to the
   * automatic one.
   *
   * The panel's top-left corner is pinned first. Without that the panel is
   * placed against the composer toggle on every render, so the anchor (the
   * right edge) stays put while the width changes: the corner under the pointer
   * would not follow it and a drag would feel like it does nothing.
   * @param {object} event - pointerdown from the grip.
   * @returns {void}
   */
  const startResize = (event) => {
    if (event.button !== 0) return
    event.preventDefault()
    event.stopPropagation()
    const rect = panelRef.current?.getBoundingClientRect()
    if (rect === undefined || rect === null) return
    const base = { width: rect.width, height: rect.height, left: rect.left, top: rect.top }
    if (state.panel.x === null || state.panel.y === null) {
      actions.setPanelPosition(Math.round(base.left), Math.round(base.top))
    }
    const limit = () => ({
      maxW: Math.max(PANEL_WIDTH.min, Math.min(PANEL_WIDTH.max, (globalThis.innerWidth ?? 1024) - base.left - EDGE)),
      maxH: Math.max(PANEL_HEIGHT.min, Math.min(PANEL_HEIGHT.max, (globalThis.innerHeight ?? 800) - base.top - EDGE)),
    })
    resizeState.current = { pointerX: event.clientX, pointerY: event.clientY, base, last: undefined }
    const onMove = (moveEvent) => {
      const drag = resizeState.current
      if (drag === undefined) return
      const bounds = limit()
      const next = {
        w: Math.round(clamp(drag.base.width + (moveEvent.clientX - drag.pointerX), PANEL_WIDTH.min, bounds.maxW)),
        h: Math.round(clamp(drag.base.height + (moveEvent.clientY - drag.pointerY), PANEL_HEIGHT.min, bounds.maxH)),
      }
      drag.last = next
      setResize(next)
    }
    const onUp = () => {
      const drag = resizeState.current
      resizeState.current = undefined
      globalThis.removeEventListener('pointermove', onMove)
      globalThis.removeEventListener('pointerup', onUp)
      globalThis.removeEventListener('pointercancel', onUp)
      setResize(undefined)
      if (drag?.last !== undefined) actions.setPanelSize(drag.last.w, drag.last.h)
    }
    globalThis.addEventListener('pointermove', onMove)
    globalThis.addEventListener('pointerup', onUp)
    globalThis.addEventListener('pointercancel', onUp)
  }

  /** Forget the dragged-out size: the panel goes back to its automatic one. */
  const resetPanelSize = () => {
    if (state.panel.w === null && state.panel.h === null) return
    actions.setPanelSize(null, null)
  }

  /**
   * Reorder a row by dragging its grip.
   *
   * The whole gesture is owned here rather than by the row: every decision needs
   * the boxes of *all* rows, and only the list has them. Each move re-reads the
   * DOM, so the numbers stay correct even while earlier moves are still
   * rendering — no index bookkeeping can drift.
   * @param {string} id - id of the row being dragged.
   * @param {object} event - pointerdown from that row's grip.
   * @returns {void}
   */
  const startRowDrag = (id, event) => {
    if (event.button !== 0) return
    // The pending list, not the scrolling body: the body also holds the sent
    // bucket, whose rows carry the same data-item-id, and measuring a drag
    // against those would put every target past the end of the list.
    const list = listRef.current
    const scroller = scrollRef.current
    if (list === undefined || list === null) return
    event.preventDefault()
    event.stopPropagation()
    // Keep the handle focused so ↑ ↓ work straight after a click.
    if (typeof event.currentTarget?.focus === 'function') event.currentTarget.focus()
    const startY = event.clientY
    const rowsNow = () => [...list.querySelectorAll('[data-item-id]')]
    const boxOf = (row) => row.getBoundingClientRect()
    /**
     * The dragged row's height and where the pointer sits inside it, read once:
     * mid-drag its box is not a reliable measure (it moves as the row reorders),
     * and they are what turns the pointer into the row's own centre.
     */
    let drag = { height: 0, grabOffset: 0 }
    const row = rowsNow().find((candidate) => candidate.getAttribute('data-item-id') === id)
    if (row !== undefined) {
      const box = boxOf(row)
      drag = { height: box.height, grabOffset: startY - box.top }
    }
    let active = false
    let pointerY = startY

    /** Decide where the dragged row belongs now and move it there. */
    const applyDrag = () => {
      const rows = rowsNow().map((candidate) => ({
        id: candidate.getAttribute('data-item-id'),
        box: boxOf(candidate),
      }))
      const placement = dragPlacement(rows, id, pointerY, drag)
      if (placement === undefined) return
      setRowDragView((prev) => (prev !== undefined && prev.id === id && prev.insert === placement.target
        ? prev
        : { id, insert: placement.target }))
      if (placement.target !== placement.from) actions.moveItem(id, placement.target)
    }

    const onMove = (moveEvent) => {
      if (!active) {
        // A click on the grip must not reorder anything.
        if (Math.abs(moveEvent.clientY - startY) < 3) return
        active = true
        startAutoScroll()
      }
      pointerY = moveEvent.clientY
      applyDrag()
    }

    /**
     * Two directions of edge scrolling for a list longer than the panel: the
     * pointer resting near an edge keeps the list moving, so a row dragged past
     * the fold still has somewhere to go. A frame loop, because a pointer that
     * stands still sends no more moves.
     */
    let frame
    const startAutoScroll = () => {
      if (typeof globalThis.requestAnimationFrame !== 'function') return
      const step = () => {
        if (scroller !== null && scroller !== undefined) {
          const delta = edgeScrollStep(scroller.getBoundingClientRect(), pointerY)
          if (delta !== 0) {
            const before = scroller.scrollTop
            scroller.scrollTop += delta
            if (scroller.scrollTop !== before) applyDrag()
          }
        }
        frame = globalThis.requestAnimationFrame(step)
      }
      frame = globalThis.requestAnimationFrame(step)
    }

    const stop = () => {
      rowDrag.current = undefined
      setRowDragView(undefined)
      if (typeof globalThis.cancelAnimationFrame === 'function' && frame !== undefined) {
        globalThis.cancelAnimationFrame(frame)
      }
      globalThis.removeEventListener('pointermove', onMove)
      globalThis.removeEventListener('pointerup', stop)
      globalThis.removeEventListener('pointercancel', stop)
      globalThis.removeEventListener('blur', stop)
    }

    rowDrag.current = stop
    setRowDragView({ id, insert: items.findIndex((item) => item.id === id) })
    globalThis.addEventListener('pointermove', onMove)
    globalThis.addEventListener('pointerup', stop)
    globalThis.addEventListener('pointercancel', stop)
    globalThis.addEventListener('blur', stop)
  }

  /**
   * Drop preview for one row: a line above it, or below the last row.
   * @param {number} index - that row's position.
   * @returns {{ dropAbove: boolean, dropBelow: boolean }} class flags.
   */
  const dropFlags = (index) => {
    if (rowDragView === undefined) return { dropAbove: false, dropBelow: false }
    if (items[index] !== undefined && items[index].id === rowDragView.id) {
      return { dropAbove: false, dropBelow: false }
    }
    return {
      dropAbove: rowDragView.insert === index,
      dropBelow: rowDragView.insert >= items.length && index === items.length - 1,
    }
  }

  /**
   * Stash the draft: its text and anything attached to it — pictures and files.
   * @returns {void}
   */
  const add = () => {
    const id = actions.addItem(draftText, draftImages, draftFiles)
    if (id === undefined) return
    setDraftText('')
    setDraftImages([])
    setDraftFiles([])
    setAttachNotice(null)
  }

  /**
   * Turn picked, dropped or pasted files into draft attachments.
   *
   * The split is the Host's own rule, not a preference: a file whose declared
   * type is one of the accepted image types becomes a picture (it is stored
   * inline in the document, shrunk when heavy, and sent inline); anything else
   * becomes a file — its bytes go to IndexedDB and only a record into the
   * document, because the Host takes a generic file by receipt, never inline.
   * That is exactly how the composer's own file intake sorts a batch.
   *
   * A batch is accepted item by item and the first refusal is reported once, so
   * one oversized screenshot cannot cost the four good ones.
   * @param {File[]|FileList} files - candidate files.
   * @returns {Promise<void>} completion after decoding and storing.
   */
  const ingestFiles = async (files) => {
    const list = Array.from(files ?? [])
    if (list.length === 0) return
    const token = ingestToken.current + 1
    ingestToken.current = token
    const usedChars = typeof actions.imageChars === 'function' ? actions.imageChars() : 0
    const pictures = list.filter((file) => isImageMediaType(file?.type))
    const others = list.filter((file) => !isImageMediaType(file?.type))
    const { images, reason } = pictures.length === 0
      ? { images: [], reason: null }
      : await collectImages(pictures, { usedChars, count: draftImages.length })

    const stored = []
    let fileReason = null
    for (const file of others) {
      const record = fileRecordOf(file)
      const refusal = fileRefusal(record, { count: draftFiles.length + stored.length })
      if (refusal !== null) {
        fileReason ??= refusal
        continue
      }
      const kept = await actions.storeFile(record.id, file)
      if (!kept) {
        fileReason ??= 'fileNotStored'
        continue
      }
      stored.push(record)
    }

    // A second paste while the first was still decoding wins: the older result
    // would otherwise append itself to a draft the user already changed, and the
    // bytes it already stored would be referenced by nothing.
    if (ingestToken.current !== token) {
      if (stored.length > 0) actions.forgetFiles(stored.map((record) => record.id))
      return
    }
    if (images.length > 0) setDraftImages((current) => [...current, ...images])
    if (stored.length > 0) setDraftFiles((current) => [...current, ...stored])
    const refused = list.length - images.length - stored.length
    setAttachNotice(refused === 0 ? null : (reason ?? fileReason))
  }

  /** Drop one file from the draft, and its bytes with it. @param {string} fileId - record id. */
  const dropDraftFile = (fileId) => {
    setDraftFiles((current) => current.filter((file) => file.id !== fileId))
    actions.forgetFiles([fileId])
  }

  // Closing the panel throws the draft away, so its file bytes have to go too:
  // nothing in the document points at them yet.
  const draftFilesRef = React.useRef([])
  draftFilesRef.current = draftFiles
  React.useEffect(() => () => {
    if (draftFilesRef.current.length > 0) {
      actions.forgetFiles(draftFilesRef.current.map((file) => file.id))
    }
  }, [])

  /**
   * Whether a drag carries files rather than text or a row.
   * @param {DragEvent} event - dragover or drop.
   * @returns {boolean} true when files are being dragged.
   */
  const carriesFiles = (event) => {
    const types = event.dataTransfer?.types
    return types !== undefined && types !== null && Array.from(types).includes('Files')
  }

  const onDrop = (event) => {
    if (!carriesFiles(event)) return
    event.preventDefault()
    event.stopPropagation()
    setDropActive(false)
    void ingestFiles(event.dataTransfer?.files)
  }

  const sendThisBatch = () => {
    if (pendingBatch === 0) return
    void actions.sendBatch()
  }

  const sendEveryBatch = () => {
    if (pendingAll === 0) return
    void actions.sendAllBatches()
  }

  /**
   * Move one host-queued message back into the clipboard.
   *
   * The message is looked up in the projection this render was built from: the
   * host only ever gives an id, and its content has to be read before `remove`
   * drops the occurrence. A row that moved out of the queue in the meantime is
   * reported stale instead of being guessed at.
   * @param {string} id - the queued occurrence's identity.
   * @returns {Promise<object>} `{ok: true}` or a refusal in the port's shape.
   */
  const stashFromQueue = async (id) => {
    const message = queueItems.find((item) => item?.id === id)
    if (message === undefined) return { ok: false, reason: 'stale' }
    const usedChars = typeof actions.imageChars === 'function' ? actions.imageChars() : 0
    return stashQueueItem(hostQueue, sessionId, message, actions.addItem, { usedChars })
  }

  /**
   * Move every queued message that can come back, in queue order.
   *
   * A tally with nothing moved and something failed is reported as that failure
   * (so the section shows the host's own reason); anything partial comes back as
   * counts, because "moved 2 of 3" is the whole truth and is not an error.
   * @returns {Promise<object>} `{ok: true, moved, skipped, failed}` or a refusal.
   */
  const stashAllFromQueue = async () => {
    const usedChars = typeof actions.imageChars === 'function' ? actions.imageChars() : 0
    const tally = await stashQueueItems(hostQueue, sessionId, queueItems, actions.addItem, { usedChars })
    if (tally.moved === 0 && tally.failed > 0) {
      const failure = tally.results.find((entry) => entry.ok !== true && !isStashBlocked(entry.reason))
      return { ok: false, reason: failure?.reason ?? 'refused', detail: failure?.detail }
    }
    return { ok: true, ...tally }
  }

  /** The instant this whole batch is armed for, when it is armed as a whole. */
  const armedBatchAt = typeof actions.batchSchedule === 'function' ? actions.batchSchedule() : null

  /**
   * Arm the whole batch for one time, or clear it when it already is armed.
   * @returns {void}
   */
  const beginBatchSchedule = () => {
    if (pendingBatch === 0 || sending) return
    if (typeof armedBatchAt === 'number') {
      actions.scheduleBatch(null)
      return
    }
    setBatchClock(formatClock(Date.now() + 5 * 60000))
    setBatchScheduling(true)
  }

  /** Commit the picked batch time, refusing text that is not a clock value. @returns {void} */
  const confirmBatchSchedule = () => {
    const at = parseClock(batchClock, Date.now())
    if (at === null) return
    actions.scheduleBatch(at)
    setBatchScheduling(false)
  }

  /**
   * Open the rename box for one batch with `value` already in it.
   *
   * The cancelled flag is cleared here rather than only in `commitRename`:
   * cancelling with Escape unmounts the box without a blur, so the flag would
   * otherwise stay armed and swallow the next rename the user commits.
   * @param {string} id - batch being renamed.
   * @param {string} value - text the box opens with.
   * @returns {void}
   */
  const beginRename = (id, value) => {
    renameCancelled.current = false
    setRenaming({ id, value })
  }

  const commitRename = () => {
    const editing = renaming
    const cancelled = renameCancelled.current
    renameCancelled.current = false
    setRenaming(undefined)
    if (editing === undefined || cancelled) return
    actions.renameBatch(editing.id, editing.value)
  }

  const cancelRename = () => {
    renameCancelled.current = true
    setRenaming(undefined)
  }

  /**
   * The text a batch chip shows.
   *
   * A batch the user never renamed carries an empty `name`; instead of a stale
   * "Untitled" it is numbered by its place in this session's list — `批次1`,
   * `批次2` — so the default batch has a name a person can point at. A renamed
   * batch always shows its own name.
   * @param {object} row - batch.
   * @param {number} index - 1-based position within the session's batches.
   * @returns {string} chip label.
   */
  const batchLabel = (row, index) => (row.name !== '' ? row.name : t('panel.defaultBatch', { index }))

  const sending = driverState.active

  return ReactDOM.createPortal(
    h('div', {
      className: 'pc-panel',
      ref: panelRef,
      role: 'dialog',
      'aria-label': t('panel.title'),
      style: {
        left: `${geometry.x}px`,
        top: `${geometry.y}px`,
        width: `${width}px`,
        maxHeight: `${panelMaxHeight}px`,
        ...(explicitHeight ? { height: `${heightBudget}px` } : {}),
      },
    },
    h('div', { className: 'pc-header', onPointerDown: startDrag },
      h('div', { className: 'pc-grabber' },
        h('div', { className: 'pc-heading' },
          h('div', { className: 'pc-heading-line' },
            h('span', { className: 'pc-title' }, t('panel.title')),
            h('span', { className: 'pc-badge' }, String(pending))),
          h('div', { className: 'pc-target', title: sessionLabel }, `${t('panel.target')} ${sessionLabel}`))),
      h('span', { className: 'pc-spacer' }),
      h('button', {
        type: 'button',
        className: `pc-btn pc-btn-icon pc-batch-schedule${typeof armedBatchAt === 'number' ? ' is-armed' : ''}`,
        disabled: sending || pendingBatch === 0,
        title: typeof armedBatchAt === 'number' ? t('panel.unscheduleBatch') : t('panel.scheduleBatch'),
        'aria-label': typeof armedBatchAt === 'number' ? t('panel.unscheduleBatch') : t('panel.scheduleBatch'),
        onClick: beginBatchSchedule,
      }, typeof armedBatchAt === 'number' ? `${CLOCK_GLYPH} ${formatClock(armedBatchAt)}` : CLOCK_GLYPH),
      h('button', {
        type: 'button',
        className: 'pc-btn pc-btn-primary',
        // Stop must stay clickable while a run is active: a disabled button
        // never dispatches the click that would ask the driver to stop.
        disabled: !sending && pendingBatch === 0,
        onClick: sending
          ? (event) => {
            // A double-click on "发送本批" delivers its second click to the
            // button that just turned into "停止". That click is still part of
            // the send gesture, not a request to abort the run it started.
            if (event !== null && typeof event === 'object' && event.detail > 1) return
            actions.requestStop()
          }
          : sendThisBatch,
      }, sending ? t('panel.stop') : t('panel.sendBatch')),
      h('button', {
        type: 'button',
        className: 'pc-btn pc-btn-icon pc-close',
        title: t('button.close'),
        'aria-label': t('button.close'),
        onPointerDown: (event) => {
          if (event.button !== 0) return
          event.preventDefault()
          onClose()
        },
        onClick: onClose,
      }, '✕')),
    batchScheduling
      ? h('div', { className: 'pc-sched-row pc-sched-batch' },
        h('span', { className: 'pc-tiny' }, t('panel.scheduleBatchLabel')),
        h('input', {
          type: 'time',
          className: 'pc-sched-input',
          value: batchClock,
          autoFocus: true,
          onChange: (event) => setBatchClock(event.target.value),
          onKeyDown: (event) => {
            if (event.key === 'Enter') {
              event.preventDefault()
              confirmBatchSchedule()
            } else if (event.key === 'Escape') {
              event.preventDefault()
              setBatchScheduling(false)
            }
          },
        }),
        h('button', {
          type: 'button',
          className: 'pc-btn',
          disabled: parseClock(batchClock, Date.now()) === null,
          onClick: confirmBatchSchedule,
        }, t('panel.scheduleConfirm')),
        h('button', { type: 'button', className: 'pc-btn', onClick: () => setBatchScheduling(false) }, t('panel.scheduleCancel')),
        h('span', { className: 'pc-tiny' }, t('panel.scheduleBatchNote')))
      : null,
    h('div', { className: 'pc-batchbar' },
    h('div', { className: 'pc-batches', role: 'tablist', 'aria-label': t('panel.batches') },
      batches.map((row, index) => {
        const active = batch !== undefined && row.id === batch.id
        const label = batchLabel(row, index + 1)
        if (renaming !== undefined && renaming.id === row.id) {
          return h('input', {
            key: row.id,
            className: 'pc-chip pc-chip-input',
            value: renaming.value,
            placeholder: t('panel.batchNamePlaceholder'),
            autoFocus: true,
            onChange: (event) => setRenaming({ id: row.id, value: event.target.value }),
            onBlur: commitRename,
            onKeyDown: (event) => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                event.preventDefault()
                commitRename()
              } else if (event.key === 'Escape') {
                event.preventDefault()
                cancelRename()
              }
            },
          })
        }
        return h('div', { key: row.id, className: `pc-chip${active ? ' is-active' : ''}` },
          h('button', {
            type: 'button',
            className: 'pc-chip-label',
            role: 'tab',
            'aria-selected': active,
            title: t('panel.renameBatch'),
            onClick: () => actions.setActiveBatch(row.id),
            onDoubleClick: () => beginRename(row.id, label),
          }, label),
          active
            ? h('button', {
              type: 'button',
              className: 'pc-chip-action',
              title: t('panel.renameBatch'),
              'aria-label': t('panel.renameBatch'),
              onClick: () => beginRename(row.id, label),
            }, '✎')
            : null,
          active
            ? h('button', {
              type: 'button',
              className: 'pc-chip-action',
              title: t('panel.deleteBatch'),
              'aria-label': t('panel.deleteBatch'),
              disabled: sending,
              onClick: () => actions.deleteBatch(row.id),
            }, '✕')
            : null)
      }),
      h('button', {
        type: 'button',
        className: 'pc-chip pc-chip-add',
        title: t('panel.newBatch'),
        'aria-label': t('panel.newBatch'),
        onClick: () => {
          const id = actions.createBatch()
          beginRename(id, '')
        },
      }, '＋')),
    h('div', { className: 'pc-retry-row' },
      h('label', {
        className: 'pc-retry-toggle',
        title: t('panel.retryHint'),
      },
      h('input', {
        type: 'checkbox',
        className: 'pc-retry-check',
        checked: retryEnabled,
        'aria-label': t('panel.retryAuto'),
        onChange: (event) => actions.setRetry({ enabled: event.target.checked }),
      }),
      h('span', null, t('panel.retryAuto'))),
      h('select', {
        className: 'pc-retry-times',
        value: retryTimes,
        disabled: !retryEnabled,
        title: t('panel.retryTimes'),
        'aria-label': t('panel.retryTimes'),
        onChange: (event) => actions.setRetry({ times: Number(event.target.value) }),
      }, Array.from({ length: RETRY_TIMES.max - RETRY_TIMES.min + 1 }, (_unused, offset) => {
        const value = RETRY_TIMES.min + offset
        return h('option', { key: value, value }, t('panel.retryTimesOption', { n: value }))
      })),
      h('span', { className: 'pc-tiny pc-retry-hint', title: `${t('panel.retryAutoHint')} · ${t('panel.retryHint')}`, 'aria-hidden': 'true' }, 'ⓘ'))),
    h('div', {
      className: `pc-add${dropActive ? ' pc-add-drop is-over' : ''}`,
      onDragOver: (event) => {
        if (!carriesFiles(event)) return
        event.preventDefault()
        if (event.dataTransfer !== null && event.dataTransfer !== undefined) event.dataTransfer.dropEffect = 'copy'
        setDropActive(true)
      },
      onDragLeave: (event) => {
        if (event.currentTarget.contains(event.relatedTarget)) return
        setDropActive(false)
      },
      onDrop,
    },
    h('textarea', {
      className: 'pc-add-input',
      value: draftText,
      placeholder: t('panel.addPlaceholder'),
      onChange: (event) => setDraftText(event.target.value),
      onPaste: (event) => {
        // A pasted picture belongs to this entry, not to the composer behind it.
        const items = event.clipboardData?.items
        const files = []
        if (items !== undefined && items !== null) {
          for (const entry of Array.from(items)) {
            if (entry.kind !== 'file') continue
            const file = entry.getAsFile()
            if (file !== null && file !== undefined) files.push(file)
          }
        }
        if (files.length === 0) return
        event.preventDefault()
        event.stopPropagation()
        void ingestFiles(files)
      },
      onKeyDown: (event) => {
        if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
          event.preventDefault()
          add()
        }
      },
    }),
    h(ImageStrip, {
      images: draftImages,
      t,
      limit: 8,
      onPreview: setPreview,
      onRemove: (imageId) => setDraftImages((current) => current.filter((image) => image.id !== imageId)),
    }),
    h(FileStrip, {
      files: draftFiles,
      t,
      onRemove: dropDraftFile,
    }),
    attachNotice === null
      ? null
      : h('div', { className: 'pc-error' }, t(`panel.${attachNotice}`)),
    h('div', { className: 'pc-footer' },
      h('button', {
        type: 'button',
        className: 'pc-btn pc-btn-primary',
        disabled: draftText.trim() === '' && draftImages.length === 0 && draftFiles.length === 0,
        onClick: add,
      }, t('panel.add')),
      h('label', { className: 'pc-pick', title: t('panel.addFilesHint') },
        h('input', {
          ref: fileInput,
          type: 'file',
          // No `accept`: like the composer's own picker, any file is allowed —
          // a picture becomes a thumbnail, anything else a file chip.
          multiple: true,
          onChange: (event) => {
            // Snapshot the list BEFORE resetting the input: `input.files` is a
            // live FileList, and setting `value = ''` empties it — reading it
            // afterwards would hand `ingestFiles` nothing at all, so picking a
            // file would silently do nothing.
            const files = Array.from(event.target.files ?? [])
            event.target.value = ''
            void ingestFiles(files)
          },
        }),
        t('panel.addFiles')),
      h('span', { className: 'pc-spacer' }),
      h('button', {
        type: 'button',
        className: 'pc-btn pc-btn-mini',
        title: t('panel.pastePrefHint'),
        'aria-label': `${t('panel.pastePref')} ${t(pasteStashes ? 'panel.pastePrefClip' : 'panel.pastePrefAsk')}`,
        onClick: () => actions.setPasteMode(pasteStashes ? PASTE_ASK : PASTE_CLIP),
      }, t(pasteStashes ? 'panel.pastePrefClip' : 'panel.pastePrefAsk')),
      queuedCount > 0 ? h('span', { className: 'pc-tiny' }, `${t('panel.queued')} ${queuedCount}`) : null,
      persistenceKind === 'local' ? h('span', { className: 'pc-tiny' }, t('panel.storageLocal')) : null)),
    h('div', { className: 'pc-body', ref: scrollRef },
      items.length === 0
        ? h('div', { className: 'pc-empty' }, t(historyItems.length > 0 ? 'panel.emptyWithHistory' : 'panel.empty'))
        : h('div', { className: 'pc-list', ref: listRef }, items.map((item, index) => h(ClipRow, {
          key: item.id,
          item,
          index,
          t,
          sending,
          disabled: false,
          ordinal: index + 1,
          canDrag: !sending,
          dragging: rowDragView !== undefined && rowDragView.id === item.id,
          dropAbove: dropFlags(index).dropAbove,
          dropBelow: dropFlags(index).dropBelow,
          onGripDown: (event) => startRowDrag(item.id, event),
          onNudge: (delta) => actions.moveItem(item.id, index + delta),
          onDelete: actions.deleteItem,
          onMove: actions.moveItem,
          onEdit: actions.setItemText,
          onSend: (id) => { void actions.sendItems([id]) },
          onSchedule: actions.scheduleItem,
          onPreviewImage: setPreview,
          onRemoveImage: actions.removeImage,
          onRemoveFile: actions.removeFile,
        }))),
      h(QueueSection, {
        items: queueItems,
        hostQueue,
        sessionId,
        t,
        onToStash: stashFromQueue,
        onToStashAll: stashAllFromQueue,
      }),
      h('div', { className: 'pc-footer pc-footer-bottom' },
        h('button', {
          type: 'button',
          className: 'pc-btn pc-btn-wide',
          disabled: sending || pendingAll === 0,
          title: t('panel.sendAll'),
          onClick: sending ? () => actions.requestStop() : sendEveryBatch,
        }, sending ? t('panel.sending') : t('panel.sendAll'))),
      historyItems.length === 0
        ? null
        : h('div', { className: 'pc-sent pc-history' },
          h('button', {
            type: 'button',
            className: 'pc-sent-head',
            'aria-expanded': historyOpen,
            onClick: () => setHistoryOpen((value) => !value),
          },
          h('span', null, `${t('panel.sentSection')}（${historyItems.length}）`),
          historyProblems > 0
            ? h('span', { className: 'pc-history-alert', title: t('panel.historyProblemsHint') }, t('panel.historyProblems', { n: historyProblems }))
            : null,
          h('span', { className: 'pc-sent-arrow', 'aria-hidden': true }, historyOpen ? '▾' : '▸')),
          historyOpen
            ? h('div', { className: 'pc-list pc-list-sent pc-history-list' }, historyItems.map((item, index) => h(ClipRow, {
              key: item.id,
              item,
              index,
              t,
              sending,
              disabled: false,
              historyRow: true,
              batchLabel: historyBatchName(item.batchId),
              onDelete: actions.deleteItem,
              onMove: () => {},
              onEdit: () => {},
              onSend: (id) => { void actions.sendItems([id]) },
              onRequeue: actions.requeueItem,
              onPreviewImage: setPreview,
            })))
            : null)),
    h('div', {
      className: 'pc-resize',
      role: 'separator',
      'aria-label': t('panel.resize'),
      title: t('panel.resizeHint'),
      onPointerDown: startResize,
      onDoubleClick: resetPanelSize,
    }, h('svg', { width: 10, height: 10, viewBox: '0 0 10 10', 'aria-hidden': true },
      [0, 1, 2].map((step) => h('path', {
        key: step,
        d: `M${10 - step * 3.5} 9.5 L9.5 ${10 - step * 3.5}`,
        stroke: 'currentColor',
        strokeWidth: 1,
        strokeLinecap: 'round',
        fill: 'none',
      })))),
    preview === null ? null : h(ImagePreview, { image: preview, t, onClose: () => setPreview(null) }),
  ), document.body)
}

/**
 * The slot entry: toggle in the composer card and, when open, the panel.
 * @param {object} props - slot props (standard composer props plus the injected face).
 * @returns {object} React element.
 */
function SurfaceInner(props) {
  const { clipStore, clipDriver, clipPersistence, t, useInput, inputActions } = props
  /** File bytes live outside the document; absent on an older face, so it stays optional. */
  const clipFiles = props.clipFiles
  const sessionId = typeof props.sessionId === 'string' ? props.sessionId : ''
  const rawLabel = typeof props.sessionLabel === 'function' ? props.sessionLabel() : props.sessionLabel
  const sessionLabel = typeof rawLabel === 'string' && rawLabel !== ''
    ? rawLabel
    : t('panel.unknownSession')
  const state = React.useSyncExternalStore(clipStore.subscribe, clipStore.getSnapshot, clipStore.getSnapshot)
  const driverState = React.useSyncExternalStore(clipDriver.subscribe, clipDriver.getSnapshot, clipDriver.getSnapshot)
  const inputState = useInput === undefined ? undefined : useInput((value) => value)
  const liveInput = React.useRef(inputState)
  liveInput.current = inputState
  const buttonRef = React.useRef(undefined)
  /**
   * An empty box that sits where the toggle's home corner is. The visible
   * toggle lives in a body-level layer instead of the composer's DOM: the
   * composer's own overlay host wins hit-testing over its children (the pointer
   * then shows the text caret and clicks never reach the button), so nothing
   * inside the composer is a safe home for a clickable control.
   */
  const hostRef = React.useRef(undefined)
  const [home, setHome] = React.useState(undefined)
  const [anchor, setAnchor] = React.useState(undefined)
  const [pastePrompt, setPastePrompt] = React.useState(undefined)
  const [pasteRemember, setPasteRemember] = React.useState(false)

  React.useLayoutEffect(() => {
    let frame = 0
    let stopped = false
    // Follow the probe every frame. A composer that is capped at its max width
    // can slide sideways when a side panel opens without changing its own size
    // (no window resize, no ResizeObserver), which used to leave the fixed
    // toggle behind at its old coordinates; during a CSS transition the anchor
    // moves every frame too. State only changes once the probe actually moves.
    const measure = () => {
      if (stopped) return
      const rect = hostRef.current?.getBoundingClientRect()
      if (rect !== undefined && rect !== null) {
        setHome((current) => (current !== undefined
          && Math.abs(current.left - rect.left) < 0.5
          && Math.abs(current.top - rect.top) < 0.5
          ? current
          : { left: rect.left, top: rect.top }))
      }
      frame = requestAnimationFrame(measure)
    }
    measure()
    return () => {
      stopped = true
      cancelAnimationFrame(frame)
    }
  }, [])

  React.useEffect(() => {
    if (inputActions === undefined) {
      clipDriver.clearPort()
      return () => {}
    }
    clipDriver.setPort({
      getState: () => liveInput.current,
      setDraft: (text) => inputActions.setDraft(text),
      submit: () => inputActions.submit(),
    })
    return () => clipDriver.clearPort()
  }, [clipDriver, inputActions])

  // The scheduler only ever fires for the Session whose composer is mounted:
  // delivery goes through that composer, so anywhere else would be the wrong
  // conversation. Announcing the Session here is what makes that true.
  React.useEffect(() => {
    const scheduler = props.clipScheduler
    if (scheduler === undefined || typeof scheduler.setLiveSession !== 'function') return () => {}
    scheduler.setLiveSession(sessionId)
    return () => scheduler.setLiveSession(null)
  }, [props.clipScheduler, sessionId])

  const open = state.panel.open

  const close = React.useCallback(() => {
    clipStore.setPanelOpen(false)
    void clipPersistence?.flush()
  }, [clipStore, clipPersistence])

  const toggle = () => {
    const next = !state.panel.open
    clipStore.setPanelOpen(next)
    if (!next) void clipPersistence?.flush()
  }

  const pending = clipStore.pendingCount(sessionId)

  const actions = {
    activeBatch: () => clipStore.activeBatch(sessionId),
    batches: () => clipStore.batches(sessionId),
    items: () => clipStore.items(sessionId),
    pending: () => clipStore.pendingCount(sessionId),
    pendingAll: () => clipStore.batches(sessionId).reduce((total, row) => total
      + clipStore.items(sessionId, row.id).filter((item) => item.status !== STATUS_SENT).length, 0),
    addItem: (text, images, files) => clipStore.addItem(text, sessionId, images, files),
    deleteItem: (id) => {
      // The bytes of an entry's files go with it: nothing can reference them once
      // the record is gone, and IndexedDB would otherwise keep them for good.
      const target = clipStore.getSnapshot().items.find((item) => item.id === id)
      const ids = (target?.files ?? []).map((file) => file.id)
      clipStore.deleteItem(id)
      if (ids.length > 0) void clipFiles?.remove?.(ids)
    },
    moveItem: (id, index) => clipStore.moveItem(id, index),
    setItemText: (id, text) => clipStore.setItemText(id, text),
    removeImage: (id, imageId) => clipStore.removeImage(id, imageId),
    removeFile: (id, fileId) => {
      clipStore.removeFile(id, fileId)
      void clipFiles?.remove?.(fileId)
    },
    storeFile: (fileId, blob) => (typeof clipFiles?.put === 'function' ? clipFiles.put(fileId, blob) : Promise.resolve(false)),
    forgetFiles: (ids) => { void clipFiles?.remove?.(ids) },
    imageChars: () => clipStore.imageChars(),
    requeueItem: (id) => clipStore.requeueItem(id),
    scheduleItem: (id, at) => clipStore.scheduleItem(id, at),
    scheduleBatch: (at) => {
      const current = clipStore.activeBatch(sessionId)
      return current === undefined ? [] : clipStore.scheduleBatch(current.id, at)
    },
    batchSchedule: () => {
      const current = clipStore.activeBatch(sessionId)
      return current === undefined ? null : clipStore.batchSchedule(current.id)
    },
    sendItems: (ids) => clipDriver.sendItems(ids),
    sendBatch: () => {
      const current = clipStore.activeBatch(sessionId)
      return clipDriver.sendItems(current === undefined ? [] : clipStore.pendingIds(sessionId, current.id))
    },
    sendAllBatches: () => clipDriver.sendItems(clipStore.pendingIds(sessionId)),
    requestStop: () => clipDriver.requestStop(),
    setPasteMode: (mode) => clipStore.setPasteMode(mode),
    setRetry: (patch) => clipStore.setRetry(patch),
    setPanelPosition: (x, y) => clipStore.setPanelPosition(x, y),
    setPanelSize: (w, h) => clipStore.setPanelSize(w, h),
    setButtonOffset: (dx, dy) => clipStore.setButtonOffset(dx, dy),
    setActiveBatch: (id) => clipStore.setActiveBatch(id),
    createBatch: () => clipStore.createBatch(sessionId),
    deleteBatch: (id) => {
      // Same as one entry: the batch's file bytes are unreachable once it is gone.
      const ids = clipStore.items(sessionId, id).flatMap((item) => (item.files ?? []).map((file) => file.id))
      clipStore.deleteBatch(id)
      if (ids.length > 0) void clipFiles?.remove?.(ids)
    },
    renameBatch: (id, name) => clipStore.renameBatch(id, name),
  }

  const saved = state.button ?? { dx: 0, dy: 0 }
  const [liveOffset, setLiveOffset] = React.useState(undefined)
  const dragRef = React.useRef(undefined)
  const suppressClick = React.useRef(false)
  const offset = liveOffset ?? saved

  React.useEffect(() => {
    if (!open) {
      setAnchor(undefined)
      return undefined
    }
    const measure = () => {
      const rect = buttonRef.current?.getBoundingClientRect()
      if (rect !== undefined) setAnchor(rect)
    }
    measure()
    // The toggle moves with the composer (window resize) and with its saved
    // offset; without re-measuring it an automatically placed panel kept its old
    // anchor and could sit partly below the viewport after the window shrank.
    const frame = requestAnimationFrame(measure)
    globalThis.addEventListener('resize', measure)
    return () => {
      cancelAnimationFrame(frame)
      globalThis.removeEventListener('resize', measure)
    }
  }, [open, home?.left, home?.top, offset.dx, offset.dy])

  /**
   * The box the toggle may travel in: the composer card, found as the nearest
   * ancestor that is substantially larger than the button itself.
   * @param {object} node - the toggle element.
   * @returns {object} client rect of the containing card.
   */
  const draggableBox = (node) => {
    let element = node?.parentElement
    const own = node.getBoundingClientRect()
    while (element !== null && element !== undefined) {
      const rect = element.getBoundingClientRect()
      if (rect.width >= Math.max(240, own.width * 3) && rect.height >= Math.max(48, own.height * 2)) return rect
      element = element.parentElement
    }
    return own
  }

  /**
   * The nearest ancestor of the toggle that also holds the composer's editable
   * surface, so a paste can be attributed to the composer rather than to some
   * other text box in the window.
   * @param {object} node - the toggle element.
   * @returns {object} element or undefined.
   */
  const composerRegion = (node) => {
    const editable = 'textarea, input, [contenteditable]:not([contenteditable="false"])'
    let element = node?.parentElement
    while (element !== null && element !== undefined) {
      if (typeof element.querySelector === 'function' && element.querySelector(editable) !== null) return element
      element = element.parentElement
    }
    return undefined
  }

  const onTogglePointerDown = (event) => {
    if (event.button !== 0) return
    const node = buttonRef.current
    if (node === null || node === undefined) return
    const rect = node.getBoundingClientRect()
    dragRef.current = {
      pointerX: event.clientX,
      pointerY: event.clientY,
      dx: offset.dx,
      dy: offset.dy,
      base: { left: rect.left - offset.dx, top: rect.top - offset.dy, width: rect.width, height: rect.height },
      box: draggableBox(hostRef.current),
      moved: false,
      next: { dx: offset.dx, dy: offset.dy },
    }
    node.setPointerCapture?.(event.pointerId)
  }

  const onTogglePointerMove = (event) => {
    const drag = dragRef.current
    if (drag === undefined) return
    const rawX = drag.dx + (event.clientX - drag.pointerX)
    const rawY = drag.dy + (event.clientY - drag.pointerY)
    if (!drag.moved && Math.abs(rawX - drag.dx) < 4 && Math.abs(rawY - drag.dy) < 4) return
    drag.moved = true
    const pad = 2
    const next = {
      dx: Math.round(clamp(rawX, drag.box.left + pad - drag.base.left,
        drag.box.right - pad - drag.base.width - drag.base.left)),
      dy: Math.round(clamp(rawY, drag.box.top + pad - drag.base.top,
        drag.box.bottom - pad - drag.base.height - drag.base.top)),
    }
    drag.next = next
    setLiveOffset(next)
  }

  const endToggleDrag = (event) => {
    const drag = dragRef.current
    dragRef.current = undefined
    buttonRef.current?.releasePointerCapture?.(event.pointerId)
    setLiveOffset(undefined)
    if (drag === undefined) return
    if (!drag.moved) return
    // A drag is not a click: keep the panel state untouched.
    suppressClick.current = true
    actions.setButtonOffset(drag.next.dx, drag.next.dy)
  }

  const onToggleClick = () => {
    if (suppressClick.current) {
      suppressClick.current = false
      return
    }
    toggle()
  }

  /**
   * Ctrl+Shift+X cuts the composer's current text into the clipboard: the draft
   * is cleared, focus stays where it was, and nothing is submitted.
   * @param {KeyboardEvent} event - keydown.
   * @returns {void}
   */
  React.useEffect(() => {
    if (inputActions === undefined) return () => {}
    const onKeyDown = (event) => {
      if (!event.ctrlKey || !event.shiftKey || event.altKey) return
      if (typeof event.key !== 'string' || event.key.toLowerCase() !== 'x') return
      const text = typeof liveInput.current?.draft === 'string' ? liveInput.current.draft : ''
      if (text.trim() === '') return
      event.preventDefault()
      event.stopPropagation()
      clipStore.addItem(text, sessionId)
      inputActions.setDraft('')
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => document.removeEventListener('keydown', onKeyDown, true)
  }, [clipStore, inputActions, sessionId])

  /**
   * Ctrl+Alt+X opens and closes the panel without hunting for the toggle.
   *
   * The toggle is a 20 px pill parked in the composer's corner, and on a busy
   * desktop another plugin's floating button can sit on top of it. A keyboard
   * entry point keeps the panel reachable no matter what is drawn there.
   * @returns {void}
   */
  React.useEffect(() => {
    const onKeyDown = (event) => {
      if (!event.ctrlKey || !event.altKey || event.shiftKey || event.metaKey) return
      if (typeof event.key !== 'string' || event.key.toLowerCase() !== 'x') return
      event.preventDefault()
      event.stopPropagation()
      clipStore.setPanelOpen(clipStore.getSnapshot().panel.open !== true)
      void clipPersistence?.flush()
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => document.removeEventListener('keydown', onKeyDown, true)
  }, [clipStore, clipPersistence])

  /**
   * A paste of a long text inside the composer asks what to do with it.
   *
   * What it never does is send. A long paste is the one place this plugin takes
   * text out of the composer's hands, and sending is the one action that spends
   * tokens and cannot be taken back — so "send it now" is only ever an answer
   * given in the question, never a remembered preference. (A stored preference
   * of `send` from an older document is normalized back to "ask" by
   * {@link normalizeState}.) The remembered preferences are only "ask" and
   * "stash it"; both are reversible from the panel footer.
   * @param {ClipboardEvent} event - paste event, captured before the composer sees it.
   * @returns {void}
   */
  React.useEffect(() => {
    const onPaste = (event) => {
      const text = event.clipboardData?.getData('text/plain') ?? ''
      if (!isLongPaste(text)) return
      const region = composerRegion(hostRef.current)
      if (region === undefined) return
      const target = event.target
      if (target === null || target === undefined || !region.contains(target)) return
      event.preventDefault()
      event.stopPropagation()
      if (longPastePlan(state.paste?.mode) === 'stash') {
        clipStore.addItem(text, sessionId)
        return
      }
      // Remember where the caret was, so "just paste" can put the text back in
      // exactly the place the composer would have put it.
      let span
      try {
        span = typeof inputActions?.captureInsertion === 'function' ? inputActions.captureInsertion() : undefined
      } catch {
        span = undefined
      }
      setPastePrompt({ text, span })
    }
    document.addEventListener('paste', onPaste, true)
    return () => document.removeEventListener('paste', onPaste, true)
  }, [clipStore, sessionId, state.paste, inputActions])

  /**
   * Put text into the composer the way the paste the question intercepted would
   * have done: at the remembered caret when the document has not moved, and
   * appended to the draft when it has.
   * @param {{text: string, span?: object}} prompt - the question being resolved.
   * @returns {void}
   */
  const pasteIntoComposer = (prompt) => {
    if (inputActions === undefined) return
    let inserted = false
    if (prompt.span !== undefined && typeof inputActions.insertText === 'function') {
      try {
        inserted = inputActions.insertText(prompt.text, prompt.span) === true
      } catch {
        inserted = false
      }
    }
    if (inserted) return
    // A claimed slash-command chip is not replaced by the append fallback: in
    // that phase `insertText` can only fail because the draft moved on (or the
    // host refused), and `setDraft(draft + text)` would turn the command chip
    // into plain text. Leaving the paste unapplied is the safer loss.
    if (liveInput.current?.phase === 'claimed') return
    const draft = typeof liveInput.current?.draft === 'string' ? liveInput.current.draft : ''
    if (typeof inputActions.setDraft === 'function') inputActions.setDraft(draft + prompt.text)
  }

  /**
   * Resolve the long-paste question.
   * @param {string} choice - 'paste' (just paste it), 'clip' (stash it) or
   * 'send' (send it now). The decision itself lives in `paste.js`.
   * @returns {void}
   */
  const answerPaste = (choice) => {
    const prompt = pastePrompt
    setPastePrompt(undefined)
    setPasteRemember(false)
    if (prompt === undefined) return
    resolveLongPaste(choice, {
      text: prompt.text,
      remember: pasteRemember,
      store: clipStore,
      driver: clipDriver,
      sessionId,
      insert: () => pasteIntoComposer(prompt),
    })
  }

  return h(React.Fragment, null,
    h('style', null, CSS_TEXT),
    h('div', { className: 'pc-anchor' }, h('span', { ref: hostRef, className: 'pc-probe' })),
    home === undefined || typeof document === 'undefined'
      ? null
      : ReactDOM.createPortal(
        h('button', {
          type: 'button',
          ref: buttonRef,
          className: 'pc-toggle',
          'aria-expanded': open,
          'aria-label': open ? t('button.close') : t('button.open'),
          title: pending > 0 ? `${t('button.open')} · ${pending}` : t('button.open'),
          style: {
            position: 'fixed',
            left: `${Math.round(home.left + offset.dx)}px`,
            top: `${Math.round(home.top + offset.dy)}px`,
          },
          onPointerDown: onTogglePointerDown,
          onPointerMove: onTogglePointerMove,
          onPointerUp: endToggleDrag,
          onPointerCancel: endToggleDrag,
          onClick: onToggleClick,
        },
        CLIP_ICON,
        pending > 0 ? h('span', { className: 'pc-toggle-count' }, String(pending)) : null),
        document.body),
    open
      ? h(ClipPanel, {
        state,
        driverState,
        t,
        anchor,
        sessionLabel,
        sessionId,
        hostQueue: props.hostQueue,
        queueItems: inputState === undefined || !Array.isArray(inputState.queue) ? [] : inputState.queue,
        queuedCount: inputState === undefined ? 0 : inputState.queue.length,
        persistenceKind: clipPersistence?.kind?.() ?? 'settings',
        onClose: close,
        actions,
      })
      : null,
    pastePrompt === undefined
      ? null
      : h(PastePrompt, {
        text: pastePrompt.text,
        t,
        remember: pasteRemember,
        setRemember: setPasteRemember,
        // Escape and the plain button both mean "put it in the composer like a
        // normal paste": closing the question must never swallow the text.
        onCancel: () => answerPaste(PASTE_JUST_PASTE),
        onChoose: answerPaste,
      }))
}

/**
 * How many times this surface has thrown while rendering.
 *
 * A slot that throws is worse than a slot that is missing: the host remounts
 * it, it throws again, and a live conversation pays for the loop. After a few
 * failures the surface stops rendering entirely and says so once in the
 * console, so the rest of the app keeps working.
 */
let surfaceFailures = 0

/** Above this many failures the surface goes quiet for the rest of the page's life. */
const SURFACE_FAILURE_LIMIT = 3

/** The incomplete-face complaint is worth saying once, not once per render. */
let faceWarned = false

/**
 * The smallest set of the injected face the surface cannot work without.
 * Checked before rendering: a missing half is a bug (or a stale/broken build of
 * the host), and throwing "invalid element type" from inside the slot takes the
 * whole composer down with it.
 * @param {object} props - slot props.
 * @returns {boolean} whether the face is complete.
 */
function hasUsableFace(props) {
  const { clipStore, clipDriver } = props
  return typeof clipStore?.subscribe === 'function'
    && typeof clipStore?.getSnapshot === 'function'
    && typeof clipDriver?.subscribe === 'function'
    && typeof clipDriver?.getSnapshot === 'function'
}

/**
 * Keeps a rendering failure inside this plugin.
 *
 * Without it, an exception in the panel unmounts the conversation surface the
 * slot lives in — a plugin bug then looks like a broken app. With it, the worst
 * case is a missing clipboard button and one console line.
 */
class SurfaceBoundary extends React.Component {
  /**
   * @param {object} props - boundary props.
   */
  constructor(props) {
    super(props)
    this.state = { failed: false }
  }

  /**
   * React asks for the next state when a child throws.
   * @param {Error} error - what the child threw.
   * @returns {object} replaced state.
   */
  static getDerivedStateFromError(error) {
    // Keep the reason: a one-line notice the user can act on is worth more than a
    // silent disappearance, and it is the only trace a render fault leaves.
    const reason = error === undefined || error === null
      ? ''
      : (error instanceof Error ? error.message : String(error))
    return { failed: true, reason: reason.slice(0, 160) }
  }

  /**
   * Report once, and count toward the quiet latch.
   * @param {Error} error - what the child threw.
   * @param {object} info - React's component stack.
   * @returns {void}
   */
  componentDidCatch(error, info) {
    surfaceFailures += 1
    console.error('[promptclip] the clipboard surface failed to render; the rest of the app is unaffected', error, info?.componentStack)
  }

  /**
   * @returns {object|null} children, or a small recovery hint.
   */
  render() {
    if (this.state.failed === false) return this.props.children
    if (surfaceFailures >= SURFACE_FAILURE_LIMIT) return null
    return h('div', {
      className: 'pc-anchor',
      style: { display: 'flex', alignItems: 'center', gap: '4px', padding: '0 6px', fontSize: '11px', opacity: '0.75' },
    },
    h('span', null, this.props.message),
    this.state.reason === undefined || this.state.reason === ''
      ? null
      : h('span', { title: this.state.reason, style: { opacity: '0.6', maxWidth: '240px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, this.state.reason),
    h('button', {
      type: 'button',
      onClick: () => this.setState({ failed: false, reason: undefined }),
      style: { fontSize: '11px', cursor: 'pointer' },
    }, this.props.retry))
  }
}

/**
 * The slot entry, wrapped so a failure here cannot break the composer.
 * @param {object} props - slot props (standard composer props plus the injected face).
 * @returns {object|string|null} React element, or a message when the face is missing.
 */
export function PromptClipSurface(props) {
  if (surfaceFailures >= SURFACE_FAILURE_LIMIT) return null
  if (!hasUsableFace(props)) {
    if (!faceWarned) {
      faceWarned = true
      console.error('[promptclip] slot face is incomplete; not rendering the clipboard', Object.keys(props ?? {}))
    }
    return null
  }
  const t = typeof props.t === 'function' ? props.t : (key) => key
  return h(SurfaceBoundary, {
    message: t('panel.crashed'),
    retry: t('panel.retry'),
  }, h(SurfaceInner, props))
}
