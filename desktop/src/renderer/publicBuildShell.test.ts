import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { installFakeDocument, installFakeWindow, FakeElement } from './domDouble.testkit';

/**
 * The public 2.1.1 build (2026-12-01), renderer half: an unpaired Mac lands on the pairing screen, through
 * the real `ShellView`. In rc1 a token screen covered the panes; with it gone, the first status an unpaired
 * Mac draws must route to `pairing` — the screen whose QR `main/publicBuild.test.ts` proves is drawn.
 * What is not measured here: the `<img id="qr">` receiving the data URL (`renderer.ts`, reached by no test).
 */

const require_ = createRequire(import.meta.url);

function mount() {
  const doc = installFakeDocument({ byId: true });
  const win = installFakeWindow();
  const byId = (globalThis as unknown as { document: { getElementById(id: string): FakeElement } }).document.getElementById;
  byId('probe-app-window').className = 'app-window';
  const g = globalThis as Record<string, unknown>;
  const routed: string[] = [];
  g.connect = { routeChanged: (id: string) => routed.push(id) };
  Object.assign(g, require_('../shared/linkTone.ts'));
  Object.assign(g, require_('../shared/linkQuality.ts'));
  Object.assign(g, require_('../shared/islandState.ts'));
  Object.assign(g, require_('./icons.ts'));
  Object.assign(g, require_('./navModel.ts'));
  require_('./shell.ts');
  const View = g.ShellView as new () => { setStatus(status: { phase: string; paired: boolean } | null): void; screen: string };
  return { shell: new View(), routed, restore: () => { win.restore(); doc.restore(); } };
}

test('an unpaired Mac is put on the pairing screen by its first status', () => {
  const m = mount();
  try {
    m.shell.setStatus({ phase: 'searching', paired: false });
    assert.equal(m.shell.screen, 'pairing');
    assert.ok(m.routed.includes('pairing'), 'the main process was told the route');
  } finally {
    m.restore();
  }
});

test('control: once the phone is paired the shell leaves pairing for the overview', () => {
  const m = mount();
  try {
    m.shell.setStatus({ phase: 'searching', paired: false });
    m.shell.setStatus({ phase: 'connected', paired: true });
    assert.equal(m.shell.screen, 'overview');
  } finally {
    m.restore();
  }
});
