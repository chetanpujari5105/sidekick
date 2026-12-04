/*
 * Row 12, B11 — the **image** offer's 10-minute TTL, through the real `ClipboardClient` (`onPush`,
 * `copyOffer`, `entries`) with `node:test`'s mock timers driving both `Date` and `setTimeout`. Until now
 * only the text offer's expiry was tested.
 *
 * There are three windows, and each takes a different code path:
 *   - at exactly the TTL, the offer is still good (`now <= expiresAtMs`);
 *   - from TTL + 1 ms to TTL + 49 ms it has expired but is not swept yet, so Copy meets `take` → `expired`;
 *   - from TTL + 50 ms the client's timer has swept it: withdrawn, the pane told, no Copy left to press.
 *
 * Electron's clipboard is a double, so "nothing was written" is a list of writes. The image is synthetic.
 */
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildClipImage } from '../shared/clipImage';
import '../shared/clipLink';
import '../renderer/clipboard';

const pb = { text: 'what the Mac had', writes: [] as string[] };
const userData = mkdtempSync(join(tmpdir(), 'clip-expiry-'));
const electron = {
  app: { getPath: () => userData, isPackaged: false },
  clipboard: {
    readText: () => pb.text,
    writeText: (t: string) => { pb.writes.push(`text:${t.length}`); pb.text = t; },
    writeBuffer: (type: string) => { pb.writes.push(`buffer:${type}`); pb.text = ''; },
    read: () => '', has: () => false, availableFormats: () => [],
  },
};
const moduleWithLoad = Module as unknown as { _load: (r: string, ...rest: unknown[]) => unknown };
const realLoad = moduleWithLoad._load;
moduleWithLoad._load = function (r: string, ...rest: unknown[]) {
  if (r === 'electron') return electron;
  return realLoad.call(this, r, ...rest);
};
const realLog = console.log;
const realWarn = console.warn;
console.log = () => {};
console.warn = () => {};
process.on('exit', () => { console.log = realLog; console.warn = realWarn; });

/* eslint-disable @typescript-eslint/no-require-imports */
const { ClipboardClient } = require('./clipboard') as typeof import('./clipboard');
const { OFFER_TTL_MS, offerRefusalText } = require('./clipOffers') as typeof import('./clipOffers');
/* eslint-enable @typescript-eslint/no-require-imports */
const row = globalThis as unknown as { clipRowText(e: Record<string, unknown>): { body: string; muted: boolean } };

const SWEEP_AFTER_MS = OFFER_TTL_MS + 50;

function phoneImage(seed: number): Record<string, unknown> {
  const data = new Uint8Array(3000).map((_, i) => (i * seed) % 251);
  const built = buildClipImage({
    mime: 'image/png', width: 64, height: 48, data,
    thumb: { mime: 'image/jpeg', width: 64, height: 48, data: new Uint8Array(60).fill(9) },
    atMs: 7, source: 'phone',
  });
  assert.ok(built.ok);
  return { ...built.payload, origin: 'manual' } as unknown as Record<string, unknown>;
}

/** Runs [body] with `Date` and `setTimeout` mocked; always restores the real ones. */
async function withClock(body: () => void | Promise<void>): Promise<void> {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_800_000_000_000 });
  try {
    await body();
  } finally {
    mock.timers.reset();
  }
}

function rig() {
  pb.text = 'what the Mac had';
  pb.writes.length = 0;
  const gone: string[] = [];
  let changed = 0;
  const link = {
    isConnected: () => true, token: () => 'session-1', negotiated: () => ({ 'clip.image': 1 }),
    reply: () => {}, replyError: () => {},
    request: async () => ({ payload: { applied: true } }),
  };
  const c = new ClipboardClient(() => link as never, () => {}, () => { changed += 1; }, {
    session: () => 'session-1',
    hooks: { offered: () => {}, gone: (id: string) => gone.push(id) },
    syncImages: () => false,
  });
  const offerRow = (id: string) => c.entries().find((e) => e.offerId === id)!;
  return { c, gone, changed: () => changed, offerRow };
}

test('B11: at exactly 10 minutes the image offer is still good — Copy writes it', async () => {
  await withClock(() => {
    const r = rig();
    r.c.onPush(phoneImage(3), 'p1');
    const id = r.c.entries()[0]!.offerId!;
    mock.timers.tick(OFFER_TTL_MS);
    assert.equal(r.offerRow(id).offerPending, true, 'the offer ended before its 10 minutes were up');
    assert.ok(r.c.copyOffer(id).ok);
    assert.deepEqual(pb.writes, ['buffer:public.png']);
  });
});

test('B11: just past 10 minutes, before the sweep, Copy is refused as expired — nothing written, the offer withdrawn', async () => {
  await withClock(() => {
    const r = rig();
    r.c.onPush(phoneImage(4), 'p1');
    const id = r.c.entries()[0]!.offerId!;
    mock.timers.tick(OFFER_TTL_MS + 1);
    assert.equal(r.offerRow(id).offerPending, false, 'an expired offer still reads as pending');
    assert.equal(r.gone.length, 0, 'control: the sweep has not run yet, so this is the take path');
    const copied = r.c.copyOffer(id);
    assert.ok(!copied.ok);
    assert.equal(copied.reason, offerRefusalText('expired'));
    assert.equal(copied.reason, 'That offer expired after 10 minutes. Nothing was copied.');
    assert.deepEqual(pb.writes, [], 'an expired image offer reached the pasteboard');
    assert.deepEqual(r.gone, [id], 'the refused offer was not withdrawn');
    assert.equal(r.c.copyOffer(id).ok, false);
    assert.deepEqual(pb.writes, []);
  });
});

test('B11: the sweep at 10 minutes + 50 ms withdraws the image offer, tells the pane, and touches nothing', async () => {
  await withClock(() => {
    const r = rig();
    r.c.onPush(phoneImage(5), 'p1');
    const id = r.c.entries()[0]!.offerId!;
    const changedBefore = r.changed();
    mock.timers.tick(SWEEP_AFTER_MS - 1);
    assert.equal(r.gone.length, 0, 'swept early');
    mock.timers.tick(1);
    assert.deepEqual(r.gone, [id], 'the sweep did not withdraw the image offer');
    assert.equal(r.changed(), changedBefore + 1, 'the pane was not told the offer ended');
    const ended = r.offerRow(id);
    assert.equal(ended.offerPending, false);
    assert.deepEqual(row.clipRowText(ended as unknown as Record<string, unknown>), {
      body: 'Image · 64 × 48 · 3 KB — the offer ended; nothing was copied.',
      muted: true,
    });
    assert.deepEqual(pb.writes, [], 'expiry touched the pasteboard');
    // After the sweep the pane draws no Copy (the row is not pending). A Copy that races the redraw meets the
    // generic sentence, because the slot no longer owns the id. Pinned as it is; text offers share it.
    const late = r.c.copyOffer(id);
    assert.ok(!late.ok);
    assert.equal(late.reason, offerRefusalText('unknown'));
    assert.deepEqual(pb.writes, []);
  });
});

test('B11: a second image at 9 minutes replaces the first, and the first offer\'s timer does not take the second', async () => {
  await withClock(() => {
    const r = rig();
    r.c.onPush(phoneImage(6), 'p1');
    const first = r.c.entries()[0]!.offerId!;
    mock.timers.tick(9 * 60 * 1000);
    r.c.onPush(phoneImage(7), 'p2');
    const second = r.c.entries()[0]!.offerId!;
    assert.notEqual(second, first);
    assert.deepEqual(r.gone, [first], 'the replaced offer was not withdrawn');
    mock.timers.tick(SWEEP_AFTER_MS - 9 * 60 * 1000);
    assert.deepEqual(r.gone, [first], 'the first offer\'s timer withdrew the second');
    assert.equal(r.offerRow(second).offerPending, true);
    mock.timers.tick(9 * 60 * 1000);
    assert.deepEqual(r.gone, [first, second], 'the second offer was not swept at its own 10 minutes');
    assert.deepEqual(pb.writes, []);
  });
});
