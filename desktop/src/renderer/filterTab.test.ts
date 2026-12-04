import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { installFakeDocument, el } from './domDouble.testkit';
import './filterTab';

/*
 * UI polish plan S6 (2026-11-12): one filter style for Messages, Clipboard and Activity. The builder's
 * own shape is checked here, and each pane's view test checks that the pane draws with it. The sheet
 * check fails if a pane-specific skin comes back beside the shared one.
 */

const filterTab = (globalThis as Record<string, unknown>).filterTab as (o: {
  label: string; count: number | null; selected: boolean; hook: string; onSelect: () => void;
}) => ReturnType<typeof el>;

test('S6: a filter tab is a role=tab button with the shared class, the pane hook, and an optional count', () => {
  const { restore } = installFakeDocument();
  try {
    let picked = 0;
    const on = filterTab({ label: 'Unread', count: 3, selected: true, hook: 'sms-tab', onSelect: () => picked++ });
    assert.ok(on.classList.contains('filter-tab') && on.classList.contains('sms-tab'));
    assert.equal(on.getAttribute('role'), 'tab');
    assert.equal(on.getAttribute('aria-selected'), 'true');
    assert.equal(on.textContent, 'Unread 3');
    assert.equal(on.queryAll('.filter-tab-count').length, 1);
    on.click();
    assert.equal(picked, 1);
    const off = filterTab({ label: 'All', count: null, selected: false, hook: 'sms-tab', onSelect: () => {} });
    assert.equal(off.getAttribute('aria-selected'), 'false');
    assert.equal(off.queryAll('.filter-tab-count').length, 0, 'a null count still drew one');
    assert.equal(off.textContent, 'All');
  } finally {
    restore();
  }
});

test('S6: the three panes have no filter skin of their own any more — only .filter-tab draws', () => {
  const css = ['shell.css', 'styles.css']
    .map((f) => readFileSync(join(__dirname, f), 'utf8'))
    .join('\n')
    .replace(/\/\*[\s\S]*?\*\//g, '');
  const selectors = [...css.matchAll(/([^{}]+)\{[^{}]*\}/g)].flatMap((m) => m[1]!.split(',').map((s) => s.trim()));
  assert.ok(selectors.some((s) => s === '.filter-tab'), 'control: the shared rule is read');
  for (const old of ['.sms-tab', '.clip-tab', '.activity-chip', '.sms-tab-count', '.activity-chip-count']) {
    const left = selectors.filter((s) => new RegExp(`${old.replace('.', '\\.')}(?![a-z-])`).test(s));
    assert.deepEqual(left, [], `${old} still has its own skin`);
  }
});
