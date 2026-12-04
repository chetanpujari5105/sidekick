import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FakeElement, installFakeDocument, el } from './domDouble.testkit';
import { LinkHistory } from '../shared/linkHistory';
import './linkHistoryView';

/**
 * Roadmap row 1 — the history's **draw**. The snapshot comes from the real `LinkHistory` (main's
 * object, driven through `observe`), never from a hand-built literal, so the view is tested against
 * what the rule actually produces.
 */

const g = globalThis as unknown as {
  drawLinkHistory: (host: FakeElement, snap: unknown, nowMs: number) => void;
  LINK_HISTORY_KEPT: string;
  LINK_HISTORY_NO_EVENTS: string;
};

const T0 = 1_800_000_000_000;
const MIN = 60_000;

function history() {
  const h = new LinkHistory(T0);
  h.observe('connected', T0 + 2_000, null);
  h.latency(10, T0 + 5_000);
  h.latency(12, T0 + 10_000);
  h.latency(50, T0 + 15_000);
  h.observe('reconnecting', T0 + 70_000, null);
  h.observe('connected', T0 + 78_000, null);
  h.latency(20, T0 + 2 * MIN + 5_000);
  return h;
}

test('row 1: the copy says the history is kept only while the app is open and cleared on quit', () => {
  const doc = installFakeDocument();
  try {
    const host = el('div');
    const now = T0 + 3 * MIN;
    g.drawLinkHistory(host, history().snapshot(now), now);
    const kept = host.queryAll('.link-history-kept');
    assert.equal(kept.length, 1);
    assert.equal(kept[0]!.textContent, g.LINK_HISTORY_KEPT);
    assert.match(g.LINK_HISTORY_KEPT, /only while Sidekick is open/);
    assert.match(g.LINK_HISTORY_KEPT, /cleared when you quit/);
  } finally {
    doc.restore();
  }
});

test('row 1: a drop and a reconnect are lines with a time, newest first; the reconnect says how long it was down', () => {
  const doc = installFakeDocument();
  try {
    const host = el('div');
    const now = T0 + 3 * MIN;
    g.drawLinkHistory(host, history().snapshot(now), now);
    const lines = host.queryAll('.link-history-event');
    assert.deepEqual(
      lines.map((l) => [l.dataset.kind, l.queryAll('time')[0]?.getAttribute('datetime')]),
      [
        ['reconnected', new Date(T0 + 78_000).toISOString()],
        ['dropped', new Date(T0 + 70_000).toISOString()],
        ['connected', new Date(T0 + 2_000).toISOString()],
      ],
    );
    assert.equal(lines[0]!.queryAll('.link-history-what')[0]!.textContent, 'Reconnected after 8 s');
    assert.equal(lines[1]!.queryAll('.link-history-what')[0]!.textContent, 'The link dropped');
    assert.equal(host.queryAll('.link-history-empty').length, 0, 'no empty line beside real lines');
    assert.equal(host.queryAll('.link-history-counts')[0]!.textContent, '1 drop · 1 reconnect');
  } finally {
    doc.restore();
  }
});

test('row 1: with no drop or reconnect in the window the pane says so, and invents nothing', () => {
  const doc = installFakeDocument();
  try {
    const host = el('div');
    const h = new LinkHistory(T0);
    const now = T0 + 40 * MIN; // no transitions at all inside the window
    g.drawLinkHistory(host, h.snapshot(now), now);
    assert.equal(host.queryAll('.link-history-event').length, 0);
    const empty = host.queryAll('.link-history-empty');
    assert.equal(empty.length, 1);
    assert.equal(empty[0]!.textContent, g.LINK_HISTORY_NO_EVENTS);
    assert.match(
      host.queryAll('.link-history-latency')[0]!.textContent,
      /No round-trip readings in this window/,
      'no readings is said, never drawn as 0 ms',
    );
  } finally {
    doc.restore();
  }
});

test('row 1: latency is 30 bars; a minute with no reading and a minute before the app opened are drawn apart from a reading', () => {
  const doc = installFakeDocument();
  try {
    const host = el('div');
    const now = T0 + 3 * MIN - 1;
    const snap = history().snapshot(now);
    g.drawLinkHistory(host, snap, now);
    const bars = host.queryAll('.link-history-bar');
    assert.equal(bars.length, 30);
    assert.deepEqual(
      bars.slice(-3).map((b) => [b.dataset.state, b.style.height]),
      // A bar is the minute's median, on a scale whose top is the window's highest single reading
      // (50 ms): 12 → 24%, 20 → 40%. A minute with no reading has no height at all, not a 0% bar.
      [
        ['reading', '24%'],
        ['none', undefined],
        ['reading', '40%'],
      ],
    );
    assert.equal(bars[0]!.dataset.state, 'before-open');
    assert.equal(
      host.queryAll('.link-history-latency')[0]!.textContent,
      // The newest reading is 55 s old here, so it is the *last* round trip. This assertion read
      // "Round trip now 20 ms" until review: the first version of this test certified the overclaim.
      'Last round trip 20 ms, 55 s ago · typical 16 ms · highest 50 ms',
    );
    assert.match(host.queryAll('.link-history-window')[0]!.textContent, /Since Sidekick opened 2 min ago/, 'whole minutes, rounded down: 2 min 59 s is 2');
  } finally {
    doc.restore();
  }
});

test('row 1: a redraw replaces rather than appends — the pane repaints on every status', () => {
  const doc = installFakeDocument();
  try {
    const host = el('div');
    const h = history();
    for (let i = 0; i < 5; i += 1) g.drawLinkHistory(host, h.snapshot(T0 + 3 * MIN + i), T0 + 3 * MIN + i);
    assert.equal(host.queryAll('.link-history-bar').length, 30);
    assert.equal(host.queryAll('.link-history-event').length, 3);
    g.drawLinkHistory(host, null, T0);
    assert.equal(host.children.length, 0, 'no snapshot: nothing is claimed');
  } finally {
    doc.restore();
  }
});

test('row 1 (review): after a drop the latency line says last, with its age — never "now"', () => {
  const doc = installFakeDocument();
  try {
    const host = el('div');
    const h = new LinkHistory(T0);
    h.observe('connected', T0, null);
    h.latency(11, T0 + 5_000);
    h.latency(13, T0 + 10_000);
    h.observe('reconnecting', T0 + 12_000, null);
    const now = T0 + 2 * MIN + 10_000;
    g.drawLinkHistory(host, h.snapshot(now), now);
    assert.equal(
      host.queryAll('.link-history-latency')[0]!.textContent,
      'Last round trip 13 ms, 2 min ago · typical 12 ms · highest 13 ms',
    );
  } finally {
    doc.restore();
  }
});
