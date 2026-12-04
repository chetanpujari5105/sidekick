import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const { notifGroups, NOTIF_GROUP_HEADED_AT } = createRequire(import.meta.url)(
  './notifGroups.ts',
) as typeof import('./notifGroups');

/**
 * Roadmap row 5 — the Notifications pane grouped by app, Mac-side only (B7 ruling: no per-app
 * filter, no protocol change). The rule decides three things and this file pins each:
 * what a group *is* (one package), what order groups and rows come in (the order the list
 * arrived in — main sends it newest first, so the app with the newest notification leads), and
 * which groups carry a header (two rows or more).
 */

type Row = { key: string; package: string; appName: string };
const row = (key: string, pkg: string, appName = pkg): Row => ({ key, package: pkg, appName });

const keys = (groups: Array<{ rows: Row[] }>) => groups.map((g) => g.rows.map((r) => r.key));

test('row 5: rows group by package, in first-appearance order, and each group keeps arrival order', () => {
  const groups = notifGroups([
    row('a', 'chat'),
    row('b', 'mail'),
    row('c', 'chat'),
    row('d', 'bank'),
    row('e', 'mail'),
  ]);
  assert.deepEqual(groups.map((g) => g.package), ['chat', 'mail', 'bank']);
  assert.deepEqual(keys(groups), [['a', 'c'], ['b', 'e'], ['d']]);
});

test('row 5: two packages sharing a label are two groups — the key is the package, never the name', () => {
  // A label is what `AppLabels.of` resolved, and two apps can resolve to the same word (two vendors'
  // "Messages", say). Merging them would put one app's rows under the other's dismiss and reply.
  const groups = notifGroups([
    row('a', 'com.google.android.apps.messaging', 'Messages'),
    row('b', 'com.samsung.android.messaging', 'Messages'),
    row('c', 'com.google.android.apps.messaging', 'Messages'),
  ]);
  assert.equal(groups.length, 2);
  assert.deepEqual(keys(groups), [['a', 'c'], ['b']]);
});

test('row 5: a header only where an app holds two rows or more — a lone row already names its app', () => {
  const groups = notifGroups([row('a', 'chat'), row('b', 'mail'), row('c', 'chat')]);
  assert.equal(NOTIF_GROUP_HEADED_AT, 2);
  assert.deepEqual(
    groups.map((g) => [g.package, g.headed]),
    [
      ['chat', true],
      ['mail', false],
    ],
  );
});

test('row 5: every row comes out exactly once — grouping reorders, it never drops or repeats', () => {
  const input = Array.from({ length: 40 }, (_, i) => row(`k${i}`, `p${(i * 7) % 5}`));
  const out = notifGroups(input).flatMap((g) => g.rows.map((r) => r.key));
  assert.equal(out.length, input.length);
  assert.deepEqual([...out].sort(), input.map((r) => r.key).sort());
  assert.deepEqual(notifGroups([]), [], 'an empty list is no groups');
});
