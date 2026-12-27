/**
 * Host half of dsh-promptclip.
 *
 * The Clipboard is a composer-side surface: every batch, entry, and the panel
 * placement live in the browser, so the durable store is browser storage under
 * the Desktop document origin (`dsh-app://app`), which survives restarts. The
 * Host row therefore only has to exist for the bundle to mount — it imports
 * nothing, so it cannot fail to activate and cannot leave the client half
 * waiting for a service.
 *
 * This plugin deliberately owns no Host settings namespace, no profile key and
 * no other plugin's data: batches, entries and the panel placement all live in
 * the browser (localStorage + IndexedDB). Upgrading DSH therefore needs no
 * configuration migration for this plugin, and uninstalling it leaves DSH's
 * own configuration untouched.
 */

/** No Host work: the Client module owns rendering and all stored data. @returns {void} */
export function apply() {}
