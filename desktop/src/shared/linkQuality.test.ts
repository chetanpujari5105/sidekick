import test from 'node:test';
import assert from 'node:assert/strict';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const rules = require('./linkQuality') as {
  linkQualityOf: (r: { live: boolean; missed?: number; rttMs?: number }) => string | null;
  linkQualityLabel: (q: string) => string;
  linkRouteOf: (f: { address: string | undefined; gateway: string | null; via?: string }) => string | null;
  linkRouteLabel: (r: string | null | undefined) => string | null;
  pingPayload: (r: { rttMs?: number; missed: number; route?: string | null }) => Record<string, unknown>;
};
const live = (rttMs?: number, missed?: number) => rules.linkQualityOf({ live: true, rttMs, missed });

test('14 ms is optimal and 15 ms is good', () => {
  assert.equal(live(14), 'optimal');
  assert.equal(live(15), 'good');
});

test('60 ms is good and 61 ms is high', () => {
  assert.equal(live(60), 'good');
  assert.equal(live(61), 'high');
});

test('0 ms is optimal: a round trip faster than the clock can measure is not "no reading"', () => {
  assert.equal(live(0), 'optimal');
});

test('missed 0 leaves the latency to decide', () => {
  assert.equal(live(12, 0), 'optimal');
  assert.equal(live(40, 0), 'good');
  assert.equal(live(90, 0), 'high');
});

test('one missed heartbeat is high, whatever the last latency was', () => {
  assert.equal(live(5, 1), 'high');
  assert.equal(live(40, 1), 'high');
  assert.equal(live(90, 1), 'high');
});

test('two missed heartbeats is unstable, and so is every count above it', () => {
  assert.equal(live(5, 2), 'unstable');
  assert.equal(live(5, 3), 'unstable');
});

test('a missed heartbeat needs no latency to count', () => {
  assert.equal(live(undefined, 1), 'high');
  assert.equal(live(undefined, 2), 'unstable');
});

test('no latency yet and nothing missed: no health is drawn', () => {
  assert.equal(live(undefined), null);
  assert.equal(live(undefined, 0), null);
});

test('a link that is not live has no health, whatever numbers are left over', () => {
  assert.equal(rules.linkQualityOf({ live: false, rttMs: 5, missed: 0 }), null);
  assert.equal(rules.linkQualityOf({ live: false, rttMs: 90, missed: 3 }), null);
});

test('each state has its own word', () => {
  const words = ['optimal', 'good', 'high', 'unstable'].map(rules.linkQualityLabel);
  assert.deepEqual(words, ['Optimal', 'Good', 'High latency', 'Unstable']);
});

test('the phone at the default gateway is the gateway route', () => {
  assert.equal(rules.linkRouteOf({ address: '10.101.54.230', gateway: '10.101.54.230' }), 'gateway');
});

test('a phone that is not the gateway is on the local network, and so is a Mac with no default route', () => {
  assert.equal(rules.linkRouteOf({ address: '192.168.1.20', gateway: '192.168.1.1' }), 'lan');
  assert.equal(rules.linkRouteOf({ address: '192.168.1.20', gateway: null }), 'lan');
});

test('tailscale is named by the discovery rung or by the address range, ahead of the gateway check', () => {
  assert.equal(rules.linkRouteOf({ address: '192.168.1.20', gateway: null, via: 'tailscale' }), 'tailscale');
  assert.equal(rules.linkRouteOf({ address: '100.101.102.103', gateway: '192.168.1.1' }), 'tailscale');
  assert.equal(rules.linkRouteOf({ address: '100.64.0.1', gateway: '100.64.0.1' }), 'tailscale');
  // 100.x outside 100.64.0.0/10 is an ordinary address.
  assert.equal(rules.linkRouteOf({ address: '100.10.0.5', gateway: null }), 'lan');
  assert.equal(rules.linkRouteOf({ address: '100.128.0.5', gateway: null }), 'lan');
});

test('no address, no route', () => {
  assert.equal(rules.linkRouteOf({ address: undefined, gateway: '192.168.1.1' }), null);
});

test('the three routes have their three names, and anything else has none', () => {
  assert.equal(rules.linkRouteLabel('gateway'), 'Phone hotspot');
  assert.equal(rules.linkRouteLabel('lan'), 'Local network');
  assert.equal(rules.linkRouteLabel('tailscale'), 'Tailscale');
  assert.equal(rules.linkRouteLabel('usb'), null);
  assert.equal(rules.linkRouteLabel(''), null);
  assert.equal(rules.linkRouteLabel(undefined), null);
  assert.equal(rules.linkRouteLabel(null), null);
});

test('a ping before anything is known is the empty payload older Macs send', () => {
  assert.deepEqual(rules.pingPayload({ missed: 0 }), {});
  assert.deepEqual(rules.pingPayload({ missed: 0, route: null }), {});
});

test('a ping carries what is known and nothing else', () => {
  assert.deepEqual(rules.pingPayload({ rttMs: 12, missed: 0, route: 'gateway' }), { rttMs: 12, missed: 0, route: 'gateway' });
  assert.deepEqual(rules.pingPayload({ rttMs: 12, missed: 0 }), { rttMs: 12, missed: 0 });
  // Pings going unanswered before the first pong: there is a count and no latency.
  assert.deepEqual(rules.pingPayload({ missed: 1 }), { missed: 1 });
  assert.deepEqual(rules.pingPayload({ missed: 0, route: 'lan' }), { route: 'lan' });
});

test('rttMs on the wire is a non-negative integer', () => {
  assert.equal(rules.pingPayload({ rttMs: 12.6, missed: 0 }).rttMs, 13);
  assert.equal(rules.pingPayload({ rttMs: -3, missed: 0 }).rttMs, 0);
});
