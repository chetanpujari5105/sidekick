import test from 'node:test';
import assert from 'node:assert/strict';

import { installFakeDocument, installFakeWindow } from './domDouble.testkit';

installFakeDocument();
installFakeWindow();
require('../shared/shareReceiveCopy');
import './shareReceive';

/**
 * B10, B3: phone→Mac shares as Transfers-list rows. The words are the share card's own headline
 * (`shareCardModel`), so the list cannot describe an offer differently from the card. Only offers still
 * in play are listed — the list is a queue, and the card and Activity keep the history.
 */

const g = globalThis as unknown as {
  shareTransferOthers: (offers: unknown[]) => Array<{ key: string; origin: string; name: string; waiting: boolean; text: string; tone: string; bar: unknown }>;
  shareCardModel: (d: unknown) => { headline: string };
};

const offer = (state: string, over: Record<string, unknown> = {}) => ({
  offerId: `o-${state}`,
  from: 'Galaxy',
  name: `${state}.pdf`,
  mime: 'application/pdf',
  bytes: 1200,
  folder: 'Downloads',
  state,
  expiresAtMs: 0,
  savedAs: null,
  reason: null,
  priorCopy: null,
  ...over,
});

test('B3: offers still in play are rows — waiting ones as waiting, a receiving one as moving — in the card’s words', () => {
  const offers = ['awaiting-decision', 'queued', 'accepting', 'receiving'].map((s) => offer(s));
  const rows = g.shareTransferOthers(offers);
  assert.deepEqual(rows.map((r) => [r.name, r.waiting]), [
    ['awaiting-decision.pdf', true],
    ['queued.pdf', true],
    ['accepting.pdf', false],
    ['receiving.pdf', false],
  ]);
  for (const [i, r] of rows.entries()) {
    assert.equal(r.origin, 'share');
    assert.equal(r.key, offers[i]!.offerId);
    assert.equal(r.text, g.shareCardModel(offers[i]).headline, 'the card’s own headline');
    assert.equal(r.bar, null, 'a snapshot carries no byte count, so no bar is drawn');
  }
});

test('B3: finished offers are not listed — saved, failed, declined, expired, cancelled, ended, refused', () => {
  const finished = ['saved', 'saved-unacknowledged', 'failed', 'unexpected-file', 'declined', 'expired', 'cancelled', 'ended', 'refused'];
  assert.deepEqual(g.shareTransferOthers(finished.map((s) => offer(s))), []);
  assert.equal(g.shareTransferOthers([offer('receiving')]).length, 1, 'control: a live one is');
});
