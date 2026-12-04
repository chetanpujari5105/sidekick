import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { MAC_EXT, SHARE_FILE, negotiate, negotiateAll, parseExt } from './extensions';

/** The same cases the phone's ExtensionsTest reads — one fixture, two parsers held to it. */
const fixture = JSON.parse(
  readFileSync(join(__dirname, '..', '..', '..', 'docs', 'fixtures', 'ext-negotiation.json'), 'utf8'),
) as {
  parse: { why: string; raw: unknown; out: Record<string, number> }[];
  negotiate: { why: string; mine: Record<string, number>; theirs: Record<string, number>; out: number | null }[];
};

test('the fixture was read (control)', () => {
  assert.ok(fixture.parse.length >= 10);
  assert.ok(fixture.negotiate.length >= 4);
});

test('every parse case from the shared fixture', () => {
  for (const c of fixture.parse) {
    // `{"absent": true}` models the key being missing entirely.
    const raw =
      c.raw !== null && typeof c.raw === 'object' && !Array.isArray(c.raw) && Object.keys(c.raw).length === 1 && 'absent' in c.raw
        ? undefined
        : c.raw;
    assert.deepEqual(parseExt(raw), c.out, c.why);
  }
});

test('every negotiate case from the shared fixture', () => {
  for (const c of fixture.negotiate) {
    assert.equal(negotiate(c.mine, c.theirs, SHARE_FILE), c.out, c.why);
  }
});

test('this Mac advertises share.file 1, and negotiateAll keeps only what both advertise', () => {
  assert.deepEqual({ ...MAC_EXT }, { 'share.file': 1 });
  assert.deepEqual(negotiateAll(MAC_EXT, { 'share.file': 3, other: 1 }), { 'share.file': 1 });
  assert.deepEqual(negotiateAll(MAC_EXT, {}), {});
  assert.deepEqual(negotiateAll({}, { 'share.file': 1 }), {});
});

test('share.file 3 negotiates by the same min rule — 3+3 is 3, 3+2 and 2+3 are 2 (fixtures only; nothing advertises 3)', () => {
  assert.equal(negotiate({ 'share.file': 3 }, { 'share.file': 3 }, 'share.file'), 3);
  assert.equal(negotiate({ 'share.file': 3 }, { 'share.file': 2 }, 'share.file'), 2);
  assert.equal(negotiate({ 'share.file': 2 }, { 'share.file': 3 }, 'share.file'), 2);
});

test('D3: every Mac advertisement carries clip.image 1 beside the keys its planners chose', async () => {
  const { macAdvertisement, CLIP_IMAGE } = await import('./extensions');
  const share = { 'share.file': 2, 'share.ask': 1 };
  const files = { 'fs.blocks': 1 };
  const webcam = { webcam: 1 };
  assert.deepEqual({ ...macAdvertisement(share, files, webcam) }, { ...share, ...files, ...webcam, [CLIP_IMAGE]: 1 });
  assert.deepEqual({ ...macAdvertisement(MAC_EXT) }, { 'share.file': 1, [CLIP_IMAGE]: 1 });
});

test('D3: clip.image negotiates only when both sides advertise it — the vc5 phone does not', async () => {
  const { macAdvertisement, clipImageNegotiated, CLIP_IMAGE } = await import('./extensions');
  const vc5 = { 'share.file': 1, 'share.ask': 1, 'fs.blocks': 1, webcam: 1 };
  assert.equal(clipImageNegotiated(negotiateAll(macAdvertisement(MAC_EXT), vc5)), false);
  assert.equal(clipImageNegotiated(negotiateAll(macAdvertisement(MAC_EXT), { ...vc5, [CLIP_IMAGE]: 1 })), true);
  assert.equal(clipImageNegotiated(null), false);
  // Its own key: a webcam or fs.blocks version is not a clip.image version.
  assert.equal(clipImageNegotiated({ webcam: 1, 'fs.blocks': 1 }), false);
});
