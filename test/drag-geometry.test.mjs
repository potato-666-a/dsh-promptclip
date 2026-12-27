import assert from 'node:assert/strict'
import test from 'node:test'
import {
  dragPlacement,
  dragTargetIndex,
  dropTargetIndex,
  edgeScrollStep,
  insertIndexAt,
  previewOrder,
} from '../src/client/drag-geometry.js'

/** Fake rows with a fixed height, laid out from `top`. */
const rowsAt = (top, height, count) => Array.from({ length: count }, (_unused, index) => ({
  getBoundingClientRect: () => ({ top: top + index * height, height }),
}))

test('the pointer picks a gap, not a row', () => {
  const rows = rowsAt(100, 20, 3) // 100..120, 120..140, 140..160
  assert.equal(insertIndexAt(rows, 90), 0, 'above everything inserts first')
  assert.equal(insertIndexAt(rows, 105), 0, 'upper half of row 0')
  assert.equal(insertIndexAt(rows, 115), 1, 'lower half of row 0')
  assert.equal(insertIndexAt(rows, 121), 1, 'upper half of row 1')
  assert.equal(insertIndexAt(rows, 145), 2, 'upper half of row 2')
  assert.equal(insertIndexAt(rows, 155), 3, 'lower half of the last row appends')
  assert.equal(insertIndexAt(rows, 500), 3, 'below the list appends')
  assert.equal(insertIndexAt([], 100), 0, 'an empty list has one gap')
})

test('a dragged row lands by its own centre, against the centres of the rest', () => {
  // Four 20 px rows at 100, 120, 140, 160; the one at 120 (index 1) is dragged,
  // so `others` holds the other three: centres 110, 150, 170.
  const others = [{ top: 100, height: 20 }, { top: 140, height: 20 }, { top: 160, height: 20 }]
  assert.equal(dragTargetIndex(others, 90), 0, 'above every centre: first')
  assert.equal(dragTargetIndex(others, 109), 0, 'just above the first centre')
  assert.equal(dragTargetIndex(others, 111), 1, 'just past the first centre')
  assert.equal(dragTargetIndex(others, 151), 2, 'past the second centre')
  assert.equal(dragTargetIndex(others, 171), 3, 'past the last centre')
  assert.equal(dragTargetIndex(others, 400), 3, 'below them all: last')
  assert.equal(dragTargetIndex([], 100), 0, 'a one-row list has a single answer')
})

test('a six-line row moves at the speed of the hand, and does not flap', () => {
  // Rows: tall (110) at 0, short (30) at 118, short (30) at 156; the tall one is
  // dragged by a grip 10 px below its top edge. One swap costs
  // (110 + 30) / 2 + 8 = 78 px of pull — the distance the two rows actually
  // trade, not the row's own 110 px (the old measure) and not the ~20 px that
  // made the previous attempt jump a slot and then jump straight back.
  const drag = { height: 110, grabOffset: 10 }
  let rows = [{ id: 'a', box: { top: 0, height: 110 } }, { id: 'b', box: { top: 118, height: 30 } }, { id: 'c', box: { top: 156, height: 30 } }]
  const relocate = (order) => {
    let top = 0
    const boxes = new Map(rows.map((row) => [row.id, row.box.height]))
    return order.map((id) => {
      const entry = { id, box: { top, height: boxes.get(id) } }
      top += boxes.get(id) + 8
      return entry
    })
  }
  const settle = (pointerY) => {
    const placement = dragPlacement(rows, 'a', pointerY, drag)
    if (placement.target !== placement.from) {
      const order = rows.map((row) => row.id)
      const [lifted] = order.splice(placement.from, 1)
      order.splice(placement.target, 0, lifted)
      rows = relocate(order)
    }
    return placement.target
  }
  assert.equal(settle(10), 0, 'the drag starts where the row already is')
  assert.equal(settle(62), 0, 'half a slot down is not yet a swap')
  assert.equal(settle(87), 0, 'one pixel short of the boundary, still no swap')
  assert.equal(settle(89), 1, '78 px past the grip it takes the row below')
  assert.equal(settle(120), 1, 'and it stays there')
  // No flap: after the swap the pointer sits a full slot away from the boundary
  // it crossed, so a wiggle back up moves nothing — the 9 px flip-back is gone.
  assert.equal(settle(80), 1, '9 px back up keeps the new place')
  assert.equal(settle(60), 1, '29 px back up still does')
  assert.equal(settle(-200), 0, 'only a whole slot up takes the first place back')
  rows = relocate(['a', 'b', 'c'])
  assert.equal(settle(100000), 2, 'and down to the end it goes last')
})

test('the drag placement finds the row and the offset the pointer carries it by', () => {
  // The panel's own shape: a 3-line entry (64 px) above a 2-line one (47 px),
  // 8 px apart, as measured in the running app.
  const rows = [
    { id: 'a', box: { top: 261, height: 64 } },
    { id: 'b', box: { top: 333, height: 47 } },
  ]
  // The pointer starts on a's grip, 12 px below its top edge.
  const drag = { height: 64, grabOffset: 12 }
  assert.deepEqual(dragPlacement(rows, 'a', 273, drag), { from: 0, target: 0 }, 'a drag that has not moved reorders nothing')
  // a's centre has to pass b's centre (356.5): 273 - 12 + 32 = 293 at rest, so
  // 63 px of pull. The measure that counted the dragged row as lifted out
  // swapped after 20 px and flipped back on a 9 px wiggle.
  assert.equal(dragPlacement(rows, 'a', 330, drag).target, 0, 'just short of b\'s centre, no swap')
  assert.equal(dragPlacement(rows, 'a', 337, drag).target, 1, 'past it, the row below is taken')
  assert.equal(dragPlacement(rows, 'a', 320, drag).target, 0, 'a wiggle back leaves it where it was')
  // The other direction, and the ends of the list, stay reachable.
  const dragB = { height: 47, grabOffset: 12 }
  assert.equal(dragPlacement(rows, 'b', 345, dragB).target, 1, 'b in its own place')
  assert.equal(dragPlacement(rows, 'b', 320, dragB).target, 1, 'still its own place above the boundary')
  assert.equal(dragPlacement(rows, 'b', 270, dragB).target, 0, 'past a\'s centre (293) it goes first')
  assert.deepEqual(dragPlacement(rows, 'zz', 300, dragB), undefined, 'a row that is gone moves nothing')
})

test('a tall row moves up into a short row while the pointer is still inside the list', () => {
  // A 36 px row first, a six-line 120 px row 4 px below it — the screenshot case.
  // The tall row's grip sits 15 px below its own top. Measuring only the tall
  // row's centre against the short row's centre asked the hand to travel to -27
  // (above the top of the list), so the row could not be dragged up at all.
  const rows = [
    { id: 'short', box: { top: 0, height: 36 } },
    { id: 'tall', box: { top: 40, height: 120 } },
  ]
  const drag = { height: 120, grabOffset: 15 }
  assert.deepEqual(dragPlacement(rows, 'tall', 18, drag), { from: 1, target: 0 }, 'at the short row\'s centre, the tall row takes first place')
  assert.equal(dragPlacement(rows, 'tall', 0, drag).target, 0, 'and anywhere above that centre')
  assert.equal(dragPlacement(rows, 'tall', 27, drag).target, 1, '75% down the short row is not past its centre yet')
  assert.equal(dragPlacement(rows, 'tall', 19, drag).target, 1, 'one pixel below the centre still does not swap')
  assert.equal(dragPlacement(rows, 'tall', 60, drag).target, 1, 'holding inside the tall row keeps its place')
})

test('a tall row dragged upward steps through short rows one at a time', () => {
  // Short A, short B, tall T, short C. T's centre-only target is 2 until the
  // pointer is above the list; the pointer target walks it through 1 and 0 as
  // the hand crosses B's and then A's centre.
  const rows = [
    { id: 'A', box: { top: 0, height: 36 } },
    { id: 'B', box: { top: 40, height: 36 } },
    { id: 'T', box: { top: 80, height: 120 } },
    { id: 'C', box: { top: 204, height: 36 } },
  ]
  const drag = { height: 120, grabOffset: 15 }
  const targetAt = (y) => dragPlacement(rows, 'T', y, drag).target
  assert.equal(targetAt(95), 2, 'at its own grip the tall row stays in third place')
  assert.equal(targetAt(60), 2, 'just below B\'s centre (58), it is still third')
  assert.equal(targetAt(58), 1, 'at B\'s centre it takes second place (one swap, not a jump)')
  assert.equal(targetAt(40), 1, 'and stays second above B')
  assert.equal(targetAt(19), 1, 'one pixel below A\'s centre (18), still second')
  assert.equal(targetAt(18), 0, 'at A\'s centre it takes first place')
  assert.equal(targetAt(0), 0, 'as high as the list goes')
  assert.equal(targetAt(-40), 0, 'and above the list it stays first')
})

test('a tall row dragged downward keeps its own-centre rule and does not jump early', () => {
  // T (120) on top, A (36) at 124, B (36) at 164, 4 px gaps. The tall row's
  // centre is pointerY - grabOffset + height / 2 = pointerY + 45.
  const rows = [
    { id: 'T', box: { top: 0, height: 120 } },
    { id: 'A', box: { top: 124, height: 36 } },
    { id: 'B', box: { top: 164, height: 36 } },
  ]
  const drag = { height: 120, grabOffset: 15 }
  const targetAt = (y) => dragPlacement(rows, 'T', y, drag).target
  assert.equal(targetAt(62), 0, 'a 62 px pull is not enough to take A')
  assert.equal(targetAt(97), 0, 'its centre exactly on A\'s centre (142) has not passed it')
  assert.equal(targetAt(98), 1, 'one pixel past, it takes A while the pointer is still inside T')
  assert.equal(targetAt(130), 1, 'a little further, it settles below A and above B')
  assert.equal(targetAt(137), 1, 'its centre exactly on B\'s centre (182) has not passed it')
  assert.equal(targetAt(138), 2, 'one pixel past, it takes B')
  assert.equal(targetAt(400), 2, 'and dragging past the list parks it last')
})

test('after a tall row swaps up, a small downward wiggle does not send it back', () => {
  // Interleave real relayout with dragPlacement so the test follows the same
  // position changes as the panel. A and T trade 36 px + 120 px rows with 4 px
  // gaps; T is grabbed 15 px below its top.
  const drag = { height: 120, grabOffset: 15 }
  const heights = { A: 36, T: 120 }
  let order = ['A', 'T']
  const rowsNow = () => {
    let top = 0
    return order.map((id) => {
      const row = { id, box: { top, height: heights[id] } }
      top += heights[id] + 4
      return row
    })
  }
  const settle = (pointerY) => {
    const placement = dragPlacement(rowsNow(), 'T', pointerY, drag)
    if (placement.target !== placement.from) {
      order = [...order]
      const [lifted] = order.splice(placement.from, 1)
      order.splice(placement.target, 0, lifted)
    }
    return placement.target
  }
  assert.equal(settle(18), 0, 'at A\'s centre the tall row swaps above it')
  assert.deepEqual(order, ['T', 'A'])
  // T now occupies 0..120 and A 124..160 (centre 142); T's centre is pointerY + 45.
  assert.equal(settle(30), 0, '12 px below the swap point, it stays on top')
  assert.equal(settle(90), 0, 'even 45 px of pull does not flip it back')
  assert.equal(settle(97), 0, 'its centre exactly on A\'s centre is still on top')
  assert.equal(settle(98), 1, 'only one pixel past A\'s centre does it move below A')
  assert.deepEqual(order, ['A', 'T'])
  // Back to A 0..36 and T 40..160 (A's centre 18). Upward is pointer-driven.
  assert.equal(settle(40), 1, 'a small upward wiggle keeps T below A')
  assert.equal(settle(19), 1, 'one pixel below A\'s centre still keeps it below A')
  assert.equal(settle(18), 0, 'reaching A\'s centre swaps it back on top')
  assert.deepEqual(order, ['T', 'A'])
})

test('a short row dragged up over a tall row crosses the tall row\'s centre', () => {
  const rows = [
    { id: 'T', box: { top: 0, height: 120 } },
    { id: 'A', box: { top: 124, height: 36 } },
  ]
  const drag = { height: 36, grabOffset: 15 }
  assert.equal(dragPlacement(rows, 'A', 61, drag).target, 1, 'one pixel below T\'s centre (60), A is still second')
  assert.equal(dragPlacement(rows, 'A', 60, drag).target, 0, 'at T\'s centre, A takes first place')
  assert.equal(dragPlacement(rows, 'A', 10, drag).target, 0, 'and stays there all the way up')
})

test('the edge of the scrolling body scrolls faster the further the pointer is into it', () => {
  const box = { top: 200, bottom: 500 }
  assert.equal(edgeScrollStep(box, 350), 0, 'the middle does not scroll')
  assert.equal(edgeScrollStep(box, 240), 0, 'nor does the zone just inside the edge')
  assert.ok(edgeScrollStep(box, 190) < 0, 'above the top zone scrolls up')
  assert.ok(edgeScrollStep(box, 520) > 0, 'below the bottom zone scrolls down')
  assert.ok(
    Math.abs(edgeScrollStep(box, 210)) > Math.abs(edgeScrollStep(box, 224)),
    'deeper into the zone is faster',
  )
  assert.equal(edgeScrollStep(box, 0), -16, 'and it is capped so the list cannot run away')
  assert.equal(edgeScrollStep(box, 900), 16, 'in both directions')
  assert.equal(edgeScrollStep(box, Number.NaN), 0, 'a missing pointer scrolls nothing')
  assert.equal(edgeScrollStep(undefined, 300), 0, 'a missing box scrolls nothing')
})

test('a drag lands in the gap the pointer picked, not one row short', () => {
  // Three rows. Gaps are 0 (above the first), 1, 2, 3 (below the last).
  assert.equal(dropTargetIndex(2, 0, 3), 0, 'top of the list')
  assert.equal(dropTargetIndex(0, 3, 3), 2, 'past the last row reaches the end')
  assert.equal(dropTargetIndex(0, 2, 3), 1, 'gap 2 sits below row 1, so row 0 stops at 1')
  assert.equal(dropTargetIndex(1, 3, 3), 2, 'gap 3 is the end')
  assert.equal(dropTargetIndex(1, 0, 3), 0, 'above the first row')
  // The gaps that would not move the row at all.
  assert.equal(dropTargetIndex(1, 1, 3), undefined, 'its own gap')
  assert.equal(dropTargetIndex(1, 2, 3), undefined, 'the gap just below itself')
  // Degenerate input never throws or produces a bogus index.
  assert.equal(dropTargetIndex(0, 99, 3), 2, 'out-of-range gaps clamp')
  assert.equal(dropTargetIndex(0, -5, 3), undefined, 'a negative gap is its own place')
  assert.equal(dropTargetIndex(0, 0, 0), undefined, 'an empty list has nowhere to go')
  assert.equal(dropTargetIndex(Number.NaN, 0, 3), undefined, 'garbage in, nothing out')
})

test('every gap of a four-row list produces the promised order', () => {
  const ids = ['a', 'b', 'c', 'd']
  // Dragging "a" through every gap: 0 and 1 are no-ops, 2 -> middle, 3 -> third, 4 -> last.
  assert.deepEqual(previewOrder(ids, 'a', 0), ids)
  assert.deepEqual(previewOrder(ids, 'a', 1), ids)
  assert.deepEqual(previewOrder(ids, 'a', 2), ['b', 'a', 'c', 'd'])
  assert.deepEqual(previewOrder(ids, 'a', 3), ['b', 'c', 'a', 'd'])
  assert.deepEqual(previewOrder(ids, 'a', 4), ['b', 'c', 'd', 'a'])
  // Dragging the last row up through every gap.
  assert.deepEqual(previewOrder(ids, 'd', 3), ids)
  assert.deepEqual(previewOrder(ids, 'd', 2), ['a', 'b', 'd', 'c'])
  assert.deepEqual(previewOrder(ids, 'd', 1), ['a', 'd', 'b', 'c'])
  assert.deepEqual(previewOrder(ids, 'd', 0), ['d', 'a', 'b', 'c'])
  // An unknown id never reorders anything.
  assert.deepEqual(previewOrder(ids, 'zz', 2), ids)
})
