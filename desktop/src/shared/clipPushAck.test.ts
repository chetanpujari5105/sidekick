/*
 * Defect 238 — the Mac read only `applied` from a `clip.push` ack, so an OFFER (the phone's default:
 * a notification waiting for a tap) was reported as "Phone did not apply it — the phone did not say why".
 * Each case asserts the one value the rule is about, for one ack.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pushAckOf, pushActivity, pushLogWords, pushNotice } from './clipPushAck';

const OFFER = { applied: false, arrival: 'OFFER' };
const KEPT = { applied: false, arrival: 'KEEP_ONLY', reason: 'notifications are off for Sidekick on the phone' };

test('238: an OFFER ack is read as offered, never as a failure', () => {
  const a = pushAckOf('text', 41, OFFER);
  assert.equal(a.arrival, 'offered');
  assert.equal(pushLogWords(a), 'offered on the phone — waiting for a tap there');
  assert.deepEqual(pushActivity(a, '41 B, automatically'), { title: 'Offered on the phone', detail: '41 B, automatically — waiting for a tap on the phone' });
  assert.equal(pushNotice(a), 'Sent 41 bytes to the phone. It is waiting there for a tap on Copy to this phone.');
});

test('238: an image OFFER is named as an image', () => {
  assert.equal(pushActivity(pushAckOf('image', 9, OFFER), 'x').title, 'Image offered on the phone');
});

test('238: an applied ack is applied, whatever arrival says', () => {
  const a = pushAckOf('text', 5, { applied: true, arrival: 'APPLY' });
  assert.equal(a.arrival, 'applied');
  assert.equal(pushActivity(a, 'from this Mac').title, 'Sent to phone');
  assert.equal(pushNotice(a), 'Sent 5 bytes to the phone.');
});

test('238: KEEP_ONLY carries the phone’s sentence', () => {
  const a = pushAckOf('image', 5, KEPT);
  assert.equal(a.arrival, 'kept');
  assert.deepEqual(pushActivity(a, 'x'), { title: 'Phone did not apply the image', detail: KEPT.reason });
  assert.equal(pushLogWords(a), `NOT applied — ${KEPT.reason}`);
  assert.equal(pushNotice(a), `Sent 5 bytes, but the phone did not put it on its clipboard — ${KEPT.reason}.`);
});

test('238: an older phone with no arrival field and applied false is read as kept — the claim that says less', () => {
  assert.equal(pushAckOf('text', 5, { applied: false }).arrival, 'kept');
  assert.equal(pushAckOf('text', 5, undefined).arrival, 'kept');
});
