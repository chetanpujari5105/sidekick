import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/*
 * UI polish plan, the animation-removal group (2026-11-12): D1, D2, S1, S2.
 *
 * The owner's rule is "nothing animated that people do many times a day". Each assertion names one
 * motion that broke it, against the one selector it lived on, so a test fails on the motion coming
 * back rather than on a count of transitions anywhere.
 *
 * What it does not reach: whether a rule *paints* — a stylesheet test reads declarations, not the
 * cascade. The live look is recorded in docs/ui-polish-plan.md.
 */

const dir = __dirname;
const sheets = ['tokens.css', 'shell.css', 'styles.css'].map((name) => ({
  name,
  css: readFileSync(join(dir, name), 'utf8').replace(/\/\*[\s\S]*?\*\//g, ''),
}));

/** Every declaration block whose selector list contains exactly `selector`, in any sheet, at any depth. */
function blocksFor(selector: string): string[] {
  const out: string[] = [];
  for (const { css } of sheets) {
    const rule = /([^{}]+)\{([^{}]*)\}/g;
    for (let m = rule.exec(css); m; m = rule.exec(css)) {
      const selectors = m[1]!.split(',').map((s) => s.trim().replace(/\s+/g, ' '));
      if (selectors.includes(selector)) out.push(m[2]!);
    }
  }
  return out;
}

function declared(selector: string, property: string): string[] {
  const values: string[] = [];
  for (const block of blocksFor(selector)) {
    for (const decl of block.split(';')) {
      const [prop, ...rest] = decl.split(':');
      if (prop && prop.trim() === property) values.push(rest.join(':').trim());
    }
  }
  return values;
}

test('control: the reader finds rules it already knows are there', () => {
  assert.ok(blocksFor('.nav-pill').length >= 1, '.nav-pill');
  assert.ok(blocksFor('.photos-tile').length >= 1, '.photos-tile');
  assert.ok(blocksFor('.row-actions').length >= 1, '.row-actions');
  assert.ok(declared('.toast', 'animation').length >= 1, 'a motion that stays (the toast) is still read');
});

test('D1: changing pane does not animate the page', () => {
  assert.deepEqual(declared('.page.route-in', 'animation'), []);
  assert.deepEqual(declared('.page', 'animation'), []);
  for (const { name, css } of sheets) assert.ok(!/@keyframes page-in\b/.test(css), `${name} keeps @keyframes page-in`);
  const shell = readFileSync(join(dir, 'shell.ts'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  assert.ok(!shell.includes("'route-in'"), 'shell.ts still replays an entrance on every route');
});

test('D2: the sidebar selection jumps to its row; only its colour changes over time', () => {
  const transitions = declared('.nav-pill', 'transition');
  assert.ok(transitions.length >= 1, 'control: the pill still declares its colour transition');
  for (const value of transitions) {
    assert.ok(!/\btransform\b/.test(value), `.nav-pill transitions transform: ${value}`);
    assert.ok(!/ease-in-out/.test(value), `.nav-pill uses ease-in-out: ${value}`);
  }
});

test('S1: hovering a photo does not lift it; the border alone answers', () => {
  assert.deepEqual(declared('.photos-tile:hover', 'transform'), []);
  assert.ok(declared('.photos-tile:hover', 'border-color').length >= 1, 'control: the hover border stays');
  for (const value of declared('.photos-tile', 'transition')) {
    assert.ok(!/(^|,|\s)transform\b/.test(value), `.photos-tile transitions transform: ${value}`);
    assert.ok(!/box-shadow/.test(value), `.photos-tile transitions box-shadow: ${value}`);
  }
});

test('S2: a notification row’s actions fade in place, on hover and on keyboard focus alike', () => {
  assert.deepEqual(declared('.row-actions', 'transform'), []);
  for (const value of declared('.row-actions', 'transition')) {
    assert.ok(!/\btransform\b/.test(value), `.row-actions transitions transform: ${value}`);
  }
  assert.deepEqual(declared('.notif-row:focus-within .row-actions', 'transform'), []);
  assert.deepEqual(declared('.notif-row:hover .row-actions', 'transform'), []);
});
