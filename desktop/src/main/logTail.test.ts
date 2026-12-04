/*
 * Row 3, phase 2 (B13), cut (d): the log viewer's tail read takes the end of the file, not all of it.
 *
 * `tailLog` read the whole log (up to 512 KiB, and a little over before it rotates) to show its last
 * 120 lines. (b) already limits that read to while Settings → Advanced is on screen; this makes each
 * read take only the file's end, doubling until the lines asked for are in it.
 *
 * **What a person sees must not change by one character**, so every test below compares `readTail`
 * with the whole-file read it replaced — `readFileSync(…).trimEnd().split('\n').slice(-n).reverse()`,
 * written out here as the oracle. That is a second copy of the old expression on purpose: the claim is
 * equivalence with it, and the oracle is the thing being matched rather than a restatement of the rule.
 *
 * Small chunk sizes force the hard cases into a few bytes: a multibyte character straddling a chunk
 * edge, a line longer than the chunk, fewer lines than asked, and trailing whitespace longer than a
 * chunk. Files are synthetic and written to a temp folder; the owner's log is never read.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'log-tail-'));
const moduleWithLoad = Module as unknown as { _load: (r: string, ...rest: unknown[]) => unknown };
const realLoad = moduleWithLoad._load;
moduleWithLoad._load = function (r: string, ...rest: unknown[]) {
  if (r === 'electron') return { app: { getPath: () => dir } };
  return realLoad.call(this, r, ...rest);
};
/* eslint-disable @typescript-eslint/no-require-imports */
const { readTail } = require('./logger') as typeof import('./logger');
/* eslint-enable @typescript-eslint/no-require-imports */

let fileNo = 0;
function file(content: string | Buffer): string {
  const path = join(dir, `f${fileNo++}.log`);
  writeFileSync(path, content);
  return path;
}
const oracle = (path: string, n: number) => readFileSync(path, 'utf8').trimEnd().split('\n').slice(-n).reverse();

function same(path: string, n: number, chunk: number, label: string): void {
  assert.deepEqual(readTail(path, n, chunk).lines, oracle(path, n), `${label} (lines ${n}, chunk ${chunk})`);
}

test('B13 (d): a full-size log asked for 120 lines reads one 64 KiB chunk, not 512 KiB', () => {
  // A line like the real ones: ~100 bytes, so 120 of them are ~12 KiB and fit in the first chunk.
  const line = (i: number) => `2026-11-16T10:00:00.000+05:30 I [link] Retrying in 30000 ms — round ${i}`;
  const lines: string[] = [];
  let bytes = 0;
  for (let i = 0; bytes < 512 * 1024; i += 1) {
    lines.push(line(i));
    bytes += Buffer.byteLength(line(i)) + 1;
  }
  const path = file(`${lines.join('\n')}\n`);
  const read = readTail(path, 120);
  assert.deepEqual(read.lines, oracle(path, 120));
  assert.ok(read.bytesRead <= 64 * 1024, `read ${read.bytesRead} bytes of ${bytes} for 120 lines`);
});

test('B13 (d): the same lines as the whole-file read, for every line count and chunk size, on awkward files', () => {
  const cases: [string, string | Buffer][] = [
    ['empty', ''],
    ['no newline at all', 'one line and nothing else'],
    ['trailing newlines and spaces', 'a\nb\nc\n\n  \n\t\n'],
    ['whitespace tail longer than any chunk', `a\nb\nc${' \n'.repeat(200)}`],
    ['a line longer than the chunk', `short\n${'x'.repeat(300)}\nlast`],
    ['multibyte everywhere', Array.from({ length: 60 }, (_, i) => `${i} → résumé ✓ 日本語 🙂 ${'é'.repeat(i % 7)}`).join('\n')],
    ['multibyte on every chunk edge', Array.from({ length: 80 }, () => '🙂'.repeat(5)).join('\n') + '\n'],
    ['blank lines in the middle', 'a\n\n\nb\n\nc\n'],
    ['carriage returns', 'a\r\nb\r\nc\r\n'],
    ['leading newline', '\nfirst\nsecond'],
  ];
  for (const [label, content] of cases) {
    const path = file(content);
    for (const n of [1, 2, 3, 5, 50, 120, 1_000]) {
      for (const chunk of [1, 2, 3, 7, 16, 64, 1_000, 65_536]) same(path, n, chunk, label);
    }
  }
});

test('B13 (d): line counts the whole-file read treats specially still match it — 0, negative, fractional, NaN', () => {
  const path = file('a\nb\nc\nd\n');
  for (const n of [0, -1, -2, 2.5, Number.NaN]) same(path, n, 2, `lines ${n}`);
});

test('B13 (d): a file shorter than one chunk is read once, whole', () => {
  const path = file('a\nb\n');
  const read = readTail(path, 120);
  assert.deepEqual(read.lines, ['b', 'a']);
  assert.equal(read.bytesRead, 4);
});
