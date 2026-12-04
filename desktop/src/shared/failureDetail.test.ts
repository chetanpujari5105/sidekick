/*
 * The owner's ruling (c), 2026-11-13: a refused send's Activity row carries a plain sentence and **no
 * machine code**. The code belongs in the log line, which `failureCode` hands to the caller.
 *
 * Driven with the shapes the four call sites in `main.ts` actually pass: a `PhoneResult` failure from
 * `ClipboardClient.send` (reason + code), a files failure (error + code), and the two degenerate cases.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describeFailure, failureCode } from './failureDetail';

/** Any run of three or more capitals and underscores — what a machine code looks like in a sentence. */
const CODE_SHAPE = /\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b/;

test('(c) a refusal with a reason and a code reads as the reason alone', () => {
  const press = { ok: false, reason: 'Your phone’s Sidekick can’t receive images yet — update it on the phone.', code: 'CLIP_IMAGE_NOT_NEGOTIATED_SAID' };
  assert.equal(describeFailure(press), press.reason);
  assert.doesNotMatch(describeFailure(press), CODE_SHAPE);
});

test('(c) a refusal with an error and a code reads as the error alone', () => {
  assert.equal(describeFailure({ ok: false, error: 'The phone closed the transfer.', code: 'TRANSFER_ABORTED' }), 'The phone closed the transfer.');
});

test('(c) a refusal carrying only a code still gets a plain sentence, never the code', () => {
  const only = describeFailure({ ok: false, code: 'IMAGE_MARKED' });
  assert.notEqual(only.trim(), '');
  assert.doesNotMatch(only, CODE_SHAPE);
  assert.ok(!only.includes('IMAGE_MARKED'));
});

test('(c) nothing at all is still a sentence, not a blank detail', () => {
  for (const r of [undefined, null, {}, { reason: '' }]) assert.notEqual(describeFailure(r).trim(), '');
});

test('(c) the code is not lost: failureCode returns it for the log line', () => {
  assert.equal(failureCode({ ok: false, reason: 'x', code: 'IMAGE_TOO_LARGE' }), 'IMAGE_TOO_LARGE');
  assert.equal(failureCode({ ok: false, reason: 'x' }), null);
  assert.equal(failureCode(null), null);
});

test('(c) main.ts draws its Activity details through this function, not a second copy of the old one', async () => {
  // The defect lived at the call sites, so the test reaches them as far as a source read can: main.ts
  // cannot be loaded here (it starts Electron). What this does not reach is the row a running app writes.
  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const main = readFileSync(join(__dirname, '..', 'main', 'main.ts'), 'utf8');
  assert.match(main, /import \{[^}]*\bdescribeFailure\b[^}]*\} from '\.\.\/shared\/failureDetail'/);
  assert.doesNotMatch(main, /function describeFailure\s*\(/, 'main.ts still defines its own describeFailure');
});
