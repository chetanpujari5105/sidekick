/**
 * Draws the guided reconnect (roadmap row 2) from a link status. The decision is
 * `shared/reconnectGuide.ts`; this only turns the status into the rule's input and the rule's answer
 * into elements, so the two surfaces that show it — Settings → Connection and the pairing screen —
 * cannot disagree.
 *
 * Each step carries its state on `data-state`, so a check reads the state without matching words
 * and the stylesheet has one thing to switch on.
 *
 * Plain script, no `export` — the page loads this with a `<script>` tag (defect 94).
 */

interface ReconnectGuideStatus {
  phase?: string;
  paired?: boolean;
  pairing?: { kind: string };
  lastError?: string;
  lastFailureKind?: string;
  lastReach?: { kind: string; localNetworkSuspected: boolean };
}

const RECONNECT_STATE_WORDS: Record<string, string> = {
  ok: 'Passed',
  problem: 'Problem',
  check: 'Check',
  after: 'Not yet',
};

function drawReconnectGuide(host: HTMLElement, status: ReconnectGuideStatus | null): void {
  if (!status) {
    // No status yet: claim nothing rather than drawing four steps about a link nobody has read.
    host.replaceChildren();
    return;
  }
  const rule = (globalThis as unknown as {
    reconnectGuide: (input: Record<string, unknown>) => {
      headline: string;
      steps: Array<{ id: string; title: string; state: string; text: string }>;
    };
  }).reconnectGuide;
  const guide = rule({
    phase: status.phase,
    // The three-state pairing when the status has it; the deprecated boolean only as a fallback.
    pairing: status.pairing?.kind ?? (status.paired ? 'paired' : 'unpaired'),
    lastError: status.lastError,
    lastFailureKind: status.lastFailureKind,
    lastReach: status.lastReach,
  });

  const headline = document.createElement('p');
  headline.className = 'reconnect-guide-headline';
  headline.textContent = guide.headline;

  const list = document.createElement('ol');
  list.className = 'reconnect-guide-steps';
  for (const step of guide.steps) {
    const item = document.createElement('li');
    item.className = 'reconnect-guide-step';
    item.dataset.step = step.id;
    item.dataset.state = step.state;
    const head = document.createElement('div');
    head.className = 'reconnect-guide-head';
    const title = document.createElement('span');
    title.className = 'reconnect-guide-title';
    title.textContent = step.title;
    const word = document.createElement('span');
    word.className = 'reconnect-guide-state';
    word.textContent = RECONNECT_STATE_WORDS[step.state] ?? step.state;
    head.append(title, word);
    const text = document.createElement('p');
    text.className = 'reconnect-guide-text';
    text.textContent = step.text;
    item.append(head, text);
    list.appendChild(item);
  }
  host.replaceChildren(headline, list);
}

if (typeof globalThis !== 'undefined') {
  (globalThis as unknown as Record<string, unknown>).drawReconnectGuide = drawReconnectGuide;
}
