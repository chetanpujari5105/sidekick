/*
 * Phase D, D3 on the Mac — `docs/phase-d-clip-image-test-plan.md` §2.3. An image goes to the phone only
 * when the live session's `negotiated()` holds `clip.image` ≥ 1, and without it the Mac says
 * *"Your phone's Sidekick can't receive images yet"* once per session.
 *
 * Driven through `ClipboardClient.pushImage`, the last hop every image send will take, with a fake link
 * that records every request — "not sent" is read off that record, not off a return value. The gate is
 * not stubbed. What this does not reach: the callers D6 adds (the watcher and the button); they reach the
 * gate through this method, and D6's tests will say so.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildClipImage, CLIP_IMAGE_NOT_NEGOTIATED, type ClipImagePayload } from '../shared/clipImage';
import { CLIP_IMAGE, MAC_EXT, macAdvertisement, negotiateAll } from '../shared/extensions';

const userData = mkdtempSync(join(tmpdir(), 'clip-gate-'));
const logLines: string[] = [];
const electron = {
  app: { getPath: () => userData, isPackaged: false },
  clipboard: { readText: () => '', writeText: () => {}, read: () => '', has: () => false, availableFormats: () => [] },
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

/** What the vc5 phone on the bench advertises (`Extensions.PHONE` at 5e5e783, plus its debug fs.blocks and webcam). */
const VC5_PHONE = { 'share.file': 1, 'share.ask': 1, 'fs.blocks': 1, webcam: 1 };

function fakeLink(negotiated: Record<string, number>, token = 'session-1') {
  const link = {
    token,
    negotiatedNow: negotiated,
    connected: true,
    sent: [] as Array<{ type: string; payload: Record<string, unknown> }>,
    isConnected: () => link.connected,
    negotiated: () => link.negotiatedNow,
    request: async (type: string, payload: Record<string, unknown>) => {
      link.sent.push({ type, payload });
      return { type: 'ack', payload: { applied: true } };
    },
  };
  return link;
}

function clientOn(link: ReturnType<typeof fakeLink>) {
  logLines.length = 0;
  return new ClipboardClient(() => link as never, () => {}, () => {}, { session: () => (link.connected ? link.token : null) });
}

function anImage(seed: number): ClipImagePayload {
  const built = buildClipImage({
    mime: 'image/png', width: 40, height: 30, data: new Uint8Array(200).fill(seed),
    thumb: { mime: 'image/jpeg', width: 40, height: 30, data: new Uint8Array(50).fill(seed) },
    atMs: seed, source: 'mac',
  });
  assert.ok(built.ok);
  return built.payload;
}

const sentences = () => logLines.filter((l) => l.includes('has not negotiated clip.image')).length;

test('D3: without clip.image negotiated nothing is sent, and the sentence comes once per session — two copies, one sentence', async () => {
  const link = fakeLink(negotiateAll(macAdvertisement(MAC_EXT), VC5_PHONE));
  assert.equal(link.negotiatedNow[CLIP_IMAGE], undefined, 'precondition: the vc5 phone negotiates no clip.image');
  const c = clientOn(link);

  const first = await c.pushImage(anImage(1));
  // A second, *different* image in the same session: keyed per image, this would speak again.
  const second = await c.pushImage(anImage(2));

  assert.deepEqual(link.sent, [], 'an image reached the wire without clip.image');
  assert.ok(!first.ok && first.reason === CLIP_IMAGE_NOT_NEGOTIATED && first.code === 'CLIP_IMAGE_NOT_NEGOTIATED');
  assert.ok(!second.ok && second.code === 'CLIP_IMAGE_NOT_NEGOTIATED_SAID', 'the sentence was repeated in one session');
  assert.equal(sentences(), 1);
});

test('D3: a reconnect is a new session, and it gets the sentence again', async () => {
  const link = fakeLink({ 'share.file': 1 }, 'session-1');
  const c = clientOn(link);
  await c.pushImage(anImage(1));
  link.token = 'session-2';
  const after = await c.pushImage(anImage(1));
  assert.ok(!after.ok && after.code === 'CLIP_IMAGE_NOT_NEGOTIATED', 'a new session did not get its sentence');
  assert.equal(sentences(), 2);
  assert.deepEqual(link.sent, []);
});

test('D3, control: with clip.image negotiated the image is sent as one clip.push of kind image', async () => {
  const link = fakeLink(negotiateAll(macAdvertisement(MAC_EXT), { ...VC5_PHONE, [CLIP_IMAGE]: 1 }));
  const result = await clientOn(link).pushImage(anImage(3));
  assert.ok(result.ok);
  assert.equal(link.sent.length, 1);
  assert.equal(link.sent[0]!.type, 'clip.push');
  assert.equal(link.sent[0]!.payload.kind, 'image');
  assert.equal(sentences(), 0);
});

test('D3: the version is read from clip.image only — webcam and fs.blocks negotiated do not open it', async () => {
  const link = fakeLink({ webcam: 1, 'fs.blocks': 1, 'share.file': 2 });
  const result = await clientOn(link).pushImage(anImage(4));
  assert.ok(!result.ok);
  assert.deepEqual(link.sent, []);
});

test('D3: disconnected, nothing is sent and the not-connected sentence is the answer, not the update one', async () => {
  const link = fakeLink({ [CLIP_IMAGE]: 1 });
  link.connected = false;
  const result = await clientOn(link).pushImage(anImage(5));
  assert.ok(!result.ok);
  assert.notEqual(result.reason, CLIP_IMAGE_NOT_NEGOTIATED);
  assert.deepEqual(link.sent, []);
});

test('D3: the log line names the image by kind and size, never by its data, thumbnail or digest', async () => {
  const image = anImage(6);
  const link = fakeLink({ [CLIP_IMAGE]: 1 });
  await clientOn(link).pushImage(image);
  const linkNo = fakeLink({});
  const c2 = clientOn(linkNo);
  await c2.pushImage(image);
  const written = logLines.join('\n');
  assert.match(written, /image\/png 40×30, 200 bytes/);
  assert.ok(!written.includes(image.data) && !written.includes(image.thumb.data), 'image bytes in the log');
  assert.ok(!written.includes(image.sha256.slice(0, 8)), 'a digest prefix in the log');
});
