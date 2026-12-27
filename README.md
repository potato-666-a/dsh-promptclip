# dsh-promptclip

A prompt clipboard inside the DSH composer: stash the instructions you think of
while working, then send them in order when the batch is ready. Nothing is sent
and no tokens are spent until you press send.

![The composer with the prompt clipboard panel floating above it](docs/preview.svg)

## What it does

- A small **clipboard icon** sits at the composer's top-right corner and shows a
  blue number when entries are waiting. Click it to open the panel, click again
  (or press `Esc`) to collapse it. Drag the icon to move it inside the
  composer card; the position is remembered.
- **Move the panel by its top strip.** The whole header row is a drag surface:
  the title block, the empty space to its right, and the top/side padding
  around it all move the panel. Drag anywhere on that strip to reposition it;
  the place is remembered. The schedule, send/stop and close buttons remain
  clickable controls and never start a panel drag — pressing a disabled header
  button does not drag either.
- **Batches.** The panel keeps several batches per session: create with `＋`,
  switch by clicking a chip, rename with `✎` (or a double-click), delete the
  active batch with `✕`. A batch you never renamed is numbered by its place in
  the list — `批次1`, `批次2`, … (English: `Batch 1`, `Batch 2`, …) — instead of
  showing a blank or "untitled" name. Pressing `✎` opens the rename box with the
  label the chip is showing, so renaming starts from `批次2` rather than an empty
  field; the name you type is what sticks. Deleting a batch renumbers the
  unnamed ones after it.
- **Add** entries in the panel: `Enter` adds one, `Shift+Enter` keeps a line
  break, so multi-line prompts and Markdown code blocks survive verbatim.
- **Pictures and files.** The add box works like the composer's own attachment
  area: paste into the textarea (`Ctrl+V` right off a screenshot), drop anything
  onto it, or click **`文件`** to pick — that picker has no type filter, so any
  file is allowed, and a picture is simply one kind of file. What arrives is
  sorted the way DSH sorts it: an image becomes a **thumbnail** on the entry, and
  anything else becomes a **file chip** with its name and size. Each entry
  carries up to 8 pictures and up to 8 files; click a thumbnail to preview it,
  click any `×` to drop that one attachment. An entry with no caption is
  complete, so a screenshot or a dropped file can be stashed on its own. Nothing
  is uploaded while it sits in the clipboard: pictures are kept in the document
  (resized to a 1280 px long side and re-encoded as JPEG when they are large),
  and the bytes of a generic file wait in IndexedDB under the id its record
  carries — so a fleet of screenshots and multi-megabyte files costs no tokens
  and no upload traffic until the entry is actually sent.
- **Reorder** by dragging a row's dotted handle: the order badges renumber live,
  and mixed heights — one-line messages next to six-line or longer pastes — sort
  in both directions. **Dragging upward**, the pointer names the gap: a tall
  row's handle only has to reach the centre of a short row above it, and it steps
  up one row at a time without leaving the list. **Dragging downward**, the
  lifted row changes place when **its own centre** passes the centre of the row
  it is trading with, so one swap costs about half of the two heights involved
  plus the gap — the list moves at the speed of your hand instead of jumping a
  whole slot on a short pull. A small wiggle back after a swap does not undo it,
  and reversing really crosses the other row's centre. The list keeps scrolling
  while the pointer rests near an edge, so a row can be dragged past the fold
  even in a long scrolled list; browser scroll anchoring is disabled on that
  scrolling body so row reorders cannot fight the auto-scroll. With the handle
  focused, `↑` / `↓` move the row one place. **Edit** by double-clicking the
  text, **delete** with the row's `✕`.
- **The panel scrolls and resizes.** Everything below the add box — the entries,
  the DSH queue, the send-all row and the 发送历史 bucket — lives in one scrolling
  region, so a long list (an expanded 发送历史 with dozens of entries, say) is
  reached with the wheel instead of pushing rows out of the box and past the
  window edge. Only that region gives up height when the panel reaches its
  ceiling: the header, batch chips and add box stay the same size, so a long
  expanded history list never covers or clips the active batch. Drag the grip in
  the panel's bottom-right corner to make it wider
  or taller (bounded by the window), and double-click that grip to go back to the
  automatic size; the chosen size is remembered like the panel's position.
- **`Ctrl+Shift+X`** cuts the composer's current text into the clipboard and
  clears the composer — nothing is submitted.
- **`⏰` schedules an entry.** Pick a time of day; at that minute the entry is
  admitted into its session as a queued turn and a `⏰ HH:MM` badge shows what is
  armed (click the button again to clear it). One timer covers everything armed.
  Delivery goes by session id, so **the session does not have to be open** — the
  host resumes it and a running turn simply receives the prompt in its own inbox;
  no draft is touched. **The clipboard panel does not have to be open either**:
  the timer belongs to the plugin, not to the panel.
- **A schedule does not depend on the window being looked at.** The timer lives in
  the renderer, and a hidden or minimised window is not on time — Chromium
  throttles its timers to about one tick a minute, freezes a backgrounded page
  outright, and a sleeping machine runs nothing at all. So the plugin also
  delivers when the window becomes visible or focused again (`visibilitychange`,
  `focus`, `pageshow`), and a schedule that came due meanwhile goes out then. On
  top of that the catch-up window is 15 minutes: anything up to that late is still
  delivered, and only a time that passed more than 15 minutes ago is reported as
  `定时已过期，未补发` instead of sending an instruction hours late. An entry the
  host cannot take yet is retried five seconds later a bounded number of times.
- **`⏰` in the panel header schedules the whole batch**: every entry it would still
  send goes out at that minute, in list order, under one timer. The button reads
  `⏰ HH:MM` while the batch is armed; click it again to clear the batch.
- **`发送本批`** delivers the active batch in list order; **`全部批次依次发送`**
  walks every batch of the session, batch by batch. Each text entry is written
  into the real composer and submitted normally, so a busy agent queues it
  through DSH's own queue — this plugin never builds a queue of its own. An entry
  that carries pictures or files cannot travel through the text box (that would
  post it without them), so it is admitted the way the composer itself admits its
  own attachments: the session's `prompt(blocks, 'queue')` — the same call
  `conversation.send` wraps — receives the pictures as inline image blocks and
  each file by receipt (its bytes staged through `fileUpload.upload`), queued and
  never interrupting a running turn. A file whose bytes can no longer be found
  stops the whole entry (`文件内容已不在了…，请重新添加`) rather than going out
  without it, and a deployment that cannot stage files says so
  (`当前环境不能发送带文件的条目…`).
- **Automatic retry for failed sends (off by default, 1–10 extra attempts).**
  At the end of the batch-chip row there is a `失败自动重试` checkbox and a
  `1–10` count selector (`Auto-retry failures`, default `2`). With it on, an
  entry whose send stage fails is submitted again **before the next entry**, so
  a transient refusal does not change the queue order: `times: 2` means up to
  three submissions (one first try + two retries, 200 ms apart). Only failures
  the plugin can observe are retried — `sendFailed`, `timeout`, `writeFailed`,
  including a refused host prompt for an entry with pictures or files.
  Permanent or self-explanatory failures (`fileMissing`, `filesUnsupported`,
  `imagesUnsupported`, `noComposer`, `scheduleMissed`, `unavailable`) are not
  retried. When the retries are used up the entry is marked `failed` with its
  last reason and its text kept, and the rest of the queue still goes — one bad
  entry never blocks the others. Stopping ends retries for that entry; an
  attempt already in flight still settles, and entries not yet started stay
  pending. The same budget applies to scheduled sends: a transient host refusal
  stays pending with its schedule intact and the existing 5 s tick re-tries it
  while other due entries go first. The preference is stored with the document
  and restored on reload; the `ⓘ` beside it explains the queue behaviour and
  the risk. **It is off by default** because a retry can duplicate a send when
  the transport actually accepted the prompt but its acknowledgement was lost.
  Retrying cannot reach a turn DSH accepted and that later failed during model
  execution, nor rows in DSH's native queue — DSH exposes no failure/resend API
  for those.
- **Long pastes** (≥ 600 characters or ≥ 8 lines) into the composer ask what to
  do with the text: **`只粘贴到输入框`** puts it in the composer exactly as a plain
  paste would (nothing is sent, nothing is stashed — closing the question never
  swallows the text), **`存入剪贴板`** makes it a clipboard entry, **`直接发送`**
  sends it as one queued turn. Two things it will never do on its own: **send
  without asking** — "直接发送" is an answer to that one question and is never
  remembered, so every long paste asks again — and **swallow the paste** on
  Escape. The only remembered preferences are "ask every time" and "stash it",
  and the panel footer shows which one is in force (`长粘贴：询问` /
  `长粘贴：收进剪贴板`, click to switch back). A stored `send` preference from an
  older document is repaired to "ask" on load.
- **The DSH queue is listed, editable, and can be emptied back into the
  clipboard.** Below the entries, the panel shows what the composer already
  handed to DSH and what is still waiting for its own turn — including prompts
  this plugin sent while a turn was running. Each row can be **edited** (`✎`) or
  **removed** (`✕`) through `conversation.updateQueue`, so a message you already
  pressed send on stays changeable until DSH actually starts on it. `↺` moves one
  row **back into the clipboard**, and **`全部回到暂存队列`** does the same for the
  whole queue in queue order: the row leaves DSH's queue and its content becomes a
  pending entry at the end of the active batch — nothing is sent, no tokens are
  spent, and it can be edited, reordered or rescheduled like any other entry.
  The content is read out of DSH's projection *before* the removal, so a row only
  comes back when it can be rebuilt exactly: text and pictures can (on DSH 0.3 the
  queue holds an image reference and its bytes are read through the Session's
  `readAttachment`; older queues carry inline base64), **a file cannot** — DSH keeps only the upload
  receipt and the bytes were never in the browser. Such a row keeps its `↺`
  disabled with the reason in its tooltip, `全部回到暂存队列` skips it and reports
  how many it skipped, and a refusal from DSH is reported in the panel rather
  than thrown. A picture the clipboard cannot afford (heavier than one entry's
  budget, or beyond what the document may hold in total) is refused **before**
  DSH is asked to drop the row, so nothing is lost either way; `全部回到暂存队列`
  skips it and the tally says how many were skipped. Rows are drawn from DSH's own
  projection: a change shows only
  after DSH confirms it. Messages that carry an image or a file still cannot have
  their text edited (an edit replaces the whole content), and the queue itself
  cannot be reordered — DSH's queue API offers edit, remove and steer, no move
  (reorder in the clipboard instead, before sending).
- Stop a running batch at any time: the entry in flight settles, the rest stay
  `pending` with their text untouched. With automatic retry on, Stop also ends
  the retries of the entry that just failed (it becomes `failed` with
  `stopped: true` and its last reason) instead of starting another attempt; its
  history row reads **已停止**. An entry that was skipped by Stop before its
  first attempt never entered the queue, stays pending and is **not** listed in
  history. A failed entry is always marked `failed` with its reason and kept in
  the list; it is never skipped silently. Retrying happens only when you turn
  the switch on (or when you press `▶` on a failed row yourself).
- **发送历史 (Send history)** replaces the old sent-only bucket. It is a
  session-level record — switching batches does not hide it — of **every entry
  that ever entered a send attempt in this Session**, newest attempt first, from
  all batches. Each row keeps its text/attachments, shows the batch it belongs
  to, the time of its latest attempt (`HH:MM` today, `M/D HH:MM` on another day)
  and how many attempts it took. The collapsed header reads `发送历史（N）` and,
  when any entry ended badly, carries a red `n 条未成功` badge (failed, stopped,
  expired or interrupted entries; in-flight/retrying/waiting entries are not
  counted). The status chip tells what actually happened:
  - **已发送** — the plugin completed its submission handshake (through the
    composer or the host prompt queue); retried successes say `共尝试 N 次后成功`.
  - **失败** — the final attempt failed for a shown reason (e.g. `这次发送没有完成`);
    an exhausted retry budget says `共尝试 N 次后失败`.
  - **已停止** — the user pressed Stop during an attempt or its retry wait; the
    last failure reason and attempt count are kept.
  - **已过期** — a scheduled entry passed its catch-up window before an attempt
    could start (`定时已过期，未补发`), so it never entered the queue.
  - **等待重试** — a transient scheduled-send failure is pending with its
    schedule intact for the next tick (`等待自动重试`).
  - **发送中 / 重试中** — an attempt (or a later retry) is currently in flight.
  - **未完成** — an attempt started but the entry was returned to pending
    without settling (e.g. the page went away mid-send); it is also counted in
    the `n 条未成功` badge.

  A failed/stopped entry stays **both** in the pending list (where it can still
  be edited, rescheduled, sent with `▶`, or put back in line) **and** in history
  with its real outcome. History rows cannot be edited, dragged, scheduled or
  have attachments removed; `▶` re-attempts a failed/stopped/expired/interrupted
  history row in place, `↺` requeues it (clearing the old outcome and trail, so
  it leaves history and returns to pending), and `✕` deletes the entry from both
  places. A successful history row only offers `↺` and `✕`. History starts
  collapsed; when pending is empty but history is not, the empty state points to
  it. Documents written by older versions need no migration: their `sent` /
  `failed` rows enter history with status and text, just without invented
  attempt counts or timestamps.

  **What 已发送 means (boundary):** history records the plugin's own send
  pipeline only. `已发送` means the plugin finished its submission handshake
  (composer submit settled, or the host prompt was accepted / queued); while a
  turn is running, DSH may hold the prompt in its native queue, which stays
  visible separately in the DSH queue section above and is not mirrored into
  history by text matching. Whether the model actually runs the prompt or what
  it answers is outside the plugin's observable scope.

## Scope and storage

- Everything is per session: opening another session shows that session's own
  batches and its own send history (spanning all of that session's batches), so
  drafts and history never leak between conversations. The panel subtitle names
  the target session.
- Batches, entries, order, status, panel position and size, the long-paste
  preference, the automatic-retry switch/count, and each entry's send-history
  trail (`attempts`, `queuedAt`, `lastAttemptAt`, and `stopped` on a Stop-ended
  failure) are written debounced and atomically to the browser's `localStorage`
  under `dsh.promptclip.v1` and restored after a DSH restart. That is the only
  place they live: the plugin does not read or write DSH settings, the profile,
  or any other plugin's data.
- No network requests, no runtime dependencies, no telemetry.
- Pictures make `localStorage` the binding constraint (~5 MB for the whole
  origin). Each picture is capped at 800 000 base64 characters and the whole
  document at 2 500 000, so the clipboard refuses a picture it could not keep
  instead of silently losing the rest of the document. Large pictures are
  rewritten down before they are stored; animated GIFs and already-small files
  keep their exact bytes.
- A generic file costs the document only its record (id, name, size, media
  type); the bytes live in **IndexedDB** (`dsh-promptclip`, object store
  `files`), the one browser store whose quota fits a real attachment. An entry
  that is deleted, and a file that is dropped from an entry, release those bytes;
  a file record found at load without bytes behind it is reported as
  `文件内容已不在了…` rather than sent silently without its content. Where the
  browser exposes no IndexedDB the bytes are held in memory for the life of the
  page.
- Uninstalling the plugin or removing its profile row leaves DSH's configuration
  untouched and does not delete browser data; clear the DSH site data to remove
  that. Global and per-session data live in the browser's storage only, so a
  different origin or a different machine starts empty.

## Limits

- Delivery uses the composer's own submission path, so an entry whose first
  character is `/` is treated as a command, exactly as typing it would be.
- The send driver treats both `plain` and `claimed` composer phases as writable:
  DSH 0.3 uses `claimed` while a slash-command chip sits in the input. A batch
  replaces the draft (including the chip), and a scheduled send still skips a
  non-empty draft, so it never fires over a half-typed command.
- An entry with pictures or files needs a deployment that exposes per-session
  prompt admission (`sessions.binding(id).session.prompt`). Where it does not, the
  entry fails as `当前环境不能发送带图片的条目…` / `当前环境不能发送带文件的条目…` and
  keeps its text and attachments — it is never sent as text alone.
- A **file** additionally needs `fileUpload.upload`, because the Host takes a
  generic file only by receipt; without it the entry fails as
  `当前环境不能发送带文件的条目…`.
- Moving a queued **picture** back into the clipboard on DSH 0.3 additionally
  needs `session.readAttachment` (`sessions.binding(id).session.readAttachment`).
  Without it the row keeps its `↺` disabled and reports the reason; the row is
  never removed before its bytes have been read.
- For pictures, only the media types the composer accepts are stored inline:
  PNG, JPEG, WebP, GIF. Any other file is a generic file and needs no such list.
- The panel writes into the composer; text you had already typed there is
  replaced when a batch starts.
- The clipboard belongs to a Session. Deleting a session's data is a matter of
  clearing the batch — there is no cross-session clipboard by design.

## DSH compatibility and upgrading

- **Nothing in DSH is modified.** The plugin only uses the official bundle and UI
  plugin mechanisms: `cordis.patch.yml` inserts its own row (host `apply()` is
  empty), and `dsh.client` registers its own `client.js` module. It never edits
  the profile or `cordis.patch.yml`, registers no settings namespace, patches no
  host code, and has no network access, tokens or telemetry.
- **Supported versions:** `engines.dsh` is `^0.2.2-rc.5 || ^0.3.0-rc.4` — tested
  live on DSH 0.3.0-rc.4 (Windows desktop) and written against 0.2.2-rc.5.
  DSH refuses prereleases not named explicitly, so a new release needs its own
  `|| ^x.y.z…` segment; `^0.3.0` alone would not cover `0.3.0-rc.4`.
  `peerDependencies["@deepseek-ai/dsh"]` carries the same range: DSH itself
  stops reading peer ranges once `engines.dsh` exists, but tools that look only
  at peerDependencies would otherwise report the plugin as unsupported on a
  newer DSH.
- **What the plugin depends on:** the `conversation.input.overlay` slot, the
  composer's `InputState` / `InputActions` (`phase`, `draft`, `queue`, `setDraft`,
  `submit`, `captureInsertion`, `insertText`), the Session's `prompt`,
  `readAttachment`, `conversation.send`, `updateQueue` (edit/remove),
  `fileUpload.upload`, `locale.register`, and a few cosmetic DOM and CSS-token
  assumptions with fallbacks.
- **When a DSH upgrade breaks the plugin:** the usual symptom is the plugin being
  skipped as `incompatible-version`, which only needs a wider `engines.dsh`.
  Real API changes are adapted in four files: `src/client/host-queue.js`
  (queue blocks, `prompt`, `readAttachment`, `updateQueue`, upload),
  `send-driver.js` (input phases), `ui.js` (slot props, DOM, CSS) and
  `index.js` (registration, locale, title).
- **Step by step:** widen `engines.dsh` → `node scripts/build-client.mjs` →
  `node scripts/check.mjs` → re-enable in the plugin manager → run the smoke list.
  The full contract table, the 0.3.0-rc.4 changes (`claimed` phase, queue image
  references, removal of the dead settings backend), the smoke list and the
  sharing checklist are in **[docs/COMPATIBILITY.md](docs/COMPATIBILITY.md)** and
  **[docs/COMPATIBILITY.zh.md](docs/COMPATIBILITY.zh.md)** (Chinese, more detailed).

## Install

The plugin is not on npm yet; it installs from this repository at a pinned
commit (0.1.0 → `97171e7`). Two ways:

- **Plugin index (recommended).** In DSH open 插件 → 发现 → 添加索引源 (enable
  the experimental 自定义插件索引 bundle first) and paste
  `https://potato-666-a.github.io/dsh-promptclip/market/index.json`.
  Search for `promptclip`, then 安装 — the confirmation shows the Git source
  `potato-666-a/dsh-promptclip` at that commit. The index is
  [market/index.json](market/index.json).
- **From a checkout.** Add the package to the profile (a local `link:` path, or
  a clone built with `npm run build`) and name `dsh-promptclip` in
  `dsh.profile.bundles`.

Once it is published to npm, `dsh plugin add dsh-promptclip` works too. The
bundle declares `dsh.bundle.patch`, so it installs as a bundle and shows up in
the plugin list with its own icon and description.

## Development

```
npm run check                      # the only gate you need: see below
node scripts/build-client.mjs      # regenerate client.js from src/client/*
node scripts/build-client.mjs --check
node test/run.mjs                  # 361 unit tests, no browser needed
node scripts/make-index.mjs        # regenerate market/index.json from package.json
```

### Why the build validates before it writes

A profile can install this package through a `link:` entry, and then the running
app serves `client.js` straight off the checkout and reloads it on every change.
A bundle that does not parse is not a local build error in that setup — it is a
plugin that fails to load in a live renderer, on every reload, while the host
keeps retrying it.

So `scripts/build-client.mjs` composes the bundle, compiles every module and the
whole bundle, writes a staged copy beside the target, reads it back
byte-for-byte, and only then renames it over `client.js`. Anything that fails
leaves the working bundle exactly where it was. It also refuses unbalanced
template literals (a backtick inside the CSS block closes it early) and files
that lost their encoding, and it names the file it rejected.

`npm run check` is the single gate, and runs in-process (no child processes, so
it works in sandboxes that forbid spawning):

1. `client.js` compiles and matches `src/` exactly;
2. sources are free of encoding damage and unbalanced templates;
3. the packaging invariants the host and the plugin index read
   (`peerDependencies`, empty `dependencies`, `dsh.bundle.patch`, `dsh.client`,
   `files` coverage);
4. the whole test suite.

The unit suite covers the model, storage, image/file pipelines, scheduler, send
driver, queue bridge and a rendered React tree (with stubbed hooks). Interface
behaviour is additionally checked against the shipped `client.js` + real React in
headless Chrome over CDP (46 UI scenarios and a separate 15-case drag suite, using
an independent browser profile and real mouse/keyboard/file-input events; the UI
suite also exercises the auto-retry switch, count keyboard control, reload
persistence, transient retries, budget exhaustion and the image host-prompt
path, and the send-history states, editing/`▶` recovery, Stop, cross-batch order,
reload persistence, legacy rows and requeue lifecycle, and dragging the panel
from every part of its header strip). That
browser harness lives outside this repository (in the maintainer's `tmp` folder)
and is **not** shipped or run by `npm run check`; the last recorded results and
screenshots are summarised in `CHANGELOG.md`.

### Why the overlay is wrapped

The clipboard renders inside `conversation.input.overlay`. An exception there
would unmount the composer with it, so the surface is wrapped in an error
boundary: a rendering failure shows a retry hint, and after three failures it
stops rendering for the rest of the page's life instead of looping. Start-up and
slot registration are wrapped as well, so a host that refuses a service logs one
line instead of leaving a half-registered slot behind.

`src/client/` is organised so the state machine and the send driver can be
tested without React:

| Module | Responsibility |
| --- | --- |
| `model.js` | document shape, normalization, serialization, ordering helpers |
| `drag-geometry.js` | pure drop-index maths for the reorder gesture |
| `host-queue.js` | reading, editing, removing and moving back DSH's own pending queue (inline or referenced images, the latter read through `session.readAttachment`), and admitting one entry into a Session (`prompt(blocks,'queue')`, files staged by receipt) |
| `image.js` | picture intake: validation, downscale, storage budget, inline image blocks |
| `files.js` | file records: bounded names, id/size/media type, dedupe, the 8-file limit, refusal reasons |
| `file-store.js` | where a file's bytes wait (IndexedDB, memory fallback), with a backend seam for tests |
| `paste.js` | the long-paste question: what counts as long, which answers are remembered, what each answer does |
| `schedule.js` | scheduled delivery: clock parsing, one-timer scheduler, catch-up window, wake-up on return |
| `store.js` | batches and items state machine |
| `storage.js` | browser-only backend (`localStorage`, in-memory fallback), debounced writer |
| `send-driver.js` | ordered delivery through a composer port, or through the session port for entries with pictures or files |
| `ui.js` | the toggle, the panel, the batch chips, the picture strip, the file chips and preview, the send-history bucket with outcome chips, the paste prompt, the error boundary |
| `index.js` | locale, wiring, slot registration, startup orphan file sweep; no config forms or settings service |

## License

MIT
