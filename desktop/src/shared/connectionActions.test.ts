import { test } from 'node:test';
import assert from 'node:assert/strict';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { connectionActions, CONNECTION_ACTIONS } = require('./connectionActions') as {
  connectionActions(phase: string | null | undefined): string[];
  CONNECTION_ACTIONS: readonly string[];
};

/*
 * UI polish plan S7 (2026-11-12): Settings → Connection drew Connect, Disconnect and Retry now in every
 * state, so while connected two of the three did nothing useful. Each phase now shows only what it can
 * use. The renderer hides the others; it never re-orders or relabels them.
 */

test('control: the three actions exist, in the order they are drawn', () => {
  assert.deepEqual([...CONNECTION_ACTIONS], ['Connect', 'Disconnect', 'Retry now']);
});

test('S7: connected shows Disconnect only', () => {
  assert.deepEqual(connectionActions('connected'), ['Disconnect']);
});

test('S7: not connected shows Connect and Retry now, never Disconnect', () => {
  for (const phase of ['idle', 'reconnecting', 'discovering', 'failed', 'awaiting-approval', null, undefined]) {
    assert.deepEqual(connectionActions(phase), ['Connect', 'Retry now'], String(phase));
  }
});
