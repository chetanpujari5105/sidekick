import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { revealIntoView } from './reducedMotion';

/*
 * UI polish plan M1 (2026-11-12). Reduce Motion was honoured in CSS (`scroll-behavior: auto
 * !important` in tokens.css) but not by the two deep-link reveals, which called
 * `scrollIntoView({ behavior: 'smooth' })` from JavaScript — a call CSS never reaches.
 */
function fakeWindow(reduced: boolean) {
  const asked: string[] = [];
  return {
    asked,
    matchMedia: (query: string) => {
      asked.push(query);
      return { matches: reduced && query === '(prefers-reduced-motion: reduce)' };
    },
  };
}

function fakeTarget() {
  const calls: unknown[] = [];
  return { calls, scrollIntoView: (opts: unknown) => calls.push(opts) };
}

test('a reveal scrolls instantly under Reduce Motion, and smoothly without it', () => {
  const reduced = fakeTarget();
  revealIntoView(reduced, fakeWindow(true));
  assert.deepEqual(reduced.calls, [{ block: 'center', behavior: 'auto' }]);

  const normal = fakeTarget();
  const win = fakeWindow(false);
  revealIntoView(normal, win);
  assert.deepEqual(normal.calls, [{ block: 'center', behavior: 'smooth' }]);
  assert.deepEqual(win.asked, ['(prefers-reduced-motion: reduce)'], 'it asks the one query that means it');
});

test('a window that cannot answer the query gets the instant scroll, not the animated one', () => {
  const target = fakeTarget();
  revealIntoView(target, {});
  assert.deepEqual(target.calls, [{ block: 'center', behavior: 'auto' }]);
});

test('no renderer code asks for a smooth scroll except through revealIntoView', () => {
  const dirs = [join(__dirname, '..', 'renderer'), __dirname];
  const offenders: string[] = [];
  let scanned = 0;
  for (const dir of dirs) {
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.ts') || name.endsWith('.test.ts') || name.endsWith('.testkit.ts')) continue;
      if (name === 'reducedMotion.ts') continue;
      scanned += 1;
      const code = readFileSync(join(dir, name), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
      if (/behavior:\s*['"]smooth['"]/.test(code)) offenders.push(name);
    }
  }
  assert.ok(scanned > 20, `control: the scan reached the renderer (${scanned} files)`);
  assert.deepEqual(offenders, []);
});
