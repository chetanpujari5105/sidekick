/*
 * PKT-008 (DEC-14) — the watcher may skip a `send()` only when its answer is already known.
 *
 * This file starts with the owner's extra case (2026-11-23): a link drop **and** reconnect that both
 * happen between two polls. main.ts runs `clip.clear()` on the non-connected status ticks of that drop,
 * which is the contract's "on a link drop, the last-sent value clears" (docs/protocol.md → The echo).
 * The watcher samples `linkIsUp()` only when it polls, so it sees the link up both times. The contract
 * still requires the unchanged clipboard to be sent once on the new connection.
 *
 * Driven through the real `ClipboardClient` and the real `ClipboardWatcher.poll()`; the pasteboard and
 * the link are doubles, and every clipboard string is synthetic.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const pb = { text: '' };
const userData = mkdtempSync(join(tmpdir(), 'clip-watcher-'));
const electron = {
  app: { getPath: () => userData, getVersion: () => '0.0.0-test', isPackaged: false },
  ipcMain: { on: () => {}, handle: () => {} },
  clipboard: {
    readText: () => pb.text,
    writeText: (t: string) => { pb.text = t; },
    has: () => false,
    read: () => '',
    availableFormats: () => [],
  },
};
const moduleWithLoad = Module as unknown as { _load: (r: string, ...rest: unknown[]) => unknown };
const realLoad = moduleWithLoad._load;
moduleWithLoad._load = function (r: string, ...rest: unknown[]) {
  if (r === 'electron') return electron;
  return realLoad.call(this, r, ...rest);
};
const realLog = console.log;
const realWarn = console.warn;
console.log = () => {};
console.warn = () => {};
process.on('exit', () => { console.log = realLog; console.warn = realWarn; });

/* eslint-disable @typescript-eslint/no-require-imports */
const { ClipboardClient } = require('./clipboard') as typeof import('./clipboard');
const { ClipboardWatcher } = require('./clipboardWatcher') as typeof import('./clipboardWatcher');
/* eslint-enable @typescript-eslint/no-require-imports */

const UNCHANGED = 'synthetic-unchanged-clip-4d1e';

function setup() {
  pb.text = '';
  const link = {
    sent: [] as Array<{ type: string; payload: Record<string, unknown> }>,
    isConnected: () => true,
    negotiated: () => ({}),
    request: async (type: string, payload: Record<string, unknown>) => {
      link.sent.push({ type, payload });
      return { type: 'ack', payload: { applied: true } };
    },
  };
  const client = new ClipboardClient(() => link as never, () => {}, () => {}, { session: () => 'session-1' });
  // The link is up at every poll: the drop and the reconnect both fall between two samples.
  const watcher = new ClipboardWatcher(() => true, () => client.send('automatic'));
  const pushes = () => link.sent.filter((s) => s.type === 'clip.push').length;
  return { client, watcher, pushes };
}

test('a link drop and reconnect between two polls (link up at both samples; clear() ran on the drop): the unchanged clipboard is sent once on the new connection', async () => {
  const { client, watcher, pushes } = setup();
  pb.text = UNCHANGED;
  await watcher.poll();
  await watcher.poll();
  assert.equal(pushes(), 1, 'control: one push on the first connection, the second poll refused as unchanged');
  client.clear(); // main.ts, on the drop's non-connected status ticks; no poll saw the link down
  await watcher.poll();
  await watcher.poll();
  assert.equal(pushes(), 2, 'the reconnect sends the unchanged clipboard once, as the contract says');
});
