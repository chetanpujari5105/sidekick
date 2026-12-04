import test from 'node:test';
import assert from 'node:assert/strict';

import { HeartbeatReading } from './heartbeatReading';

const DEAD_AFTER = 3;
/** One timer tick whose ping is answered after `rttMs`. */
const beatAnswered = (reading: HeartbeatReading, rttMs: number) => {
  const beat = reading.tick(DEAD_AFTER);
  reading.answered();
  reading.measured(rttMs);
  return beat;
};
const payloadOf = (reading: HeartbeatReading) => {
  const beat = reading.tick(DEAD_AFTER);
  assert.equal(beat.dead, false);
  return (beat as { payload: Record<string, unknown> }).payload;
};

test('the first ping of a session is empty, and the second carries the first round trip', () => {
  const reading = new HeartbeatReading();
  const first = beatAnswered(reading, 12);
  assert.deepEqual((first as { payload: unknown }).payload, {});
  assert.deepEqual(payloadOf(reading), { rttMs: 12, missed: 0 });
});

test('the ping in flight is not a missed one', () => {
  const reading = new HeartbeatReading();
  reading.tick(DEAD_AFTER);
  assert.equal(reading.missed, 0);
});

test('unanswered pings count up one per tick, and each ping reports the ones before it', () => {
  const reading = new HeartbeatReading();
  beatAnswered(reading, 12);
  reading.tick(DEAD_AFTER); // sent, never answered
  assert.equal(reading.missed, 0);
  assert.deepEqual(payloadOf(reading), { rttMs: 12, missed: 1 });
  assert.equal(reading.missed, 1);
  assert.deepEqual(payloadOf(reading), { rttMs: 12, missed: 2 });
  assert.equal(reading.missed, 2);
});

test('a tick says when the missed count moved, so the status can follow it without a pong', () => {
  const reading = new HeartbeatReading();
  beatAnswered(reading, 12);
  assert.equal((reading.tick(DEAD_AFTER) as { changed: boolean }).changed, false);
  assert.equal((reading.tick(DEAD_AFTER) as { changed: boolean }).changed, true);
});

test('one pong clears the count', () => {
  const reading = new HeartbeatReading();
  reading.tick(DEAD_AFTER);
  reading.tick(DEAD_AFTER);
  reading.tick(DEAD_AFTER);
  assert.equal(reading.missed, 2);
  reading.answered();
  assert.equal(reading.missed, 0);
  assert.deepEqual(payloadOf(reading), {});
});

test('the link is dead on the tick after the third unanswered ping, not before', () => {
  const reading = new HeartbeatReading();
  for (let i = 0; i < DEAD_AFTER; i += 1) assert.equal(reading.tick(DEAD_AFTER).dead, false);
  assert.equal(reading.tick(DEAD_AFTER).dead, true);
});

test('the route rides on every ping once it has been read', () => {
  const reading = new HeartbeatReading();
  reading.route = 'gateway';
  assert.deepEqual(payloadOf(reading), { route: 'gateway' });
});

test('a new session starts with nothing left over from the last one', () => {
  const reading = new HeartbeatReading();
  reading.route = 'lan';
  beatAnswered(reading, 40);
  reading.tick(DEAD_AFTER);
  reading.tick(DEAD_AFTER);
  reading.reset();
  assert.equal(reading.rttMs, undefined);
  assert.equal(reading.missed, 0);
  assert.equal(reading.route, null);
  assert.deepEqual(payloadOf(reading), {});
});
