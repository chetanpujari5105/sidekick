/*
 * The public 2.1.1 build (2026-12-01): a packaged Mac app starts with no token screen, the link starts,
 * and the pairing screen gets a QR. Electron is stubbed as a PACKAGED build (`isPackaged: true`), the
 * way `ipcWiring.test.ts` stubs it, and the real `main.ts`, `link.ts` and `pairingArm.ts` are loaded.
 *
 * What this does not reach, said rather than implied: `app.whenReady()` never resolves here (resolving
 * it would start discovery on the real network), so the `if (store.get('autoConnect')) link.start()`
 * line itself is not executed — its two inputs are: the stored default and a LinkClient that searches
 * when started. The renderer half (unpaired → the pairing screen) is `renderer/publicBuildShell.test.ts`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const userData = mkdtempSync(join(tmpdir(), 'public-build-'));
const storeData = new Map<string, unknown>();
const channels = new Set<string>();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const noop: any = new Proxy(function () {}, {
  get: (_t, k) => (k === 'then' ? undefined : k === Symbol.toPrimitive || k === 'toString' ? () => '' : noop),
  apply: () => noop,
  construct: () => noop,
});
const stub = <T extends object>(t: T) => new Proxy(t, { get: (o, k) => (k in o ? (o as Record<string | symbol, unknown>)[k] : noop) });
const electron = stub({
  app: stub({
    getPath: () => userData, isPackaged: true, getName: () => 'Sidekick', getVersion: () => '2.1.1',
    whenReady: () => new Promise(() => undefined), getAppPath: () => process.cwd(),
  }),
  ipcMain: { handle: (c: string) => channels.add(c), on: (c: string) => channels.add(c), removeHandler: () => undefined },
  safeStorage: {},
});
const moduleWithLoad = Module as unknown as { _load: (r: string, ...rest: unknown[]) => unknown };
const realLoad = moduleWithLoad._load;
moduleWithLoad._load = function (r: string, ...rest: unknown[]) {
  if (r === 'electron') return electron;
  if (r === 'electron-store') {
    return class {
      constructor(o?: { defaults?: Record<string, unknown> }) { for (const [k, v] of Object.entries(o?.defaults ?? {})) if (!storeData.has(k)) storeData.set(k, v); }
      get(k: string) { return storeData.get(k); }
      set(k: string, v: unknown) { storeData.set(k, v); }
    };
  }
  return realLoad.call(this, r, ...rest);
};

// eslint-disable-next-line @typescript-eslint/no-require-imports
require('./main');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { LinkClient } = require('./link') as typeof import('./link');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { armPairingCode } = require('./pairingArm') as typeof import('./pairingArm');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const QRCode = require('qrcode') as typeof import('qrcode');

const ID = { certPem: 'CERT', keyPem: 'KEY', fingerprint: '11:22:33', deviceName: 'Mac' };
const settle = () => new Promise((r) => setImmediate(r));

test('a packaged build registers no token channel, and the pairing-qr channel is there', () => {
  // Control: the capture saw main.ts's handlers, so an absence below is a reading.
  assert.ok(channels.size > 100, `only ${channels.size} channels captured`);
  assert.ok(channels.has('pairing-qr'), 'control: the QR channel is registered');
  assert.deepEqual([...channels].filter((c) => /trial|token/i.test(c)), []);
});

test('a packaged build connects on launch by default (autoConnect is on, nothing else gates it)', () => {
  assert.equal(storeData.get('autoConnect'), true);
});

test('the link searches when started, even if handed the removed gate option', async () => {
  let tried = 0;
  let asked = 0;
  // `gate` was LinkClient's token check (removed in 3165b5e). Passed anyway, a refusing one must change nothing.
  const options = {
    candidates: async function* () { tried += 1; },
    gate: () => { asked += 1; return { allowed: false, reason: 'Beta access ended.' }; },
  } as unknown as ConstructorParameters<typeof LinkClient>[3];
  const c = new LinkClient(ID, () => false, () => ({}), options);
  try {
    c.start();
    await settle();
    assert.equal(asked, 0, 'nothing consults a gate');
    assert.equal(tried, 1, 'discovery ran');
    assert.notEqual(c.status().phase, 'idle');
  } finally {
    c.stop();
  }
});

test('an unpaired Mac arms a pairing code and it draws as a QR image', async () => {
  const c = new LinkClient(ID, () => false, () => ({}), { candidates: async function* () {} });
  try {
    assert.equal(storeData.get('paired'), null, 'precondition: no phone is stored (the store default)');
    const armed = armPairingCode(c, '192.0.2.10', false);
    assert.ok(armed, 'a code was armed');
    assert.equal(armed.host, '192.0.2.10');
    const dataUrl = await QRCode.toDataURL(JSON.stringify(armed));
    assert.match(dataUrl, /^data:image\/png;base64,[A-Za-z0-9+/]{100,}/);
  } finally {
    c.stop();
  }
});

test('the page has the pairing screen and QR, and no token screen or script', () => {
  const html = readFileSync(join(__dirname, '..', 'renderer', 'index.html'), 'utf8').replace(/<!--[\s\S]*?-->/g, '');
  const count = (re: RegExp) => (html.match(re) ?? []).length;
  // Controls: the elements the pairing screen is made of are found by the same counting.
  assert.equal(count(/<section\b[^>]*\bdata-screen="pairing"/g), 1);
  assert.equal(count(/<img\b[^>]*\bid="qr"/g), 1);
  assert.equal(count(/\bid="trial-[\w-]*"/g), 0);
  assert.equal(count(/<script\b[^>]*\bsrc="[^"]*trial[^"]*"/g), 0);
});
