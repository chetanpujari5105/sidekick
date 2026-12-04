/**
 * Bringing an element into view for a deep link, the way Reduce Motion asks (UI polish plan M1).
 *
 * The reduced-motion block in `tokens.css` sets `scroll-behavior: auto !important`, which covers CSS
 * and nothing else: `scrollIntoView({ behavior: 'smooth' })` is a JavaScript request and animates
 * regardless. So every reveal goes through here, and `reducedMotion.test.ts` fails on a smooth
 * scroll written anywhere else in the renderer.
 *
 * A window that cannot answer the query gets the instant scroll — the motion is the optional part.
 *
 * Plain script, the `selection.ts` shape: no `export`, the bindings at the foot.
 */

interface RevealTarget {
  scrollIntoView(options: { block: 'center'; behavior: 'auto' | 'smooth' }): void;
}

interface MotionQueryWindow {
  matchMedia?: (query: string) => { matches: boolean };
}

function revealIntoView(target: RevealTarget, win: MotionQueryWindow): void {
  const canAsk = typeof win.matchMedia === 'function';
  const reduced = canAsk ? win.matchMedia!('(prefers-reduced-motion: reduce)').matches : true;
  target.scrollIntoView({ block: 'center', behavior: reduced ? 'auto' : 'smooth' });
}

{
  const g = globalThis as Record<string, unknown>;
  g.revealIntoView = revealIntoView;
}

if (typeof module !== 'undefined') {
  module.exports = { revealIntoView };
}
