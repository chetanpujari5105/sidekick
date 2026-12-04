/*
 * Row 3, phase 2 (B13), cut (a): the debug HUD's 1 s tick runs only while its output is on screen.
 *
 * Reaches the real `OnScreenTicker` and `hudOnScreen` (`visibleTick.ts`) under mocked `setInterval`
 * and `Date`. The "view" is a counter standing in for the HUD's readout: each run copies the
 * source's current value into it, which is what the real tick does with `mirror-stats`.
 *
 * What these cannot reach, and `renderer.ts`'s wiring tests below only check by source shape: that
 * every way the HUD can come on screen calls `reveal()`. They are labelled as source-shape checks.
 */
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import './visibleTick';

type Ticker = {
  start(): void;
  stop(): void;
  reveal(): void;
  runs: number;
};
const g = globalThis as unknown as {
  OnScreenTicker: new (everyMs: number, shown: () => boolean, work: () => void, now?: () => number) => Ticker;
  hudOnScreen(view: { visible: boolean | null; screen: string; settingsPane: string }): boolean;
};

const HOUR = 60 * 60 * 1000;

/** A HUD: `source` is what the main process would answer, `drawn` is what the readout shows. */
function hud(shown: { now: boolean }) {
  const state = { source: 0, drawn: -1 };
  const ticker = new g.OnScreenTicker(1_000, () => shown.now, () => { state.drawn = state.source; });
  return { state, ticker };
}

function withClock(body: () => void): void {
  mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1_800_000_000_000 });
  try {
    body();
  } finally {
    mock.timers.reset();
  }
}

test('B13 (a): an hour with the HUD on screen still ticks 3,600 times — nothing changes while it is shown', () => {
  withClock(() => {
    const shown = { now: true };
    const { ticker } = hud(shown);
    ticker.start();
    mock.timers.tick(HOUR);
    ticker.stop();
    assert.equal(ticker.runs, 3_600);
  });
});

test('B13 (a): an hour with the HUD off screen does no work at all — from 3,600 IPC round trips to 0', () => {
  withClock(() => {
    const shown = { now: false };
    const { ticker } = hud(shown);
    ticker.start();
    mock.timers.tick(HOUR);
    ticker.stop();
    assert.equal(ticker.runs, 0);
  });
});

test('B13 (a): the moment the HUD comes back on screen it shows the current value, with no clock tick in between', () => {
  withClock(() => {
    const shown = { now: true };
    const { state, ticker } = hud(shown);
    ticker.start();
    mock.timers.tick(5_000);
    assert.equal(state.drawn, 0);
    shown.now = false;
    state.source = 42;
    mock.timers.tick(10 * 60 * 1000);
    // Control: hidden, the readout really did go stale, so the line below is a test of reveal().
    assert.equal(state.drawn, 0, 'control: the hidden HUD was refreshed anyway');
    shown.now = true;
    ticker.reveal();
    assert.equal(state.drawn, 42, 'the HUD reappeared showing a value ten minutes old');
    ticker.stop();
  });
});

test('B13 (a): reveal() on a HUD that never left the screen does no extra work, however often it is called', () => {
  withClock(() => {
    const shown = { now: true };
    const { ticker } = hud(shown);
    ticker.start();
    mock.timers.tick(60_000);
    const before = ticker.runs;
    for (let i = 0; i < 100; i += 1) ticker.reveal();
    assert.equal(ticker.runs, before, 'a redraw of a visible pane made the tick run again');
    // Control: reveal() is not simply inert — a reveal after a gap of one interval does run.
    shown.now = false;
    mock.timers.tick(1_000);
    shown.now = true;
    ticker.reveal();
    assert.equal(ticker.runs, before + 1);
    ticker.stop();
  });
});

test('B13 (a): a reveal off screen does nothing, and a predicate that throws counts as shown (fails open)', () => {
  withClock(() => {
    const shown = { now: false };
    const { ticker } = hud(shown);
    ticker.reveal();
    assert.equal(ticker.runs, 0);
    const throwing = new g.OnScreenTicker(1_000, () => { throw new Error('no view'); }, () => {});
    throwing.start();
    mock.timers.tick(3_000);
    throwing.stop();
    assert.equal(throwing.runs, 3);
  });
});

test('B13 (a): the HUD is on screen on Mirror and on Settings → Advanced, in a visible window, and nowhere else', () => {
  const at = (screen: string, settingsPane = 'connection', visible: boolean | null = true) =>
    g.hudOnScreen({ visible, screen, settingsPane });
  assert.equal(at('mirror'), true);
  assert.equal(at('settings', 'advanced'), true);
  assert.equal(at('settings', 'connection'), false);
  assert.equal(at('overview'), false);
  assert.equal(at('clipboard'), false);
  assert.equal(at('mirror', 'connection', false), false, 'a hidden window counts as on screen');
  assert.equal(at('mirror', 'connection', null), true, 'an unreadable visibility must fail open');
});

// ---- source shape: renderer.ts's wiring. These read the script; they do not run it. ----

const script = readFileSync(join(__dirname, 'renderer.ts'), 'utf8');
const html = readFileSync(join(__dirname, 'index.html'), 'utf8');

test('B13 (a), source shape: the HUD tick is an OnScreenTicker gated by hudOnScreen, not a bare setInterval', () => {
  assert.match(script, /const hudTicker = new OnScreenTicker\(\s*1_000,\s*\(\) => hudOnScreen\(onScreenView\(\)\)/);
  assert.match(script, /hudTicker\.start\(\)/);
  assert.equal(/setInterval\(\(\) => \{\s*void \(async \(\) => \{\s*const decoded = mirror\.stats\(\)/.test(script), false,
    'the ungated 1 s HUD interval is still in the script');
});

test('B13 (a), source shape: every way the HUD comes on screen calls reveal()', () => {
  // A route (Mirror, or Settings opening on Advanced), the window becoming visible, and the Advanced
  // pane's own build (a Settings tab click and refreshSettings() redraw without routing).
  assert.match(script, /shell\.onRoute\(\(\) => \{[^}]*hudTicker\.reveal\(\)/);
  assert.match(script, /visibilityState === 'visible'\) \{[^}]*hudTicker\.reveal\(\)/);
  const advanced = script.slice(script.indexOf("'advanced',"), script.indexOf("'about',"));
  assert.ok(advanced.length > 0, 'control: the Advanced pane builder was found');
  assert.match(advanced, /hudTicker\.reveal\(\)/);
});

test('B13 (a), source shape: visibleTick.js loads before renderer.js', () => {
  const tick = html.indexOf('<script src="visibleTick.js"></script>');
  const renderer = html.indexOf('<script src="renderer.js"></script>');
  assert.ok(tick > 0 && renderer > 0 && tick < renderer);
});

// ---- cut (b): the log viewer's 15 s whole-file tail read ----

const logs = globalThis as unknown as {
  logsOnScreen(view: { visible: boolean | null; screen: string; settingsPane: string }): boolean;
};

/** A log viewer: `file` is the log on disk, `drawn` is the <pre>, `reads` counts whole-file reads. */
function logViewer(shown: { now: boolean }) {
  const state = { file: 'line 1', drawn: '', reads: 0 };
  const ticker = new g.OnScreenTicker(15_000, () => shown.now, () => { state.reads += 1; state.drawn = state.file; });
  return { state, ticker };
}

test('B13 (b): an hour away from the Logs view reads the log file 0 times, from 240', () => {
  withClock(() => {
    const away = logViewer({ now: false });
    away.ticker.start();
    mock.timers.tick(HOUR);
    away.ticker.stop();
    assert.equal(away.state.reads, 0);
    // Control: with the view on screen the cadence is today's, 240 reads an hour.
    const open = logViewer({ now: true });
    open.ticker.start();
    mock.timers.tick(HOUR);
    open.ticker.stop();
    assert.equal(open.state.reads, 240);
  });
});

test('B13 (b): opening the Logs view refreshes it once, at once, and shows the newest line', () => {
  withClock(() => {
    const shown = { now: false };
    const { state, ticker } = logViewer(shown);
    ticker.start();
    mock.timers.tick(20 * 60 * 1000);
    state.file = 'line 1\nline 2 written while nobody looked';
    assert.equal(state.reads, 0, 'control: the hidden viewer read the file');
    shown.now = true;
    ticker.reveal();
    assert.equal(state.reads, 1);
    assert.equal(state.drawn, state.file, 'the Logs view opened on an old tail');
    // And the build of the pane calling reveal() again does not read the file twice.
    ticker.reveal();
    assert.equal(state.reads, 1);
    ticker.stop();
  });
});

test('B13 (b): the Logs view is on screen only on Settings → Advanced in a visible window', () => {
  const at = (screen: string, settingsPane = 'connection', visible: boolean | null = true) =>
    logs.logsOnScreen({ visible, screen, settingsPane });
  assert.equal(at('settings', 'advanced'), true);
  assert.equal(at('settings', 'about'), false);
  assert.equal(at('mirror'), false, 'the log tail is not drawn on Mirror, where the HUD is');
  assert.equal(at('overview', 'advanced'), false, 'a remembered Advanced pane is not on screen outside Settings');
  assert.equal(at('settings', 'advanced', false), false);
  assert.equal(at('settings', 'advanced', null), true, 'an unreadable visibility must fail open');
});

test('B13 (b), source shape: the 15 s log read is an OnScreenTicker gated by logsOnScreen, revealed wherever the HUD is', () => {
  assert.match(script, /const logsTicker = new OnScreenTicker\(\s*15_000,\s*\(\) => logsOnScreen\(onScreenView\(\)\)/);
  assert.match(script, /logsTicker\.start\(\)/);
  assert.equal(/setInterval\(\(\) => void refreshLogs\(\), 15_000\)/.test(script), false, 'the ungated 15 s log read is still in the script');
  assert.match(script, /shell\.onRoute\(\(\) => \{[^}]*logsTicker\.reveal\(\)/);
  assert.match(script, /visibilityState === 'visible'\) \{[^}]*logsTicker\.reveal\(\)/);
  const advanced = script.slice(script.indexOf("'advanced',"), script.indexOf("'about',"));
  assert.match(advanced, /logsTicker\.reveal\(\)/);
});
