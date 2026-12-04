/*
 * Row 3, phase 1 (B12) — **a measurement harness, not a rule.** It counts what the Mac's main process
 * does per simulated hour in three states, through the real `LinkClient`, the real `armPairingCode` and the
 * real `ClipboardWatcher`, with `node:test`'s mock `Date`, `setTimeout` and `setInterval`. The asserted
 * numbers are the **phase-1 baseline** recorded in `docs/spikes/row-3-background.md`: a change that moves
 * one is not wrong, it is a change to the baseline, and the spike's table moves with it.
 *
 * No network and no process: `node:tls` is stubbed (a dial fails at once with `ENETUNREACH`, or completes
 * against a fake phone that answers `hello` and `ping`), and `node:child_process` is stubbed so `readRoute`
 * spawns no `/sbin/route`. Candidates are passed in, so no mDNS browse runs.
 *
 * **What this cannot see, and what that does to the numbers.** A dial here fails in zero simulated time;
 * a real round adds the route lookup, a 2 s mDNS browse and the TCP time. So rounds per hour here are an
 * **upper bound**. The renderer's timers (the 60 s QR re-arm, the 15 s log tail, the 1 s HUD) are not in
 * this process: the re-arm is driven here by calling the real `armPairingCode` every 60 s as a named input,
 * and the other two are counted from code in the spike. The phone's side is from code only.
 */
import { test, mock, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { EventEmitter } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';

const userData = mkdtempSync(join(tmpdir(), 'bg-cost-'));
const storeData = new Map<string, unknown>();

/** What the fake network did, counted at the boundary the stimulus crosses. */
const net = { dials: 0, macFrames: new Map<string, number>(), phoneFrames: new Map<string, number>(), mode: 'unreachable' as 'unreachable' | 'phone' };
const bump = (m: Map<string, number>, k: string) => m.set(k, (m.get(k) ?? 0) + 1);

const PHONE_DER = Buffer.from('a synthetic phone certificate, never parsed');
const PHONE_FP = (createHash('sha256').update(PHONE_DER).digest('hex').match(/../g) ?? []).join(':').toUpperCase();

function frame(obj: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  const head = Buffer.alloc(4);
  head.writeUInt32BE(body.length, 0);
  return Buffer.concat([head, body]);
}

/** A TLS socket double. `unreachable`: errors on the next tick. `phone`: completes and answers like a phone. */
function fakeTlsConnect(): EventEmitter {
  net.dials += 1;
  const s = new EventEmitter() as EventEmitter & Record<string, unknown>;
  let inbox = Buffer.alloc(0);
  s.destroyed = false;
  s.setTimeout = () => s;
  s.setNoDelay = () => s;
  s.destroy = () => { s.destroyed = true; return s; };
  s.end = () => { s.destroyed = true; return s; };
  s.getPeerX509Certificate = () => ({ raw: PHONE_DER });
  s.write = (chunk: Buffer) => {
    inbox = Buffer.concat([inbox, Buffer.from(chunk)]);
    while (inbox.length >= 4 && inbox.length >= 4 + inbox.readUInt32BE(0)) {
      const len = inbox.readUInt32BE(0);
      const env = JSON.parse(inbox.subarray(4, 4 + len).toString('utf8')) as { id: string; type: string };
      inbox = inbox.subarray(4 + len);
      bump(net.macFrames, env.type);
      const answer = env.type === 'hello'
        ? { v: 1, id: env.id, type: 'hello.ack', ts: 0, payload: { protocolVersion: 1, sessionToken: 'session-1', deviceName: 'Phone', capabilities: [] } }
        : env.type === 'ping' ? { v: 1, id: env.id, type: 'pong', ts: 0, payload: { monoUs: 1 } } : null;
      if (answer) {
        bump(net.phoneFrames, answer.type);
        process.nextTick(() => s.emit('data', frame(answer)));
      }
    }
    return true;
  };
  process.nextTick(() => {
    if (net.mode === 'unreachable') {
      s.emit('error', Object.assign(new Error('connect ENETUNREACH 10.0.0.9:42501'), { code: 'ENETUNREACH' }));
    } else {
      s.emit('connect');
      s.emit('secureConnect');
    }
  });
  return s;
}

const fakeExecFile = Object.assign(() => undefined, {
  [promisify.custom]: async () => ({ stdout: '   gateway: 10.0.0.9\n', stderr: '' }),
});

const moduleWithLoad = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
const realLoad = moduleWithLoad._load;
moduleWithLoad._load = function (request: string, ...rest: unknown[]) {
  if (request === 'electron') {
    return {
      app: { getPath: () => userData, isPackaged: false, getName: () => 'test', getVersion: () => '0.0.0-test' },
      safeStorage: {}, ipcMain: { on: () => {}, handle: () => {} },
      clipboard: { readText: () => clipText.value, has: () => false, read: () => '', availableFormats: () => [] },
    };
  }
  if (request === 'electron-store') {
    return class {
      constructor(opts?: { defaults?: Record<string, unknown> }) {
        for (const [k, v] of Object.entries(opts?.defaults ?? {})) if (!storeData.has(k)) storeData.set(k, v);
      }
      get(key: string) { return storeData.get(key); }
      set(key: string, value: unknown) { storeData.set(key, value); }
      delete(key: string) { storeData.delete(key); }
    };
  }
  if (request === 'node:tls' || request === 'tls') {
    const real = realLoad.call(this, request, ...rest) as Record<string, unknown>;
    return { ...real, connect: fakeTlsConnect };
  }
  if (request === 'node:child_process' || request === 'child_process') {
    const real = realLoad.call(this, request, ...rest) as Record<string, unknown>;
    return { ...real, execFile: fakeExecFile };
  }
  return realLoad.call(this, request, ...rest);
};
const clipText = { value: 'something the person copied an hour ago' };

/** Every line the logger writes goes through `console.log` first (`logger.ts`). */
const lines: string[] = [];
const realLog = console.log;
console.log = (...a: unknown[]) => { lines.push(a.map(String).join(' ')); };
process.on('exit', () => { console.log = realLog; });

/* eslint-disable @typescript-eslint/no-require-imports */
const { LinkClient } = require('./link') as typeof import('./link');
const { armPairingCode } = require('./pairingArm') as typeof import('./pairingArm');
const { ClipboardWatcher } = require('./clipboardWatcher') as typeof import('./clipboardWatcher');
/* eslint-enable @typescript-eslint/no-require-imports */

const ID = { certPem: '', keyPem: '', fingerprint: 'AA:BB', deviceName: 'Mac' };
const HOUR_MS = 60 * 60 * 1000;
const STEP_MS = 250;

/** Moves the mocked clock one step at a time and lets the promise chains each step started settle. */
async function runFor(ms: number, each?: (atMs: number) => void): Promise<number> {
  let at = 0;
  while (at < ms) {
    mock.timers.tick(STEP_MS);
    at += STEP_MS;
    each?.(at);
    for (let i = 0; i < 4; i++) await new Promise<void>((r) => setImmediate(r));
  }
  return at;
}

/** Log lines by `level [tag] shape`, numbers folded, so a table can be read off it. */
function shapes(): Map<string, number> {
  const out = new Map<string, number>();
  for (const l of lines) {
    const m = / ([IWE]) \[([^\]]+)\] (.*)$/.exec(l);
    if (!m) continue;
    const words = m[3]!.replace(/[0-9a-f:.]{6,}|\d+/gi, 'N').split(' ').slice(0, 4).join(' ');
    bump(out, `${m[1]} [${m[2]}] ${words}`);
  }
  return out;
}

function reset(): void {
  lines.length = 0;
  net.dials = 0;
  net.macFrames.clear();
  net.phoneFrames.clear();
  storeData.set('paired', null);
}

function report(t: TestContext, title: string, reachedMs: number, extra: Record<string, number>): void {
  t.diagnostic(`${title}: simulated ${reachedMs / 60_000} min; ${lines.length} log lines; ${net.dials} dials; ` +
    `Mac frames ${JSON.stringify(Object.fromEntries(net.macFrames))}; phone frames ${JSON.stringify(Object.fromEntries(net.phoneFrames))}; ` +
    JSON.stringify(extra));
  for (const [shape, n] of [...shapes()].sort((a, b) => b[1] - a[1])) t.diagnostic(`  ${n}× ${shape}`);
}

async function withClock<T>(body: () => Promise<T>): Promise<T> {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_800_000_000_000 });
  try {
    return await body();
  } finally {
    mock.timers.reset();
  }
}

test('row 3 baseline A: an unpaired Mac with no pairing screen redials an unreachable phone — 124 dials and 496 lines in an hour (upper bound)', async (t) => {
  reset();
  net.mode = 'unreachable';
  const r = await withClock(async () => {
    const link = new LinkClient(ID as never, () => false, () => ({}), {
      candidates: async function* () { yield { host: '10.0.0.9', port: 42501, via: 'last-known' as const }; },
    });
    link.start();
    const reached = await runFor(HOUR_MS);
    link.stop();
    return reached;
  });
  report(t, 'A unpaired, no re-arm', r, {});
  assert.equal(r, HOUR_MS, 'the clock did not reach an hour');
  // 0, 1, 3, 7, 15 s (the 1-2-4-8-16 ladder), then every 30 s from 31 s: 5 + 119.
  assert.equal(net.dials, 124);
  assert.equal(lines.length, 496, 'four lines a round: Trying, failed, No phone answered, Retrying');
  assert.equal(net.macFrames.size, 0, 'an unreachable phone was sent a frame');
});

test('row 3 baseline B: the same Mac with its pairing screen\'s 60 s re-arm — 128 dials and 513 lines in an hour (upper bound; 361 and 1,504 before B15)', async (t) => {
  reset();
  net.mode = 'unreachable';
  let arms = 0;
  const r = await withClock(async () => {
    const link = new LinkClient(ID as never, () => false, () => ({}), {
      candidates: async function* () { yield { host: '10.0.0.9', port: 42501, via: 'last-known' as const }; },
    });
    link.start();
    // The renderer's `setInterval(keepPairingArmed, 60_000)` (`renderer.ts`), driven here as an input: it is
    // in another process. Each call is the real `armPairingCode`. Before B15 every call ended in `retryNow`, which
    // reset the backoff to 1 s; since B15 only an arm that makes a new code does (here, the first one at 60 s).
    const reached = await runFor(HOUR_MS, (at) => {
      if (at % 60_000 === 0) { arms += 1; armPairingCode(link, '10.0.0.2', false); }
    });
    link.stop();
    return reached;
  });
  report(t, 'B unpaired, re-armed every 60 s', r, { arms });
  assert.equal(r, HOUR_MS);
  assert.equal(arms, 60);
  // B15. Before: every arm restarted the 1-2-4-8-16 ladder, 6 dials a minute, 361 an hour (mutation M1 below
  // restores that and reads 361 again). Now: the first arm at 60 s makes the code, so it retries at once and
  // restarts the ladder once; the 59 refreshes of that same code change nothing a phone could act on and leave
  // the ladder at its 30 s cap. Read from the run: 128 dials (A's 124 plus the one restart's extra 4), and
  // 128 × 4 lines plus the first arm's single Immediate retry line.
  assert.equal(net.dials, 128);
  assert.equal(lines.length, 128 * 4 + 1, 'four lines a round, plus one Immediate retry line for the first arm only');
  assert.ok(net.dials < 1.1 * 124, 'the re-arm still multiplies the dial rate');
});

test('row 3 baseline C: a paired, idle, connected Mac — 720 pings, 720 pongs, and no log line after the handshake', async (t) => {
  reset();
  net.mode = 'phone';
  storeData.set('paired', { deviceId: 'phone-1', fingerprint: PHONE_FP, name: 'Phone', pairing: 2 });
  let statuses = 0;
  let statusesBeforeStop = 0;
  let afterHandshake = 0;
  const r = await withClock(async () => {
    const link = new LinkClient(ID as never, () => false, () => ({}), {
      candidates: async function* () { yield { host: '10.0.0.9', port: 42501, via: 'last-known' as const }; },
    });
    link.on('status', () => { statuses += 1; });
    link.start();
    for (let i = 0; i < 8; i++) await new Promise<void>((res) => setImmediate(res));
    assert.equal(link.isConnected(), true, 'control: the fake phone did not complete the handshake');
    afterHandshake = lines.length;
    statuses = 0;
    const reached = await runFor(HOUR_MS);
    statusesBeforeStop = statuses;
    link.stop();
    return reached;
  });
  const idleLines = lines.length - afterHandshake;
  report(t, 'C paired idle', r, { statusEvents: statuses, statusesBeforeStop, handshakeLines: afterHandshake, idleLines });
  assert.equal(r, HOUR_MS);
  assert.equal(net.dials, 1, 'a connected Mac dialled again');
  assert.equal(net.macFrames.get('ping'), 720, 'one ping every 5 s');
  assert.equal(net.phoneFrames.get('pong'), 720);
  assert.equal(idleLines, 1, 'an idle hour wrote lines — only the stop line is expected');
  assert.equal(statusesBeforeStop, 720, 'a status event reaches the renderer once per pong');
});

test('row 3 baseline C, clipboard: the watcher reads this Mac\'s clipboard 7,200 times an idle hour and writes no line', async (t) => {
  reset();
  let reads = 0;
  const real = clipText.value;
  // The watcher times its own read with the real `hrtime` and stretches the interval past 5 ms. Pinned to zero so
  // a stub read on a loaded machine cannot move the count; the baseline is the 500 ms floor a cheap clip gets.
  const realHr = process.hrtime.bigint;
  process.hrtime.bigint = () => 0n;
  let r = 0;
  try {
    r = await withClock(async () => {
      const watcher = new ClipboardWatcher(() => true, async () => { reads += 1; return { ok: false, reason: 'unchanged' }; });
      watcher.start();
      const reached = await runFor(HOUR_MS);
      watcher.stop();
      return reached;
    });
  } finally {
    process.hrtime.bigint = realHr;
    clipText.value = real;
  }
  t.diagnostic(`C clipboard: simulated ${r / 60_000} min; ${reads} send attempts past the read; ${lines.length} log lines`);
  for (const [shape, n] of shapes()) t.diagnostic(`  ${n}× ${shape}`);
  assert.equal(r, HOUR_MS);
  assert.equal(reads, 7200, 'one read every 500 ms on a cheap clipboard');
  const perPoll = lines.filter((l) => l.includes('[clipboard]') && !/Watching this Mac|Stopped watching/.test(l));
  assert.deepEqual(perPoll, [], 'an unchanged clipboard was logged');
  assert.equal(lines.length, 2, 'control: the start and stop lines were not seen, so the absence above reads nothing');
});
