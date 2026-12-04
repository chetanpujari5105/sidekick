// Defect 240 — the Mac's log called the contract's `origin: "manual"` (D8, `docs/protocol.md` → the phone's
// image button) "unrecognised". The arrival was right, every phone image is offered; the log line was not.
// Read on hardware 2026-11-13 23:44: phone `origin manual`, Mac `Offered an image from the phone (origin unrecognised)`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ORIGIN_MANUAL, arrivalAction, clipArrivalAction, originClass } from './clipOffers';

test('the image button\'s origin is named as itself in the log', () => {
  assert.equal(originClass({ origin: ORIGIN_MANUAL }), 'manual');
  assert.equal(ORIGIN_MANUAL, 'manual');
});

test('manual is offered, never applied — the class is for the log, not the decision', () => {
  assert.equal(arrivalAction({ origin: 'manual' }), 'offer');
  assert.equal(clipArrivalAction({ kind: 'text', origin: 'manual' }), 'offer');
});

test('controls: the known classes, absence, and near-misses stay where they were', () => {
  assert.equal(originClass({ origin: 'clipboard' }), 'clipboard');
  assert.equal(originClass({ origin: 'selection' }), 'selection');
  assert.equal(originClass({}), 'absent');
  assert.equal(originClass({ origin: 'Manual' }), 'unrecognised');
  assert.equal(originClass({ origin: 7 }), 'unrecognised');
});
