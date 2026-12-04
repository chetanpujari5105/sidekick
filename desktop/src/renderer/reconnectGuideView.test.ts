import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FakeElement, installFakeDocument, el } from './domDouble.testkit';
// Side-effecting imports, in the page's order: the rule, then the view that draws it.
import '../shared/reconnectGuide';
import './reconnectGuideView';

/**
 * Roadmap row 2 — the guide's **write**. The rule is `shared/reconnectGuide.ts`; this asserts the
 * view draws exactly what the rule returns (called, not restated), and that a redraw replaces rather
 * than appends — the guide is repainted on every status, heartbeats included.
 */

type Guide = { headline: string; steps: Array<{ id: string; title: string; state: string; text: string }> };
const g = globalThis as unknown as {
  reconnectGuide: (input: Record<string, unknown>) => Guide;
  drawReconnectGuide: (host: FakeElement, status: Record<string, unknown> | null) => void;
};

function drawn(host: FakeElement) {
  return {
    headline: host.queryAll('.reconnect-guide-headline').map((n) => n.textContent),
    steps: host.queryAll('.reconnect-guide-step').map((n) => ({
      id: n.dataset.step,
      state: n.dataset.state,
      title: n.queryAll('.reconnect-guide-title')[0]?.textContent,
      text: n.queryAll('.reconnect-guide-text')[0]?.textContent,
    })),
  };
}

test('row 2: the view draws the rule’s headline and steps, each step’s state on the element', () => {
  const doc = installFakeDocument();
  try {
    const status = { phase: 'idle', pairing: { kind: 'unpaired' }, paired: false };
    const host = el('div');
    g.drawReconnectGuide(host, status);
    const rule = g.reconnectGuide({ phase: 'idle', pairing: 'unpaired' });
    assert.deepEqual(drawn(host), {
      headline: [rule.headline],
      steps: rule.steps.map((s) => ({ id: s.id, state: s.state, title: s.title, text: s.text })),
    });
    assert.equal(drawn(host).steps.length, 4, 'control: four steps were drawn');
  } finally {
    doc.restore();
  }
});

test('row 2: a redraw replaces the guide — one headline and four steps after many statuses', () => {
  const doc = installFakeDocument();
  try {
    const host = el('div');
    g.drawReconnectGuide(host, { phase: 'searching', pairing: { kind: 'paired' }, paired: true });
    g.drawReconnectGuide(host, { phase: 'connected', pairing: { kind: 'paired' }, paired: true });
    const now = drawn(host);
    assert.equal(now.headline.length, 1);
    assert.equal(now.steps.length, 4);
    assert.ok(now.steps.every((s) => s.state === 'ok'), 'the last status wins');
  } finally {
    doc.restore();
  }
});

test('row 2: the status’s pairing object, or the deprecated boolean alone, both reach the rule', () => {
  const doc = installFakeDocument();
  try {
    const host = el('div');
    g.drawReconnectGuide(host, { phase: 'idle', paired: false });
    assert.equal(drawn(host).steps[3]!.state, 'problem', 'no pairing object: `paired: false` still means unpaired');
    g.drawReconnectGuide(host, { phase: 'idle', paired: true, pairing: { kind: 'repudiated', sinceMillis: 1 }, lastError: 'x', lastFailureKind: 'certificate-refused' });
    assert.equal(drawn(host).steps[3]!.text, 'x');
    g.drawReconnectGuide(host, null);
    assert.equal(drawn(host).steps.length, 0, 'no status: nothing is claimed');
  } finally {
    doc.restore();
  }
});
