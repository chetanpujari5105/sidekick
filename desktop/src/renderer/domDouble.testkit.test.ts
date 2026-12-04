import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FakeElement } from './domDouble.testkit';

// PKT-010: a test counting `tabIndex === -1` counts writes only while an unwritten element reads `undefined`.
test('an unwritten element has no tabIndex and no writes; each write is counted', () => {
  const row = new FakeElement('div');
  assert.equal(row.tabIndex, undefined, 'no default: an unwritten element must not read as -1 or 0');
  assert.equal(row.tabIndexWrites, 0);
  row.tabIndex = -1;
  row.tabIndex = 0;
  assert.equal(row.tabIndex, 0);
  assert.equal(row.tabIndexWrites, 2);
});
