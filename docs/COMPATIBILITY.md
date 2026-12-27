# DSH compatibility and upgrade guide

> For: upgrading DSH later, sharing the plugin with someone else, or publishing to GitHub / npm.
> Checked against **DSH 0.3.0-rc.4 (Windows desktop, live on 2026-12-21)**; plugin baseline 0.2.2-rc.5.
> 中文版（更详细，作者维护的主版本）：[COMPATIBILITY.zh.md](COMPATIBILITY.zh.md).

## Bottom line

**This plugin does not modify DSH configuration, settings, other plugins or host code, and calls no private API.** It only mounts itself the official bundle way: one row in its own `cordis.patch.yml`, one client module declared in `dsh.client`, then public slot / service contracts. All data lives in the browser (`localStorage` + `IndexedDB`): no profile keys, no DSH settings namespace, no `cordis.patch.yml` edits, no monkeypatching, no network.

An upgrade normally means: **check the version → widen `engines.dsh` → build & test → re-enable in the plugin manager → run the smoke list**. If a contract in the table below changes, edits stay in the adapter layer (`src/client/host-queue.js`, `send-driver.js`, `ui.js`, `index.js`); the state machine, storage and test architecture stay put.

## What the plugin writes on the DSH side

| Place | Touched? | Notes |
| --- | --- | --- |
| DSH program / `app.asar` / install dir | **No** | No host-internal imports, no DSH files written. |
| Profile `cordis.patch.yml`, other settings | **No** | Nothing appended, overridden or migrated. The optional settings-namespace backend was removed entirely. |
| Other plugins' data / services / settings | **No** | Own data only. |
| Network, tokens, credentials, telemetry | **No** | No `fetch` / XHR / WebSocket / `eval` / `new Function`; no telemetry. |
| Browser `localStorage` / `IndexedDB` under the DSH document origin | **Own keys only** | See “Where the data lives”. Uninstalling does not clear it. |
| DSH Loader via `cordis.patch.yml` | **Yes — official bundle mechanism** | The file is only `- insert: - id: dsh-promptclip / name: dsh-promptclip`. Host half `index.js` has an empty `apply()`, no imports, no side effects. |
| DSH client module table via `dsh.client` | **Declared — official UI-plugin mechanism** | `{platform:'web', immediately:true, inject:['@deepseek-ai/dsh-client-locale','@deepseek-ai/dsh-client-ui-conversation']}`. `client.js` registers module `dsh-promptclip` and takes only `react` / `react-dom` from the shared table. |

`cordis.patch.yml` + `dsh.bundle.patch` + `dsh.client` is how DSH installs third-party UI plugins (the official `ui-plugin` template does the same). The plugin registers no DSH settings panel and asks for no profile key.

## Where the data lives

| Data | Where | Notes |
| --- | --- | --- |
| Batches, entries, order, status, panel position/size, long-paste preference, pictures (base64) | `localStorage`, key `dsh.promptclip.v1` | Same DSH document origin (`dsh-app://app`); per session; restored after restart. |
| Bytes of generic files | `IndexedDB`, database `dsh-promptclip`, store `files` | The document holds only file records; falls back to page memory without IndexedDB. |

- Upgrading DSH does not migrate or touch this data. As long as the origin is unchanged, it comes back after a restart.
- Other machines/accounts, cleared site data or a different origin do not carry it; that is a browser-storage boundary.
- Uninstalling the plugin or removing its profile row does **not** clear browser data; clear DSH site data (or empty the clipboard first) to remove it.

## Version matrix

| Item | Value |
| --- | --- |
| `engines.dsh` (the field DSH actually checks) | `^0.2.2-rc.5 \|\| ^0.3.0-rc.4` |
| `peerDependencies["@deepseek-ai/dsh"]` (same range as `engines.dsh`; DSH ignores it while `engines.dsh` exists, but tools that read only peerDependencies see the newer line too) | `^0.2.2-rc.5 \|\| ^0.3.0-rc.4` |
| Verified live | **0.3.0-rc.4**: `include:dsh-promptclip` active; slot `conversation.input.overlay` occupant `promptclip` (`order:20`) `active:true`; 361 unit tests pass (plus 46 headless-Chrome UI scenarios and 15 drag scenarios against the shipped `client.js`, see below). |
| Baseline | 0.2.2-rc.5. |
| Accepted | `^0.2.2-rc.5`: 0.2.2-rc.5 … 0.2.x; `^0.3.0-rc.4`: 0.3.0-rc.4 … 0.3.x. |
| Refused | `0.4.0-*` and later (not checked); `0.3.0-alpha.*` / `0.3.0-rc.1`–`rc.3` (not verified; do **not** write `^0.3.0`, it excludes rc.4). |

DSH checks `semver.satisfies(runtimeVersion, engines.dsh, { includePrerelease: true })`; when `engines.dsh` is present, peer ranges are ignored. To support a new release, append `|| ^<exact new range>` — avoid open-ended `>=0.2.2`.

## What changed for DSH 0.3.0-rc.4 (2026-12-21)

All 97 upgrade guides from v0.2.2-rc.5 to v0.3.0-rc.2 were scanned and the 0.3.0-rc.4 runtime source/artefacts verified. The real changes:

1. **Version gate (required)**: `engines.dsh` widened to `^0.2.2-rc.5 || ^0.3.0-rc.4`. Without it DSH marks the plugin `incompatible-version` and skips it (exactly what happened on this machine after the upgrade).
2. **`InputState.phase` gained `'claimed'`**: a slash-command chip sits in the composer, editable, nothing in flight. The driver treated only `plain` as idle and would wait out its 20 s budget on a claimed composer. `plain` and `claimed` are now both “idle/writable”: a batch replaces the draft (dropping the chip) through `setDraft`; scheduled sends (`onlyIfIdle`) still skip because a draft is present; the long-paste append fallback refuses to call `setDraft` while claimed so it cannot turn a command chip into plain text.
3. **Queue image blocks became durable references**: DSH 0.3 queue rows carry `{type:'image', attachment: ImageAttachmentRef}` (`attachmentId/mediaType/bytes/width/height/name?`) and `{type:'file', attachment: FileAttachmentRef}` instead of inline base64. Outbound `PromptContentPart` is unchanged (inline image data + file `receiptId`). `host-queue.js` accepts both queue shapes:
   - inline image (older queues): turned into a clipboard record directly;
   - referenced image (0.3): per-image budget is estimated from `attachment.bytes` (`4*ceil(bytes/3)`, `tooLarge` before reading); to move a row back into the clipboard the bytes are read via **`sessions.binding(id).session.readAttachment(attachment)`** (`{ok, value:{attachment, data: Uint8Array}}`), base64-encoded and checked again; a failed read leaves the row in the queue.
   - File rows still cannot come back (DSH keeps only a reference/receipt); they remain remove-only.
4. **Removed the never-working DSH settings backend (decoupling)**: the old “prefer the `configForms` namespace `dsh-promptclip` when served” branch was dead code — DSH only serves namespaces for entries with a `Config` schema, and this plugin's host half is empty (no schema). Removed `createSettingsBackend`, the `configForms` injection, `SETTINGS_NAMESPACE` / `SETTINGS_GRACE_MS`, and dropped `@deepseek-ai/dsh-client-ui-settings` from `dsh.client.inject`. The plugin now never reads or writes any DSH settings namespace.
5. **CSS token fix**: `--dsw-font-xs-13` is a `font` shorthand, not a size; both uses now read `var(--dsw-font-xs-13-font-size, 13px)` (fallback keeps older hosts safe).
6. **Orphan-file sweep race**: with restore now immediate, the sweep could delete a file the user had just picked into the draft. It now snapshots existing file ids at startup and only deletes bytes that predate startup and are no longer referenced.
7. **React 19**: DSH 0.3 serves React 19.3.1; the plugin uses only `createElement`, common hooks, `useSyncExternalStore`, `createPortal` and a class error boundary, and requires only `react` / `react-dom` — no code change.

Checked and **not applicable**: `react-19-client-runtime`, `responsive-standard-props`, `theme-standard-prop` (no `useTheme`/`useMediaQuery`), `list-item-roots` / `hoc-slot-children-outlet` / `factory-content-roots` (geometry probing and `closest()`, no `[data-slot]` or direct-child selectors), `client-packages-dynamic-plugins` (no `ui-slots`/`ui-primitives`/`ui-dockkit` imports), `bundle-row-package-selection`, `session-panel-indicator-removed`, `session-store-package`, `client-ui-rewind-removed`, `sessionQuery.inspectSession` removal. CUA / chat-tools / Node 24 guides do not concern this plugin.

> Rendering the fixed panel in `conversation.input.overlay` and portalling it to `document.body` deviates from the `ui-plugin` practices doc (which prefers allocated-space slots), but the slot's own description says fixed overlays must portal to the document body because the docked composer contains them, and it works on 0.3.0-rc.4. If overlay mounting changes, check this first.

## Host contract checklist

| # | Contract / API | Where in the plugin | 0.3.0-rc.4 status |
| --- | --- | --- | --- |
| 1 | **Manifest & mount**: `dsh.bundle.patch`, `cordis.patch.yml` (own row only), host `index.js` (empty `apply()`, no imports), `exports` / `files`, `engines.dsh`, `peerDependencies` | `package.json`, `cordis.patch.yml`, `index.js`, `scripts/check.mjs` | OK; `include:dsh-promptclip` `enabled:true`, `fiberPhase:"active"`. |
| 2 | **Client module load**: `dsh.client {platform:'web', immediately:true, inject}`; `client.js` ends with `window.__ModuleLoader__.load({id:'dsh-promptclip', factory})`; factory requires only `react` / `react-dom`; module id equals the package name | `package.json`, `scripts/build-client.mjs`, `client.js` | OK; 13 modules, 289,026 bytes; occupant active. |
| 3 | **Slot**: `conversation.input.overlay` (`list`, session scope); `ctx.slots.inject` + `register({name, id:'promptclip', order:20, locale:'promptclip', inject:(sessionId)=>({...})})`; owner props `useInput`, `inputActions`, `sessionId`, `t` | `src/client/index.js`, `ui.js` | OK; owner `Nv`; `standardProps` include `useInput`, `inputActions`, `sessionId`; occupant `promptclip` (order 20) `active:true`. |
| 4 | **Locale**: `ctx.locale.register('promptclip', {zh, en})`; slot `locale` gives `t`; `zh`/`en` are baseline ids | `src/client/index.js`, `locale/*.json` | OK. |
| 5 | **InputState**: `useInput(v => v)`; reads `phase`, `draft`, `queue` | `ui.js`, `send-driver.js`, `host-queue.js` | Same shape; **`phase` gained `'claimed'`** (adapted above). |
| 6 | **InputActions**: `setDraft(text)`, `submit()`, `captureInsertion()` → `{start,end,draftRev}`, `insertText(text, span)` → bool, allowed in `plain`/`claimed` | `ui.js`, `send-driver.js` | OK. |
| 7 | **Queue read**: `InputState.queue` rows `{id, content}`; text `{type:'text',text}`; image/file blocks are `{type:'image'\|'file', attachment}` since 0.3 | `host-queue.js` `stashPayload`, `describeQueueItem` | **Changed and adapted** (both shapes). |
| 8 | **Queue write**: `sessions.scope(id).get('conversation')` → `updateQueue(itemId, action)`; `QueueAction = {kind:'edit', content:[{type:'text',text}]} \| {kind:'remove'} \| {kind:'steer'}`; RemoteResult | `host-queue.js` `createHostQueuePort`, `editAction`, `REMOVE_ACTION` | `edit`/`remove` unchanged (`steer` unused); OK. |
| 9 | **Attachment delivery**: `sessions.binding(id).session.prompt(blocks, 'queue')`; blocks = text + images `{type:'image', mediaType, data, name?}` + files `{type:'file', receiptId}`; RemoteResult | `host-queue.js` `createHostPromptPort`, `imageBlock`, `stageFile` | `PromptContentPart` unchanged; OK. |
| 10 | **Plain-text delivery**: scope face `conversation.send(text)` (text only) | `host-queue.js` `send` | Present; plain text goes through the composer, attachments through #9. |
| 11 | **File upload**: `ctx.get('fileUpload').upload(sessionId, blob, name)` → `{ok:true, value:{receiptId, file}}` / `{ok:false, error}` | `host-queue.js` `stageFile` | Present; OK. |
| 12 | **Queue image bytes (new in 0.3)**: `sessions.binding(id).session.readAttachment(attachment)` → `{ok:true, value:{attachment, data: Uint8Array}}` / `{ok:false, error}` | `host-queue.js` `createHostQueuePort().readImage`, `stashQueueItem` | Present; the same reader conversation image history uses; no URL / `fetch`. |
| 13 | **Optional lookup**: `ctx.get('sessions')`, `ctx.get('fileUpload')` (no `inject` entry needed; missing → `undefined` → soft failure); `inject = ['slots','conversation','locale']` | `host-queue.js` `lookupService`, `src/client/index.js` | OK. |
| 14 | **Browser / DOM assumptions**: composer card and input area found by **geometry of ancestors** (no fixed classes, no direct-child selectors); `document.title` split on `' — '`, right side `DeepSeek Harness`; panel portalled with `ReactDOM.createPortal(..., document.body)`; global document `keydown` capture (Ctrl+Shift+X etc.) and composer `paste` capture; `visibilitychange`, `pagehide`, `focus`, `pageshow`, `requestAnimationFrame`; `localStorage`, `IndexedDB` | `ui.js` (`draggableBox`, `composerRegion`), `index.js` (`labelOf`, wake/flush) | 0.3 changed some DOM `data-slot` structure, which the plugin ignores; title format unchanged; OK. Cosmetic-layer risks only. |
| 15 | **Style tokens**: `--dsw-alias-*`, `--dsw-radius-lg\|sm`, `--dsw-font-family`, `--dsw-font-xs-13-font-size`; all with fallbacks | `ui.js` CSS | Defined in theme CSS. `Theme.listTokens` lists only the 14 alias colour tokens — not the full set. |
| 16 | **Explicitly not used**: `configForms` / settings namespace, `sessionQuery.inspectSession`, `ui-slots`/`ui-primitives`/`ui-dockkit` packages, `useTheme`/`useMediaQuery`/`useMobile`, `[data-slot]`, rewind, session panel, projection hooks, host-internal imports, `fetch`/XHR/WS | — | Nothing to re-check here on upgrade. |

Contract sources in the installed app: `dsh-client-ui-conversation/src/client/contract/`, `dsh-api-session-controller/src/client/contract/session.ts`, `dsh-llm/src/types.ts`, `dsh-attachment/src/types.ts`, `dsh-client-file-upload/`. Live shapes: `cordis_inspect` → `{platform:"client", provider:"Slots", method:"listSubTree", input:{root:"conversation.input.overlay"}}`, `{platform:"client", provider:"Service", method:"listService"}`.

## Upgrading DSH, step by step

1. **Before**: note the running version (`cordis_inspect` → `Runtime.getVersion`); skim this guide and `CHANGELOG.md`; make sure `node scripts\check.mjs` is green; back up the plugin directory and the profile (`C:\Users\<you>\.dsh\profiles\<profile>\`).
2. **After**: `plugin_manager list_bundles` → look at `dsh-promptclip`'s `enabled` and `error`. `incompatible-version` means only that `engines.dsh` does not cover the new version; do not edit DSH files or rely on a compatibility exemption.
3. **Read the notes**: the installed `…\dsh\docs\upgrade-guide\` entries for the new range (manifest / client / slot / session / input first).
4. **Widen the range**: append `|| ^<new range>` (keep prerelease suffixes verbatim) to `engines.dsh` in `package.json`; update the version matrix here and the check value in `PUBLISH.md`. Keep `peerDependencies["@deepseek-ai/dsh"]` in step with `engines.dsh` as well: DSH ignores it, but a manifest whose peer names only the old line is misread as "disabled / incompatible" by other tooling.
5. **Build & test**:
   ```powershell
   cd D:\Desktop\dsh-promptclip
   node scripts\build-client.mjs     # only needed when src/ changed; harmless otherwise
   node scripts\check.mjs            # the single gate: bundle + hygiene + packaging + all 361 tests
   ```
6. **Re-enable** with the plugin manager (`plugin_manager set_bundle {target:"dsh-promptclip", enabled:true}`, or the UI toggle). A `link:` install picks up source changes without reinstalling; do **not** run `dsh plugin add` on an already-linked package (it is rejected as already installed).
7. **Confirm it is live**: `plugin_manager list_plugins` shows `include:dsh-promptclip` `enabled:true`, `fiberPhase:"active"`; the slot inspector lists occupant `promptclip` (`order:20`, `active:true`); the clipboard icon is at the composer's top-right; console has no `[promptclip]` error.
8. **Smoke-test** with the list below, paying extra attention to what changed for this release: plain-text sends (with and without a `/` command, and with a claimed chip present), image/file sends, moving an image row back from the queue, queue edit/remove, restart restore.

## Smoke list after an upgrade

- [ ] Icon at the composer's top-right; opens/closes; drags; position survives a reload.
- [ ] Panel moves when dragged from anywhere on its top strip: title, empty space to the right of the title, top padding above the buttons, and side padding. The schedule, send/stop and close buttons still click without moving the panel; pressing a disabled header button does not drag.
- [ ] Create / rename / delete / switch batches; double-click edit; drag reorder.
- [ ] Send plain-text entries: empty composer, existing draft, busy agent (goes to DSH's queue), and composer holding a `/` command chip (`claimed`) — must not time out after 20 s.
- [ ] An entry starting with `/` is sent as a command.
- [ ] Image entry (`session.prompt`); generic file entry (`fileUpload.upload` → queue); missing service fails with the right reason and keeps the entry.
- [ ] Long paste inside the composer: send now / stash / paste back; claimed chip is not destroyed; `Ctrl+Shift+X` captures the draft.
- [ ] DSH queue section: pending messages listed; edit (`✎`) + save; remove (`✕`); image row `↺` back to the clipboard (text + picture, gone from queue); file row `↺` disabled with a reason; “move all” tally correct.
- [ ] Stop mid-batch: unsent entries stay pending; sent entries collapse into the send history; an entry stopped during an attempt or retry wait reads `已停止` with its reason, and entries skipped before their first attempt do not enter history.
- [ ] Send history spans all batches of the session, newest attempt first, with batch tag, attempt time and attempt count; the header shows `n 条未成功` for failed/stopped/expired/interrupted rows only; failed/stopped rows stay editable in the pending list while their history row is read-only; `▶` on a failed history row re-attempts it in place, `↺` requeues it out of history, `✕` deletes it from both; reload keeps the history and trail; old documents' sent/failed rows appear without invented times or counts.
- [ ] Auto-retry failures (off by default): when on, a transient refusal is re-tried before the next entry and batch order is kept; only an exhausted budget marks the entry `failed` and lets later entries run; when off the first refusal is final; the `ⓘ` explains the duplicate-send risk; switch and count survive a reload.
- [ ] Reload / restart DSH: batches, entries, panel position, paste preference restored; other sessions see their own data only.
- [ ] zh/en: no missing keys, no mojibake.
- [ ] Console: no `[promptclip]` error, no unhandled rejection.

## Symptom → where to look / what to change

| Symptom | Check first | Main edit point |
| --- | --- | --- |
| Marked `incompatible-version` / missing from the list | `error.requirements` in `plugin_manager list_bundles` | `package.json` → `engines.dsh` |
| Enabled but no icon | console `[promptclip] failed to start…`; slot inspector for `promptclip` | `src/client/index.js` (start/registration), `ui.js` (`SurfaceBoundary`, `hasUsableFace`) |
| Panel misplaced, undraggable, clipped | real composer card hierarchy/size in the DOM | `ui.js` `draggableBox` / `composerRegion` / `--dsw-*` tokens (raise probe thresholds if needed) |
| Plain-text send hangs / `timeout` | new `InputState.phase` values and `submit()` semantics | `send-driver.js` `IDLE_PHASES` / `BUSY_PHASES` / `waitSettled` |
| Image / file send fails | current `PromptContentPart`, `session.prompt`, `fileUpload.upload` | `host-queue.js` `createHostPromptPort`, `imageBlock`, `stageFile` |
| Queue edit / remove broken | `QueueAction` shape, `updateQueue` result | `host-queue.js` `createHostQueuePort`, `editAction`, `REMOVE_ACTION` |
| Image queue row cannot move back | queue block shape, `ImageAttachmentRef` fields, `session.readAttachment` | `host-queue.js` `stashPayload`, `stashQueueItem`, `readImage`; `locale/*.json` `queue.reason*` |
| Missing translations / raw keys | slot `locale`/`t` injection; dictionary keys | `src/client/index.js` (`locale.register`), `locale/{zh,en}.json` |
| Long paste / `Ctrl+Shift+X` dead | document-capture listeners; composer region probe | `ui.js` `onPaste`, global `keydown` effect, `composerRegion` |
| Session subtitle wrong | `document.title` still `"<title> — DeepSeek Harness"` | `index.js` `labelOf` (cosmetic; falls back to “this session”) |

Always go console → plugin manager → live `cordis_inspect` slot/service → contract source → adapter → test → `node scripts\check.mjs`.

## Before sharing / publishing to GitHub or npm

- **Placeholders are filled**: `package.json` `author.name`, `homepage`, `repository.url`, `bugs.url`, the copyright line in `LICENSE`, and `author`/`homepage`/`repository` in `market/index.json` all point at `potato-666-a` and `https://github.com/potato-666-a/dsh-promptclip` (regenerate the index with `node scripts\make-index.mjs` after editing `package.json`).
- **`link:` is local only**: `"dsh-promptclip": "link:D:/Desktop/dsh-promptclip"` in the profile must not be handed to anyone. Others install by `dsh plugin add dsh-promptclip` (once on npm), via a plugin index (`PUBLISH.md`), or from a Git URL / local path supported by DSH, with `dsh-promptclip` in `dsh.profile.bundles`.
- **`client.js` is prebuilt and committed**: consumers need no `pnpm install` or build step; only `src/` changes need `node scripts\build-client.mjs`. The `files` whitelist ships `docs/` (including this file), `src/`, `locale/`, `icon.svg`, `cordis.patch.yml`; `test/`, `scripts/`, `market/` stay out of the npm package.
- **No personal data, credentials or machine paths** ship in the package (grep `YOUR-`, `D:\`, `C:\Users`; only doc examples remain).
- **Before publishing**: `node scripts\check.mjs` green; `npm.cmd pack --dry-run` matches `PUBLISH.md`; `market/index.json` `versions[].engines.dsh` equals `package.json`; bump `version` for a new release (0.1.0 is not published yet).
- Record every compatibility fix in `CHANGELOG.md` and update the matrix + “What changed for…” section here.

## Not covered / known limits

- Every “passes on 0.3.0-rc.4” statement rests on 361 offline unit tests, a source/artefact audit of the 0.3.0-rc.4 runtime, and a live load on this machine (host row active, client slot occupant active). The full mouse/keyboard smoke list above was **not** exercised end to end on the real 0.3.0-rc.4 window. Interface behaviour was instead exercised against the shipped `client.js` + real React in headless Chrome (independent profile, CDP real mouse/keyboard/file input, synthetic clipboard paste/drop) by an **external** harness in the maintainer's `tmp` folder, **not shipped with the package and not run by `npm run check`**: 46 UI scenarios (with 3 formerly known bugs recorded and now passing, a composer-movement follow-up, auto-retry coverage for the switch/count/persistence, transient retry in order, exhausted-budget continuation, and image host-prompt retry, send-history coverage for mixed sent/failed rows, header badge, batch/time/attempt metadata, editing a failed pending row, history-row `▶` recovery, Stop during retry wait, cross-batch order, reload persistence, old-document rows, waiting/interrupted/expired outcomes, and requeue/empty-state lifecycle, plus full-header-strip panel dragging while header buttons and disabled buttons keep their gestures) and the separate 15-case drag suite, run to 46/46 (two consecutive runs) and 15/15 on the final bundle. This is a reconstructed host/composer stub, not a live DSH window; the real-window smoke list (notably image queue rows moving back, sending while a chip is claimed, drag/resize, opening a side panel, and auto-retry under real host refusals/timeouts) is still the manual step to repeat after installing a build.
- Only 0.3.0-rc.4 was run; later 0.3.x, 0.3.0 final and 0.4+ are untested and 0.4 is deliberately outside `engines.dsh`.
- `document.title`, composer geometry and CSS tokens are cosmetic layers: changes affect labels/position/type size, not data.
- Moving image queue rows back relies on `session.readAttachment` (a 0.3 contract); if it is removed/renamed the feature degrades to “cannot move back” instead of crashing — edit `readImage` in `host-queue.js`.
- File queue rows stay remove-only (DSH exposes no file bytes to the browser), same as 0.2.
- `dsh.client.immediately: true` is accepted and works on 0.3.0-rc.4; if its meaning changes, consider dropping it (lazy loading is the default).
