import { test } from 'node:test';
import assert from 'node:assert/strict';
import { previewDirFor } from './previewDir';

// Defect 264: the preview folder was `<temp>/sidekick-preview` for every instance, and each one empties it at start,
// on link drop and at quit — so a development copy beside the packaged app deleted the packaged app's previews.

const TEMP = '/var/folders/xx/T';

test('264: two profiles give two folders under the same temp', () => {
  const a = previewDirFor(TEMP, '/Users/u/Library/Application Support/sidekick-desktop');
  const b = previewDirFor(TEMP, '/Users/u/Library/Application Support/sidekick-desktop-dev');
  assert.notEqual(a, b);
  assert.ok(a.startsWith(TEMP + '/'), a);
  assert.ok(b.startsWith(TEMP + '/'), b);
});

test('264: one profile gives the same folder twice — a restart finds and empties its own previews', () => {
  const p = '/Users/u/Library/Application Support/sidekick-desktop';
  assert.equal(previewDirFor(TEMP, p), previewDirFor(TEMP, p));
});

test('264: the folder is one path segment under temp and never names the profile path itself', () => {
  const dir = previewDirFor(TEMP, '/Users/someone/Library/Application Support/sidekick-desktop');
  const leaf = dir.slice(TEMP.length + 1);
  assert.ok(!leaf.includes('/'), leaf);
  assert.ok(!leaf.includes('someone'), 'the user name stays out of a world-listable temp name');
  assert.match(leaf, /^sidekick-preview-[0-9a-f]{12,}$/);
});

test('264, control: it is never the old shared name', () => {
  assert.notEqual(previewDirFor(TEMP, '/x'), `${TEMP}/sidekick-preview`);
});
