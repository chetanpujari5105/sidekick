/*
 * Phase D, D2 — unknown kinds never crash and are never lost (`docs/phase-d-clip-image-test-plan.md` §2.2,
 * the owner's second note). Driven through the real `ClipboardClient` with Electron's clipboard stubbed as
 * an observable pasteboard, and on into the renderer's own row rule — the code the pane draws with, not a
 * copy of it. "Not applied" is read off the pasteboard double's recorded writes, never off a return value.
 *
 * What this cannot reach: the browser decoding a thumbnail. `clipboardView.test.ts` fires the `error`
 * event the browser would fire; whether a real Chromium fires it for a given broken JPEG is unmeasured.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import '../shared/clipLink';
import '../renderer/clipboard';

const pasteboard = { text: 'what the person copied on the Mac', writes: [] as string[] };
const logLines: string[] = [];
const userData = mkdtempSync(join(tmpdir(), 'clip-kind-'));
const electron = {
  app: { getPath: () => userData, isPackaged: false },
  clipboard: {
    readText: () => pasteboard.text,
    writeText: (t: string) => {
      pasteboard.writes.push(t);
      pasteboard.text = t;
    },
    read: () => '',
    has: () => false,
    availableFormats: () => [],
  },
};
const moduleWithLoad = Module as unknown as { _load: (r: string, ...rest: unknown[]) => unknown };
const realLoad = moduleWithLoad._load;
moduleWithLoad._load = function (r: string, ...rest: unknown[]) {
  if (r === 'electron') return electron;
  return realLoad.call(this, r, ...rest);
};
const realLog = console.log;
console.log = (...args: unknown[]) => logLines.push(args.map(String).join(' '));
process.on('exit', () => { console.log = realLog; });

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { ClipboardClient } = require('./clipboard') as typeof import('./clipboard');

const row = (globalThis as Record<string, unknown>) as unknown as {
  clipRowText(entry: Record<string, unknown>): { body: string; muted: boolean };
};

function client(link: unknown = null) {
  pasteboard.text = 'what the person copied on the Mac';
  pasteboard.writes.length = 0;
  logLines.length = 0;
  const c = new ClipboardClient(() => link as never, () => {});
  return c;
}

/** A thumbnail `clipImageMeta` allows: JPEG, inside 256 px, a few real bytes of base64. */
const THUMB = { mime: 'image/jpeg', width: 256, height: 144, data: Buffer.from('not really a jpeg').toString('base64') };
const IMAGE_BYTES = Buffer.alloc(3000, 7);
const IMAGE_DATA = IMAGE_BYTES.toString('base64');
// The real digest: from D4 the receiver checks it, so a placeholder would make every image here "damaged".
const IMAGE_SHA = createHash('sha256').update(IMAGE_BYTES).digest('hex');
const image = (extra: Record<string, unknown> = {}) => ({
  kind: 'image', mime: 'image/png', width: 1920, height: 1080, bytes: 3000,
  sha256: IMAGE_SHA, data: IMAGE_DATA, thumb: THUMB, atMs: 5, source: 'phone', origin: 'clipboard', ...extra,
});

test('D2: an image or an unknown kind arriving as an APPLY is kept, muted, never empty text, and never written', () => {
  for (const payload of [image(), { kind: 'hologram', atMs: 9, source: 'phone', origin: 'clipboard' }]) {
    const c = client();
    c.onPush(payload);
    assert.deepEqual(pasteboard.writes, [], `${payload.kind} reached the pasteboard`);
    // The guard that ran — read off the line the code wrote, not inferred. From D9 an image never reaches
    // `receive`: it is offered, and with no session (no link here) kept without an offer.
    const line = payload.kind === 'image'
      ? 'An image from the phone (origin clipboard, image/png 1920×1080, 3000 bytes) was kept, not offered: no session to bind it to'
      : `A ${payload.kind} entry arrived and there was nothing to apply`;
    assert.ok(logLines.some((l) => l.includes(line)), `${payload.kind}: the no-apply guard did not run`);
    const held = c.entries();
    assert.equal(held.length, 1, `${payload.kind} was dropped from the history`);
    assert.equal(held[0]!.kind, payload.kind);
    const drawn = row.clipRowText(held[0] as unknown as Record<string, unknown>);
    assert.equal(drawn.muted, true, `${payload.kind} drew as an ordinary row`);
    assert.notEqual(drawn.body.trim(), '', `${payload.kind} drew as empty text`);
  }
});

test('D2, control: a text APPLY through the same path is written and draws its text', () => {
  const c = client();
  c.onPush({ kind: 'text', text: 'hello from the phone', atMs: 1, source: 'phone', origin: 'clipboard' });
  assert.deepEqual(pasteboard.writes, ['hello from the phone']);
  const drawn = row.clipRowText(c.entries()[0] as unknown as Record<string, unknown>);
  assert.deepEqual(drawn, { body: 'hello from the phone', muted: false });
});

test('D2: an arriving image keeps its dimensions and a drawable thumbnail, and never its data', () => {
  const c = client();
  c.onPush(image());
  const held = c.entries()[0]!;
  assert.equal(held.image?.thumbUrl, `data:image/jpeg;base64,${THUMB.data}`);
  assert.equal(held.image?.width, 1920);
  assert.equal(held.image?.bytes, 3000);
  assert.ok(!JSON.stringify(held).includes(IMAGE_DATA), 'the image data was kept in the history');
  assert.match(row.clipRowText(held as unknown as Record<string, unknown>).body, /1920 × 1080/);
});

test('D2: a thumbnail the rule refuses leaves the entry in the list with no thumbnail to draw', () => {
  const bad = [
    { ...THUMB, mime: 'image/gif' },
    { ...THUMB, data: 'not base64!' },
    { ...THUMB, width: 257 },
    { ...THUMB, data: Buffer.alloc(32 * 1024 + 1).toString('base64') },
    null,
  ];
  for (const thumb of bad) {
    const c = client();
    c.onPush(image({ thumb }));
    const held = c.entries();
    assert.equal(held.length, 1, `thumb ${JSON.stringify(thumb)?.slice(0, 40)} dropped the entry`);
    assert.equal(held[0]!.image?.thumbUrl, null, `thumb ${JSON.stringify(thumb)?.slice(0, 40)} was allowed`);
    // D4: a bad thumbnail is not a damaged image — the plain icon, not the damaged sentence.
    assert.equal(held[0]!.image?.damaged, undefined, `thumb ${JSON.stringify(thumb)?.slice(0, 40)} made the image "damaged"`);
  }
});

test('D2: a clip.history frame holding images and an unknown kind parses, drops data, and keeps every entry', async () => {
  const frame = {
    entries: [
      { kind: 'text', text: 'one', atMs: 3, source: 'phone' },
      // A buggy phone that sends `data` in a history frame anyway.
      image({ origin: undefined }),
      image({ thumb: { mime: 'image/webp', width: 10, height: 10, data: 'AAAA' }, data: undefined }),
      { kind: 'hologram', atMs: 1, source: 'phone' },
      null,
    ],
    hasMore: false,
  };
  const link = { isConnected: () => true, request: async () => ({ type: 'clip.history', payload: frame }) };
  const result = await client(link).phoneHistory();
  assert.ok(result.ok, 'the frame did not parse');
  const kinds = result.data.map((e) => e.kind);
  assert.deepEqual(kinds, ['text', 'image', 'image', 'hologram'], 'an entry was lost or a non-object kept');
  assert.ok(!JSON.stringify(result.data).includes(IMAGE_DATA), 'image data reached the renderer');
  assert.equal(result.data[1]!.image?.thumbUrl, `data:image/jpeg;base64,${THUMB.data}`);
  assert.equal(result.data[2]!.image?.thumbUrl, null, 'a webp thumbnail was allowed');
  for (const entry of result.data) {
    assert.notEqual(row.clipRowText(entry as unknown as Record<string, unknown>).body.trim(), '');
  }
});

/** A live, negotiated session that counts every answer it is asked to send — B11. */
function liveLink() {
  const wire: Array<{ id: string; type: string }> = [];
  return {
    wire,
    link: {
      isConnected: () => true, token: () => 'session-1', negotiated: () => ({ 'clip.image': 1 }),
      reply: (id: string) => wire.push({ id, type: 'ack' }),
      replyError: (id: string) => wire.push({ id, type: 'error' }),
      request: async () => ({ payload: {} }),
    },
  };
}

test('B11: an unknown kind carrying text, on a live negotiated session with a request id, is not written, not offered and not answered — whatever its origin', () => {
  for (const kind of ['hologram', 'IMAGE', 'Text', 'displaced']) {
    for (const origin of ['clipboard', 'selection', 'manual', undefined]) {
      const l = liveLink();
      const c = client(l.link);
      const payload: Record<string, unknown> = { kind, text: 'words a newer phone sent', atMs: 3, source: 'phone' };
      if (origin !== undefined) payload.origin = origin;
      c.onPush(payload, `req-${kind}-${String(origin)}`);
      const at = `${kind} / origin ${String(origin)}`;
      assert.deepEqual(pasteboard.writes, [], `${at} reached the pasteboard`);
      assert.deepEqual(l.wire, [], `${at} was answered — only an image push is`);
      const held = c.entries();
      assert.equal(held.length, 1, `${at} was dropped or doubled`);
      assert.ok(!held[0]!.offerId, `${at} was offered as if it were text`);
    }
  }
  // Control: a text selection on the same rig IS offered, so "not offered" above is about the kind.
  const l = liveLink();
  const c = client(l.link);
  c.onPush({ kind: 'text', text: 'a selection', origin: 'selection', atMs: 3 }, 'req-text');
  assert.ok(c.entries()[0]!.offerId, 'control: a text selection was not offered');
});

test('B11: a phone push claiming kind "displaced" is not drawn as this Mac\'s own replaced clipboard, and gets no Restore', () => {
  const c = client(liveLink().link);
  c.onPush({ kind: 'displaced', text: 'not this Mac\'s clipboard', atMs: 3, source: 'phone', origin: 'clipboard' }, 'r1');
  const held = c.entries()[0]!;
  assert.ok(!held.id, 'a phone row was given a Restore handle');
  assert.deepEqual(
    row.clipRowText(held as unknown as Record<string, unknown>),
    { body: 'This Mac can’t show a “displaced (from the phone)” entry yet.', muted: true },
    'a phone entry was drawn as what this Mac\'s clipboard held',
  );
  assert.equal(held.text, undefined, 'a non-text phone row kept its text');
  assert.equal(c.restore('anything').ok, false);
  assert.deepEqual(pasteboard.writes, []);
});

test('B11: an unknown kind\'s text does not evict a real row with the same text — the Restore row survives', () => {
  const c = client(liveLink().link);
  // A real arrival: applied, and what it replaced kept as a displaced row with Restore.
  c.onPush({ kind: 'text', text: 'from the phone', atMs: 1, source: 'phone', origin: 'clipboard' });
  const displaced = c.entries().find((e) => e.kind === 'displaced');
  assert.ok(displaced?.id, 'control: the real arrival did not keep a displaced row');
  c.onPush({ kind: 'hologram', text: 'what the person copied on the Mac', atMs: 2, source: 'phone', origin: 'clipboard' }, 'r2');
  assert.ok(c.entries().some((e) => e.kind === 'displaced' && e.id === displaced!.id), 'an unknown kind\'s text evicted the Restore row');
});
