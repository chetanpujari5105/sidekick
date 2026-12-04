import { test } from 'node:test';
import assert from 'node:assert/strict';
import { diagnosticsReport } from './diagnosticsReport';

// tailLog's order: newest first.
const LOG_NEWEST_FIRST = [
  '2026-12-04T10:00:09.000+05:30 W [link] No phone answered — 1 address(es) tried, diagnosis silent: 192.168.43.1 (gateway): silent',
  '2026-12-04T10:00:08.500+05:30 I [clipboard] Sent to phone · 57 bytes',
  '2026-12-04T10:00:08.000+05:30 W [link] 192.168.43.1 failed: 192.168.43.1 timed out',
  '2026-12-04T10:00:07.000+05:30 I [contacts] 812 contacts',
  '2026-12-04T10:00:06.000+05:30 I [link] Trying 192.168.43.1:42501 (gateway)',
  '2026-12-04T10:00:05.000+05:30 I [pairing] QR armed for 192.168.43.20 — scannable=true',
  '2026-12-04T10:00:04.000+05:30 I [app] Sidekick 2.1.2 starting',
];

const base = {
  appVersion: '2.1.2',
  macOS: '26.6.1',
  arch: 'arm64',
  status: { phase: 'reconnecting', paired: false, lastError: 'No phone answered on any known address', lastReach: { kind: 'silent', localNetworkSuspected: false } },
  gateway: '192.168.43.1',
  macAddress: '192.168.43.20',
  logNewestFirst: LOG_NEWEST_FIRST,
};

test('the report carries every address tried and why each failed, oldest first', () => {
  const report = diagnosticsReport(base);
  const trying = report.indexOf('Trying 192.168.43.1:42501 (gateway)');
  const failed = report.indexOf('192.168.43.1 failed: 192.168.43.1 timed out');
  const summary = report.indexOf('W [link] No phone answered');
  assert.ok(trying > 0 && failed > trying && summary > failed, 'per-address lines in the order they happened');
  assert.match(report, /\[pairing\] QR armed/);
  assert.match(report, /\[app\] Sidekick 2\.1\.2 starting/);
});

test('the report never carries what the person copied or their contacts', () => {
  const report = diagnosticsReport(base);
  assert.doesNotMatch(report, /\[clipboard\]|57 bytes/);
  assert.doesNotMatch(report, /\[contacts\]/);
  assert.match(report, /\[link\]/, 'control: link lines from the same log are kept');
});

test('the header says which Mac, which build and what the link last concluded', () => {
  const report = diagnosticsReport(base);
  for (const fact of ['Sidekick 2.1.2', 'macOS 26.6.1', 'arm64', 'reconnecting', 'paired: no', 'silent', '192.168.43.1', '192.168.43.20']) {
    assert.ok(report.includes(fact), fact);
  }
});
