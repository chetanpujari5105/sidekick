import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { installFakeDocument, installFakeWindow, FakeElement } from './domDouble.testkit';

/**
 * The health pill's **write**, through the real `ShellView`.
 *
 * `shared/islandQuality.test.ts` proves the decision. This proves the island's dot actually
 * receives it as `data-quality` — the attribute `shell.css` colours the pill from — and loses it
 * again when the link is not live. A stale `data-quality` beside a `down` dot is the state the
 * removal exists to prevent. What is not measured here: the colours themselves, which are CSS.
 */

const require_ = createRequire(import.meta.url);

interface Status {
  phase: string;
  paired: boolean;
  rttMs?: number;
  missed?: number;
  route?: string;
  via?: string;
}

function mount() {
  const doc = installFakeDocument({ byId: true });
  const win = installFakeWindow();
  const byId = (globalThis as unknown as { document: { getElementById(id: string): FakeElement } }).document.getElementById;
  byId('probe-app-window').className = 'app-window';
  const g = globalThis as Record<string, unknown>;
  g.connect = { routeChanged: () => {} };
  Object.assign(g, require_('../shared/linkTone.ts'));
  Object.assign(g, require_('../shared/linkQuality.ts'));
  Object.assign(g, require_('../shared/islandState.ts'));
  Object.assign(g, require_('./icons.ts'));
  Object.assign(g, require_('./navModel.ts'));
  require_('./shell.ts');
  const View = g.ShellView as new () => { setStatus(status: Status | null): void };
  return {
    shell: new View(),
    dot: byId('island-dot'),
    transport: g.heroTransportOf as (status: Status | null) => string,
    restore: () => {
      win.restore();
      doc.restore();
    },
  };
}

const live = (rttMs?: number, missed?: number): Status => ({ phase: 'connected', paired: true, rttMs, missed });

test('the island dot is written with the health for every state and boundary', () => {
  const m = mount();
  try {
    const cases: [number | undefined, number, string | null][] = [
      [14, 0, 'optimal'], [15, 0, 'good'], [60, 0, 'good'], [61, 0, 'high'],
      [12, 1, 'high'], [12, 2, 'unstable'], [undefined, 0, null],
    ];
    for (const [rttMs, missed, expected] of cases) {
      m.shell.setStatus(live(rttMs, missed));
      assert.equal(m.dot.getAttribute('data-state'), 'live');
      assert.equal(m.dot.getAttribute('data-quality'), expected, `rtt ${rttMs}, missed ${missed}`);
    }
  } finally {
    m.restore();
  }
});

test('the health leaves the dot when the link stops being live', () => {
  const m = mount();
  try {
    m.shell.setStatus(live(12, 2));
    assert.equal(m.dot.getAttribute('data-quality'), 'unstable');
    for (const phase of ['reconnecting', 'failed', 'idle']) {
      m.shell.setStatus({ phase, paired: true, rttMs: 12, missed: 2 });
      assert.equal(m.dot.getAttribute('data-quality'), null, phase);
      // Control: the dot is still being written — it carries this status's tone.
      assert.notEqual(m.dot.getAttribute('data-state'), 'live', phase);
    }
  } finally {
    m.restore();
  }
});

test('the Connection cell names the route the Mac read', () => {
  const m = mount();
  try {
    const on = (route?: string, via?: string): Status => ({ phase: 'connected', paired: true, route, via });
    assert.equal(m.transport(on('gateway')), 'Phone hotspot');
    assert.equal(m.transport(on('lan')), 'Local network');
    assert.equal(m.transport(on('tailscale')), 'Tailscale');
    // Before the route has been read, the claim every local route supports.
    assert.equal(m.transport(on(undefined)), 'Local network');
    assert.equal(m.transport(on(undefined, 'tailscale')), 'Tailscale');
    assert.equal(m.transport({ phase: 'reconnecting', paired: true, route: 'gateway' }), 'Not connected');
    assert.equal(m.transport(null), 'Not connected');
  } finally {
    m.restore();
  }
});
