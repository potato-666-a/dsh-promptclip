/**
 * Geometry of dragging a row around a list.
 *
 * Kept out of the React layer so the two things that make a drag feel broken —
 * which gap the pointer picked, and where a lifted row actually lands — can be
 * tested without a browser.
 */

/**
 * Which gap a pointer position selects among rows laid out top to bottom.
 *
 * Rows are measured by their own boxes rather than by what sits under the
 * pointer, so the answer stays correct above the dragged row (where the
 * pointer covers the row itself), in the gaps between rows, and past the end of
 * the list.
 * @param {{ getBoundingClientRect: () => { top: number, height: number } }[]} rows - rows in display order.
 * @param {number} y - pointer y in the same coordinate space as the boxes.
 * @returns {number} insertion index in 0..rows.length.
 */
export function insertIndexAt(rows, y) {
  for (const [index, row] of rows.entries()) {
    const box = row.getBoundingClientRect()
    if (y < box.top + box.height / 2) return index
  }
  return rows.length
}

/**
 * Where a dragged row actually lands.
 *
 * The pointer names a *gap* (0..total), while the store takes a final position
 * after the row has been lifted out of the list — so a gap below the row's own
 * place shifts up by one. Getting this wrong makes a drag jump two rows or
 * refuse to move the last one.
 * @param {number} from - the row's current position.
 * @param {number} insert - the gap the pointer selected, 0..total.
 * @param {number} total - how many rows the list has.
 * @returns {number|undefined} final index, or undefined when nothing moves.
 */
export function dropTargetIndex(from, insert, total) {
  if (!Number.isInteger(from) || !Number.isInteger(insert) || !Number.isInteger(total) || total <= 0) return undefined
  const gap = Math.max(0, Math.min(total, insert))
  const lifted = gap > from ? gap - 1 : gap
  const target = Math.max(0, Math.min(total - 1, lifted))
  return target === from ? undefined : target
}

/**
 * Where a dragged row lands, decided by its own centre.
 *
 * The row travels with the pointer, and it changes place when **its centre**
 * passes the centre of a row that stays. That makes the pull needed for one
 * swap equal to half of the two rows involved plus the gap — proportional to
 * the distance the rows actually trade, so the list moves at about the speed of
 * the hand.
 *
 * Two other measures were tried and both felt wrong in the hand:
 *
 * - the pointer against the midpoint of every row *including* the dragged one:
 *   a six-line entry then had to travel its own ~110 px before the first swap,
 *   and nothing happened for a long time;
 * - the same pointer measure with the dragged row counted as lifted out, so the
 *   rows below slide up by its height: the centre of the next row then sat only
 *   `gap + neighbour/2 - grabOffset` away — about 20 px — so a four-line row
 *   jumped a whole slot down on a 20 px pull and **jumped straight back on a
 *   9 px upward wiggle**. Downward dragging a multi-line row was the complaint
 *   that produced this function.
 *
 * A slot's worth of travel is also its own hysteresis: after a swap the pointer
 * sits a full row away from the boundary it just crossed, so nothing flaps.
 * @param {{ top: number, height: number }[]} boxes - the *other* rows, in display order.
 * @param {number} centerY - the dragged row's centre, in the same space as the boxes.
 * @returns {number} final index the dragged row would take, 0..boxes.length.
 */
export function dragTargetIndex(boxes, centerY) {
  let index = 0
  for (const box of boxes) {
    if (centerY > box.top + box.height / 2) index += 1
  }
  return index
}

/**
 * Where a drag puts the row it is carrying, given the list as it stands.
 *
 * The whole decision the pointer makes at one position: which row is being
 * dragged, and where it belongs. Kept here rather than in the React layer so
 * the wiring — the row lookup, the grab offset and height read once at drag
 * start, the centre arithmetic — is exercised by a test and not only by a hand
 * on a mouse.
 *
 * Two measures meet here, because one alone leaves half of a mixed-height list
 * feeling stuck:
 *
 * - **Upward**, the pointer itself names the gap. Dragging a tall row's grip up
 *   to the centre of a short row above should lift it there, even though the
 *   tall row's own centre is still dozens of pixels below the hand. The old
 *   centre-only rule made that swap wait until the pointer was *above the top
 *   of the list* when the short row sat first — the tall row simply would not
 *   move up. `pointerTarget < from` is exactly the case where the hand has
 *   crossed into the upper half of a row above; every such target is taken from
 *   the pointer.
 * - **Downward** (or staying put), the lifted row's centre decides, as before.
 *   A tall row should settle below the next row once its body reaches that
 *   row's centre — not after the pointer has been dragged through its whole
 *   height — and after that swap the pointer is a slot away from the boundary,
 *   so a small wiggle cannot flip it back. Taking upward targets from the
 *   pointer keeps both halves responsive and still leaves that hysteresis
 *   intact in both directions: reversing only flips a move that had really
 *   crossed the other row's centre.
 * @param {{ id: string, box: { top: number, height: number } }[]} rows - every row, in display order.
 * @param {string} id - the row being dragged.
 * @param {number} pointerY - pointer y in the same space as the boxes.
 * @param {{ height: number, grabOffset: number }} drag - the dragged row's height and
 *   how far into it the pointer grabbed it, both read when the drag began.
 * @returns {{ from: number, target: number }|undefined} undefined when the row is gone.
 */
export function dragPlacement(rows, id, pointerY, drag) {
  const from = rows.findIndex((row) => row.id === id)
  if (from < 0) return undefined
  const others = rows.filter((row) => row.id !== id).map((row) => row.box)
  // Upward: the hand has crossed the centre of a row above, so take that gap.
  // The count is taken with the lifted row left out, so it is already the final
  // index (a gap below the row would need the usual one-slot correction, which
  // cannot happen here because every gap at or above `from` is below `from`).
  const pointerTarget = dragTargetIndex(others, pointerY)
  if (pointerTarget < from) return { from, target: pointerTarget }
  const height = Number.isFinite(drag?.height) ? Math.max(0, drag.height) : 0
  const grabOffset = Number.isFinite(drag?.grabOffset) ? drag.grabOffset : 0
  // Downward: the row's own top follows the pointer at the offset it was
  // grabbed by, so its centre is where the body has reached.
  return { from, target: dragTargetIndex(others, pointerY - grabOffset + height / 2) }
}

/**
 * How far a drag scrolls the list when the pointer rests near an edge.
 *
 * A pointer that stands still sends no more `pointermove` events, so scrolling
 * "on each move" (what this used to do) stopped the moment the pointer stopped —
 * a row could not be carried past the fold at all. This is the per-frame step
 * instead: zero away from the edges, and faster the further the pointer is into
 * the edge zone.
 * @param {{ top: number, bottom: number }} box - the scrolling container's box.
 * @param {number} pointerY - pointer y in the same space.
 * @param {number} [zone] - how close to an edge scrolling starts, px.
 * @param {number} [max] - the fastest step, px per frame.
 * @returns {number} signed px to add to the container's scrollTop.
 */
export function edgeScrollStep(box, pointerY, zone = 28, max = 16) {
  if (!Number.isFinite(pointerY) || !Number.isFinite(box?.top) || !Number.isFinite(box?.bottom)) return 0
  const inside = (value) => Math.max(1, Math.min(max, Math.round(value / 2)))
  if (pointerY < box.top + zone) return -inside(box.top + zone - pointerY)
  if (pointerY > box.bottom - zone) return inside(pointerY - (box.bottom - zone))
  return 0
}

/**
 * The order numbers a drag would produce, for assertions and for the row badge.
 * @param {string[]} ids - row ids in display order.
 * @param {string} id - the row being dragged.
 * @param {number} insert - the gap the pointer selected.
 * @returns {string[]} ids in the order the store would hold afterwards.
 */
export function previewOrder(ids, id, insert) {
  const from = ids.indexOf(id)
  if (from < 0) return [...ids]
  const to = dropTargetIndex(from, insert, ids.length)
  if (to === undefined) return [...ids]
  const next = [...ids]
  next.splice(from, 1)
  next.splice(to, 0, id)
  return next
}
