import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require_ = createRequire(import.meta.url);
type Link = { phase?: string; paired?: boolean; rttMs?: number; missed?: number; lastError?: string | null };
const { islandState } = require_('./islandState.ts') as {
  islandState(link: Link | null, work: { verb: string; subject: string } | null): { text: string; tone: string; quality: string | null };
};
const { linkQualityOf } = require_('./linkQuality.ts') as {
  linkQualityOf: (r: { live: boolean; missed?: number; rttMs?: number }) => string | null;
};

const connected = (rttMs?: number, missed?: number): Link => ({ phase: 'connected', paired: true, rttMs, missed });

/**
 * The health pill. The island is the header's status pill, and its health is the shared rule's
 * answer for the same link — asserted against the rule itself, not against a second copy of the
 * thresholds.
 */

test('the pill carries exactly the shared rule’s health, across every state and boundary', () => {
  for (const rttMs of [undefined, 0, 14, 15, 60, 61, 300]) {
    for (const missed of [undefined, 0, 1, 2, 3]) {
      const drawn = islandState(connected(rttMs, missed), null);
      assert.equal(drawn.quality, linkQualityOf({ live: true, rttMs, missed }), `rtt ${rttMs}, missed ${missed}`);
    }
  }
});

test('control: that sweep saw all four states and the absent one', () => {
  const seen = new Set<string | null>();
  for (const rttMs of [undefined, 14, 15, 61]) for (const missed of [0, 2]) seen.add(islandState(connected(rttMs, missed), null).quality);
  seen.add(islandState(connected(14, 1), null).quality);
  assert.deepEqual([...seen].map(String).sort(), ['good', 'high', 'null', 'optimal', 'unstable']);
});

test('green keeps the connection word and the latency', () => {
  assert.equal(islandState(connected(12), null).text, 'Connected · 12 ms');
  assert.equal(islandState(connected(40), null).text, 'Connected · 40 ms');
});

test('amber from latency says so, with the figure', () => {
  assert.equal(islandState(connected(84), null).text, 'High latency · 84 ms');
});

test('a missed heartbeat is named, and the latency from before the silence is not repeated', () => {
  const one = islandState(connected(12, 1), null);
  assert.equal(one.quality, 'high');
  assert.equal(one.text, 'High latency · the phone is slow to answer');
  const two = islandState(connected(12, 2), null);
  assert.equal(two.quality, 'unstable');
  assert.equal(two.text, 'Unstable · the phone is not answering');
  for (const drawn of [one, two]) assert.ok(!/\d+ ms/.test(drawn.text), drawn.text);
});

test('work in flight keeps its words and still takes the health’s colour', () => {
  const drawn = islandState(connected(12, 2), { verb: 'Copying', subject: 'clip.mp4' });
  assert.equal(drawn.text, 'Copying clip.mp4');
  assert.equal(drawn.quality, 'unstable');
});

test('no health off a live link: leftover numbers on a dropped link colour nothing', () => {
  for (const phase of ['reconnecting', 'searching', 'connecting', 'failed', 'idle']) {
    const drawn = islandState({ phase, paired: true, rttMs: 300, missed: 3 }, null);
    assert.equal(drawn.quality, null, phase);
    assert.ok(!/High latency|Unstable/.test(drawn.text), drawn.text);
  }
  assert.equal(islandState(null, null).quality, null);
});

test('the tone stays live in every health state: health qualifies a connection, it does not end one', () => {
  for (const [rttMs, missed] of [[12, 0], [40, 0], [84, 0], [12, 1], [12, 2]] as const) {
    assert.equal(islandState(connected(rttMs, missed), null).tone, 'live');
  }
});
