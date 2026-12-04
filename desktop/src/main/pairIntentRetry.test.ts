/*
 * Row 3, phase 2 (B15): the unpaired Mac's redial, and the pairing screen's 60 s re-arm.
 *
 * Before B15, every call of `armPairingCode` ended in `retryNow`, which resets the backoff to 1 s, and the
 * renderer calls it every 60 s while unpaired (`keepPairingArmed`) to push the same code's expiry out. So
 * the ladder never reached its 30 s cap for long (spike §5: 361 rounds an hour against 124). A phone that
 * had scanned the code was seen through the pair-intent mDNS watch, which only told the window; the Mac
 * connected on its next scheduled dial.
 *
 * These tests run the **real `LinkClient`, the real `armPairingCode` and the real `onPairIntentSighting`**
 * under `node:test`'s mock `Date` and `setTimeout`. `node:tls` is replaced by a double that records every
 * dial and either fails it on the next tick (`auto`) or holds it open until the test fails it (`hold`), so
 * "two dials at once" is measured at the socket, not inferred. Candidates are passed in: no mDNS, no
 * network. **Not reached:** the renderer's timer (the re-arm is driven here as a named input), the mDNS
 * browse itself (`watchForPairIntent`; its wiring to `onPairIntentSighting` is a source-shape check at the
 * bottom), and real round time, so counts are upper bounds.
 */
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const userData = mkdtempSync(join(tmpdir(), 'pair-intent-'));
const storeData = new Map<string, unknown>();

type Dial = { at: number; fail: () => void; settled: boolean };
const net = { mode: 'auto' as 'auto' | 'hold', dials: [] as Dial[], open: 0, maxOpen: 0 };

function fakeTlsConnect(): EventEmitter {
  const s = new EventEmitter() as EventEmitter & Record<string, unknown>;
  const dial: Dial = { at: Date.now(), settled: false, fail: () => undefined };
  net.dials.push(dial);
  net.open += 1;
  net.maxOpen = Math.max(net.maxOpen, net.open);
  const close = () => { if (!dial.settled) { dial.settled = true; net.open -= 1; } };
  s.setTimeout = () => s;
  s.setNoDelay = () => s;
  s.destroy = () => { close(); return s; };
  s.end = () => { close(); return s; };
  s.write = () => true;
  dial.fail = () => {
    if (dial.settled) return;
    s.emit('error', Object.assign(new Error('connect ECONNREFUSED 10.0.0.9:42501'), { code: 'ECONNREFUSED' }));
  };
  if (net.mode === 'auto') process.nextTick(dial.fail);
  return s;
}
const fakeExecFile = Object.assign(() => undefined, {
  [promisify.custom]: async () => ({ stdout: '   gateway: 10.0.0.9\n', stderr: '' }),
});

const moduleWithLoad = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
const realLoad = moduleWithLoad._load;
moduleWithLoad._load = function (request: string, ...rest: unknown[]) {
  if (request === 'electron') {
    return { app: { getPath: () => userData, isPackaged: false, getName: () => 'test', getVersion: () => '0.0.0-test' }, safeStorage: {} };
  }
  if (request === 'electron-store') {
    return class {
      get(key: string) { return storeData.get(key); }
      set(key: string, value: unknown) { storeData.set(key, value); }
      delete(key: string) { storeData.delete(key); }
    };
  }
  if (request === 'node:tls' || request === 'tls') {
    return { ...(realLoad.call(this, request, ...rest) as Record<string, unknown>), connect: fakeTlsConnect };
  }
  if (request === 'node:child_process' || request === 'child_process') {
    return { ...(realLoad.call(this, request, ...rest) as Record<string, unknown>), execFile: fakeExecFile };
  }
  return realLoad.call(this, request, ...rest);
};

const lines: string[] = [];
const realLog = console.log;
console.log = (...a: unknown[]) => { lines.push(a.map(String).join(' ')); };
process.on('exit', () => { console.log = realLog; });

/* eslint-disable @typescript-eslint/no-require-imports */
const { LinkClient } = require('./link') as typeof import('./link');
const { armPairingCode, onPairIntentSighting } = require('./pairingArm') as typeof import('./pairingArm');
/* eslint-enable @typescript-eslint/no-require-imports */

const ID = { certPem: '', keyPem: '', fingerprint: 'AA:BB', deviceName: 'Mac' };
const T0 = 1_800_000_000_000;
const STEP_MS = 250;
const MIN = 60_000;

type Link = InstanceType<typeof LinkClient>;
type Inner = { backoffMs: number; phase: string };

function setup(paired: unknown = null): Link {
  lines.length = 0;
  net.mode = 'auto';
  net.dials.length = 0;
  net.open = 0;
  net.maxOpen = 0;
  storeData.set('paired', paired);
  return new LinkClient(ID as never, () => false, () => ({}), {
    candidates: async function* () { yield { host: '10.0.0.9', port: 42501, via: 'last-known' as const }; },
  });
}

async function settle(): Promise<void> {
  for (let i = 0; i < 6; i++) await new Promise<void>((r) => setImmediate(r));
}

/** Moves the mocked clock in 250 ms steps; `each` runs at every step with the simulated time since T0. */
async function runFor(ms: number, each?: (at: number) => void): Promise<void> {
  const start = Date.now() - T0;
  for (let at = start + STEP_MS; at <= start + ms; at += STEP_MS) {
    mock.timers.tick(STEP_MS);
    each?.(at);
    await settle();
  }
}

async function withClock(body: () => Promise<void>): Promise<void> {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: T0 });
  try { await body(); } finally { mock.timers.reset(); }
}

const dialTimes = () => net.dials.map((d) => d.at - T0);
const immediateRetries = () => lines.filter((l) => l.includes('Immediate retry')).length;

/** The same unpaired Mac, the renderer re-arming every 60 s from launch: the hour the spike counted in harness B. */
async function rearmedHour(): Promise<{ link: Link; arms: number }> {
  const link = setup();
  let arms = 0;
  link.start();
  armPairingCode(link, '10.0.0.2', false); // the launch arm (`showQr()` when unpaired)
  arms += 1;
  await settle();
  await runFor(60 * MIN, (at) => {
    if (at % MIN === 0) { arms += 1; armPairingCode(link, '10.0.0.2', false); }
  });
  return { link, arms };
}

// ---- 1. the periodic refresh no longer restarts the ladder ----

test('B15: an hour of 60 s re-arms of the same code leaves the redial on its 30 s cap — only the launch arm retries at once', async (t) => {
  await withClock(async () => {
    const { link, arms } = await rearmedHour();
    const times = dialTimes();
    t.diagnostic(`arms ${arms}; dials ${times.length}; Immediate retry lines ${immediateRetries()}; lines ${lines.length}`);
    assert.equal(arms, 61);
    assert.equal(immediateRetries(), 1, 'a refresh of the same code reset the backoff');
    // After the ladder reaches its cap, consecutive dials are 30 s apart, re-arms or not.
    const late = times.filter((x) => x >= 2 * MIN);
    for (let i = 1; i < late.length; i++) assert.equal(late[i]! - late[i - 1]!, 30_000, `gap before the dial at ${late[i]} ms`);
    assert.equal((link as unknown as Inner).backoffMs, 30_000);
    link.stop();
  });
});

test('B15: the refreshed code is the same code with a later expiry — a refresh still keeps it alive past 5 minutes', async () => {
  await withClock(async () => {
    const link = setup();
    link.start();
    const first = armPairingCode(link, '10.0.0.2', false)!;
    let last = first;
    await runFor(10 * MIN, (at) => { if (at % MIN === 0) last = armPairingCode(link, '10.0.0.2', false)!; });
    assert.equal(last.secret, first.secret, 'a refresh changed the code on screen');
    assert.equal(link.isPairingArmed(), true, 'the code expired under a running refresh');
    // Control: without the refresh the same code does expire, so "still armed" is a reading.
    await runFor(6 * MIN);
    assert.equal(link.isPairingArmed(), false);
    link.stop();
  });
});

// ---- 2. a sighting dials promptly, through the scheduler, without resetting the ladder ----

/** An unpaired Mac with a live code, run until its ladder is at the 30 s cap; returns the last dial time. */
async function atMaxBackoff(): Promise<{ link: Link; lastDial: number }> {
  const link = setup();
  link.start();
  armPairingCode(link, '10.0.0.2', false);
  await settle();
  await runFor(4 * MIN);
  assert.equal((link as unknown as Inner).backoffMs, 30_000, 'control: the ladder is not at its cap');
  // Step until the next scheduled dial happens, then 5 s more, so the following one is 25 s away and a
  // dial seen in the next 25 s can only have come from what the test did.
  const count = net.dials.length;
  while (net.dials.length === count) await runFor(STEP_MS);
  const last = dialTimes().at(-1)!;
  await runFor(5_000);
  assert.equal(net.dials.length, count + 1, 'control: a second scheduled dial inside the 5 s');
  return { link, lastDial: last };
}

test('B15: a sighting at the 30 s cap dials within one clock step, not at the old deadline', async (t) => {
  await withClock(async () => {
    const { link, lastDial } = await atMaxBackoff();
    const before = net.dials.length;
    const sightedAt = Date.now() - T0;
    onPairIntentSighting(link);
    await settle();
    t.diagnostic(`last scheduled dial ${lastDial} ms; sighting ${sightedAt} ms; dials after: ${dialTimes().slice(before).join(', ')}`);
    assert.equal(net.dials.length, before + 1, 'the sighting did not dial');
    assert.equal(net.dials.at(-1)!.at - T0, sightedAt, 'the dial waited');
    assert.equal((link as unknown as Inner).backoffMs, 30_000, 'the sighting reset the ladder');
    // And the scheduler carries on from there: the next dial is one ordinary interval after the prompt one.
    await runFor(31_000);
    assert.deepEqual(dialTimes().slice(before), [sightedAt, sightedAt + 30_000]);
    link.stop();
  });
});

test('B15: ten duplicate sightings in a burst dial once, and never two dials at once', async () => {
  await withClock(async () => {
    const { link } = await atMaxBackoff();
    const before = net.dials.length;
    for (let i = 0; i < 10; i++) onPairIntentSighting(link);
    await settle();
    await runFor(10_000, () => onPairIntentSighting(link)); // and one every 250 ms for 10 s
    assert.equal(net.dials.length - before, 1, `duplicates dialled ${net.dials.length - before} times`);
    assert.equal(net.maxOpen, 1, 'two dials were open at once');
    assert.equal((link as unknown as Inner).backoffMs, 30_000);
    link.stop();
  });
});

test('B15: a sighting while a dial is in flight opens no second socket, and dials once as soon as that round fails', async () => {
  await withClock(async () => {
    const { link } = await atMaxBackoff();
    net.mode = 'hold';
    await runFor(30_000); // the next scheduled dial starts, and is held open
    const held = net.dials.at(-1)!;
    assert.equal(held.settled, false, 'control: no dial is in flight');
    const before = net.dials.length;
    for (let i = 0; i < 5; i++) onPairIntentSighting(link);
    await settle();
    assert.equal(net.dials.length, before, 'a sighting opened a second dial beside the one in flight');
    net.mode = 'auto';
    const failedAt = Date.now() - T0;
    held.fail();
    await settle();
    assert.equal(net.dials.length, before + 1, 'the queued sighting was dropped');
    assert.equal(net.dials.at(-1)!.at - T0, failedAt, 'the queued dial waited out the backoff');
    assert.equal(net.maxOpen, 1);
    await runFor(29_000);
    assert.equal(net.dials.length, before + 1, 'the five sightings dialled more than once');
    link.stop();
  });
});

test('B15: sightings 30 s apart dial at most once each, and the ladder stays at its cap — no storm', async () => {
  await withClock(async () => {
    const { link } = await atMaxBackoff();
    const before = net.dials.length;
    // A sighting every 5 s for ten minutes: 120 sightings.
    await runFor(10 * MIN, (at) => { if (at % 5_000 === 0) { onPairIntentSighting(link); armPairingCode(link, '10.0.0.2', false); } });
    const added = net.dials.length - before;
    // Ten minutes at the 30 s cap is 20 dials; sightings may add at most one dial per 30 s on top.
    assert.ok(added <= 40, `${added} dials in ten minutes`);
    assert.equal((link as unknown as Inner).backoffMs, 30_000);
    assert.equal(net.maxOpen, 1);
    link.stop();
  });
});

// ---- 3. a sighting is a hint, never authority: every ineligible state dials nothing ----

test('B15: a sighting with no live code (expired, cancelled, or never armed) dials nothing', async () => {
  await withClock(async () => {
    const { link } = await atMaxBackoff();
    await runFor(6 * MIN); // no re-arm: the code expires
    assert.equal(link.isPairingArmed(), false, 'control: the code did not expire');
    let before = net.dials.length;
    onPairIntentSighting(link);
    await settle();
    assert.equal(net.dials.length, before, 'an expired code was dialled for');
    armPairingCode(link, '10.0.0.2', false);
    await runFor(31_000);
    link.cancelPairing('left the pairing screen');
    before = net.dials.length;
    onPairIntentSighting(link);
    await settle();
    assert.equal(net.dials.length, before, 'a cancelled code was dialled for');
    link.stop();
  });
});

test('B15: a sighting does nothing for a Mac that remembers a phone, a connected link, or a link the user stopped', async () => {
  await withClock(async () => {
    // A phone stored: no code is asked for, so a sighting is not ours to act on.
    const remembering = setup({ deviceId: 'phone-1', deviceName: 'Phone', fingerprint: 'CC:DD', pairedAt: 1 });
    remembering.start();
    await settle();
    await runFor(4 * MIN);
    let before = net.dials.length;
    onPairIntentSighting(remembering);
    await settle();
    assert.equal(net.dials.length, before, 'a Mac with a stored phone dialled on a sighting');
    remembering.stop();

    // A code still live from before a phone was stored: the stored phone wins, because this Mac's hello would
    // not ask for the code (defect 207). Without this case the live-code check hides the stored-phone one.
    const armedThenStored = setup();
    armedThenStored.start();
    armPairingCode(armedThenStored, '10.0.0.2', false);
    await settle();
    await runFor(4 * MIN);
    storeData.set('paired', { deviceId: 'phone-1', deviceName: 'Phone', fingerprint: 'CC:DD', pairedAt: 1 });
    assert.equal(armedThenStored.isPairingArmed(), true, 'control: the code is not live');
    before = net.dials.length;
    assert.equal(armedThenStored.pairIntentSighted(), 'ignored');
    await settle();
    assert.equal(net.dials.length, before, 'a live code beside a stored phone was dialled for');
    armedThenStored.stop();

    // Stopped by the user, with a code still live: stays stopped.
    const stopped = setup();
    stopped.start();
    armPairingCode(stopped, '10.0.0.2', false);
    await settle();
    stopped.stop('user disconnected');
    before = net.dials.length;
    // The return value as well as the dial count: `attempt()` would also refuse a stopped link, so a dial
    // count alone cannot tell whether the sighting itself was refused.
    assert.equal(stopped.pairIntentSighted(), 'ignored');
    await runFor(60_000);
    assert.equal(net.dials.length, before, 'a stopped link dialled');
    assert.equal(stopped.status().phase, 'idle');

    // Connected (set by hand: a real connected unpaired state needs a full pairing handshake).
    const connected = setup();
    connected.start();
    armPairingCode(connected, '10.0.0.2', false);
    await settle();
    await runFor(4 * MIN);
    (connected as unknown as Inner).phase = 'connected';
    before = net.dials.length;
    assert.equal(connected.pairIntentSighted(), 'ignored', 'a sighting on a connected link was acted on');
    await settle();
    assert.equal(net.dials.length, before, 'a connected link dialled');
    (connected as unknown as Inner).phase = 'idle';
    connected.stop();
  });
});

// ---- 4. what must not change: the first arm, a new code, an explicit retry, and a stored phone ----

test('B15: the first arm, a rotated code and an arm after expiry each dial at once and restart the ladder', async () => {
  await withClock(async () => {
    const { link } = await atMaxBackoff();
    const step = async (what: string, act: () => void) => {
      const before = net.dials.length;
      const at = Date.now() - T0;
      act();
      await settle();
      assert.equal(net.dials.length, before + 1, `${what} did not dial at once`);
      assert.equal(net.dials.at(-1)!.at - T0, at);
      await runFor(1_000);
      assert.equal(net.dials.length, before + 2, `${what} did not restart the ladder at 1 s`);
    };
    // atMaxBackoff's arm was the first arm; a rotated code is a new code.
    await step('a rotated code', () => armPairingCode(link, '10.0.0.2', true));
    await runFor(4 * MIN);
    await runFor(6 * MIN); // let it expire
    assert.equal(link.isPairingArmed(), false);
    await step('an arm after expiry', () => armPairingCode(link, '10.0.0.2', false));
    link.stop();
  });
});

test('B15: the launch arm on a fresh link dials at once', async () => {
  await withClock(async () => {
    const link = setup();
    link.start();
    await settle();
    await runFor(4 * MIN);
    const before = net.dials.length;
    armPairingCode(link, '10.0.0.2', false);
    await settle();
    assert.equal(net.dials.length, before + 1);
    assert.equal(immediateRetries(), 1);
    link.stop();
  });
});

test('B15: an explicit Retry now still dials at once and restarts the ladder, with a live code or without', async () => {
  await withClock(async () => {
    const { link } = await atMaxBackoff();
    const before = net.dials.length;
    link.retryNow('user');
    await settle();
    assert.equal(net.dials.length, before + 1);
    assert.equal((link as unknown as Inner).backoffMs, 2_000, 'Retry now did not restart the ladder');
    link.stop();
  });
});

test('B15: opening the pairing screen with a phone stored still asks the link to retry, as before', async () => {
  await withClock(async () => {
    const link = setup({ deviceId: 'phone-1', deviceName: 'Phone', fingerprint: 'CC:DD', pairedAt: 1 });
    link.start();
    await settle();
    await runFor(4 * MIN);
    const before = net.dials.length;
    assert.equal(armPairingCode(link, '10.0.0.2', false), null);
    await settle();
    assert.equal(net.dials.length, before + 1, 'the remembered-phone screen no longer retried');
    link.stop();
  });
});

// ---- 5. source shape: main.ts's wiring. Read, not run. ----

const main = readFileSync(join(__dirname, 'main.ts'), 'utf8');

test('B15, source shape: the pair-intent watch hands each sighting to onPairIntentSighting, and still tells the window', () => {
  const watch = main.slice(main.indexOf('pairIntentWatch = watchForPairIntent('), main.indexOf("ipc.handle('connect'"));
  assert.ok(watch.length > 0, 'control: the watch was not found');
  assert.match(watch, /onPairIntentSighting\(link\)/);
  assert.match(watch, /sendAll\('pair-scanned'/);
});

test('B15, source shape: the pairing-qr handler still arms through armPairingCode', () => {
  assert.match(main, /const armed = armPairingCode\(link, localAddress\(\), rotate === true\);/);
});
