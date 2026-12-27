# Changelog

## Unreleased

### Publishing — GitHub-only plugin index (Git source, no npm needed)

- `market/index.json` now carries `source: { "type": "git", "url":
  "https://github.com/potato-666-a/dsh-promptclip", "commit": "97171e7d…" }`,
  so DSH can install the plugin straight from this public repository. No npm
  account or package is involved.
- `scripts/make-index.mjs` generates a Git source by default (commit = HEAD,
  timestamp = that commit's time); `INDEX_SOURCE=npm` switches back to the npm
  entry and `INDEX_COMMIT=<sha>` pins another revision.
- `PUBLISH.md` and the README Install section describe the index URL
  `https://potato-666-a.github.io/dsh-promptclip/market/index.json`, served by
  GitHub Pages from `main` / root.

### Publishing — GitHub repository metadata filled in

- `package.json` (`author.name`, `homepage`, `repository`, `bugs`), `LICENSE`
  and `market/index.json` now name `potato-666-a` and
  `https://github.com/potato-666-a/dsh-promptclip` instead of the
  `YOUR-NAME` / `YOUR-GITHUB-USER` placeholders.
- `PUBLISH.md`: corrected the GitHub Pages instructions — a branch deployment
  can only serve `/ (root)` or `/docs`, so the index is reached at
  `https://potato-666-a.github.io/dsh-promptclip/market/index.json`; the
  placeholder table and compatibility-doc notes were updated to match.

### Fixed — the peer range now names both supported DSH lines

- Asked as "peer 仅 ^0.2.2-rc.5 是不是写错了 / 你这个版本不支持 rc.5 吗": DSH's
  loader checks `engines.dsh` alone when it is present, and that field was
  already `^0.2.2-rc.5 || ^0.3.0-rc.4`, so the plugin loads on both the
  0.2.2-rc.5 baseline and the running 0.3.0-rc.4 (verified: `include:dsh-promptclip`
  is `enabled:true`, `fiberPhase:"active"`). But `peerDependencies["@deepseek-ai/dsh"]`
  had been left at `^0.2.2-rc.5` alone, so anything that reads only the peer
  field — another AI's compatibility check, for instance — reported "peer only
  ^0.2.2-rc.5, disabled". The peer range now mirrors `engines.dsh`
  (`^0.2.2-rc.5 || ^0.3.0-rc.4`), and `test/bundle.test.mjs` asserts the two
  stay equal. No behaviour change; `client.js` is untouched.
- No `npm` publish is involved: the plugin is a local `link:` directory, so an
  npm 404 is expected and says nothing about compatibility. `npm pack --dry-run`
  passes (28 files, prepack gate green, 361 unit tests), so it can be packed
  into a tarball whenever it needs to be installed elsewhere.

### Changed — the whole top strip drags the panel, not just the title block

- **The panel's entire header row is now a drag surface.** Before, only the
  title block (`.pc-grabber`) handled `pointerdown`; the flexible spacer and
  the header's dead space swallowed presses, so only the upper-left portion
  moved the panel. `.pc-header` itself now starts the drag, and its box is
  extended over the panel's 10 px top and 12 px side padding (negative margins
  with matching padding, so the visual layout is unchanged). Dragging the
  title, the empty space to its right, the top padding above the buttons or
  the side padding all move the panel with the same clamped maths and persist
  `panel.x` / `panel.y` on release. The whole strip shows `grab` / `grabbing`
  cursors; `.pc-grabber` remains as the title layout group and existing hook.
- **Header buttons keep their own gestures.** `startDrag` ignores presses that
  originate in a `button`, `input`, `select`, `textarea` or `a`, so schedule,
  send/stop and close still click normally (including a slight wiggle on the
  schedule button). A disabled button can route its press to the header
  instead of itself, so the handler also ignores a header-targeted press whose
  coordinates fall inside any header control's rectangle: pressing a disabled
  send button and moving does not drag the panel, while the padding just above
  it stays draggable. The close button keeps its early `pointerdown` handler;
  header buttons stay `flex: 0 0 auto`.
- **Tests.** Unit/render suite 360 → **361** (`node scripts/check.mjs`, 361
  pass, 0 fail): the CSS contract now asserts `.pc-header` owns the grab
  cursor and the padding-spanning box while `.pc-grabber` no longer carries
  the drag cue, and a new render test asserts the header is the element
  holding `onPointerDown`, that all three header buttons keep their click
  handlers and that close keeps its pointer-down handling. Browser scenarios
  45 → **46**: scenario 46 checks the header box covers the panel's top/left/
  right edges, drags from the top-right padding (`-60, +45`), from the empty
  gap between the title and schedule button (`+35, +30`), and from the left
  padding (`+30, -25`), asserting each move and the persisted `panel.x/y`; it
  then clicks the schedule button (picker opens, panel does not move) and
  drags from the disabled send button (panel does not move). Existing
  scenario 33 (title drag, button wiggle, resize, toggle) still passes.
  Headless-Chrome suite **46/46 on two consecutive runs**; drag suite 15/15 on
  the same final bundle. New screenshot: `ui-46-header-drag.png`.
- `client.js` rebuilt: 13 modules, **317,326 bytes**, SHA-256
  `5cf8714b9d248de9b022dbfbcc867431b3403f133c2612406f5773afb7c16a7a`.
  `npm pack --dry-run`: 28 files, about 230 kB packed / 780 kB unpacked.

### Added — 发送历史 (send history across all batches of a session)

- **The collapsed `已发送（N）` bucket became a real session-level 发送历史
  (Send history).** Every entry that ever entered a send attempt is listed
  there, newest attempt first — not just the ones that succeeded — across
  **all batches of the current Session** (switching batch chips no longer
  changes the history; another Session still sees only its own). Each row
  keeps its text/attachments and shows the batch it came from, the time of its
  latest attempt (`HH:MM` today, `M/D HH:MM` otherwise), its true outcome, and
  its attempt count. The header reads `发送历史（N）`; when any entry ended badly
  it appends a red `n 条未成功` badge counting failed, stopped, expired and
  interrupted entries (in-flight, retrying and waiting ones are not counted).
- **Outcomes are explicit and distinct.** `已发送` = the plugin's submission
  handshake completed; `失败` = final failure with its reason; `已停止` =
  Stop ended an attempt or its retry wait; `已过期` = a scheduled entry passed
  its catch-up window before any attempt (`scheduleMissed`); `等待重试` = a
  transient scheduled-send refusal is pending with its schedule intact;
  `发送中` / `重试中` = an attempt is in flight; `未完成` = an entry with an
  attempt trail returned to pending without settling (e.g. reload mid-send).
  Attempt notes read `共尝试 N 次后成功 / 后失败 / 后停止`,
  `共尝试 N 次，未完成`, `等待自动重试`, `计划时间已过，未实际尝试`, and a
  one-attempt failure/stop is stated once (`共尝试 1 次后失败 / 后停止`).
  The existing `发送历史` counter and collapse toggle are kept; the toggle
  class stays `pc-sent-head` so drags, geometry and existing hooks are intact.
- **Failed/stopped entries are not moved out of reach.** They remain in the
  pending list (editable, reschedulable, `▶` single-send, reorderable as
  before) **and** appear in history with their real outcome; editing the
  pending row updates the same history row's text. History rows themselves are
  read-only (no inline edit, disabled `✎`, no scheduling, no drag grip, no
  attachment removal). A failed/stopped/expired/interrupted history row offers
  `▶` (re-attempt in place — the entry's `attempts` increments and the same
  history row updates after success/failure) and `↺` (requeue: clears outcome,
  error, schedule and trail, returns to pending and leaves history); a
  successful history row only offers `↺` and `✕`. `✕` deletes from both
  places. Entries skipped by Stop before their first attempt never entered
  history and stay pending; the stopped entry keeps `stopped: true`.
- **Data model — additive, schema 4 (`serialize` / `normalizeState`).** Entries
  gained four optional fields after the existing ones: `attempts` (integer
  1–1000), `queuedAt` (first-attempt enqueue time), `lastAttemptAt` (latest
  attempt time) and `stopped: true` (only on `failed` rows). Absent or invalid
  trail values are dropped on load; `stopped` is only honoured on `failed`.
  Documents and untouched entries from earlier versions serialize exactly as
  before, and old `sent`/`failed` rows enter history with their text, status
  and batch but **without invented attempt counts or timestamps**. Attempt
  times/attempts survive reload and are localized; entries with no stamp sort
  after timestamped ones by batch and row order. `noteAttempt` increments the
  trail at every real attempt (composer/driver, retry, host prompt, scheduler)
  and only after the idle wait; Stop before the first attempt writes nothing.
- **Boundary.** History records the plugin's own send pipeline only: `已发送`
  means the plugin submitted the prompt and the composer settled / the host
  prompt was accepted (possibly queued in DSH's native inbox while a turn
  runs). The DSH native queue stays a separate projection; history never
  infers delivery, model execution or a reply, and does not text-match its
  rows against the DSH queue. File/image send failures, missing composer and
  schedule expiry each keep their existing reasons and are surfaced here too.
- **Tests.** Unit/render suite 350 → **360** (`node scripts/check.mjs`, 360
  pass, 0 fail), all ten new cases in model/store/send-driver/schedule: model
  covers session-wide history inclusion/sorting/isolation, legacy sent/failed
  without trail, every outcome, trail normalize/serialize round-trip, drop
  rules and untouched-key compatibility; store covers `noteAttempt`
  increments/first `queuedAt`/clears `stopped`+error/ignores sent,
  `setItemStatus` stopped meta, requeue clearing trail + `sendAt`, and
  `releaseSending` keeping attempts; send-driver covers one attempt, retry then
  success (2), exhaust (3) without `stopped`, Stop mid-retry
  (`stopped: true`) and skipped untried without trail, noComposer one attempt,
  and Stop before the idle wait writing no trail; schedule covers scheduled
  retry keeping pending/attempts/sendAt then exhausting at 3, success with 1
  attempt, and missed never attempted. Locale/render stay green with the new
  status keys and history markup.
- **Browser scenarios.** Headless Chrome + real `client.js` + real React suite
  grew 41 → **45** (45/45 on two consecutive runs; drag suite 15/15 on the same
  bundle). 42 covers the mixed history (sent + failed), header badge, batch/
  time/attempt metadata, read-only history rows, editing a failed pending row
  (same history row updates), and `▶` on the failed history row moving it to
  the front as `共尝试 2 次后成功` with the badge clearing. 43 drives Stop
  during retry wait (`已停止`, reason, attempt count, `▶`/`↺`) and asserts the
  untried second entry stays pending and is absent from history. 44 covers
  cross-batch history ordering/tags, reload persistence of `attempts`,
  `queuedAt`, `lastAttemptAt` and status on schema 4, plus loading old
  sent/failed rows without trail (no fabricated time/count). 45 covers
  waiting-retry / interrupted / expired outcomes and their notes, the
  `2 条未成功` badge excluding waiting entries, the empty-history vs
  only-history copy, and requeueing the last history row removing the section.
  New screenshots: `ui-42-history-summary.png`, `ui-42-history-recovered.png`,
  `ui-43-stop-history-collapsed.png`, `ui-43-stop-history-expanded.png`,
  `ui-44-history-cross-batch.png`, `ui-44-history-after-reload.png`,
  `ui-44-history-legacy.png`, `ui-45-history-statuses-collapsed.png`,
  `ui-45-history-statuses-expanded.png`.
- `client.js` rebuilt: 13 modules, **316,474 bytes**, SHA-256
  `a4bfc85ebf3e8c2e07d4100a9209b6217faf3ce918434350bd0391d1d1ba4a35`.
  `npm pack --dry-run`: 28 files, about **230 kB** packed and **778 kB**
  unpacked (run it after the documentation edit for the exact byte count).

### Added — automatic retry for failed queue entries (opt-in switch + count)

- **A failed send can now be retried automatically, without letting one bad
  entry hold up the rest of the queue.** A new persisted preference
  `retry: { enabled, times }` lives beside the other document settings and is
  exposed in the panel as a `失败自动重试` checkbox plus a `1–10` count selector
  (`Auto-retry failures`, default `2`). It sits at the end of the batch-chip row,
  outside the scrolling body, with an `ⓘ` tooltip spelling out both the
  queue semantics and the duplicate-send risk. The preference is off by default:
  a retry may duplicate a message when the transport actually accepted it but
  its acknowledgement never arrived, so nobody gets that behaviour without
  opting in. The setting is saved with the document (debounced `localStorage`,
  restored on reload like paste preference and panel geometry).
- **Semantics.** `times` counts **extra** attempts after the first refusal
  (`times: 2` = at most three submissions). Retries happen **in place, for the
  current entry, before the next one starts** — a transient refusal that clears
  on retry leaves the batch in its original order. The retry backoff is 200 ms.
  Retryable reasons are `sendFailed`, `timeout` and `writeFailed` (the composer
  submit/text write stage or a host prompt refusal). Permanent or
  self-explanatory failures are **not** retried: `filesUnsupported`,
  `fileMissing`, `imagesUnsupported`, `noComposer`, `scheduleMissed`,
  `unavailable`. When the budget is spent the entry becomes `failed` with its
  last reason and text preserved, the failure notice fires once, and the next
  entry is attempted normally. Manual `▶` retry keeps working as before.
- **Stop respects the retry budget.** Stopping while the first attempt is
  waiting leaves the entry `pending` and skips it; stopping during the retry
  phase marks that entry `failed` with its last reason and stops retrying. An
  attempt already in flight still settles normally, and later entries stay
  pending.
- **Scheduled sends reuse the same budget.** On the host-prompt scheduler path a
  transient refusal no longer clears the schedule or marks the entry failed
  immediately: it leaves the entry `pending` with `sendAt` intact, continues
  with the other due entries in that pass, and lets the existing 5 s schedule
  tick (`SCHEDULE_RETRY_MS`) re-try it, up to `1 + times` total attempts. Only
  after that does it become `failed`; permanent reasons still fail at once, and
  `unavailable` keeps its original 12-attempt host budget. The composer
  fallback for scheduled entries goes through the send driver and inherits its
  retry loop. The preference is read at the start of each batch/pass, so
  changing it mid-flight takes effect for the next one.
- **Scope.** Retries cover failures the plugin can observe in its own send
  stage (composer submission, host prompt for attachments, schedule delivery).
  They cannot cover a turn that DSH accepted and that later failed during model
  execution, nor entries inside DSH's native queue projection — DSH exposes no
  failure state or resend API for those, so the plugin neither sees nor
  re-sends them.
- **Tests.** Unit/render suite 336 → **350** (`node scripts/check.mjs`, 350 pass,
  0 fail): model +3 (defaults/round-trip, clamp and legacy documents, retryable
  reason set), store +2 (toggle/count persistence and repair, load/repair),
  send-driver +5 (transient refusal re-tried in order; exhausted budget fails
  only that entry and notices once; `times: 1` and off; attachment host prompt
  retried; permanent `fileMissing` not retried), schedule +4 (host refusal keeps
  `pending` + `sendAt`, sends the next due entry first and succeeds 5 s later;
  exhaustion after three attempts; off fails immediately; `fileMissing` not
  retried). Existing 336 tests stay green because the default is off.
- **Browser scenarios.** Headless Chrome + real `client.js` + real React suite
  grew 38 → **41** (41/41 on two consecutive runs; drag suite 15/15 on the same
  bundle). Scenario 39 drives the real checkbox and `<select>` (keyboard), checks
  defaults/disabled state/tooltip/geometry, persistence across reload, and that
  leaving it off fails on the first refusal without retrying. Scenario 40 covers
  a transient refusal (`A, A, B, C`, order kept, all sent) and an exhausted
  budget (`A, A, A, B, C`; A failed with its reason, B/C sent, no background
  retry afterwards). Scenario 41 covers image entries on the host prompt path:
  with `promptFailRemaining: 1` the first image prompt is refused once, re-tried
  in place, then the second image entry sends — both end up sent (3 prompts in
  all, none through the composer). New screenshots:
  `ui-39-retry-default-off.png`, `ui-39-retry-enabled.png`,
  `ui-40-retry-transient.png`, `ui-40-retry-exhausted.png`,
  `ui-41-retry-attachment.png`.
- `client.js` rebuilt: 13 modules, **298,577 bytes**, SHA-256
  `476dc7d351642681cf510c068e731dc91c2a7c4b70ea7e877e13cace582398b2`.
  `npm pack --dry-run`: 28 files, **222,070 bytes** (about 217 kB) packed,
  **748,215 bytes** (about 731 kB) unpacked.

### Fixed — the clipboard toggle follows the composer when a side panel or layout moves it

- **Opening a side panel could leave the toggle outside the input box.** The
  toggle is portalled to `document.body` at fixed coordinates derived from a
  probe inside the composer, but that home was measured once on mount and then
  only refreshed on a window `resize` or a `ResizeObserver` event on the composer
  card. A composer capped at its max width does not change size when a right-hand
  side panel opens — it simply slides sideways — so neither event fired and the
  toggle stayed at its old screen coordinates while the input moved away. A
  browser probe reproduced it exactly: moving the composer from `left=40` to
  `left=300` at the same 680 px width left the toggle at `left=669` instead of
  `left=929`; narrowing it to 420 px afterwards kept it stale as well.
- **The probe is now sampled on every animation frame** (state is updated only
  when its position actually changes), so any layout change — sidebar opening
  with or without a width change, a CSS transition, the composer moving
  vertically, or a window resize — carries the toggle with it. A dragged toggle
  keeps its saved offset relative to the composer, and an open panel follows its
  anchor (the earlier re-anchor effect) as the toggle moves.
- **Regression test:** browser scenario 38 — *跟随输入框* — covers a
  translation-only composer shift (sidebar opens; same width), narrowing to
  420 px, an open panel following the toggle while sliding, a 260 ms CSS
  transition sampled every animation frame (toggle moves across ≥8 frames, stays
  horizontally inside the composer, lags at most one frame, and ends at the
  original 19.8 px right-edge gap), a vertical 60 px lift, and a user-dragged
  toggle keeping its offset after a 220 px slide. New screenshots:
  `ui-38-translated.png`, `ui-38-panel-follows.png`,
  `ui-38-transition-follow.png`.

### Fixed — host, scheduler and send-driver failures can no longer strand work

- **A host prompt that rejected or threw left its batch/schedule stuck.** A text send
  whose session lookup throws, whose host send throws or rejects, or a block prompt
  that resolves to a refused `RemoteResult`, is now reported as a structured
  `{ ok: false, reason, message }` outcome instead of rejecting the caller. The
  entry becomes failed with its reason, the rest of the batch still runs, and a
  scheduled delivery that fails re-arms the timer for whatever remains.
- **One failing attachment entry aborted its whole batch.** In the send driver a
  rejected block prompt for one entry is confined to that entry; the entries after
  it still send and the driver's busy/finally state is always reset.
- **Regression tests:** `test/resilience-regressions.test.mjs` (+4) — *a host prompt
  port resolves an outcome when resolving the session throws*, *a text-only send
  that resolves a failed RemoteResult is a refusal, not a success*, *a rejecting
  host prompt fails only its entry and the scheduler re-arms the rest*, *a rejecting
  host prompt fails one attachment entry without aborting the batch*.

### Fixed — Stop is clickable and a double-click cannot abort its own run

- **The header button turned into a disabled “Stop” while sending.** A disabled
  button never dispatches the click that would ask the driver to stop; it is now
  enabled while a run is active (`disabled: !sending && pendingBatch === 0`).
- **Double-clicking “发送本批” immediately stopped it.** The second click landed on
  the same button after it had turned into “停止”. The send-mode handler now ignores
  clicks with `event.detail > 1`, so one double-click sends; a fresh click on
  “停止” still stops.
- **Regression tests:** browser scenarios 10 (real click on Stop keeps unsent rows
  pending, sent ones in the sent bucket) and 11 (double-click sends all three rows
  without stopping).

### Fixed — an empty active batch no longer offers dead send controls

- **“发送本批”/batch schedule were enabled when the active batch was empty but
  another batch had pending rows.** The enabled state came from the session-wide
  `pending` while those buttons only act on the active batch, so they did nothing.
  They now use `pendingBatch = items.length`; the header badge, batch chips and
  “全部批次依次发送” still use the session-wide count.
- **Regression test:** `test/render.test.mjs` (+1) — *an empty active batch with
  another batch pending disables only the batch-scoped send controls* (also
  verified in the browser: the other batch can still be sent).

### Fixed — Escape closes only the top layer

- **Pressing Esc in the picture preview or a schedule time input also closed the
  whole panel.** The panel's capture keydown handler now yields to an open
  preview or schedule picker (as it already did for the paste prompt, inline edit
  and batch rename), so Esc closes just the preview/time input and the panel
  stays open.
- **Regression tests:** browser scenarios 17 (image preview Esc) and the schedule
  input Esc checks; `test/render.test.mjs` covers the layer ordering.

### Fixed — panel layout: no overlap over the composer, real vertical resize, re-anchor on window resize

- **A long auto-sized panel could cover the composer and its own toggle.** The
  automatic `max-height` was the 420 px placement budget **plus 120 px of slack**,
  so a list that hit the ceiling was still drawn up to 120 px over the toggle and
  composer; at 1280×900 the send-all button sat on top of the composer, and a real
  click on the composer could hit it. `max-height` now equals the height the panel
  was placed with, so an auto panel ends above the toggle and scrolls inside
  `.pc-body`. (Found by browser scenario 20: after the composer was clicked, the
  draft was empty because three pending rows had been sent.)
- **Dragging the resize grip vertically did not change the height.** The stored
  height was only applied as `max-height`, so a panel whose content was shorter
  than the dragged height never grew. A stored (or in-flight) height is now also
  applied as an explicit `height`; double-clicking the grip clears it and returns
  to content height.
- **Shrinking the window left the panel outside the viewport.** The anchor (toggle
  rect) was measured only when the panel opened, so after resizing to 700×600 the
  panel used the old 1280×900 anchor (`top=369`, bottom `713.5`). The anchor is now
  re-measured on window resize and when the composer/toggle offset changes; the
  panel stays inside the viewport at 700×600 and returns to a valid position at
  1280×900.
- **Regression tests:** `test/render.test.mjs` — *the panel clamps stored geometry
  into the viewport and uses an automatic height until one is stored* (auto ceiling
  420 px, no explicit height) and *a stored panel size is applied as width and an
  explicit height* (both updated to the corrected contract); browser scenarios 20,
  33, 34, 35 and drag scenario 12 exercise the live geometry.

### Added — draft thumbnails open the picture preview

- **The add box's picture thumbnails carried `aria-label` “查看图片” but were
  static.** `ImageStrip` now receives `onPreview`, so a draft thumbnail opens the
  same preview as a row thumbnail (the preview Esc layering applies there too).
  Browser scenario 23 covers clicking the draft thumbnail and closing only the
  preview.

### Tests — 336 unit tests and a 37-scenario headless-Chrome UI suite

- **Unit/render suite: 272 → 336 tests** (`node scripts/check.mjs` → 336 pass, 0 fail).
  New: `functional-edge-cases.test.mjs` (+31: service getters that throw, refusals
  without code/message, port availability, throwing/rejecting sends, receipt-less
  uploads, image decode caps/corrupt buffers, queue image budget, subscribers, draft
  write failure, claimed-chip scheduling, retry after attach, timer retention,
  wake/flush during delivery, storage/IndexedDB failure paths, missing
  `crypto.randomUUID`); `functional-image-browser.test.mjs` (+13: `createImageBitmap`
  fallback, image-element errors, canvas re-encode, naturalWidth, no-upscale,
  inclusive size limit, GIF, revoke failure, base64 fallbacks);
  `resilience-regressions.test.mjs` (+4); `render.test.mjs` (+16: event/CSS
  regressions and the empty-active-batch control test, plus the corrected
  height/ceiling assertions above).
- **Browser-level UI suite: 38 scenarios against the shipped `client.js` + real
  React 19 in headless Chrome**, driven by real CDP mouse/keyboard/file-input events
  with synthetic clipboard paste and file drop, in an independent profile. The
  suite first recorded three known bugs (BUG-1 Stop disabled, BUG-2 empty active
  batch send enabled, BUG-3 Esc layering) and failed 16/37 on the initial bundle;
  all three now pass; scenario 38 adds the composer-follow regression above.
  Final bundle: **38/38 passed, 0 failed, 0 known-bug failures** on two consecutive
  full runs (`tmp/web-harness/out/follow-run4.log` and `final-run-38.log`,
  `ui-summary.json`); screenshots for every scenario are in
  `tmp/web-harness/shots/ui-*.png`. Coverage spans batches, add/edit/delete,
  drag reorder + keyboard nudge, resize/move/toggle drag, scheduling, long paste,
  images/files and limits, queue edit/remove/move-back, stop/retry/failure reasons,
  persistence across reload, narrow viewport, long lists and a moving composer.
- **Separate drag suite: 15/15** on the same bundle (`tmp/web-harness/out/
  drag-follow-run.log`): the mixed-height, auto-scroll, manual-scroll, keyboard,
  image-row and release-outside cases. One scenario's manual scroll moved from 120
  to 160 px because the corrected automatic panel is 420 px tall instead of 540 px
  — the same rows must stay inside `.pc-body`; the expected order is unchanged.
- **Coverage** (`node --test --experimental-test-coverage test\*.test.mjs`): all
  measured files 98.74 % lines / 94.57 % branches / 97.66 % functions; all 11
  instrumented `src/client` modules are at 100 % lines. `ui.js`/`index.js` are
  exercised by the rendered-tree tests and the browser suite rather than V8
  instrumentation.
- **Harness location:** the browser harness and its logs/screenshots live outside
  the package (`D:\Desktop\tmp\web-harness`), are **not shipped** and are not run
  by `npm run check`. No live DSH window, user desktop or real keyboard/mouse was
  touched; only headless Chrome with its own profile was driven.
- `client.js` rebuilt: 13 modules, **289,026 bytes**, SHA-256
  `c8f6555f8f99313cc34961edaf2b3d089715c0e2632c77dfa1c3dff4d499154b`.
  `npm pack --dry-run`: 28 files, about **213 kB** packed, about 720 kB unpacked.

### Fixed — mixed-height reordering: a tall row now drags upward, and auto-scroll is no longer hijacked

- **A multi-line row could not be dragged above a short row at the top of the list.**
  `dragPlacement` decided the target only from the lifted row's own centre
  (`pointerY - grabOffset + height / 2`) against the other rows' centres. A
  six-line row is 120 px tall and its grip sits 15 px below its top, so its centre
  trails the pointer by 45 px. Dragging it up over a 36 px row at the top therefore
  required the pointer to reach the short row's centre (18 px) minus 45 px, i.e.
  **27 px above the top of the list** — impossible while dragging inside the panel
  (the pre-fix build still had the tall row second at pointer y = 505.5 with the
  list top at 489.5). Upward placement now takes the gap named by the pointer
  whenever the hand has crossed into the upper half of a row above
  (`pointerTarget < from`); the tall row swaps as soon as the grip reaches the
  short row's centre and steps up through multiple short rows one at a time.
  Downward (and staying put) keeps the own-centre model, so the fast downward
  swap, no-early-jump behaviour and hysteresis that fixed the earlier downward
  complaint are unchanged; reversing still requires really crossing the other
  row's centre. The full rule is documented on `dragPlacement` in
  `src/client/drag-geometry.js`.
- **Browser scroll anchoring stole the scroll position during a drag.** In a
  scrolled list, Chromium's scroll anchoring reacted to rows being inserted and
  moved by changing `.pc-body.scrollTop` behind the drag loop's back (observed
  mid auto-scroll: 92 → 0 and 168 → 128). The frame loop reads `scrollTop`,
  adds its edge step (clamped to 0), and only calls `applyDrag` when the value
  changed; when anchoring had already zeroed it, the loop saw no change and
  skipped the placement update, leaving the lifted tall row frozen one slot short
  until the pointer moved 1 px again. `.pc-body` now sets
  `overflow-anchor: none` — it is the only scroll container during a drag — so
  the drag loop owns every scroll change. Wheel scrolling and normal list
  behaviour are unaffected.
- **Tests:** 272 pass (`node scripts/check.mjs`), including 5 new `dragPlacement`
  regressions (the reported short + six-line pair, stepping through short rows,
  downward own-centre thresholds, post-swap wiggle hysteresis, and a short row
  crossing a tall one) plus a render/CSS regression for `overflow-anchor: none`.
  An external headless-Chrome harness (not shipped) drove the real `client.js`
  and React 19.3.1 at 1280×900 with real CDP mouse and keyboard events through
  15 scenarios — the user's two-row example, tall-row up/down and multi-row
  stepping, reversal hysteresis, 12-line rows, grip click + `↑`/`↓`, a long
  scrolled list with edge auto-scroll, a manually scrolled list, release outside
  the panel, image-attachment rows, and top→bottom→top. The pre-fix bundle
  passed 3/15; the fixed bundle passes 15/15. This round did not touch a live DSH
  window or the user's desktop.
  `client.js` rebuilt: 13 modules, 285 181 bytes. `npm pack --dry-run`: 28 files,
  204 162 bytes packed (about 204 kB).

### Changed — DSH 0.3 support, and the plugin no longer asks DSH for any configuration

- **Runs on DSH 0.3.0-rc.4.** `engines.dsh` is now
  `^0.2.2-rc.5 || ^0.3.0-rc.4` (the only version gate DSH applies; `^0.3.0` alone
  would not match the `rc.4` prerelease). The bundle was re-enabled on the running
  0.3.0-rc.4 install and verified live: host row `include:dsh-promptclip` active,
  client slot `conversation.input.overlay` occupant `promptclip` (order 20) active.
- **The `claimed` composer phase is treated as writable.** DSH 0.3 reports
  `InputState.phase === 'claimed'` while a slash-command chip sits in the input;
  the driver used to wait only for `plain` and would time out after 20 s. Both
  `plain` and `claimed` now count as idle: a batch replaces the draft through
  `setDraft` (dropping the chip), scheduled sends still skip a non-empty draft, and
  the long-paste append fallback refuses to rewrite a claimed draft so it cannot
  turn a command chip into plain text.
- **Queue pictures are durable references on DSH 0.3.** `InputState.queue` image
  blocks are `{ type: 'image', attachment }` instead of inline base64. Moving a
  queued picture back into the clipboard now reads its bytes with
  `sessions.binding(id).session.readAttachment(attachment)` (budget checked from
  `attachment.bytes` first) and removes the row only after a successful read; a
  failed read leaves the row queued. Older inline queues keep working; outbound
  `prompt` blocks are unchanged (inline images, file receipts). File rows remain
  remove-only, as before.
- **The optional DSH settings backend is gone — browser storage only.** The old
  "prefer the Host's `configForms` namespace when it is served" path could never
  activate (the host half has no `Config` schema, so DSH never serves that
  namespace); it also kept a 4-second fallback delay. Removed
  `createSettingsBackend`, `SETTINGS_NAMESPACE`, `SETTINGS_GRACE_MS`, the
  `configForms` lookup and the `@deepseek-ai/dsh-client-ui-settings` client
  injection. The plugin never reads or writes a DSH settings namespace, the
  profile, or another plugin's data; state lives in `localStorage`
  (`dsh.promptclip.v1`) and `IndexedDB` (`dsh-promptclip` / `files`) only.
- **Startup orphan-file sweep made race-free.** With restore now immediate, the
  sweep snapshots the stored file ids at startup and may only delete bytes that
  predate startup and are no longer referenced — never a file just picked into the
  draft.
- **CSS token fix:** `--dsw-font-xs-13` is a `font` shorthand and was invalid as a
  `font-size`; both uses now read `var(--dsw-font-xs-13-font-size, 13px)`.
- **No code change needed for React 19** (DSH 0.3 serves React 19.3.1): the plugin
  uses only `createElement`, standard hooks, `useSyncExternalStore`, `createPortal`
  and a class error boundary, and requires only `react` / `react-dom`.

### Added — compatibility contract and upgrade guide

- **`docs/COMPATIBILITY.md` and `docs/COMPATIBILITY.zh.md`** (Chinese is the more
  detailed version): what the plugin does and does not write on the DSH side, where
  data lives, the supported-version matrix, every host contract it relies on with
  its 0.3.0-rc.4 status, what changed for 0.3.0-rc.4, an upgrade checklist, a
  smoke-test list, a symptom → file table and a sharing/publishing checklist.
- README gained a **“DSH compatibility and upgrading”** section; `Scope and
  storage` / `Limits` now describe browser-only storage, `readAttachment`, the
  `claimed` phase and what uninstalling leaves behind. `PUBLISH.md` and the
  module table were updated to match.
- **Tests:** 266 pass (`node scripts/check.mjs`), including new coverage for the
  browser-only storage backend (and no-storage fallback), the `claimed` phase in
  the send driver, durable queue image references, `stashQueueItem` ordering
  (read before remove), `session.readAttachment` success/failure, and the manifest
  (`engines.dsh` union, `dsh.client.inject`). `client.js` rebuilt: 13 modules,
  283 131 bytes.

### Fixed — the six remaining hardening items from the feature-test review

The other six items on that list, all defensive edges rather than new behaviour:

- **`setButtonOffset` now clamps like the loader does.** The store rounded a finite
  offset but kept any magnitude, while `normalizeState` clamps `button.dx`/`dy` to
  ±2000 — so `setButtonOffset(99999, -99999)` persisted 99999 in memory and came
  back as 2000 on the next load. The bounds are now one exported constant
  (`BUTTON_OFFSET` in `model.js`) used by both paths; non-finite offsets still go
  home to 0, and the clamped value is what `toDocument()` and a reload both see.
- **`setPanelPosition` no longer writes NaN/Infinity.** `setPanelPosition(NaN, 10)`
  stored `{x: NaN, y: 10}` in the live document (and `NaN === NaN` made repeats
  commit forever); the serialized projection differed from the normalized one on
  reload. Non-finite coordinates now become `null` — the document's existing
  "automatic placement" value — and a repeat is a silent no-op. `serialize` also
  projects non-finite panel coordinates as `null` and non-finite button offsets
  as `0`, matching normalization.
- **`deleteBatch` followed by `createBatch` can no longer duplicate an `order`.**
  `createBatch` numbered from the Session's batch count, so deleting a middle batch
  (orders 0, 1, 2 → 0, 2) and creating another produced a second order-2 batch. The
  same collision was reachable after a reload: normalization numbers batches
  globally (Session A: 0, 2; Session B: 1) while creation numbered per Session.
  `deleteBatch` now renumbers the Session's survivors densely, `createBatch`
  closes any inherited gap before appending, and `ensureBatch` numbers from the
  Session's highest order; other Sessions keep their own numbering.
- **`serialize` survives junk rows and stops leaking empty attachment lists.**
  `serialize({batches: [null]})` (and a null item, or a primitive/array row) threw
  `TypeError` despite the function's defensive contract; non-object rows are now
  skipped like normalization skips them. Separately, a list containing only junk
  (`files: [null, 'junk']`, likewise `images`) serialized as `files: []` — an empty
  field that normalized documents omit. Junk is filtered first and the field is
  attached only when at least one complete row survives, so the projection is the
  same whether the input was junk-only or already empty; a non-list value also
  projects as absent.
- **`prepareImageFile` treats its decode/re-encode seams as best-effort.** The
  browser defaults catch their own failures, but an injected `decode` that rejected
  (or a `reencode` that threw / a bitmap whose `close()` threw) rejected the whole
  `prepareImageFile` call — and through it the entire `collectImages` batch — instead
  of falling back to the original bytes. Decode, re-encode and close failures are
  now absorbed: the original is judged by the caller's budget (`imageTooLarge` or
  `null`). A malformed re-encode result (missing/empty data, unsupported media
  type) is never adopted over the original, and the `<img>`-element fallback now
  revokes its object URL after load/error.
- **`imageRefusal` treats Infinity as over-limit, not as zero.** The usage readers
  used `Number.isFinite`, so `{usedChars: Infinity}` / `{count: Infinity}` fell
  back to 0 and accepted more pictures on an exhausted document (or an over-cap
  entry). A shared `usageOf` (also used by `collectImages`) keeps missing, NaN,
  non-numeric and negative counters at 0 but preserves Infinity:
  `usedChars: Infinity` → `storageFull`, `count: Infinity` → `tooManyImages`.
  `fileRefusal`'s deliberately lenient non-numeric `count` handling is unchanged.
- **`fileRefusal` rejects names that clean to nothing.** It only checked for the
  exact empty string, so a whitespace-only name (`'   '`, `'\t'`) or a path with no
  leaf slipped past the edge and was only dropped later by `normalizeFile`. It now
  applies `cleanFileName` too and returns `unreadableFile` when the cleaned leaf is
  empty; names that merely need trimming (`'  a.txt  '`) are still accepted.

- **Regression tests (+5 here; 266 total with the sent-bucket layout test below):**
  `test/features-model-store.test.mjs` (+3) —
  *serialize skips non-object rows and never leaks an empty attachment list*,
  *deleting a batch never leaves an order for createBatch to duplicate*,
  *panel position refuses non-finite coordinates and button offsets are clamped*;
  `test/image.test.mjs` (+2) — *failing decoder and encoder seams keep the original
  bytes instead of rejecting*, *a malformed re-encode result is ignored and a close
  failure is harmless*. `test/features-image-files.test.mjs` and `test/files.test.mjs`
  extend existing cases with whitespace/path-only file names and with Infinity in
  `imageRefusal` / `collectImages`. `client.js` rebuilt: 13 modules, 283 131 bytes;
  `node scripts/check.mjs` → **266 tests, 266 pass, 0 fail**, `all checks passed`.

### Fixed — expanding the sent bucket no longer crushes the batch row

- **Batch 1's chip row was cut in half after opening 已发送 with a long history.**
  The panel is a `max-height` flex column whose direct children default to
  `flex-shrink: 1`. `.pc-batches` hides its vertical overflow, which gives it a
  zero automatic minimum height, so when the expanded sent list made `.pc-body`'s
  content very tall, flexbox shared the overflow shrink between the body and the
  batch row and collapsed the row to a few pixels (with `align-items: center`, only
  the middle sliver of `批次1` remained visible). Every direct child except the
  body is now pinned with `.pc-panel > :not(.pc-body) { flex: 0 0 auto; }`;
  `.pc-body` stays the one child that gives up height and scrolls, while the header,
  batch chips, composer and footers keep their natural height. Verified live on
  0.3.0-rc.4 with 31 sent entries expanded: the `批次1` row stays whole and the
  sent list scrolls inside the body.
- **Regression test:** `test/render.test.mjs` — *expanding a long sent bucket cannot
  crush the batch row* asserts the panel pins its non-body children and that the
  body remains the shrinking scroller.

### Fixed — a stop request while the composer is busy no longer marks the entry failed

- Asked to pick optimizations out of the issues the feature tests surfaced. The send
  driver waits for the composer to turn `plain` before writing an entry into it.
  `requestStop()` made that wait return early (`waitFor` short-circuits when
  `stopRequested` is set), and the caller checked `!idle` *before* checking
  `stopRequested` — so the entry the user had just stopped was stamped
  `failed` + `error: 'timeout'`, a failure it never hit. Entries that never went in
  flight now stay `pending` with their text intact and are reported in `skipped`
  (the same shape a stop after the wait already produced).
- **Regression test:** `test/send-driver.test.mjs` → *a stop request while waiting
  for a busy composer skips the entry instead of failing it*: a permanently busy
  composer, a stop requested after the first entry starts waiting; asserts the whole
  batch is `skipped`, both rows stay `pending` with no error, and the composer was
  never written to or submitted to.
- The genuine 20-second idle timeout still fails with `timeout` (covered by the
  existing fake-clock timeout test, unchanged).

### Changed — edits that change nothing no longer commit or schedule a save

- The second optimization, from the same list: `renameBatch`, `attachImages`,
  `attachFiles` and `setItemText` committed a fresh document even when the result
  was identical to what was already stored — unlike `setPasteMode`, `setActiveBatch`
  and `setPanelSize`, which already returned early. The most visible case is the
  rename box: it opens prefilled with the batch's label, so accepting it unchanged
  sent `renameBatch` with the same name and re-ran every subscriber plus a persistence
  write for nothing. All four now return silently when the target is missing or the
  write would be a no-op: an unchanged/whitespace-only-to-empty name, a picture or
  file list that stays the same length after normalization (duplicate file id, refused
  candidate, or the 8-attachment cap), and text identical to the stored text.
- **Regression test:** `test/features-model-store.test.mjs` → *edits that would leave
  the document unchanged commit nothing*: asserts `onChange` stays silent for all
  of those, and that real edits (`setItemText`, `renameBatch`, `attachImages`,
  `attachFiles`) still commit exactly once each.
- `client.js` was rebuilt (13 modules, 275194 bytes); `npm run check` now reports
  **253 tests, 253 pass, 0 fail** and `all checks passed`.

### Added — 50 feature tests, and the suite is at 251

- Asked as "新增50条功能项测试用例自己测一下". Fifty feature-level tests were added on
  top of the existing 201, covering behaviour that had been exercised only through
  the gate or by hand:
  - `test/features-model-store.test.mjs` (14): `normalizeState.changed` semantics;
    dense, coerced batch/item ordering; `sendAt` edges; `serialize` projection and
    defensive reads; `parseState` recovery; `activeBatchOf`/`activeBatch` session
    fallback; pending/scheduled/due query filters; batch naming and per-session
    ordering; `scheduleItem`/`scheduleBatch` return values; `deleteBatch` active
    fallback and picture budget; terminal vs sendable statuses; subscribe/dispose
    and the silent no-op contract.
  - `test/features-image-files.test.mjs` (13): data-URL parsing and byte
    formatting boundaries; `imageRefusal` priority and tolerance of a non-numeric
    context; `totalImageChars`; `collectImages`; file-name and file-refusal
    edges; a failed IndexedDB open retried on the next call; backend answer
    normalisation; `resolveLongPaste` without collaborators; `edgeScrollStep`
    zone boundaries; the settings ready timeout; a throwing persistence write
    reported through `onError`.
  - `test/features-queue-schedule.test.mjs` (13): `preview` at the 120-character
    boundary; `stashPayload` text joining and blocked-reason ranking;
    `describeQueueItem.extraBlocks`; the host-queue RemoteResult refusal path;
    `stashQueueItems` result alignment across refused/stale/blocked/failed rows;
    clock-helper edges and the 2^31-1 timer clamp; per-session host-mode
    schedules; composer-mode missed settlement isolation; idempotent `dispose`;
    `sendItems` re-entry and empty batches; failure notices; a mid-batch composer
    loss; IDLE/SETTLE timeouts.
  - `test/render.test.mjs` (+6): an empty batch disables every send control; a
    running send turns the header into Stop and locks the controls; the queue
    section without a port and with an empty queue; the collapsed sent section;
    a failed row's status and localized reason; arrow keys on the drag handle.
  - `test/locale.test.mjs` (+2): keys the surface composes at run time (dynamic
    `panel.*` suffixes and the `queue.reason*` table) exist in both dictionaries;
    every value is a real translation — non-empty, trimmed, not its own key,
    balanced placeholders, Chinese in zh and none in en.
  - `test/bundle.test.mjs` (+2): `package.json` declares the host contract
    (empty `dependencies`, the peer and engine range, patch, client flags,
    advertised entries present and in `files`); `client.js` ships no debug
    leftovers, no `settingsScope`, no network/eval primitives, and requires only
    `react`/`react-dom`.
- The three new files are registered in `test/run.mjs`, so the single gate runs
  them: `npm run check` now reports **251 tests, 251 pass, 0 fail** and
  `all checks passed`. No `src/` or `client.js` change came with it.

### Changed — the default batch is called 批次1, not 未命名

- Asked as "另外初始化的默认批次也不要叫未命名，应该叫批次1". A batch the user never
  renamed is now **numbered by its place in the session's list** — `批次1`, `批次2`,
  … (`Batch 1`, `Batch 2`, … in English) — instead of an empty label reading as
  "untitled". The label is derived at render time (`batchLabel(row, index)` in
  `ui.js`, `t('panel.defaultBatch', { index })`) and is **not** written into the
  document: batches already stored with `name: ''` are fixed by the same change,
  and the number follows the language the panel is in.
- **A rename starts from the label that is showing.** `✎` and a double-click now
  open the rename box prefilled with `批次2` (or whatever the chip says) instead
  of an empty field, so accepting it as-is keeps the batch named rather than
  reverting it to unnamed.
- **Fixed while doing it: cancelling a rename with `Esc` swallowed the next one.**
  `cancelRename` armed a `renameCancelled` ref and the box unmounted without a
  blur, so the flag stayed set and the following `commitRename` discarded the
  name the user had just typed. Opening the box now clears the flag
  (`beginRename`), and the headless pass renames a batch right after an `Esc`,
  which is how the bug turned up.
- **Split pure / wired like the rest:** the label rule lives in one small
  function next to the batches map; `panel.unnamedBatch` became
  `panel.defaultBatch` with a `{index}` placeholder in both dictionaries.
- **Tests:** `test/render.test.mjs` renders an unnamed default batch as
  `panel.defaultBatch:{"index":1}`, a second created batch as
  `{"index":2}`, and a renamed one by its own name; `test/locale.test.mjs` now
  also checks that every `{placeholder}` in one dictionary exists in the other
  (and scans parameterised `t('key', {…})` calls too).
- **Verified on the built bundle in the headless browser** (`drive8.mjs`, no
  window, no cursor, no keyboard): a fresh panel has no chips; the first entry
  stashed in the session shows `批次1`; `＋` then `Esc` leaves `批次1` and `批次2`;
  clicking `✎` on `批次2` opens the box prefilled with `批次2`; typing `发布` and
  pressing `Enter` leaves the chips `批次1`, `发布` and the store names `['', '发布']`
  — no page errors.

### Added — a queued message can come back to the clipboard, one row or all of them

- Asked as "增加功能，dsh队列中的支持单条回到暂存队列，也支持全部回到暂存队列": the
  DSH queue section now has a way back. Each row carries `↺` (**回到暂存队列**) and
  the section header carries **`全部回到暂存队列`**; both take the message out of
  DSH's queue and store its content as a pending clipboard entry (nothing is
  sent, no tokens are spent, and it can then be edited, reordered or rescheduled
  like any other entry).
- **The order is remove-then-store, and only when DSH said yes.** The occurrence
  is dropped through `conversation.updateQueue(id, {kind:'remove'})` first; a
  refusal leaves the row exactly where it was instead of copying it into the
  clipboard as well. The content is read out of DSH's projection *before* that
  call, because the projection is the last view of it. The opposite failure —
  removed, then nothing stored — is reported as `queue.reasonStashFailed` rather
  than counted as a move.
- **A file-carrying row cannot come back, and says so.** `PromptContentPart`
  carries a picture's base64 inline, so an image is rebuilt exactly; a file block
  carries only its upload `receiptId` and the bytes were never in the browser, so
  "moving" one would silently drop the file. `stashPayload` therefore marks such a
  row uncarryable: its `↺` is disabled with the reason in the tooltip
  (`这一条含文件，DSH 只保留了上传凭证，拿不回内容`), and the bulk action skips it
  and reports the count (`已回到暂存队列 1，跳过（含文件或无法搬回） 1`). An image
  block with no inline data, an unknown block kind, or more pictures than one
  entry may hold (8) are refused the same way — never half-stored.
- **Pictures come back only when the clipboard can hold them.** The composer takes
  an image as it is, but the clipboard caps one picture at `MAX_IMAGE_CHARS` and
  all pictures in the document at `MAX_DOC_IMAGE_CHARS`; storing past that would
  break the document's own invariant. `stashPayload` therefore marks a row with an
  oversized picture `tooLarge`, and `stashQueueItem` refuses `storageFull` — raised
  before DSH is asked to drop the row — when the document has no room left; the
  bulk run keeps a running total, so the second of two pictures that only one fits
  is skipped while the rest still move. `stashQueueItem` reports the characters it
  stored (`chars`) so that running total is the caller's count, not a guess.
- **Bulk moves walk the queue in order.** `stashQueueItems` visits the projection
  row by row; a row that cannot come back is counted `skipped` and a row DSH
  refuses is counted `failed`, and neither stops the rest. Rows land at the end of
  the active batch in queue order (`addItem` appends), which is the only honest
  position for something the host was holding out of sight. One row whose removal
  is refused is reported in the panel like any other refusal; a partial tally is
  shown instead of an error, because "moved 2 of 3" is the whole truth. The batch
  is walked over a **snapshot** of the projection: a port backed by the very array
  it was handed (a live store that `remove` splices in place) otherwise skipped
  the row right after every successful move — the headless pass caught exactly
  that when a picture row was appended after a text row, and there is now a unit
  test for a splicing port.
- **Split pure / wired like the rest:** `stashPayload`, `stashQueueItem`,
  `stashQueueItems`, `isStashBlocked` and `STASH_BLOCKED_REASONS` live in
  `host-queue.js` and are unit-tested with a recording port and a recording
  store; `QueueSection` only renders and reports. New locale keys in both
  dictionaries; the section's note and tooltips were reworded (an image row is
  now movable, a file row is still not editable).
- **Verified on the built bundle in the headless browser** (`drive6.mjs` in the
  same outside harness, no window, no cursor, no keyboard): three queued rows
  (text, text+file, text) render three `↺` of which the middle one is disabled
  with the file reason; a refused removal shows `DSH 拒绝了这次操作` with DSH's own
  detail and leaves the queue and the clipboard untouched; one click moves the
  first row and the clipboard gains `第一条：先跑一下测试` with the driver idle
  (`sending: false`); `全部回到暂存队列` then leaves only the file row, shows
  `已回到暂存队列 1，跳过（含文件或无法搬回） 1`, and the clipboard reads
  `['第一条：先跑一下测试', '第三条：然后总结']` in queue order. Panel 420 px wide,
  head fits its content (392 = 392), no horizontal overflow, no page errors.
  A second pass (`drive7.mjs`) adds a picture row: with the document's picture
  budget reported as full, clicking its `↺` shows
  `暂存队列的图片空间已满，先清掉一些再搬`, asks DSH for nothing (no `remove`
  call) and stores nothing; with the budget restored, `全部回到暂存队列` moves the
  two carryable rows in queue order, the picture row arriving with its bytes
  (`image/png:QUJD`), the file row left in the queue, and the tally reading
  `已回到暂存队列 2，跳过（含文件或无法搬回） 1`.

### Fixed — reordering a long entry was hard, and dragged downward badly

- Asked as "暂存队列文字内容超过3行拖拽调整顺序很困难，修复一下", then again as
  "有的时候（尤其是文字行数多于1时向下拖动有问题）处理一下". Three separate
  faults, all of which made a multi-line entry painful to place:
- **The drop decision read the wrong list.** It compared the pointer against the
  boxes of a list that **still contained the row being dragged**, so a tall row's
  own height (up to six lines, ~110 px) sat between the pointer and the next row;
  every swap cost the pointer that distance.
- **The first fix overshot.** Treating the dragged row as lifted out (rows below
  slide up by its height, pointer compared with those shifted centres) made the
  next row's centre sit only `gap + neighbour/2 - grabOffset` away. Measured on
  the built bundle: an 84 px four-line row jumped a whole slot down on a **20 px**
  pull, then **jumped straight back on a 9 px upward wiggle** — the row leapt away
  from the pointer and flapped, which is the "向下拖动有问题". `dragTargetIndex`
  now compares the **dragged row's own centre** with the centres of the rows that
  stay; one swap costs `(h₁ + h₂) / 2 + gap`, i.e. the distance the two rows
  actually trade, so the list moves at the speed of the hand. That also gives a
  slot's worth of hysteresis for free: after a swap the pointer is a full row
  away from the boundary it crossed, so nothing flaps. 4-line row (84 px) over a
  2-line one (48 px): swaps on a 78 px pull, not 20 px and not 83 px.
- **The real reason a drag refused to move at all: `moveItem` counted the sent
  rows.** Found by driving the built bundle in a headless browser (below). The
  panel lists the batch's *listed* rows — everything except the sent ones, which
  are collapsed into their own bucket — but `moveItem` took its index among **all**
  items of the batch. With one sent entry in front, dragging a row down one place
  asked to move it to the index it already held, so nothing happened; with a
  batch of 24 sent entries the targets ran past the end of the list. `moveItem`
  now reorders only the listed rows and puts them back into the slots those rows
  held, so a sent entry keeps its own place in the batch order.
- **Edge auto-scroll keeps running.** It used to move 8 px per pointer event, so a
  pointer resting at the edge (sending no events) scrolled nothing. A frame loop
  now scrolls while the pointer is within 28 px of the scrolling body's edge and
  re-evaluates the drop, so a row can be dragged past the fold. The step itself is
  `edgeScrollStep` (faster the further into the zone, capped at 16 px a frame).
- **The drag decision moved out of the React layer**: `dragPlacement` takes the
  rows, the dragged id, the pointer and the height plus grab offset read once at
  drag start, and answers `{ from, target }`; `edgeScrollStep` answers the scroll
  delta. Both are unit-tested, so the wiring — not just the arithmetic — is
  covered without a browser.
- **Row measurement is scoped to the pending list.** Its `ref` had moved onto the
  whole scrolling body, and the body also holds the sent bucket, whose rows carry
  the same `data-item-id` — an expanded `已发送` would put every target past the
  end of the list.
- **A headless harness now covers the drag end to end** (`D:\Desktop\pclip-live-test\harness`,
  outside this repo): the built `client.js` is mounted in a plain page against a
  stub host — the same shape as `test/render.test.mjs` — and driven through Edge
  over CDP with real pointer events, no window and no mouse cursor, so a live
  check costs the user neither mouse nor keyboard. Measured on the shipped
  bundle: a 4-line row (84 px) above a 2-line one (48 px) swaps on a 78 px pull
  and not on 70 px; a wiggle back up after the swap leaves the order alone; a
  slow 336 px pull carries the tall row to the very end; a 16 px nudge reorders
  nothing; a row carried to the bottom edge scrolls the list by itself while the
  pointer rests still (`scrollTop` 16 → 214 over 800 ms with no pointer events)
  and ends last; and with `已发送` open the drag still lands exactly one place
  down.

### Fixed / Added — the panel scrolls, and can be resized

- Asked as "如果点了已发送内容比较多（9条）窗口就不能往上滚了，加个滚轮，窗口可调整大小
  你看着加": the panel had no scroll region of its own, so an expanded `已发送`
  bucket (or a long entry list) pushed the tail of the panel out of its box and
  the wheel brought none of it back. Everything under the add box now sits in one
  `.pc-body` region that scrolls (`overflow-y: auto`, `overscroll-behavior:
  contain`), the panel clips at its own rounded box, and the children of that
  region are pinned at `flex: 0 0 auto` so the inner list cannot turn into a
  nested scroller that cuts the last row it holds.
- **Resize** the panel by dragging the grip in its bottom-right corner; the size
  is bounded by the panel's own free space on screen and stored in the document
  (`panel.w` / `panel.h`, clamped to 260–900 × 160–1400), so a restart reopens it
  the size it was left. Double-click the grip to forget the stored size and go
  back to the automatic one. The panel's top-left corner is pinned at the start of
  the gesture — otherwise the panel re-anchors itself to the composer toggle on
  every render and the corner under the pointer would not follow.

### Added — any file can be stashed, not just a picture

- Asked as "能粘贴图片就可以了，不用再在里面加图片两个字然后再可以选择图片了。应该也应
  支持添加文件。参照当前dsh的输入窗": the add box no longer has a separate
  「图片」 picker. It has one **`文件`** picker with **no `accept` filter** — exactly
  the composer's own hidden `<input type=file multiple>` — and paste/drop take any
  file too. Whatever arrives is split the way the composer splits it
  (`isImageMediaType(file.type)`): an image becomes a **thumbnail**, anything else
  becomes a **file chip** with its name and size (`FileStrip`, `.pc-files`).
- **Files travel the way the composer's attachments travel.** An entry's pictures
  still go inline as `{type:'image', mediaType, data}` and are promoted by the Host
  itself; a generic file has no inline form, so it is staged with
  `fileUpload.upload(sessionId, blob, name)` and admitted as `{type:'file', receiptId}`
  (a `RemoteResult`, so the receipt is read out of `result.value.receiptId`).
  Everything is staged before `session.prompt(blocks, 'queue')` is called, so a
  message never goes out missing the attachment that failed; a failure is reported
  per entry (`文件内容已不在了…`, `当前环境不能发送带文件的条目…`) and the entry keeps
  its text and records for a retry.
- **Bytes live in IndexedDB, the record in the document.** A file may be megabytes,
  so `files.js` keeps only `{id, name, size, mediaType}` in the stored document and
  `file-store.js` keeps the bytes under that id (`dsh-promptclip` / `files`), with a
  memory fallback when the browser has no IndexedDB. Deleting an entry, deleting a
  batch, or dropping one file releases its bytes, and a load-time sweep forgets
  bytes no record references any more (`releaseOrphanFiles`).
- Up to **8 files** per entry (up to 8 pictures as well); a file name is trimmed to
  its leaf and bounded at 200 characters; the same id is kept once.
- A **caption-less** entry made of files alone is a complete entry, like a
  screenshot: `addItem`/`itemHasContent` now accept text OR pictures OR files.
- Fixed while testing this: `serialize()` no longer throws on a damaged stored
  document whose `images`/`files` array holds a junk entry — that projection is what
  `normalizeState` compares against, so one null entry used to take the whole load
  down.
- New module split so all of it is unit-testable: `files.js` (records, limits,
  refusals), `file-store.js` (IndexedDB/memory, backend seam); `test/files.test.mjs`
  and `test/file-store.test.mjs` added (169 tests, `npm run check` green).

### Fixed — a long paste can no longer be sent behind your back

- Reported as "粘贴给 DSH 输入窗这种长内容就被你拦截直接发送": pasting a long log into
  the composer went straight out as a message. The cause was a remembered
  preference — the stored document carried `"paste":{"mode":"send"}` — so the
  long-paste question was skipped and every long paste became an immediate
  submission.
- **"Send it now" is no longer a remembered preference.** Sending spends tokens and
  cannot be taken back, so it is asked every single time. `PASTE_MODES` now holds
  only `ask` and `clip`; a stored `send` from an older document normalizes back to
  `ask` on load, which repairs the setting without anyone having to find it (there
  was no UI that could), and `setPasteMode('send')` stores `ask` instead.
- **Closing the question no longer swallows the paste.** The button is now
  `只粘贴到输入框` and Escape does the same: the text goes into the composer where
  the paste would have put it (`captureInsertion()` at paste time +
  `insertText(text, span)`, falling back to appending to the draft), and nothing
  is sent or stashed. Before, `取消` discarded the intercepted text.
- **The preference is visible and reversible**: the panel footer shows
  `长粘贴：询问` / `长粘贴：收进剪贴板` and clicking it switches between the two, so a
  remembered choice is never a one-way door. The footer wraps instead of pushing
  its controls past the panel edge on a narrow window (verified at 260–420 px in
  headless Edge: no overflow).
- The decision moved into `src/client/paste.js` (`isLongPaste`, `longPastePlan`,
  `resolveLongPaste`) so the rule is unit-tested without a renderer: send sends
  once and stores nothing, "remember" only ever stores `clip`, "just paste"
  inserts and sends nothing.

### Fixed — a timed send no longer waits for the window to be looked at

- Reported as "定时任务只能启动剪切窗才行": a schedule set while the window was in
  the background did not go out until the clipboard panel was opened. The timer was
  never the problem — the panel never held it — but a renderer nobody is looking at
  is not on time. Chromium throttles timers in a hidden or minimised window to
  about one tick a minute and freezes a backgrounded page outright, so the moment
  the timer fired could be a minute (or much more) after the moment the schedule
  was for.
- The catch-up window was one minute — *shorter* than a hidden window's own tick
  interval. A perfectly healthy schedule was therefore classified `missed` and
  marked `定时已过期，未补发` the first time anything so much as re-armed it, which is
  what made it look as though the panel had to be open. It is now
  `SCHEDULE_CATCHUP_MS` = 15 minutes: a late-but-alive fire is delivered, and only a
  time that passed more than 15 minutes ago is reported instead. "Never send an
  instruction hours late" still holds.
- The scheduler gained `wake()`, called from `visibilitychange` (to visible),
  `focus` and `pageshow`, and once at start-up. Coming back to the window delivers
  whatever came due while it was hidden, instead of depending on the throttled
  timer to catch up.
- Delivery now settles expired schedules itself, at the moment it decides what to
  send, instead of trusting that some earlier `sync()` did. A page that was frozen
  for hours (or a wake-up after a night's sleep) can no longer deliver a stale
  entry before anything else has had a chance to notice it is stale.
- Two smaller holes in the same path, both now closed and both covered by tests:
  a delivery call that found nothing to do left the armed timer's handle behind
  without cancelling it (a second, uncancellable timer per schedule, which
  `dispose` could not reach), and a fire that could not address anything returned
  without re-arming, which silently dropped the schedule until the document
  happened to change again.

### Added — the clipboard takes pictures

- Paste a screenshot into the panel, drop image files onto the add box, or pick
  them with the new picture button. Every entry now carries its own images
  (up to 8), drawn as thumbnails with a click-to-preview overlay and a per-tile
  `×`. A picture with no caption is a first-class entry, so a bare screenshot can
  be stashed without inventing text for it.
- Storage stays honest about the `localStorage` budget: a picture is resized to a
  1280 px long side and re-encoded as JPEG only when it is worth it, each one is
  capped at 800 000 base64 characters, the whole document at 2 500 000, and the
  intake refuses a picture it cannot keep (`图片过大` / `图片太多了` /
  `存储空间不足`) instead of letting the writer fail later and lose the document.
  Small files and animated GIFs keep their exact bytes.
- Sending: an entry with pictures cannot go through the composer's text box (the
  text would post without them), so the driver switches to the session's own
  admission path — pictures staged with `fileUpload.uploadImage` into
  `{type:'file', receiptId}` blocks, then `session.prompt(blocks, 'queue')`, the
  call `conversation.send` wraps. Queued, addressed by session id, draft
  untouched, exactly like the composer's own attached-image submission. Where the
  deployment offers no such admission the entry fails as
  `当前环境不能发送带图片的条目` — with its pictures still on it, never as text
  alone.
- `SCHEMA_VERSION` is now 3. A text-only document still serializes to the same
  key set as before, and a stored entry whose picture can no longer be decoded
  keeps its text and loses only that picture.
- Tests cover the intake rules, the storage budget, the block payloads, the
  driver's picture branch (a fake composer that throws if it is touched at all),
  the thumbnail/preview render, and the CSS contract that keeps every overlay
  inside its own box.
- `tmp/panel-preview.mjs` now also writes `tmp/panel-pictures.html`: the row with
  two and with nine pictures, the add area with its own tiles, and the drop-zone
  highlight — rendered in headless Edge at the panel's real 420 px width, so the
  picture layout can be inspected without driving the app.

### Fixed — the armed clock no longer spills out of the header button

- The batch button was a fixed 24 px icon box, and once armed it holds
  `⏰ 11:06`. The label had nowhere to go, so it painted outside the button and
  over the panel's own border. The armed state now sizes to its label
  (`width: auto; min-width: 24px`), the button refuses to be squeezed
  (`flex: 0 0 auto`, `white-space: nowrap`), and header buttons keep their width.
- The same audit turned up two more squeeze points: a row's status pill and its
  clock badge were `flex: 0 0 auto`, so on a narrow panel they pushed the row
  wider than the panel instead of yielding. Both now shrink and ellipsise.
- A regression test asserts the CSS contract itself (armed rule widens the
  button, badge rule truncates), so the layout cannot quietly go back.
- The clock is now the *text* presentation (`⏰` + U+FE0E) instead of the colour
  emoji: in an armed chip the red alarm clock read like an unread badge. It now
  inherits `currentColor` and matches the panel.
- `tmp/panel-preview.mjs` renders the header and a row with the shipped
  `CSS_TEXT` in headless Edge, so layout states (unarmed / 11:06 / 23:59 / narrow
  panel) can be eyeballed without driving the app.

### Fixed — the panel no longer disappears behind "面板渲染出错"

- Resolving the Session face read `ctx.sessions` directly, which Cordis refuses
  for a service the plugin did not declare (`cannot get property "sessions"
  without inject`). The throw happened inside render, so the surface's error
  boundary replaced the **entire** plugin UI — button included — with its
  recovery notice, and only the composer area changed. The lookup is now
  `lookupService()`: `ctx.get('sessions')` first, then a guarded direct read, so
  a context that does not offer the service simply answers "no host transport".
- The recovery notice now prints the error's message beside the retry button: a
  render fault used to be invisible, and now it says why.

### Added — a whole batch can be scheduled, not just one entry

- The panel header now carries a `⏰` beside `发送本批`: pick a time and **every
  entry the batch would still send** is armed for it, in list order, with one
  timer. The button shows `⏰ HH:MM` while armed, each row shows the same badge,
  and clicking it again clears the whole batch.
- `store.scheduleBatch(batchId, at)` returns the ids it armed and refuses to arm a
  batch with nothing left to send; `store.batchSchedule(batchId)` reads the shared
  instant back (null when unarmed or mixed, so a row-by-row mix cannot be
  mistaken for a batch schedule).

### Changed — a scheduled send no longer needs that session on screen

- Delivery now goes through the conversation face's `send(text)` verb, which
  admits a **queued turn addressed by Session id**: the Host resumes the Session
  itself, a running turn receives the prompt in its own inbox instead of being
  interrupted, and no composer is involved — so nothing you are typing can be
  overwritten. A schedule therefore fires while you are looking at another
  Session, and even while the window is not on that Session at all.
- The scheduler keeps the composer driver as its fallback for a deployment
  without that verb (`onlyIfIdle`), and `usesHost()` reports which transport is
  live. `sync()`/`fire()` work across every Session in host mode, and an entry
  whose Session the transport cannot address yet is retried every 5 s up to
  `MAX_HOST_ATTEMPTS` times before it is reported as missed instead of spun on.
- The pickers' copy no longer says the session has to stay open, because it no
  longer does.

### Fixed — a queue edit could report success when the Host refused it

- `host-queue.js` awaited `updateQueue` and treated "did not throw" as accepted.
  The conversation face rejects on business failures, but the Session verb under
  it resolves to `{ ok: false, error }`; that branch is now reported as a
  refusal (with the code and message) instead of a silent success.

### Verified on the live app (2026-12-14, evening)

Everything below was run against the installed `link:` copy inside DeepSeek
Harness 0.2.2-rc.5, in a throw-away session, and captured as screenshots in
`tmp/`:

- **Scheduled delivery** — an entry armed for 20:15 was submitted at 20:15 and
  the agent's own reply stamped the arrival `20:15:00 +08:00`
  (`tmp/sched-1-armed.png`, `tmp/sched-2-transcript.png`).
- **Inline edit / delete / drag-reorder** on clipboard rows
  (`tmp/clip-2-editing.png`, `clip-3-edited.png`, `clip-4-reordered.png`,
  `clip-5-deleted.png`).
- **Batch send** of two rows in list order (`clip-6-batch-sent.png`,
  `clip-7-transcript-sent.png`).
- **Ctrl+Shift+X** moving the draft into the clipboard without sending
  (`clip-8-hotkey.png`).
- **Long-paste prompt** at 8000 characters with 存入剪贴板 / 直接发送 / 记住我的选择
  (`paste-1-prompt.png`), and the delivered copy proved **byte-identical** to the
  fixture: both sides `sha256=5285bed6…5a350c`, 8000 chars
  (`node tmp/verify-long.mjs <session.v4.jsonl.zstd>` reads DSH's own transcript).
- **DSH queue section** renders with ✎ / ✕ and the "no reordering" note
  (`queue-1-section.png`, `queue-2-editing.png`).

### Added — a scheduled send can no longer overwrite your draft

- Timed deliveries go through `driver.sendItems(ids, { onlyIfIdle: true })`: when
  the composer is missing, busy, or already holds a draft, the send is **skipped,
  not failed**. The entry keeps its text and its schedule, and the next tick
  tries again, so a timer can never wipe out what you are typing.
- Four tests pin that down (draft preserved, busy phase skipped, no composer
  skipped, and a normal click still replaces the draft as before).

### Changed — the scheduler treats an empty session id as a session

- A session that has no id yet (the blank "new session" screen) stores its
  clipboard entries under the empty key. `setLiveSession` used to read that as
  "no session mounted", disarm itself and leave an armed entry showing a badge
  that never fired. The empty string is now a real key.

### Fixed — encoding hygiene covers the whole package

- The gate now sweeps every shippable text file (`src`, `test`, `scripts`,
  `locale`, the docs) for replacement characters and mojibake instead of only the
  modules the bundler compiles. It immediately caught two: a `?`-mangled em dash
  in `test/send-driver.test.mjs` (from an earlier shell round trip) and the
  detector's own literals inside `scripts/build-client.mjs`. `MOJIBAKE_RE` is now
  written with `\u` escapes, so the detector's file is clean too.

### Fixed — the check gate could call a red suite green

- `scripts/check.mjs` printed `all checks passed` while the test suite inside it
  was failing: importing the suite only *registers* the tests, and the runner
  settles `process.exitCode` after its own `beforeExit` work, so the gate read a
  zero that was not final. It now awaits the suite's real result (`allDone`) and
  re-reads the exit code one turn later; proved by re-introducing a deliberate
  failure and watching the gate go red with `- the test suite did not pass`.

### Added — 定时发送 (scheduled delivery)

- Every entry has a `⏰` button: pick a time of day and the entry is sent through
  the composer at that minute, by the same driver the `▶` button uses. An armed
  entry shows a `⏰ HH:MM` badge, and clicking `⏰` again clears it.
- One timer for the whole Session, not one per entry: the scheduler arms for the
  earliest scheduled entry and re-arms whenever the document changes, so editing,
  reordering, deleting or sending never leaves a stray timer behind.
- The schedule lives in the stored document, so a reload keeps it. A time that
  passed while the page was away (more than a minute late) is **not** sent late:
  the entry is marked failed with "定时已过期，未补发" instead.
- It only fires for the Session whose composer is mounted, because delivery goes
  through that composer. A schedule in a Session you are not looking at waits for
  you to open it.
- A busy composer defers the delivery by five seconds rather than blocking or
  spinning; a failed delivery clears its schedule so it cannot repeat behind your
  back.

## Unreleased

### Added — the DSH queue is listed and editable

- The panel now lists the composer's pending queue (`InputState.queue`): the
  messages DSH has already accepted and is still waiting to run, including the
  ones this plugin sent while a turn was running. Each row can be **edited**
  (`✎`) or **removed** (`✕`) through
  `conversation.updateQueue(itemId, { kind: 'edit' | 'remove' })`, resolved per
  session with `ctx.sessions.scope(id)`.
- Rows are drawn from the host's projection, never a local copy, so a change
  appears only once DSH confirms it and a refusal is reported in the panel
  instead of throwing. Messages that also carry an image or a file are
  remove-only, because an edit replaces the whole content.
- No reordering: this DSH version's `QueueAction` is
  `{ kind: 'edit' | 'remove' | 'steer' }` with no move, and a move faked by
  remove-then-send would hand the host a different occurrence and drop the text
  if the second call failed. Ordering stays in the clipboard, which the plugin
  owns.

## Unreleased

### Fixed — a bad build can no longer reach a live profile

- `client.js` is composed, compiled and read back **before** it replaces the
  previous bundle. A module that does not parse (a stray backtick inside the CSS
  template literal, for example) aborts the build and leaves the working bundle
  in place. In a `link:` profile the running app serves this file, so a broken
  bundle used to break the renderer on every reload, with the host retrying it.
- `scripts/build-client.mjs` now refuses unbalanced template literals, U+FFFD
  replacement characters and mojibake before bundling, naming the file.
- `npm run check` (`scripts/check.mjs`) is a single in-process gate: bundle
  freshness and validity, source hygiene, packaging invariants, and the suite.
- The composer overlay is wrapped in an error boundary plus a face guard: a
  rendering error shows a retry hint instead of unmounting the conversation
  surface, and after three failures the surface stops rendering entirely so
  nothing can loop.
- Start-up and slot registration are wrapped too, so a host that refuses a
  service logs one line instead of leaving a half-registered slot (React #130
  "undefined element type").

## 0.1.0

First published version.

- Clipboard toggle at the composer's top-right corner (icon-only, count badge,
  draggable inside the composer card, remembered position).
- Floating panel: batches (create / rename / delete / switch), add box with
  `Enter` / `Shift+Enter`, drag reorder, in-place edit, per-entry delete and
  send, `发送本批` and `全部批次依次发送`.
- Reorder affordance: six-dot grip plus a 1/2/3 ordinal on every queued entry,
  a 3 px accent line showing the drop gap, edge auto-scroll while dragging, and
  `↑` / `↓` on the focused grip. Numbers always show the real position.
- Ordered delivery through the real composer: no self-made queue, no duplicate
  or dropped entries, `pending`/`sending`/`sent`/`failed` states with reasons.
- `Ctrl+Shift+X` captures the composer's text into the clipboard.
- Long-paste question with a remembered answer (`ask` / `clip` / `send`).
- Sent entries collapse into `已发送（N）` with `↺` to put them back in line.
- Per-session storage with debounced atomic writes; restored after restart.
