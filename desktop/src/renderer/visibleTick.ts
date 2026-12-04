/**
 * Row 3, phase 2 (B13): a renderer timer that does its work only while what it draws is on screen.
 *
 * Two timers in `renderer.ts` ran whether or not anybody could see their output. The debug HUD's
 * 1 s tick made a `mirror-stats` IPC round trip 3,600 times an hour in every state, and the 15 s log
 * tail read the whole log file 240 times an hour (`docs/spikes/row-3-background.md`). Both now run
 * through {@link OnScreenTicker}, with the decision of *where* their output lives in a named
 * predicate beside it, so a test can reach both without a window.
 *
 * **The rule a person must not be able to see past:** what is on screen is never older than it was
 * before the cut. Before, a value could be up to one interval old when its view appeared. Now:
 *  - while the view is on screen, the interval runs exactly as before;
 *  - while it is not, the interval still fires but does no work;
 *  - when the view appears ({@link OnScreenTicker.reveal}), the work runs at once if the value it
 *    drew is an interval old or older. A value younger than that is left, and the next interval tick
 *    refreshes it — the same bound as before.
 * The one thing added is the reveal's own IPC round trip before fresh numbers land.
 *
 * **Fails open.** A predicate that cannot tell runs the work: running while hidden costs what it
 * always cost, and skipping while shown is the regression.
 *
 * No `export`: the page loads this as a classic script (defect 94).
 */

/** What the predicates below read: the window's visibility, the routed screen, and the open Settings pane. */
interface OnScreenView {
  /** `document.visibilityState === 'visible'`; `null` when it cannot be read. */
  visible: boolean | null;
  screen: string;
  settingsPane: string;
}

/**
 * Where the 1 s HUD tick's output is drawn, from reading every node it writes (B13):
 *  - the Mirror pane: `#mirror-stats`, `#mirror-rotation-readout`, and `paintMirrorTexts()`'s
 *    `#mirror-actual` (the capture line, which only this tick refreshes — defect 247);
 *  - Settings → Advanced: every `diag-*` line it sets.
 * `paintMirrorTexts()` also writes `#hero-mirror-label` and `#mirror-session-note`, but those depend
 * only on the session, and every session change paints them itself (`paintMirrorButtons`).
 */
function hudOnScreen(view: OnScreenView): boolean {
  if (view.visible === false) return false;
  return view.screen === 'mirror' || (view.screen === 'settings' && view.settingsPane === 'advanced');
}

/**
 * Where the 15 s log tail is drawn: the `<pre id="logs">` in Settings → Advanced, and nowhere else.
 * `settingsPane` is the pane Settings *would* open on, so it only counts while Settings is routed.
 */
function logsOnScreen(view: OnScreenView): boolean {
  if (view.visible === false) return false;
  return view.screen === 'settings' && view.settingsPane === 'advanced';
}

class OnScreenTicker {
  private lastRunAtMs: number | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  /** How many times the work ran — the number the background-cost tests read. */
  runs = 0;

  constructor(
    private readonly everyMs: number,
    private readonly shown: () => boolean,
    private readonly work: () => void,
    private readonly now: () => number = () => Date.now(),
  ) {}

  /** Starts the interval. The work runs on a tick only while [shown] says so. */
  start(): void {
    if (this.timer !== null) return;
    this.timer = setInterval(() => {
      if (this.isShown()) this.run();
    }, this.everyMs);
  }

  stop(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * The view may have just appeared. Runs the work now if it is on screen and what it last drew is
   * an interval old or older; otherwise nothing. Safe to call on every redraw: a view that stayed on
   * screen was refreshed by the interval within the last interval, so this does no extra work.
   */
  reveal(): void {
    if (!this.isShown()) return;
    if (this.lastRunAtMs !== null && this.now() - this.lastRunAtMs < this.everyMs) return;
    this.run();
  }

  private isShown(): boolean {
    try {
      return this.shown();
    } catch {
      return true;
    }
  }

  private run(): void {
    this.lastRunAtMs = this.now();
    this.runs += 1;
    this.work();
  }
}

{
  const g = globalThis as Record<string, unknown>;
  g.OnScreenTicker = OnScreenTicker;
  g.hudOnScreen = hudOnScreen;
  g.logsOnScreen = logsOnScreen;
}
if (typeof module !== 'undefined') {
  module.exports = { OnScreenTicker, hudOnScreen, logsOnScreen };
}
