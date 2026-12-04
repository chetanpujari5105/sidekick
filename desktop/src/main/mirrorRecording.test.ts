import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RecordingSink } from './mirrorRecording';

/**
 * Roadmap item 14, main half: where a recording's bytes go, and the caps that stop it.
 *
 * Driven against a real temporary folder with a fake clock, fake timers and a fake free-space
 * reading — the file system is the thing under test, so it is not faked.
 */

const MiB = 1024 * 1024;
const shared = require('../shared/mirrorRecording') as { RECORDING_MAX_MS: number; RECORDING_MAX_BYTES: number; RECORDING_DISK_FLOOR_BYTES: number };
const PLENTY = shared.RECORDING_MAX_BYTES + shared.RECORDING_DISK_FLOOR_BYTES + 10 * MiB;

function harness(free = PLENTY) {
  const folder = mkdtempSync(join(tmpdir(), 'sidekick-rec-'));
  let now = 1_000_000;
  const timers: Array<{ at: number; run: () => void; cleared: boolean }> = [];
  const capped: string[] = [];
  const sink = new RecordingSink({
    folder: async () => folder,
    now: () => now,
    freeBytes: async () => free,
    stamp: () => '2026-11-15 01-02-03',
    setTimer: (run, ms) => {
      const t = { at: now + ms, run, cleared: false };
      timers.push(t);
      return t;
    },
    clearTimer: (t) => {
      (t as { cleared: boolean }).cleared = true;
    },
    onCap: (reason) => capped.push(reason),
  });
  const advance = async (ms: number) => {
    now += ms;
    for (const t of timers) {
      if (!t.cleared && t.at <= now) {
        t.cleared = true;
        t.run();
      }
    }
    await new Promise((r) => setTimeout(r, 5));
  };
  const files = () => readdirSync(folder).sort();
  const done = () => rmSync(folder, { recursive: true, force: true });
  return { sink, folder, advance, files, capped, done };
}

const bytes = (n: number, fill = 7) => new Uint8Array(n).fill(fill);

test('a recording writes to a .part file and becomes the named file only when it ends', async () => {
  const h = harness();
  const begun = await h.sink.begin({ ext: 'mp4' });
  assert.ok(begun.ok);
  await h.sink.chunk(begun.id, bytes(1000, 1));
  await h.sink.chunk(begun.id, bytes(500, 2));
  assert.deepEqual(h.files(), ['Sidekick recording 2026-11-15 01-02-03.mp4.part'], 'only a partial while it runs');
  await h.advance(12_000);
  const ended = await h.sink.end(begun.id, 'person');
  assert.ok(ended.ok);
  assert.deepEqual(h.files(), ['Sidekick recording 2026-11-15 01-02-03.mp4']);
  assert.equal(ended.path, join(h.folder, 'Sidekick recording 2026-11-15 01-02-03.mp4'));
  assert.equal(ended.bytes, 1500);
  assert.equal(ended.durationMs, 12_000);
  const written = readFileSync(ended.path);
  assert.equal(written.length, 1500);
  assert.equal(written[0], 1);
  assert.equal(written[1499], 2, 'chunks are written in the order they arrived');
  h.done();
});

test('a recording that would take the disk under its floor does not start, and says how much it needs', async () => {
  const h = harness(shared.RECORDING_MAX_BYTES + shared.RECORDING_DISK_FLOOR_BYTES - 1);
  const begun = await h.sink.begin({ ext: 'mp4' });
  assert.equal(begun.ok, false);
  assert.match(begun.ok ? '' : begun.reason, /not enough free space/);
  assert.match(begun.ok ? '' : begun.reason, /1\.4 GB/);
  assert.deepEqual(h.files(), [], 'nothing was created');
  h.done();
});

test('an extension the renderer made up never reaches a filename', async () => {
  const h = harness();
  for (const ext of ['mov', '../../evil', 'mp4/../x']) {
    const begun = await h.sink.begin({ ext });
    assert.equal(begun.ok, false, ext);
  }
  assert.deepEqual(h.files(), []);
  h.done();
});

test('one recording at a time', async () => {
  const h = harness();
  const first = await h.sink.begin({ ext: 'webm' });
  assert.ok(first.ok);
  const second = await h.sink.begin({ ext: 'webm' });
  assert.equal(second.ok, false);
  assert.match(second.ok ? '' : second.reason, /already/);
  h.done();
});

test('at five minutes main asks the page to stop, on its own clock, and finishes the file itself if the page never does', async () => {
  const h = harness();
  const begun = await h.sink.begin({ ext: 'mp4' });
  assert.ok(begun.ok);
  await h.sink.chunk(begun.id, bytes(100));
  await h.advance(shared.RECORDING_MAX_MS - 1);
  assert.deepEqual(h.capped, [], 'not before the limit');
  await h.advance(1);
  assert.deepEqual(h.capped, ['length'], 'the page is told at the limit');
  // A hidden page whose timers are throttled (defect 247) may not answer. Main does not wait forever.
  await h.advance(60_000);
  assert.deepEqual(h.files(), ['Sidekick recording 2026-11-15 01-02-03.mp4'], 'main finished it');
  const late = await h.sink.end(begun.id, 'person');
  assert.equal(late.ok, true, 'a late end reports the file main already saved');
  assert.match(late.ok ? late.ended : '', /length/);
  h.done();
});

test('a chunk past the byte cap tells the page to stop', async () => {
  const h = harness();
  const begun = await h.sink.begin({ ext: 'mp4' });
  assert.ok(begun.ok);
  const under = await h.sink.chunk(begun.id, bytes(10));
  assert.deepEqual(under, { ok: true, stop: null });
  // A fake for a large chunk: the sink counts what it is handed, so the cap is reached by count.
  (h.sink as unknown as { active: { bytes: number } }).active.bytes = shared.RECORDING_MAX_BYTES;
  const over = await h.sink.chunk(begun.id, bytes(10));
  assert.deepEqual(over, { ok: true, stop: 'size' });
  assert.deepEqual(h.capped, ['size']);
  h.done();
});

test('a recording with no bytes leaves no file and says so', async () => {
  const h = harness();
  const begun = await h.sink.begin({ ext: 'mp4' });
  assert.ok(begun.ok);
  const ended = await h.sink.end(begun.id, 'person');
  assert.equal(ended.ok, false);
  assert.match(ended.ok ? '' : ended.reason, /Nothing was recorded/);
  assert.deepEqual(h.files(), []);
  h.done();
});

test('a name already taken is not overwritten', async () => {
  const h = harness();
  writeFileSync(join(h.folder, 'Sidekick recording 2026-11-15 01-02-03.mp4'), 'someone else');
  const begun = await h.sink.begin({ ext: 'mp4' });
  assert.ok(begun.ok);
  await h.sink.chunk(begun.id, bytes(3));
  const ended = await h.sink.end(begun.id, 'person');
  assert.ok(ended.ok);
  assert.equal(readFileSync(join(h.folder, 'Sidekick recording 2026-11-15 01-02-03.mp4'), 'utf8'), 'someone else');
  assert.equal(ended.path, join(h.folder, 'Sidekick recording 2026-11-15 01-02-03 (2).mp4'));
  h.done();
});

test('quitting finishes a running recording rather than leaving a .part behind', async () => {
  const h = harness();
  const begun = await h.sink.begin({ ext: 'webm' });
  assert.ok(begun.ok);
  await h.sink.chunk(begun.id, bytes(42));
  const saved = await h.sink.endAll('quit');
  assert.equal(saved.length, 1);
  assert.deepEqual(h.files(), ['Sidekick recording 2026-11-15 01-02-03.webm']);
  h.done();
});

test('a chunk for a recording that is not running is refused, not written somewhere', async () => {
  const h = harness();
  const refused = await h.sink.chunk('nope', bytes(5));
  assert.equal(refused.ok, false);
  assert.deepEqual(h.files(), []);
  h.done();
});

test('a chunk naming another recording is refused while this one runs, and is not written into it', async () => {
  const h = harness();
  const begun = await h.sink.begin({ ext: 'mp4' });
  assert.ok(begun.ok);
  await h.sink.chunk(begun.id, bytes(4, 1));
  const stray = await h.sink.chunk('rec-999', bytes(6, 2));
  assert.equal(stray.ok, false);
  const ended = await h.sink.end(begun.id, 'person');
  assert.ok(ended.ok);
  assert.equal(ended.bytes, 4);
  assert.equal(readFileSync(ended.path).length, 4, 'the stray chunk is not in the file');
  h.done();
});
