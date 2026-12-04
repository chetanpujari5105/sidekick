import { test } from 'node:test';
import assert from 'node:assert/strict';

const { selectionAfterClick, selectionOfAll, selectAllBelongsToPane } = require('./selection.ts') as {
  selectionAfterClick: (s: State, id: string, order: string[], m: { extend: boolean; toggle: boolean }) => State;
  selectionOfAll: (order: string[]) => State;
  selectAllBelongsToPane: (active: { tagName?: string; isContentEditable?: boolean; type?: string } | null) => boolean;
};
type State = { ids: string[]; anchor: string | null; current: string | null };

const ORDER = ['a', 'b', 'c', 'd', 'e'];
const NONE: State = { ids: [], anchor: null, current: null };
const plain = { extend: false, toggle: false };
const shift = { extend: true, toggle: false };
const cmd = { extend: false, toggle: true };

test('a click replaces the selection and anchors there', () => {
  assert.deepEqual(selectionAfterClick({ ids: ['a', 'b'], anchor: 'a', current: 'b' }, 'd', ORDER, plain), { ids: ['d'], anchor: 'd', current: 'd' });
});

test('⇧-click selects the drawn range from the anchor, and the anchor stays put', () => {
  let s = selectionAfterClick(NONE, 'b', ORDER, plain);
  s = selectionAfterClick(s, 'd', ORDER, shift);
  assert.deepEqual(s, { ids: ['b', 'c', 'd'], anchor: 'b', current: 'd' });
  s = selectionAfterClick(s, 'a', ORDER, shift);
  assert.deepEqual(s.ids, ['a', 'b'], 'a second ⇧-click re-draws from the same anchor, upward');
});

test('⇧-click with an anchor no longer drawn is a plain click, never a guessed range', () => {
  assert.deepEqual(selectionAfterClick({ ids: ['z'], anchor: 'z', current: 'z' }, 'c', ORDER, shift), { ids: ['c'], anchor: 'c', current: 'c' });
});

test('⌘-click adds and removes, and keeps drawn order', () => {
  let s = selectionAfterClick(NONE, 'd', ORDER, plain);
  s = selectionAfterClick(s, 'a', ORDER, cmd);
  assert.deepEqual(s.ids, ['a', 'd']);
  assert.equal(s.current, 'a');
  s = selectionAfterClick(s, 'a', ORDER, cmd);
  assert.deepEqual(s, { ids: ['d'], anchor: 'a', current: 'd' }, 'the card moves to what is still selected');
});

test('⌘-click on the only selected item leaves nothing selected, as Finder does', () => {
  // Feedback round 1, item 5: Files kept the last row selected (`size > 1`), reproduced on the
  // running app with real ⌘-click events.
  const s = selectionAfterClick({ ids: ['c'], anchor: 'c', current: 'c' }, 'c', ORDER, cmd);
  assert.deepEqual(s.ids, []);
  assert.equal(s.current, null);
});

test('select all takes every drawn item, in drawn order', () => {
  assert.deepEqual(selectionOfAll(ORDER), { ids: ORDER, anchor: 'a', current: 'a' });
  assert.deepEqual(selectionOfAll([]), NONE);
});

test('⌘A belongs to the pane unless a text field has focus', () => {
  assert.equal(selectAllBelongsToPane(null), true);
  assert.equal(selectAllBelongsToPane({ tagName: 'DIV' }), true);
  assert.equal(selectAllBelongsToPane({ tagName: 'BUTTON' }), true);
  assert.equal(selectAllBelongsToPane({ tagName: 'INPUT', type: 'search' }), false, 'the filter box keeps its own ⌘A');
  assert.equal(selectAllBelongsToPane({ tagName: 'INPUT' }), false, 'an input with no type is text');
  assert.equal(selectAllBelongsToPane({ tagName: 'TEXTAREA' }), false);
  assert.equal(selectAllBelongsToPane({ tagName: 'DIV', isContentEditable: true }), false);
  assert.equal(selectAllBelongsToPane({ tagName: 'INPUT', type: 'checkbox' }), true);
});
