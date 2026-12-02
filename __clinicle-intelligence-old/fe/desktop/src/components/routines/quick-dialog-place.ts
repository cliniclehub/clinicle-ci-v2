const GAP = 12;

/** The left edge of the quick dialog opened by a click at `x`: beside the click, on the line's end side first (right of it
 * left to right, left of it right to left), on the other side when that one runs out of window, and always `GAP` inside it. */
export function quickDialogLeft(x: number, width: number, viewportWidth: number, rtl: boolean): number {
  const toRight = x + GAP, toLeft = x - width - GAP;
  const left = rtl ? (toLeft < GAP ? toRight : toLeft) : (toRight + width > viewportWidth - GAP ? toLeft : toRight);
  return Math.max(GAP, Math.min(left, viewportWidth - width - GAP));
}
