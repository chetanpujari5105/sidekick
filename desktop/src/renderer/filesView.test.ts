import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FakeElement, installFakeDocument, el } from './domDouble.testkit';
import '../shared/filesRoots';
import '../shared/selection';
import '../shared/sendBatch';
import '../shared/transferQueue';
import '../shared/filesListing';
import '../shared/returnRefresh';
import './icons';
import './stateBlock';
import './overflowTitle';
import './files';

/**
 * The Files pane's **view class**, driven for real — the first entry off the renderer-view debt
 * list, and the reason that list exists.
 *
 * ### What broke, twice, in opposite directions
 *
 * The `Download` wall has two homes: inside the state card when the pane has at most one root, and
 * as a line in the rail otherwise. Slice 7 drew it in the wrong one; slice 9 drew it in the *other*
 * wrong one, when a second grant-free root made `roots.length > 1` permanently true and the state
 * card stopped being drawn at all. Both shipped green.
 *
 * The fix put the decision in `shared/filesRoots.ts` — `downloadWallHome` answers one value and
 * `wallHomeVisibility` turns it into two complementary flags — and `filesRoots.test.ts` asserts
 * exactly one is true. **That is a test of the rule, not of the drawing.** Four tests went red on
 * the mutation that broke it the second time, and none of them touched the renderer. This file is
 * the half that was missing: it asserts the wall is *on screen exactly once*, in every state the
 * pane can be in, by reading the elements the pane actually wrote to.
 *
 * The DOM is the double; `domDouble.testkit.ts` says which half that leaves unmeasured.
 */

type RootRow = { rootId: string; label: string; kind: string; writable: boolean; freeBytes: number | null };

const TREE: RootRow = { rootId: 'saf:DCIM', label: 'DCIM', kind: 'tree', writable: true, freeBytes: 1e10 };
const DOWNLOADS: RootRow = { rootId: 'downloads:connectsuite', label: 'ConnectSuite', kind: 'downloads', writable: true, freeBytes: 1e10 };
const APP: RootRow = { rootId: 'app:files', label: 'App files', kind: 'app', writable: true, freeBytes: 1e10 };

class FakeBridge {
  roots: RootRow[] = [];
  grantHint: string | null = null;
  push: boolean | undefined = true;
  rootsResult: { ok: boolean; data?: unknown; reason?: string; code?: string } | null = null;
  entries: unknown[] = [];
  listOk = true;
  readonly calls: string[] = [];

  async fsRoots() {
    this.calls.push('fsRoots');
    if (this.rootsResult) return this.rootsResult as never;
    return {
      ok: true as const,
      data: { roots: this.roots, grantHint: this.grantHint, push: this.push },
    };
  }
  async fsList() {
    this.calls.push('fsList');
    if (!this.listOk) return { ok: false as const, reason: 'fs.list timed out', code: 'TIMEOUT' };
    return { ok: true as const, data: { entries: this.entries, hasMore: false } };
  }
  /** Every send, in order — the assertion that nothing moved before Send is on this list. */
  readonly sent: string[] = [];
  /** How a send resolves. Each call takes the next; the default is a plain success. */
  sendResults: Array<{ ok: boolean; reason?: string; code?: string; sentAs?: string }> = [];
  /** Called when a send is agreed, so a test can play the phone's events against the right id. */
  onAgreed: ((source: string) => void) | null = null;
  /** Where each send was aimed — root and folder — in order. */
  readonly sentTo: string[] = [];
  async fsSend(options: { source: string; rootId?: string; path?: string }) {
    this.sent.push(options.source);
    this.sentTo.push(`${options.rootId}/${options.path}`);
    this.onAgreed?.(options.source);
    return this.sendResults.shift() ?? { ok: true };
  }
  picked: Array<{ source: string; name: string; size: number }> = [];
  async fsPickSend() {
    return { ok: true as const, data: { files: this.picked, skipped: 0 } };
  }
  readonly cancelled: string[] = [];
  async fsCancel(options: { transferId: string }) {
    this.cancelled.push(options.transferId);
    return { ok: true };
  }
  /** Row 6: hashes abandoned, by source. */
  readonly aborted: string[] = [];
  async fsSendAbort(options: { source: string }) {
    this.aborted.push(options.source);
    return { aborted: true };
  }
  pathForFile(file: { name: string; path?: string }) {
    return file.path ?? '';
  }
  /** S4: what the native drop sheet was asked about, and how the person answered it. */
  readonly sheetAsked: string[][] = [];
  sheetAnswer: 'send' | 'cancel' = 'cancel';
  async fsConfirmDrop(paths: string[]) {
    this.sheetAsked.push(paths);
    if (this.sheetAnswer === 'cancel') return { ok: false as const, reason: 'cancelled' };
    return { ok: true as const, data: { files: paths.map((source) => ({ source, name: source.split('/').pop()!, size: 5 })), skipped: 0 } };
  }
  async fsPull() {
    return { ok: true as const, path: '/tmp/x' };
  }
  fsDrag() {
    /* nothing to do in a double */
  }
  async fsThumbs() {
    return { ok: true as const, data: { thumbs: [] } };
  }
}

interface Pane {
  bridge: FakeBridge;
  banner: FakeElement;
  rail: FakeElement;
  hint: FakeElement;
  wall: FakeElement;
  crumbs: FakeElement;
  state: FakeElement;
  table: FakeElement;
  footer: FakeElement;
  drop: FakeElement;
  detail: FakeElement;
  tools: FakeElement;
  transfers: FakeElement;
  view: {
    refresh(): Promise<void>;
    setAdvertised(on: boolean, reason: string | null): void;
    setPhoneName(name: string): void;
    pickAndOffer(): Promise<void>;
    onPushAgreed(agreed: { source: string; transferId: string; name: string }): void;
    onTransferEvent(envelope: unknown): void;
  };
  restore: () => void;
}

function mount(): Pane {
  const fake = installFakeDocument();
  const bridge = new FakeBridge();
  const parts = {
    banner: el('div'),
    rail: el('div'),
    hint: el('div'),
    wall: el('p'),
    crumbs: el('div'),
    state: el('div'),
    table: el('div'),
    footer: el('div'),
    drop: el('div'),
    detail: el('div'),
    tools: el('div'),
    transfers: el('section'),
  };
  const View = (globalThis as Record<string, unknown>).FilesView as new (
    ...args: unknown[]
  ) => Pane['view'];
  const view = new View(
    bridge,
    parts.banner,
    parts.rail,
    parts.hint,
    parts.wall,
    parts.crumbs,
    parts.state,
    parts.table,
    parts.footer,
    parts.drop,
    parts.detail,
    parts.tools,
    parts.transfers,
  );
  return { bridge, ...parts, view, restore: fake.restore };
}

/**
 * Where the `Download` wall is actually on screen, counted from the drawn tree.
 *
 * Not from `downloadWallHome` — asking the rule where it put the wall is asking the thing under
 * test to describe itself, which is the model-instead-of-call fault. This reads the two elements the
 * pane writes to.
 */
function wallHomes(pane: Pane): { railLine: boolean; stateCard: boolean } {
  const railLine = !pane.wall.hidden && pane.wall.textContent.length > 0;
  const stateCard =
    !pane.state.hidden &&
    pane.state
      .queryAll('.state-body')
      .some((p) => p.textContent.toLowerCase().includes('download'));
  return { railLine, stateCard };
}

/**
 * Every state the pane can reach, with what the wall should do in it.
 *
 * `expectWall: true` means *on screen exactly once*; `false` means *deliberately absent*.
 *
 * **The two `false` rows were a surprise and are the useful part of this file.**
 * `wallHomeVisibility` answers `stateCard: true` for M4 and M5 — and those two cards' bodies carry
 * no wall copy at all, so the wall is on screen **zero** times there. That is correct behaviour:
 * when the pane could not load, or the phone is not offering Files, the user's problem is the
 * failure and not a note about which folder Android refuses to share. But it means
 * `wallHomeVisibility` is a claim about **which container the wall would live in**, not a claim
 * that a wall is drawn — and reading it as the second is exactly how somebody would conclude the
 * wall is covered in five states when it appears in three.
 *
 * Measured before it was asserted, by evaluating `filesPaneView` over all five inputs:
 *
 * ```
 * unavailable        id=M5 shared=0 home=state-card bodyMentionsDownload=false
 * ready 0 roots      id=M2 shared=0 home=state-card bodyMentionsDownload=true
 * ready 2 grant-free id=M2 shared=0 home=state-card bodyMentionsDownload=true
 * ready with a tree  id=M3 shared=1 home=rail-line  bodyMentionsDownload=true
 * failed             id=M4 shared=0 home=state-card bodyMentionsDownload=false
 * ```
 */
const WALL_STATES: { name: string; expectWall: boolean; setup: (pane: Pane) => Promise<void> }[] = [
  {
    name: 'M5 — unavailable, the phone is not offering files',
    expectWall: false,
    setup: async (pane) => {
      pane.view.setAdvertised(false, 'Storage permission is off on the phone.');
    },
  },
  {
    name: 'M2 — ready with no granted folders at all',
    expectWall: true,
    setup: async (pane) => {
      pane.view.setAdvertised(true, null);
      pane.bridge.roots = [];
      await pane.view.refresh();
    },
  },
  {
    name: 'M2 — ready with only the two grant-free roots (the slice-9 break)',
    expectWall: true,
    setup: async (pane) => {
      pane.view.setAdvertised(true, null);
      pane.bridge.roots = [DOWNLOADS, APP];
      await pane.view.refresh();
    },
  },
  {
    name: 'M3 — ready with a granted tree',
    expectWall: true,
    setup: async (pane) => {
      pane.view.setAdvertised(true, null);
      pane.bridge.roots = [DOWNLOADS, APP, TREE];
      await pane.view.refresh();
    },
  },
  {
    name: 'M4 — the roots fetch failed',
    expectWall: false,
    setup: async (pane) => {
      pane.view.setAdvertised(true, null);
      pane.bridge.rootsResult = { ok: false, reason: 'fs.list timed out after 10000ms', code: 'TIMEOUT' };
      await pane.view.refresh();
    },
  },
];

test('the Download wall has exactly one home wherever it is drawn, and none where it should not be', async () => {
  // The regression that broke twice, asserted over the whole state space rather than the one state
  // somebody happened to be looking at. Slice 7 and slice 9 each had a state where this holds and a
  // state where it does not, which is why one screenshot could not have caught either.
  //
  // The two `expectWall: false` rows are asserted as firmly as the three `true` ones: a change that
  // starts drawing the wall over a failed fetch is a regression in the other direction, and this is
  // what would catch it.
  for (const scenario of WALL_STATES) {
    const pane = mount();
    try {
      await scenario.setup(pane);
      const homes = wallHomes(pane);
      const count = Number(homes.railLine) + Number(homes.stateCard);
      assert.equal(
        count,
        scenario.expectWall ? 1 : 0,
        `${scenario.name}: the wall is on screen ${count} time(s), expected ` +
          `${scenario.expectWall ? 1 : 0} — railLine=${homes.railLine} stateCard=${homes.stateCard}`,
      );
    } finally {
      pane.restore();
    }
  }
});

test('control — the wall detector can see a wall, so its zeroes mean something', async () => {
  // Without this, a `wallHomes` that always returned false would pass both `expectWall: false` rows
  // and, worse, would make the three `true` rows the only thing keeping it honest.
  const pane = mount();
  try {
    pane.view.setAdvertised(true, null);
    pane.bridge.roots = [DOWNLOADS, APP, TREE];
    await pane.view.refresh();
    assert.equal(wallHomes(pane).railLine, true, 'the rail-line home is detectable');
    assert.ok(pane.wall.textContent.length > 20, 'and it has the wall copy in it');
  } finally {
    pane.restore();
  }
  const empty = mount();
  try {
    empty.view.setAdvertised(true, null);
    empty.bridge.roots = [];
    await empty.view.refresh();
    assert.equal(wallHomes(empty).stateCard, true, 'the state-card home is detectable too');
  } finally {
    empty.restore();
  }
});

test('the state card is drawn in the almost-empty states and not over a populated rail', async () => {
  // The slice-9 break in its own right: two grant-free roots made `roots.length > 1` permanently
  // true and the M2 card stopped being drawn — no headline, no guidance, on the one screen where
  // the user has done nothing yet.
  const empty = mount();
  try {
    empty.view.setAdvertised(true, null);
    empty.bridge.roots = [DOWNLOADS, APP];
    await empty.view.refresh();
    assert.equal(empty.state.hidden, false, 'a phone with nothing shared must still get a card');
    assert.ok(
      empty.state.queryAll('.state-headline').length === 1,
      'exactly one headline',
    );
  } finally {
    empty.restore();
  }

  const populated = mount();
  try {
    populated.view.setAdvertised(true, null);
    populated.bridge.roots = [DOWNLOADS, APP, TREE];
    await populated.view.refresh();
    assert.equal(populated.state.hidden, true, 'a populated rail needs no state card');
    assert.equal(wallHomes(populated).railLine, true, 'and the wall moves to its other home');
  } finally {
    populated.restore();
  }
});

test('empty and failed are visibly different — four ways, in the drawn tree', async () => {
  const empty = mount();
  const failed = mount();
  try {
    empty.view.setAdvertised(true, null);
    empty.bridge.roots = [];
    await empty.view.refresh();

    failed.view.setAdvertised(true, null);
    failed.bridge.rootsResult = { ok: false, reason: 'the phone did not answer', code: 'TIMEOUT' };
    await failed.view.refresh();

    const card = (pane: Pane) => pane.state.queryAll('.state-block')[0]!;
    assert.notEqual(card(empty).dataset.state, card(failed).dataset.state, 'different state ids');
    /*
     * The tone is `data-tone` now, written by the component from the kind, rather than a class the
     * caller chose. That is a stronger assertion than the class string it replaces: a pane cannot
     * set it to anything, so `empty` and `error` cannot be made to agree by a caller's mistake.
     */
    assert.notEqual(card(empty).dataset.tone, card(failed).dataset.tone, 'different tone');
    assert.equal(card(empty).dataset.kind, 'empty');
    assert.equal(card(failed).dataset.kind, 'error');
    assert.notEqual(
      empty.state.queryAll('.state-headline')[0]!.textContent,
      failed.state.queryAll('.state-headline')[0]!.textContent,
      'different headline',
    );
    assert.equal(empty.state.queryAll('.state-action').length, 0, 'no retry on an empty pane');
    assert.equal(failed.state.queryAll('.state-action').length, 1, 'a retry on a failed one');
    assert.ok(
      failed.state.queryAll('.state-code')[0]!.textContent.includes('TIMEOUT'),
      'the phone’s code reaches the user — diagnosable beats tidy',
    );
  } finally {
    empty.restore();
    failed.restore();
  }
});

test('the drop tile appears only when the phone says it will receive files', async () => {
  // Never a constant and never a guess: a phone built before push shipped omits the field, and an
  // absent field must read as false or the tile appears over a phone that answers FEATURE_UNAVAILABLE.
  for (const [push, expected] of [
    [true, false],
    [false, true],
    [undefined, true],
  ] as const) {
    const pane = mount();
    try {
      pane.view.setAdvertised(true, null);
      pane.bridge.roots = [DOWNLOADS, TREE];
      pane.bridge.push = push;
      await pane.view.refresh();
      assert.equal(
        pane.drop.hidden,
        expected,
        `push=${String(push)} must leave the drop tile ${expected ? 'hidden' : 'shown'}`,
      );
    } finally {
      pane.restore();
    }
  }
});

test('an unavailable pane shows the phone’s own sentence and no drop tile', async () => {
  const pane = mount();
  try {
    pane.view.setAdvertised(false, 'Storage permission is off on the phone.');
    assert.equal(pane.drop.hidden, true, 'nothing to drop onto a phone that is not offering files');
    assert.ok(
      pane.state.textContent.includes('Storage permission is off on the phone.'),
      'the phone knows which grant is missing and this side does not — so it is quoted verbatim',
    );
  } finally {
    pane.restore();
  }
});

test('two refreshes at once join the run in flight — the race that produced the empty table', async () => {
  // A route opening and a capability arriving both called refresh() within a frame; one listed 28
  // entries and the other reset the listing underneath it and timed out, and the pane settled on an
  // empty table with no error — the one outcome the tagged union was built to make impossible.
  const pane = mount();
  try {
    pane.view.setAdvertised(true, null);
    pane.bridge.roots = [DOWNLOADS, TREE];
    await Promise.all([pane.view.refresh(), pane.view.refresh(), pane.view.refresh()]);
    assert.equal(
      pane.bridge.calls.filter((c) => c === 'fsRoots').length,
      1,
      'the second and third callers joined rather than starting another run',
    );
  } finally {
    pane.restore();
  }
});

test('control — the harness can see a rail row, so an absence above means something', async () => {
  const pane = mount();
  try {
    pane.view.setAdvertised(true, null);
    pane.bridge.roots = [DOWNLOADS, APP, TREE];
    await pane.view.refresh();
    assert.equal(pane.rail.queryAll('.files-root').length, 3, 'three roots, three rows');
    assert.deepEqual(
      pane.rail.queryAll('.files-root-name').map((n) => n.textContent),
      ['Received files', 'Sidekick private storage', 'DCIM'],
      'the two fixed roots by kind (rootName), a granted tree by the phone’s label, in the phone’s order',
    );
  } finally {
    pane.restore();
  }
});

test('a writable folder draws only its name; where, access and free space are its tooltip (feedback round 1, item 2)', async () => {
  const pane = mount();
  try {
    pane.view.setAdvertised(true, null);
    pane.bridge.roots = [DOWNLOADS, APP, { ...TREE, writable: false }];
    await pane.view.refresh();
    const rows = pane.rail.queryAll('.files-root');
    assert.equal(rows.length, 3, 'control: three roots, three rows');
    assert.deepEqual(
      rows.map((r) => r.queryAll('.files-root-meta').map((m) => m.textContent)),
      [[], [], ['Read only']],
      'no grey line under a writable folder; a read-only one says so, because a drop there will be refused',
    );
    assert.match(rows[0]!.title, /^Download\/ConnectSuite on the phone · read and write · /, rows[0]!.title);
    assert.equal(rows[0]!.getAttribute('aria-description'), rows[0]!.title, 'a screen reader gets what the pointer gets');
    assert.match(rows[2]!.title, /read only/, rows[2]!.title);
  } finally {
    pane.restore();
  }
});

test('the two fixed roots are named by what they are, so a destination cannot be taken for the other one', async () => {
  // 2026-10-07 22:2x: `Download/ConnectSuite` was listed as "Received files" and the app-private root
  // as "ConnectSuite" — the on-disk name of the OTHER root's folder. A root chosen by that name was
  // app-private, and the drop tile then promised "…send them to ConnectSuite". The phone in this test
  // is the old one, still sending that label, which is the one every installed phone sends today.
  const OLD_APP: RootRow = { ...APP, label: 'ConnectSuite' };
  const pane = mount();
  try {
    await readyToSend(pane, [{ ...DOWNLOADS, label: 'Received files' }, OLD_APP, TREE]);
    const rows = pane.rail.queryAll('.files-root');
    assert.equal(rows.length, 3, 'control: three roots, three rows');
    const appRow = rows[1]!.textContent;
    assert.doesNotMatch(appRow, /ConnectSuite/, 'the private root never wears the received folder’s name');
    assert.match(appRow, /private/i, 'it says it is private to Sidekick');
    // Where each one is on the phone moved from a grey line to the tooltip (feedback round 1, item 2).
    assert.doesNotMatch(rows[1]!.title, /Download\/ConnectSuite/, 'nor in its tooltip');
    assert.match(rows[0]!.title, /Download\/ConnectSuite/, 'the received root says where it is on the phone');
    rows[1]!.dispatch('click', {});
    for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r));
    assert.equal(pane.drop.hidden, false, 'control: the private root still takes a drop');
    assert.doesNotMatch(pane.drop.textContent, /ConnectSuite/, pane.drop.textContent);
    assert.doesNotMatch(pane.crumbs.textContent, /ConnectSuite/, pane.crumbs.textContent);
  } finally {
    pane.restore();
  }
});

// ---- Feature B: Send to phone (2026-09-23) -------------------------------------------------------

/** The button that confirms or ends a send, found by its role in the card rather than a pixel. */
function cardButton(pane: Pane, label: string): FakeElement {
  const found = pane.detail.queryAll('button').filter((b) => b.textContent === label);
  assert.equal(found.length, 1, `exactly one "${label}" button on the send card`);
  return found[0]!;
}

async function readyToSend(pane: Pane, roots: RootRow[] = [DOWNLOADS, TREE]): Promise<void> {
  pane.view.setAdvertised(true, null);
  pane.bridge.roots = roots;
  pane.bridge.push = true;
  pane.view.setPhoneName('Samsung SM-S938B');
  await pane.view.refresh();
}

test('picking files sends nothing until Send is pressed, and the card names phone and folder', async () => {
  const pane = mount();
  try {
    await readyToSend(pane);
    pane.bridge.picked = [
      { source: '/m/a.jpg', name: 'a.jpg', size: 2048 },
      { source: '/m/b.pdf', name: 'b.pdf', size: 4096 },
    ];
    await pane.view.pickAndOffer();
    assert.deepEqual(pane.bridge.sent, [], 'a confirmation, not a send');
    const text = pane.detail.textContent;
    assert.ok(text.includes('Send 2 files to Samsung SM-S938B?'), text);
    assert.ok(text.includes('DCIM'), 'the destination is the folder open in the pane');
    assert.ok(text.includes('arrives as “name (2)”'), 'the collision rule is stated before sending');

    cardButton(pane, 'Cancel').click();
    assert.deepEqual(pane.bridge.sent, [], 'Cancel sends nothing');
    assert.equal(pane.detail.textContent.includes('Send 2 files'), false, 'and the card is gone');
  } finally {
    pane.restore();
  }
});

test('the bar and "arrived" come from the phone’s events, never from the Mac finishing its write', async () => {
  const pane = mount();
  try {
    await readyToSend(pane);
    pane.bridge.picked = [{ source: '/m/v.mov', name: 'v.mov', size: 1000 }];
    // The phone acks before the bytes move; the pane learns the id at that moment.
    pane.bridge.onAgreed = (source) =>
      pane.view.onPushAgreed({ source, transferId: 't-1', name: 'v.mov' });
    await pane.view.pickAndOffer();
    cardButton(pane, 'Send').click();
    await new Promise((r) => setImmediate(r));

    assert.deepEqual(pane.bridge.sent, ['/m/v.mov']);
    const phaseOf = () => pane.detail.queryAll('.files-send-item')[0]!.dataset.phase;
    assert.equal(phaseOf(), 'confirming', 'the Mac has written; the phone has not answered');
    assert.equal(pane.detail.textContent.includes('arrived on'), false);

    pane.view.onTransferEvent({ type: 'fs.transfer.progress', payload: { transferId: 't-other', bytes: 900 } });
    const bar = pane.detail.queryAll('progress')[0]!;
    assert.equal((bar as unknown as { value: number }).value, 0, 'another transfer’s bytes move nothing');

    pane.view.onTransferEvent({
      type: 'fs.transfer.done',
      payload: { transferId: 't-1', ok: true, bytes: 1000, verified: true },
    });
    assert.equal(phaseOf(), 'arrived');
    assert.ok(pane.detail.textContent.includes('1 file arrived on Samsung SM-S938B'));
    assert.ok(pane.detail.textContent.includes('checksum matched'));
  } finally {
    pane.restore();
  }
});

test('S4: a drop asks the main process’s native sheet; Cancel there sends nothing and draws nothing', async () => {
  const pane = mount();
  try {
    await readyToSend(pane);
    pane.bridge.sheetAnswer = 'cancel';
    const before = pane.detail.textContent;
    pane.drop.dispatch('drop', {
      dataTransfer: {
        files: [
          { name: 'real.txt', size: 5, path: '/m/real.txt' },
          { name: 'from-a-browser.png', size: 9 },
        ],
      },
    });
    await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual(pane.bridge.sheetAsked, [['/m/real.txt']], 'only the file with a path is asked about');
    assert.deepEqual(pane.bridge.sent, [], 'cancelled in the sheet: nothing sent');
    assert.equal(pane.detail.textContent, before, 'and nothing drawn — the in-page card is not a second confirmation');
  } finally {
    pane.restore();
  }
});

test('S4: Send in the native sheet sends exactly the confirmed files; a pathless file is not sent', async () => {
  const pane = mount();
  try {
    await readyToSend(pane);
    pane.bridge.sheetAnswer = 'send';
    pane.drop.dispatch('drop', {
      dataTransfer: {
        files: [
          { name: 'real.txt', size: 5, path: '/m/real.txt' },
          { name: 'from-a-browser.png', size: 9 },
        ],
      },
    });
    for (let i = 0; i < 5; i += 1) await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual(pane.bridge.sent, ['/m/real.txt']);
  } finally {
    pane.restore();
  }
});

test('Send to phone… is drawn only where the drop tile is — push served and a writable folder', async () => {
  for (const [label, roots, push, expected] of [
    ['push served, writable', [DOWNLOADS, TREE], true, 1],
    ['push not served', [DOWNLOADS, TREE], false, 0],
    ['read-only folder', [{ ...TREE, writable: false }], true, 0],
  ] as const) {
    const pane = mount();
    try {
      pane.view.setAdvertised(true, null);
      pane.bridge.roots = roots as RootRow[];
      pane.bridge.push = push;
      await pane.view.refresh();
      // The Send button specifically — the toolbar also holds sort and view controls now.
      const send = pane.tools.queryAll('.files-send-button');
      assert.equal(send.length, 1, 'built once, shown or hidden');
      assert.equal(send[0]!.hidden ? 0 : 1, expected, label);
      assert.equal(pane.drop.hidden, expected === 0, `${label}: the tile agrees with the button`);
    } finally {
      pane.restore();
    }
  }
});

test('Stop cancels every file in flight on the phone and starts nothing queued', async () => {
  const pane = mount();
  try {
    await readyToSend(pane);
    pane.bridge.picked = [1, 2, 3, 4, 5].map((n) => ({ source: `/m/${n}.bin`, name: `${n}.bin`, size: 10 }));
    const releases: Array<() => void> = [];
    pane.bridge.onAgreed = (source) =>
      pane.view.onPushAgreed({ source, transferId: `t-${source}`, name: source.slice(3) });
    // Hold every send open so Stop lands while they are in flight.
    const original = pane.bridge.fsSend.bind(pane.bridge);
    pane.bridge.fsSend = async (options: { source: string }) => {
      const result = original(options);
      await new Promise<void>((r) => { releases.push(r); });
      return result;
    };
    await pane.view.pickAndOffer();
    cardButton(pane, 'Send').click();
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(pane.bridge.sent, ['/m/1.bin', '/m/2.bin', '/m/3.bin'], 'three in flight, two queued');
    cardButton(pane, 'Stop').click();
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(pane.bridge.cancelled, ['t-/m/1.bin', 't-/m/2.bin', 't-/m/3.bin'], 'every live transfer is cancelled by id');
    for (const r of releases) r();
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(pane.bridge.sent, ['/m/1.bin', '/m/2.bin', '/m/3.bin'], 'the queued files never started');
    const phases = pane.detail.queryAll('.files-send-item').map((li) => li.dataset.phase);
    assert.deepEqual(phases.slice(3), ['cancelled', 'cancelled']);
  } finally {
    pane.restore();
  }
});

test('three sends at once: each finished write lets the next file start while the phone commits', async () => {
  const pane = mount();
  try {
    await readyToSend(pane);
    pane.bridge.picked = [1, 2, 3, 4, 5].map((n) => ({ source: `/m/${n}.bin`, name: `${n}.bin`, size: 10 }));
    pane.bridge.onAgreed = (source) =>
      pane.view.onPushAgreed({ source, transferId: `t-${source}`, name: source.slice(3) });
    const releases: Array<() => void> = [];
    const original = pane.bridge.fsSend.bind(pane.bridge);
    pane.bridge.fsSend = async (options: { source: string }) => {
      const result = original(options);
      await new Promise<void>((r) => { releases.push(r); });
      return result;
    };
    await pane.view.pickAndOffer();
    cardButton(pane, 'Send').click();
    for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r));
    assert.deepEqual(pane.bridge.sent, ['/m/1.bin', '/m/2.bin', '/m/3.bin'], 'three writing, not the whole batch');
    releases.shift()!();
    for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r));
    const phaseOf = (n: number) => pane.detail.queryAll('.files-send-item')[n]!.dataset.phase;
    assert.equal(phaseOf(0), 'confirming', 'the Mac wrote it; the phone has not answered');
    assert.deepEqual(pane.bridge.sent, ['/m/1.bin', '/m/2.bin', '/m/3.bin', '/m/4.bin'], 'its writing slot went to the fourth');
    while (releases.length) { releases.shift()!(); for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r)); }
    for (const n of [1, 2, 3, 4, 5]) {
      pane.view.onTransferEvent({ type: 'fs.transfer.done', payload: { transferId: `t-/m/${n}.bin`, ok: true, bytes: 10, verified: true } });
    }
    assert.ok(pane.detail.textContent.includes('5 files arrived on Samsung SM-S938B'), pane.detail.textContent);
  } finally {
    pane.restore();
  }
});

test('two files that could reach one name on the phone are never in flight together', async () => {
  const pane = mount();
  try {
    await readyToSend(pane);
    pane.bridge.picked = [
      { source: '/a/x.jpg', name: 'x.jpg', size: 10 },
      { source: '/b/X.JPG', name: 'X.JPG', size: 10 },
      { source: '/c/y.jpg', name: 'y.jpg', size: 10 },
    ];
    pane.bridge.onAgreed = (source) =>
      pane.view.onPushAgreed({ source, transferId: `t-${source}`, name: source.slice(3) });
    await pane.view.pickAndOffer();
    cardButton(pane, 'Send').click();
    for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r));
    assert.deepEqual(pane.bridge.sent, ['/a/x.jpg', '/c/y.jpg'], 'X.JPG waits: the phone reuses a pending item of that name');
    pane.view.onTransferEvent({ type: 'fs.transfer.done', payload: { transferId: 't-/a/x.jpg', ok: true, bytes: 10, verified: true } });
    for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r));
    assert.deepEqual(pane.bridge.sent, ['/a/x.jpg', '/c/y.jpg', '/b/X.JPG'], 'then it goes, and meets TARGET_STALE as an ordinary clash');
  } finally {
    pane.restore();
  }
});

test('Stop pressed before a file’s agreement arrives still cancels it once its id is known', async () => {
  const pane = mount();
  try {
    await readyToSend(pane);
    pane.bridge.picked = [{ source: '/m/1.bin', name: '1.bin', size: 10 }];
    let agree: (() => void) | null = null;
    pane.bridge.onAgreed = (source) => {
      agree = () => pane.view.onPushAgreed({ source, transferId: 't-late', name: '1.bin' });
    };
    const original = pane.bridge.fsSend.bind(pane.bridge);
    let release: (() => void) | null = null;
    pane.bridge.fsSend = async (options: { source: string }) => {
      const result = original(options);
      await new Promise<void>((r) => { release = r; });
      return result;
    };
    await pane.view.pickAndOffer();
    cardButton(pane, 'Send').click();
    await new Promise((r) => setImmediate(r));
    cardButton(pane, 'Stop').click();
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(pane.bridge.cancelled, [], 'no id yet, nothing to name');
    agree!();
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(pane.bridge.cancelled, ['t-late'], 'the moment the phone names it, it is stopped');
    release!();
  } finally {
    pane.restore();
  }
});

test('Stop after the Mac has finished writing still cancels on the phone — the confirming gap', async () => {
  // Measured live on 2026-09-23: a 60 MB send was `confirming` at 866 ms with the phone reporting
  // 30%. The Mac's write finishes long before the phone has the bytes, so a Stop that looked only
  // for `sending` left the phone receiving a file the person had stopped.
  const pane = mount();
  try {
    await readyToSend(pane);
    pane.bridge.picked = [{ source: '/m/big.bin', name: 'big.bin', size: 1000 }];
    pane.bridge.onAgreed = (source) =>
      pane.view.onPushAgreed({ source, transferId: 't-big', name: 'big.bin' });
    await pane.view.pickAndOffer();
    cardButton(pane, 'Send').click();
    await new Promise((r) => setImmediate(r));
    pane.view.onTransferEvent({ type: 'fs.transfer.progress', payload: { transferId: 't-big', bytes: 300 } });
    const item = pane.detail.queryAll('.files-send-item')[0]!;
    assert.equal(item.dataset.phase, 'confirming', 'the write resolved; the phone is still counting');
    assert.ok(item.textContent.includes('on the phone'), 'the phone’s count is still drawn: ' + item.textContent);

    cardButton(pane, 'Stop').click();
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(pane.bridge.cancelled, ['t-big']);
    pane.view.onTransferEvent({
      type: 'fs.transfer.done',
      payload: { transferId: 't-big', ok: false, code: 'TRANSFER_FAILED', message: 'cancelled' },
    });
    assert.equal(pane.detail.queryAll('.files-send-item')[0]!.dataset.phase, 'cancelled');
  } finally {
    pane.restore();
  }
});

// ---- Feature D: list/grid, sort, filter (2026-09-23) ---------------------------------------------

const D_ENTRIES = [
  { id: 'd1', name: 'Camera', dir: true, size: 0, mtimeMs: 5, mime: 'inode/directory' },
  { id: 'f1', name: 'IMG_10.jpg', dir: false, size: 300, mtimeMs: 1, mime: 'image/jpeg' },
  { id: 'f2', name: 'IMG_2.jpg', dir: false, size: 900, mtimeMs: 9, mime: 'image/jpeg' },
  { id: 'f3', name: 'report.pdf', dir: false, size: 10, mtimeMs: 3, mime: 'application/pdf' },
];

async function loaded(pane: Pane): Promise<void> {
  pane.view.setAdvertised(true, null);
  pane.bridge.roots = [TREE];
  pane.bridge.entries = D_ENTRIES;
  await pane.view.refresh();
}

const drawnNames = (pane: Pane) =>
  pane.table.queryAll('.files-row').filter((r) => !r.className.includes('files-row--head'))
    .map((r) => r.queryAll('.files-cell-name span')[1]!.textContent);

test('sorting reorders what is drawn, folders first, and the header column reverses it', async () => {
  const pane = mount();
  try {
    await loaded(pane);
    assert.deepEqual(drawnNames(pane), ['Camera', 'IMG_2.jpg', 'IMG_10.jpg', 'report.pdf'], 'natural name order');
    const sizeHead = pane.table.queryAll('.files-head-sort')[2]!;
    sizeHead.click();
    assert.deepEqual(drawnNames(pane), ['Camera', 'report.pdf', 'IMG_10.jpg', 'IMG_2.jpg']);
    pane.table.queryAll('.files-head-sort')[2]!.click();
    assert.deepEqual(drawnNames(pane), ['Camera', 'IMG_2.jpg', 'IMG_10.jpg', 'report.pdf'], 'pressed again: largest first');
  } finally {
    pane.restore();
  }
});

test('a shift-click selects the range as drawn, not as the phone returned it', async () => {
  const pane = mount();
  try {
    await loaded(pane);
    pane.table.queryAll('.files-head-sort')[2]!.click(); // size ascending: report, IMG_10, IMG_2
    const rows = () => pane.table.queryAll('.files-row').filter((r) => !r.className.includes('files-row--head'));
    rows()[1]!.dispatch('click'); // report.pdf
    rows()[3]!.dispatch('click', { shiftKey: true }); // IMG_2.jpg
    const selected = rows().filter((r) => r.className.includes('is-selected')).map((r) => r.queryAll('.files-cell-name span')[1]!.textContent);
    assert.deepEqual(selected, ['report.pdf', 'IMG_10.jpg', 'IMG_2.jpg']);
  } finally {
    pane.restore();
  }
});

test('grid tiles carry a real extension badge, and only images and videos are asked for a picture', async () => {
  const pane = mount();
  try {
    const asked: string[][] = [];
    pane.bridge.fsThumbs = (async (o: { ids: string[] }) => { asked.push(o.ids); return { ok: true, entries: [] }; }) as never;
    await loaded(pane);
    pane.tools.queryAll('.files-view-button')[1]!.click();
    assert.equal(pane.table.queryAll('.files-tile').length, 4);
    assert.deepEqual(pane.table.queryAll('.files-tile-badge').map((b) => b.textContent), ['JPG', 'JPG', 'PDF']);
    assert.deepEqual(asked, [['f2', 'f1']], 'one batch, the two images, in drawn order — never the PDF or the folder');
  } finally {
    pane.restore();
  }
});

test('a render inside the filter’s debounce does not erase what was just typed', async () => {
  const pane = mount();
  try {
    await loaded(pane);
    const search = pane.tools.queryAll('input')[0]! as unknown as FakeElement & { value: string };
    search.value = 'IMG';
    search.dispatch('input');
    // Something redraws before the debounce fires — here, the view toggle.
    pane.tools.queryAll('.files-view-button')[1]!.click();
    assert.equal(search.value, 'IMG', 'the typed text survives the redraw');
    await new Promise((r) => setTimeout(r, 160));
    assert.equal(pane.table.queryAll('.files-tile').length, 2, 'and the filter it asked for is applied');
  } finally {
    pane.restore();
  }
});

test('a pull refused for an unavailable receive folder says what to do, not only what broke', async () => {
  const pane = mount();
  try {
    await loaded(pane);
    pane.bridge.fsPull = (async () => ({
      ok: false,
      reason: 'The receive folder /Volumes/X is not available — it may have been moved, renamed, or be on a drive that is not connected.',
      fixHint: 'Choose another folder in Settings → File transfer, or reconnect the drive.',
    })) as never;
    const report = pane.table.queryAll('.files-row').find((r) => r.textContent.includes('report.pdf'))!;
    report.dispatch('click'); // select — the card that carries the status line describes this row
    report.dispatch('dblclick');
    await new Promise((r) => setImmediate(r));
    const text = pane.detail.textContent;
    assert.ok(text.includes('/Volumes/X is not available'), text);
    assert.ok(text.includes('Choose another folder in Settings → File transfer'), 'the fix hint reaches the pane');
  } finally {
    pane.restore();
  }
});

// ---- D review (2026-09-23): found live on the phone ----------------------------------------------

test('changing to another shared folder clears the filter — every root’s top level is path ""', async () => {
  const pane = mount();
  try {
    pane.view.setAdvertised(true, null);
    pane.bridge.roots = [DOWNLOADS, TREE];
    pane.bridge.entries = D_ENTRIES;
    await pane.view.refresh();
    const view = pane.view as unknown as { query: string; render(): void };
    view.query = 'IMG';
    view.render();
    const other = pane.rail.queryAll('.files-root').find((r) => r.title.includes('ConnectSuite'))!;
    other.click();
    await new Promise((r) => setImmediate(r));
    assert.equal(view.query, '', 'the filter typed over one folder does not follow you into another');
  } finally {
    pane.restore();
  }
});

test('a folder the phone lists as empty says so — and claims only what the phone said', async () => {
  const pane = mount();
  try {
    pane.view.setAdvertised(true, null);
    pane.bridge.roots = [TREE];
    pane.bridge.entries = [];
    await pane.view.refresh();
    const block = pane.table.queryAll('.state-block')[0];
    assert.ok(block, 'a sentence, not a bare header');
    assert.equal(block!.dataset.state, 'listed-empty');
    assert.ok(block!.textContent.includes('The phone returned nothing for this folder.'));
    assert.equal(block!.textContent.includes('is empty'), false, 'emptiness is not claimed — the phone only reported none');
  } finally {
    pane.restore();
  }
});

// ---- keyboard access (2026-09-23): one tab stop, arrows, Space, Enter = the double-click ---------

const bodyRows = (pane: Pane) =>
  pane.table.queryAll('.files-row').filter((r) => !r.className.includes('files-row--head'));

test('the listing is one tab stop, and every row says what it is', async () => {
  const pane = mount();
  try {
    await loaded(pane);
    const stops = bodyRows(pane).filter((r) => r.tabIndex === 0);
    assert.equal(stops.length, 1, 'exactly one row carries tabindex 0 — the roving stop');
    assert.equal(bodyRows(pane).filter((r) => r.tabIndex === -1).length, D_ENTRIES.length - 1);
    // Written, not defaulted: a double with a -1 default kept the count above green over a view writing only the stop (PKT-010).
    const unwritten = bodyRows(pane).filter((r) => r.tabIndexWrites === 0).map((r) => r.getAttribute('aria-label'));
    assert.deepEqual(unwritten, [], 'every row has its tabindex written by the view');
    const labels = bodyRows(pane).map((r) => r.getAttribute('aria-label'));
    assert.equal(labels[0], 'Camera, folder');
    assert.match(String(labels[1]), /^IMG_2\.jpg, 900 B/);
  } finally {
    pane.restore();
  }
});

test('ArrowDown selects the next row as drawn, and moves the tab stop with it', async () => {
  const pane = mount();
  try {
    await loaded(pane);
    bodyRows(pane)[1]!.dispatch('keydown', { key: 'ArrowDown' });
    const selected = bodyRows(pane).filter((r) => r.className.includes('is-selected'));
    assert.equal(selected.length, 1);
    assert.match(String(selected[0]!.getAttribute('aria-label')), /^IMG_10\.jpg/, 'the next drawn row, natural order');
    assert.equal(selected[0]!.tabIndex, 0, 'the tab stop follows the selection');
  } finally {
    pane.restore();
  }
});

test('Enter does what a double-click does and nothing else: a file is copied, a folder opened', async () => {
  const pane = mount();
  try {
    await loaded(pane);
    const pulls: string[] = [];
    pane.bridge.fsPull = (async (o: { name: string }) => { pulls.push(o.name); return { ok: true, path: '/tmp/x' }; }) as never;
    bodyRows(pane)[3]!.dispatch('keydown', { key: 'Enter' }); // report.pdf
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(pulls, ['report.pdf'], 'Copy to Mac — the existing double-click action');
    const lists = pane.bridge.calls.filter((c) => c === 'fsList').length;
    bodyRows(pane)[0]!.dispatch('keydown', { key: 'Enter' }); // Camera, a folder
    await new Promise((r) => setImmediate(r));
    assert.equal(pane.bridge.calls.filter((c) => c === 'fsList').length, lists + 1, 'the folder was opened');
    assert.deepEqual(pulls, ['report.pdf'], 'a folder is never copied');
  } finally {
    pane.restore();
  }
});

test('Space selects, like a click; keys the rows do not use change nothing', async () => {
  const pane = mount();
  try {
    await loaded(pane);
    bodyRows(pane)[2]!.dispatch('keydown', { key: ' ' });
    assert.equal(bodyRows(pane).filter((r) => r.className.includes('is-selected')).length, 1);
    const before = pane.bridge.calls.length;
    bodyRows(pane)[2]!.dispatch('keydown', { key: 'a' });
    assert.equal(pane.bridge.calls.length, before, 'an unused key asks the phone for nothing');
  } finally {
    pane.restore();
  }
});

test('a finished pull says how it was checked: block by block, agreed in advance, or not at all', () => {
  const say = (globalThis as Record<string, unknown>).pullCheckSentence as (r: { verified?: boolean; verifiedBy?: string }) => string;
  assert.match(say({ verified: true, verifiedBy: 'blocks' }), /block by block/);
  assert.doesNotMatch(say({ verified: true, verifiedBy: 'blocks' }), /agreed before/, 'nothing was agreed before a block pull');
  assert.match(say({ verified: true, verifiedBy: 'prehash' }), /agreed before the copy/);
  assert.match(say({ verified: true }), /agreed before the copy/, 'an older Mac main process without verifiedBy');
  assert.match(say({ verified: false, verifiedBy: 'blocks' }), /nothing compared/, 'never upgraded when not verified');
  assert.match(say({}), /nothing compared/);
});

// ---- fs.blocks (L1/L2 slice 5c): Pause, Cancel, Resume and what the pane says ----------------------

type PausedRow = { rootId: string; id: string; name: string; size: number; verifiedBytes: number; updatedAtMs: number };

/** Adds the three `fs.blocks` bridge calls to the double, recording every call. */
function withPullControls(pane: Pane) {
  const b = pane.bridge as unknown as Record<string, unknown>;
  const calls: string[] = [];
  let paused: PausedRow[] = [];
  b.fsPullStop = async (o: { transferId: string; how: string }) => { calls.push(`stop:${o.transferId}:${o.how}`); return { stopped: true }; };
  b.fsPausedPulls = async () => { calls.push('paused'); return paused; };
  b.fsCancelPaused = async (o: { rootId: string; id: string }) => { calls.push(`cancelPaused:${o.rootId}:${o.id}`); paused = []; return { removed: true, partial: 'partial deleted' }; };
  return { calls, setPaused: (rows: PausedRow[]) => { paused = rows; } };
}

/** Starts a pull of report.pdf whose result the test decides later. */
async function startPull(pane: Pane): Promise<(result: Record<string, unknown>) => Promise<void>> {
  let resolve!: (r: unknown) => void;
  pane.bridge.fsPull = (() => new Promise((r) => { resolve = r; })) as never;
  const row = pane.table.queryAll('.files-row').find((r) => r.textContent.includes('report.pdf'))!;
  row.dispatch('click');
  row.dispatch('dblclick');
  await new Promise((r) => setImmediate(r));
  return async (result) => { resolve(result); for (let i = 0; i < 4; i += 1) await new Promise((r) => setImmediate(r)); };
}

const view5c = (pane: Pane) => pane.view as unknown as {
  onPullAgreed(i: { transferId: string; rootId: string; id: string; name: string; resumedFrom: number; blocks: boolean }): void;
  onPullFinished(i: { rootId: string; id: string; name: string; result: Record<string, unknown> }): void;
};
const one = (pane: Pane, id: string) => pane.detail.queryAll(`#${id}`);

test('a pull in flight shows how much the phone has sent, as a fraction with its bytes beside it', async () => {
  // Until 2026-10-08 a pull drew only "Copying…": nothing between the click and the result, on a file
  // that can take minutes. The phone already sends `fs.transfer.progress` for it; the pane dropped it.
  // A non-block pull (every pull in a release build, where fs.blocks is off) must show it too.
  for (const blocks of [false, true]) {
    const pane = mount();
    try {
      await loaded(pane);
      withPullControls(pane);
      const finish = await startPull(pane);
      const progress = () => one(pane, 'files-pull-progress');
      assert.equal(progress().length, 0, 'control: nothing before the phone agreed');
      view5c(pane).onPullAgreed({ transferId: 't-9', rootId: TREE.rootId, id: 'f3', name: 'report.pdf', resumedFrom: 0, blocks });
      pane.view.onTransferEvent({ type: 'fs.transfer.progress', payload: { transferId: 'other', bytes: 1, total: 2 } });
      assert.equal(progress().length, 0, 'another transfer’s progress is not this pull’s');
      pane.view.onTransferEvent({ type: 'fs.transfer.progress', payload: { transferId: 't-9', bytes: 52_428_800, total: 209_715_200 } });
      assert.equal(progress().length, 1, `blocks=${blocks}: a bar`);
      const bar = pane.detail.queryAll('#files-pull-progress progress')[0]!;
      assert.equal(bar.getAttribute('max'), '209715200');
      assert.equal(bar.getAttribute('value'), '52428800');
      assert.match(progress()[0]!.textContent, /The phone has sent 50 MB of 200 MB \(25%\)/);
      pane.view.onTransferEvent({ type: 'fs.transfer.progress', payload: { transferId: 't-9', bytes: 41_943_040, total: 209_715_200, phase: 'verifying' } });
      assert.match(progress()[0]!.textContent, /re-checking what already arrived: 40 MB so far/);
      await finish({ ok: true, path: '/r/report.pdf', bytes: 200_000_000, verified: true });
      assert.equal(progress().length, 0, 'the bar goes when the pull is over');
    } finally {
      pane.restore();
    }
  }
});

test('5c: a block pull in flight offers Pause and Cancel, and each sends that transfer and that choice', async () => {
  const pane = mount();
  try {
    await loaded(pane);
    const { calls } = withPullControls(pane);
    const finish = await startPull(pane);
    assert.equal(one(pane, 'files-pull-pause').length, 0, 'control: nothing to pause before the phone agreed');
    view5c(pane).onPullAgreed({ transferId: 't-7', rootId: TREE.rootId, id: 'f3', name: 'report.pdf', resumedFrom: 0, blocks: true });
    const pause = one(pane, 'files-pull-pause');
    const cancel = one(pane, 'files-pull-cancel');
    assert.equal(pause.length, 1);
    assert.equal(cancel.length, 1);
    assert.match(pause[0]!.getAttribute('aria-label') ?? '', /Pause copying report\.pdf; what has arrived is kept/);
    pause[0]!.click();
    cancel[0]!.click();
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(calls.filter((c) => c.startsWith('stop:')), ['stop:t-7:pause', 'stop:t-7:cancel']);
    await finish({ ok: false, cancelled: true, reason: 'Cancelled. Nothing was saved.' });
    assert.equal(one(pane, 'files-pull-pause').length, 0, 'the controls go when the pull is over');
    assert.match(pane.detail.textContent, /cancelled\. Nothing was saved, and the part that had arrived was deleted/);
  } finally {
    pane.restore();
  }
});

test('5c: an old-path pull (no fs.blocks) never offers Pause or Cancel', async () => {
  const pane = mount();
  try {
    await loaded(pane);
    withPullControls(pane);
    const finish = await startPull(pane);
    view5c(pane).onPullAgreed({ transferId: 't-8', rootId: TREE.rootId, id: 'f3', name: 'report.pdf', resumedFrom: 0, blocks: false });
    assert.equal(one(pane, 'files-pull-pause').length, 0);
    assert.equal(one(pane, 'files-pull-cancel').length, 0);
    await finish({ ok: true, path: '/tmp/report.pdf', verified: false });
    assert.match(pane.detail.textContent, /nothing compared the bytes/, 'an unverified pull is never dressed as verified');
  } finally {
    pane.restore();
  }
});

test('5c: a paused pull shows what is kept, its button reads Resume, and Cancel removes only that paused copy', async () => {
  const pane = mount();
  try {
    await loaded(pane);
    const { calls, setPaused } = withPullControls(pane);
    const finish = await startPull(pane);
    view5c(pane).onPullAgreed({ transferId: 't-9', rootId: TREE.rootId, id: 'f3', name: 'report.pdf', resumedFrom: 0, blocks: true });
    setPaused([{ rootId: TREE.rootId, id: 'f3', name: 'report.pdf', size: 256 * 1024 * 1024, verifiedBytes: 128 * 1024 * 1024, updatedAtMs: 1 }]);
    // The shape FilesClient sends for a Pause the person chose (defect 165): said once, not "paused — Paused."
    await finish({ ok: false, paused: true, stoppedBy: 'person', reason: 'Paused.' });
    assert.match(pane.detail.textContent, /report\.pdf paused\. What had arrived is kept; Resume continues from there\./);
    assert.doesNotMatch(pane.detail.textContent, /paused — Paused/);
    const note = one(pane, 'files-pull-paused');
    assert.equal(note.length, 1);
    assert.match(note[0]!.textContent, /^Paused: .+ of .+ is on this Mac, checked block by block\./);
    const copy = one(pane, 'files-copy-to-mac')[0]!;
    assert.equal(copy.textContent, 'Resume');
    assert.equal(copy.getAttribute('aria-label'), 'Resume copying report.pdf to this Mac');
    one(pane, 'files-pull-cancel-paused')[0]!.click();
    for (let i = 0; i < 4; i += 1) await new Promise((r) => setImmediate(r));
    assert.ok(calls.includes(`cancelPaused:${TREE.rootId}:f3`));
    assert.equal(one(pane, 'files-pull-paused').length, 0, 'nothing paused is drawn once cancelled');
    assert.equal(one(pane, 'files-copy-to-mac')[0]!.textContent, 'Copy to Mac');
  } finally {
    pane.restore();
  }
});

test('5c: Resume starts the same pull again', async () => {
  const pane = mount();
  try {
    await loaded(pane);
    const { setPaused } = withPullControls(pane);
    const pulls: string[] = [];
    setPaused([{ rootId: TREE.rootId, id: 'f3', name: 'report.pdf', size: 10, verifiedBytes: 5, updatedAtMs: 1 }]);
    pane.view.setPhoneName('Phone'); // a (re)connect refreshes the paused list
    for (let i = 0; i < 4; i += 1) await new Promise((r) => setImmediate(r));
    const row = pane.table.queryAll('.files-row').find((r) => r.textContent.includes('report.pdf'))!;
    row.dispatch('click');
    pane.bridge.fsPull = (async (o: { id: string; name: string }) => { pulls.push(`${o.id}:${o.name}`); return { ok: true, path: '/tmp/r', verified: true, verifiedBy: 'blocks', resumedFrom: 5 }; }) as never;
    one(pane, 'files-copy-to-mac')[0]!.click();
    for (let i = 0; i < 4; i += 1) await new Promise((r) => setImmediate(r));
    assert.deepEqual(pulls, ['f3:report.pdf']);
    assert.match(pane.detail.textContent, /Verified block by block.*It continued from where it had paused\./);
  } finally {
    pane.restore();
  }
});

test('5c: a pull the Mac resumed by itself after a reconnect reports its result on the pane', async () => {
  const pane = mount();
  try {
    await loaded(pane);
    withPullControls(pane);
    const row = pane.table.queryAll('.files-row').find((r) => r.textContent.includes('report.pdf'))!;
    row.dispatch('click');
    view5c(pane).onPullFinished({ rootId: TREE.rootId, id: 'f3', name: 'report.pdf', result: { ok: true, path: '/tmp/report.pdf', verified: true, verifiedBy: 'blocks', resumedFrom: 1024 } });
    assert.match(pane.detail.textContent, /report\.pdf is on this Mac.*Verified block by block.*continued from where it had paused/);
    assert.equal(one(pane, 'files-copy-to-mac')[0]!.textContent, 'Copy again', 'the local copy is known');
  } finally {
    pane.restore();
  }
});

test('5c: every way a pull ends has its own truthful sentence', () => {
  const say = (globalThis as Record<string, unknown>).pullOutcomeText as (n: string, r: Record<string, unknown>) => string;
  const n = 'clip.mov';
  assert.match(say(n, { ok: true, verified: true, verifiedBy: 'blocks' }), /Verified block by block/);
  assert.doesNotMatch(say(n, { ok: true, verified: true, verifiedBy: 'blocks' }), /continued/, 'not resumed, not claimed');
  // The clause main's `pullSpaceRefusal(…, 'during')` writes, verbatim in shape (photosPull.test.ts holds its source).
  const lowSpace = say(n, { ok: false, paused: true, noSpace: true, reason: 'this Mac is running low on space: the rest of the file needs 1.2 GB free in the receive folder and it has 900 MB' });
  assert.match(lowSpace, /paused — this Mac is running low on space: .*and it has 900 MB\. What had arrived is kept; free some space, then choose Resume\.$/);
  assert.doesNotMatch(lowSpace, /Nothing was copied/);
  assert.match(say(n, { ok: false, paused: true, reason: 'The phone disconnected.' }), /paused — The phone disconnected\. What had arrived is kept/);
  assert.match(say(n, { ok: false, cancelled: true }), /cancelled\. Nothing was saved/);
  assert.match(say(n, { ok: false, sourceChanged: true, reason: 'clip.mov changed on the phone while it was being sent, so it was not saved.' }), /changed on the phone.*Nothing was saved\./);
  assert.doesNotMatch(say(n, { ok: false, sourceChanged: true, reason: 'x' }), /paused|Resume/, 'a changed source is not a pause');
  assert.match(say(n, { ok: false, reason: 'The receive folder is not available.', fixHint: 'Choose another folder.' }), /not available\. Choose another folder\./);
});

test('158: a reason with no full stop does not run into the next sentence', () => {
  const say = (globalThis as Record<string, unknown>).pullOutcomeText as (n: string, r: Record<string, unknown>) => string;
  const n = 'sidekick-t5-source-change-200mb.bin';
  // The exact reason the pane showed on hardware (2026-10-01 23:40), when a refusal was still called a pause.
  const interrupted = say(n, { ok: false, paused: true, reason: 'the phone closed after 0 of 109051904 bytes' });
  assert.doesNotMatch(interrupted, /bytes What/, 'the run-on sentence seen on hardware');
  assert.match(interrupted, /109051904 bytes\. What had arrived is kept; Resume continues from there\.$/);
  assert.match(say(n, { ok: false, paused: true, reason: 'The phone disconnected.' }), /disconnected\. What/, 'control: a reason with its own stop gets no second one');
  const rejected = say(n, { ok: false, sourceChanged: true, reason: `${n} changed on the phone since the transfer paused, so it has to start again.` });
  assert.doesNotMatch(rejected, /^\S+ paused|Resume continues/, 'a source rejection is not worded as a pause');
  assert.match(rejected, /Nothing was saved\.$/);
});

// ---- A progress tick redraws the send card, not the listing --------------------------------------
//
// Measured by the overnight UI harness (2026-10-06): one full Files render is ~9 ms at 200 rows and
// ~42 ms at 1,000, and every `fs.transfer.progress` — up to four a second per file, several files at
// once — ran one, rebuilding a listing that a byte count cannot change. Only the send card reads
// `delivered`.

test('a progress tick updates the send card and leaves the listing’s rows as they were', async () => {
  const pane = mount();
  try {
    pane.bridge.entries = [
      { id: 'f1', name: 'one.jpg', dir: false, size: 10, mtimeMs: 1, mime: 'image/jpeg' },
      { id: 'f2', name: 'two.jpg', dir: false, size: 20, mtimeMs: 2, mime: 'image/jpeg' },
    ];
    await readyToSend(pane);
    pane.bridge.picked = [{ source: '/m/big.bin', name: 'big.bin', size: 1000 }];
    pane.bridge.onAgreed = (source) => pane.view.onPushAgreed({ source, transferId: 't-big', name: 'big.bin' });
    await pane.view.pickAndOffer();
    cardButton(pane, 'Send').click();
    await new Promise((r) => setImmediate(r));
    const rows = pane.table.queryAll('.files-row');
    assert.ok(rows.length >= 2, `control: the listing is drawn (${rows.length} rows)`);

    pane.view.onTransferEvent({ type: 'fs.transfer.progress', payload: { transferId: 't-big', bytes: 300 } });
    const item = pane.detail.queryAll('.files-send-item')[0]!;
    assert.ok(item.textContent.includes('on the phone'), 'control: the card took the byte count: ' + item.textContent);
    const after = pane.table.queryAll('.files-row');
    assert.equal(after.length, rows.length);
    after.forEach((row, i) => assert.equal(row, rows[i], `row ${i} was rebuilt by a progress tick`));

    // Control: a verdict is a state change, and it does redraw what depends on it.
    pane.view.onTransferEvent({ type: 'fs.transfer.done', payload: { transferId: 't-big', ok: true, bytes: 1000, verified: true } });
    assert.equal(pane.detail.queryAll('.files-send-item')[0]!.dataset.phase, 'arrived');
  } finally {
    pane.restore();
  }
});

// ---- Coming back to the pane (UX batch 2026-10-10, sections 1a and 1b) ---------------------------
/*
 * Before: every route to Files ran refresh(), which reopened the top of the root and emptied the
 * table first — someone three folders deep came back to the top, and DCIM/Camera cost its whole
 * listing again (measured 11.4 s on the SM-S938B when the phone's snapshot had expired).
 */
test('a return keeps the folder on screen and merges its fresh first page on top', async () => {
  const pane = mount();
  try {
    pane.bridge.roots = [TREE];
    const listed: Array<{ path?: string; afterName?: string }> = [];
    const photo = (id: string, name: string) => ({ id, name, dir: false, size: 10, mtimeMs: 1, mime: 'image/jpeg' });
    const tree: Record<string, unknown[]> = {
      '': [{ id: 'd-camera', name: 'Camera', dir: true, size: 0, mtimeMs: 1, mime: 'inode/directory' }],
      Camera: [photo('p1', 'one.jpg'), photo('p2', 'two.jpg')],
    };
    // Camera is two pages: the first says there is more, the second (after a cursor) is three.jpg.
    (pane.bridge as unknown as { fsList: unknown }).fsList = async (o: { path?: string; afterName?: string }) => {
      listed.push({ ...o });
      if (o.path === 'Camera') {
        return o.afterName
          ? { ok: true as const, data: { entries: [photo('p3', 'three.jpg')], hasMore: false } }
          : { ok: true as const, data: { entries: tree.Camera!, hasMore: true } };
      }
      return { ok: true as const, data: { entries: tree[o.path ?? ''] ?? [], hasMore: false } };
    };
    const view = pane.view as unknown as { onReturn(t: string, now?: number): Promise<void> };
    pane.view.setAdvertised(true, null);
    await view.onReturn('route', 1_000);
    const camera = pane.table.queryAll('.files-row').find((r) => r.textContent.includes('Camera'))!;
    assert.ok(camera, 'control: the first return loaded the root');
    camera.dispatch('dblclick');
    for (let i = 0; i < 4; i += 1) await new Promise((r) => setImmediate(r));
    const names = () => pane.table.queryAll('.files-row').map((r) => (r.textContent.match(/\w+\.jpg/) ?? [''])[0]).filter(Boolean).sort();
    assert.deepEqual(names(), ['one.jpg', 'two.jpg'], 'control: Camera is open');
    pane.footer.queryAll('.files-load-more')[0]!.dispatch('click');
    for (let i = 0; i < 4; i += 1) await new Promise((r) => setImmediate(r));
    assert.deepEqual(names(), ['one.jpg', 'three.jpg', 'two.jpg'], 'control: the second page is loaded');

    tree.Camera = [photo('p0', 'new.jpg'), photo('p1', 'one.jpg'), photo('p2', 'two.jpg')];
    const rootsBefore = pane.bridge.calls.filter((c) => c === 'fsRoots').length;
    await view.onReturn('focus', 10_000);
    assert.deepEqual(names(), ['new.jpg', 'one.jpg', 'three.jpg', 'two.jpg'], 'the return reset the folder, missed the new file, or dropped page two');
    assert.equal(listed.at(-1)!.path, 'Camera', 'the return listed a different folder from the one on screen');
    assert.equal(listed.at(-1)!.afterName, undefined, 'a return asks for the first page');
    assert.equal(pane.bridge.calls.filter((c) => c === 'fsRoots').length, rootsBefore + 1, 'the roots (free space) are re-read once');
  } finally {
    pane.restore();
  }
});

test('a folder opened again is drawn at once from what was shown, then re-checked behind it', async () => {
  const pane = mount();
  try {
    pane.bridge.roots = [TREE];
    const photo = (id: string, name: string) => ({ id, name, dir: false, size: 10, mtimeMs: 1, mime: 'image/jpeg' });
    const tree: Record<string, unknown[]> = {
      '': [{ id: 'd-camera', name: 'Camera', dir: true, size: 0, mtimeMs: 1, mime: 'inode/directory' }],
      Camera: [photo('p1', 'one.jpg'), photo('p2', 'two.jpg')],
    };
    let hold: Promise<void> | null = null;
    (pane.bridge as unknown as { fsList: unknown }).fsList = async (o: { path?: string }) => {
      if (hold && o.path === 'Camera') await hold;
      return { ok: true as const, data: { entries: tree[o.path ?? ''] ?? [], hasMore: false } };
    };
    const tick = async () => { for (let i = 0; i < 4; i += 1) await new Promise((r) => setImmediate(r)); };
    const names = () => pane.table.queryAll('.files-row').map((r) => (r.textContent.match(/\w+\.jpg/) ?? [''])[0]).filter(Boolean).sort();
    const view = pane.view as unknown as { onReturn(t: string, now?: number): Promise<void> };
    pane.view.setAdvertised(true, null);
    await view.onReturn('route', 1_000);
    const open = (label: string) => pane.table.queryAll('.files-row').find((r) => r.textContent.includes(label))!.dispatch('dblclick');
    open('Camera');
    await tick();
    assert.deepEqual(names(), ['one.jpg', 'two.jpg'], 'control: Camera is open');
    pane.crumbs.queryAll('.files-crumb')[0]!.dispatch('click'); // back to the top of the root
    await tick();
    assert.deepEqual(names(), [], 'control: back at the top');

    // The phone is slow this time (its snapshot has expired), and has a new file.
    let release!: () => void;
    hold = new Promise<void>((r) => (release = r));
    tree.Camera = [photo('p0', 'new.jpg'), photo('p1', 'one.jpg'), photo('p2', 'two.jpg')];
    open('Camera');
    await tick();
    assert.deepEqual(names(), ['one.jpg', 'two.jpg'], 'the folder waited on the phone instead of drawing what was already known');
    release();
    await tick();
    assert.deepEqual(names(), ['new.jpg', 'one.jpg', 'two.jpg'], 'the re-check did not merge the new file');
  } finally {
    pane.restore();
  }
});

// ---- Overview's Send files (2026-10-11) ----

/**
 * The Overview button is a second door to **the same** [pickAndOffer] the toolbar's Send to phone…
 * calls — not a copy of it. The spy replaces the method on the instance, so a wiring that reached the
 * picker any other way (a second implementation, a direct bridge call) leaves the count at zero.
 */
test('Overview Send files: routes to Files and calls the Files pane’s own pickAndOffer, aimed at Received files', async () => {
  const pane = mount();
  try {
    pane.view.setAdvertised(true, null);
    pane.bridge.roots = [TREE, DOWNLOADS, APP];
    pane.bridge.push = true;
    pane.view.setPhoneName('Samsung SM-S938B');
    pane.bridge.picked = [{ source: '/m/a.txt', name: 'a.txt', size: 12 }];

    const view = pane.view as unknown as { pickAndOffer(): Promise<void> };
    const original = view.pickAndOffer.bind(view);
    let calls = 0;
    view.pickAndOffer = async () => {
      calls += 1;
      return original();
    };

    const wire = (globalThis as Record<string, unknown>).wireOverviewSend as (
      b: FakeElement, v: unknown, route: (id: string) => void,
    ) => void;
    assert.equal(typeof wire, 'function', 'files.ts exposes the Overview wiring');
    const button = el('button');
    const routed: string[] = [];
    wire(button, pane.view, (id) => routed.push(id));

    button.click();
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));

    assert.deepEqual(routed, ['files'], 'the person sees the card and the progress where they live');
    assert.equal(calls, 1, 'the Files pane’s own pickAndOffer, once');
    assert.deepEqual(pane.bridge.sent, [], 'a confirmation, not a send');
    const text = pane.detail.textContent;
    assert.ok(text.includes('Send 1 file to Samsung SM-S938B?'), text);
    assert.ok(text.includes('Received files'), 'the destination is named on the card');
    // Only the destination was listed: the granted tree (the pane's usual first pick) was never read.
    assert.equal(pane.bridge.calls.filter((c) => c === 'fsList').length, 1, pane.bridge.calls.join(','));

    cardButton(pane, 'Send').click();
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(pane.bridge.sentTo, ['downloads:connectsuite/']);
  } finally {
    pane.restore();
  }
});

test('Overview Send files: a disabled button does nothing', async () => {
  const pane = mount();
  try {
    let calls = 0;
    (pane.view as unknown as { pickAndOffer(): Promise<void> }).pickAndOffer = async () => { calls += 1; };
    const wire = (globalThis as Record<string, unknown>).wireOverviewSend as (
      b: FakeElement, v: unknown, route: (id: string) => void,
    ) => void;
    const button = el('button');
    (button as unknown as { disabled: boolean }).disabled = true;
    const routed: string[] = [];
    wire(button, pane.view, (id) => routed.push(id));
    button.click();
    await new Promise((r) => setImmediate(r));
    assert.equal(calls, 0);
    assert.deepEqual(routed, []);
  } finally {
    pane.restore();
  }
});

test('Overview Send files: the pane reports whether it can take a send — the phone’s push answer and a batch in flight', async () => {
  const pane = mount();
  try {
    const states: Array<{ push: boolean | null; sending: boolean }> = [];
    (pane.view as unknown as { onSendStateChanged: unknown }).onSendStateChanged = (s: { push: boolean | null; sending: boolean }) => states.push(s);
    await readyToSend(pane);
    assert.deepEqual(states.at(-1), { push: true, sending: false });
    pane.bridge.picked = [{ source: '/m/v.mov', name: 'v.mov', size: 1000 }];
    await pane.view.pickAndOffer();
    cardButton(pane, 'Send').click();
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(states.at(-1), { push: true, sending: true }, 'a batch in flight');

    pane.bridge.push = false;
    await pane.view.refresh();
    assert.equal(states.at(-1)!.push, false, 'the phone said no');
  } finally {
    pane.restore();
  }
});

// ---- Feedback round 1, item 5: multi-select, reproduced on the running app first ------------------

const fileRows = (pane: Pane) => pane.table.queryAll('.files-row').filter((r) => !r.className.includes('files-row--head'));
const selectedNames = (pane: Pane) =>
  fileRows(pane).filter((r) => r.className.includes('is-selected')).map((r) => r.queryAll('.files-cell-name span')[1]!.textContent);
const turns = async (n = 6) => { for (let i = 0; i < n; i += 1) await new Promise((r) => setImmediate(r)); };

test('⌘A on a row selects every drawn row — before, it selected the window’s text and no files', async () => {
  const pane = mount();
  try {
    await loaded(pane);
    fileRows(pane)[2]!.dispatch('click');
    assert.deepEqual(selectedNames(pane), ['IMG_10.jpg'], 'control: one row selected');
    let prevented = 0;
    fileRows(pane)[2]!.dispatch('keydown', { key: 'a', metaKey: true, preventDefault() { prevented += 1; } });
    assert.deepEqual(selectedNames(pane), ['Camera', 'IMG_2.jpg', 'IMG_10.jpg', 'report.pdf']);
    assert.equal(prevented, 1, 'the page’s own select-all is stopped, or every label in the window is selected too');
  } finally {
    pane.restore();
  }
});

test('control — ⌘A typed in the filter box is the box’s, not the listing’s', async () => {
  const pane = mount();
  try {
    await loaded(pane);
    fileRows(pane)[1]!.dispatch('click');
    const search = pane.tools.queryAll('.files-search')[0]!;
    search.dispatch('keydown', { key: 'a', metaKey: true });
    assert.deepEqual(selectedNames(pane), ['IMG_2.jpg']);
  } finally {
    pane.restore();
  }
});

test('⌘-click on the only selected row leaves nothing selected, as Finder does', async () => {
  const pane = mount();
  try {
    await loaded(pane);
    fileRows(pane)[3]!.dispatch('click');
    fileRows(pane)[3]!.dispatch('click', { metaKey: true });
    assert.deepEqual(selectedNames(pane), []);
    assert.ok(pane.detail.textContent.includes('Nothing selected') || pane.detail.queryAll('.state-block').length > 0,
      'the card says nothing is selected rather than describing the row just deselected');
  } finally {
    pane.restore();
  }
});

test('dragging several ready files hands Finder every path, in drawn order', async () => {
  const pane = mount();
  try {
    pane.bridge.fsPull = (async (o: { name: string }) => ({ ok: true, path: `/tmp/${o.name}` })) as never;
    const dragged: string[][] = [];
    pane.bridge.fsDrag = ((paths: string[]) => { dragged.push(paths); }) as never;
    await loaded(pane);
    fileRows(pane)[1]!.dispatch('click');
    fileRows(pane)[3]!.dispatch('click', { shiftKey: true });
    await new Promise((r) => setTimeout(r, 300)); // the selection prefetch's 250 ms dwell
    await turns();
    assert.deepEqual(selectedNames(pane), ['IMG_2.jpg', 'IMG_10.jpg', 'report.pdf'], 'control: three selected, and fetched on selection');
    fileRows(pane)[2]!.dispatch('dragstart');
    assert.deepEqual(dragged, [['/tmp/IMG_2.jpg', '/tmp/IMG_10.jpg', '/tmp/report.pdf']]);
  } finally {
    pane.restore();
  }
});

test('a drag with one file not yet here hands Finder nothing, and starts the copies', async () => {
  const pane = mount();
  try {
    const asked: string[] = [];
    pane.bridge.fsPull = ((o: { name: string }) => { asked.push(o.name); return new Promise(() => undefined); }) as never;
    const dragged: string[][] = [];
    pane.bridge.fsDrag = ((paths: string[]) => { dragged.push(paths); }) as never;
    await loaded(pane);
    fileRows(pane)[1]!.dispatch('click');
    fileRows(pane)[2]!.dispatch('click', { metaKey: true });
    await turns();
    let prevented = 0;
    fileRows(pane)[1]!.dispatch('dragstart', { preventDefault() { prevented += 1; } });
    assert.deepEqual(dragged, [], 'a partial drag is a silent wrong answer, so there is none');
    assert.equal(prevented, 1);
    assert.deepEqual([...new Set(asked)].sort(), ['IMG_10.jpg', 'IMG_2.jpg'], 'both are on their way');
  } finally {
    pane.restore();
  }
});

// ---- Owner's call after round 1: the listing is wide enough at the smallest window ------------------
/*
 * Measured: the listing was 268px at the 1100 minimum, 448 at 1280 and 608 at 1440, squeezed between a
 * fixed 208px rail and a fixed 320px detail column; the empty-state copy wrapped to three words a line.
 * The detail column now gives way below the design width (240 at 1100, 320 from 1440 up), so the design
 * window is unchanged; the rail stays 208 because its longest fixed name wraps any narrower. A node
 * test cannot lay out a page: this checks the declared tracks. The live widths are owed a reading on the
 * running app (docs/feedback-round-1.md, c3).
 */
test('the Files detail column narrows below the design width instead of squeezing the listing', () => {
  const { readFileSync } = require('node:fs') as typeof import('node:fs');
  const css = readFileSync(require('node:path').join(__dirname, 'styles.css'), 'utf8');
  const rule = (selector: string) => {
    const at = css.indexOf(`${selector} {`);
    assert.notEqual(at, -1, `${selector} has a rule`);
    return css.slice(at, css.indexOf('}', at));
  };
  const tracks = (selector: string) => /grid-template-columns:\s*([^;]+);/.exec(rule(selector))![1]!;
  // clamp(min, Avw - Bpx, max): evaluate it at 1440 and 1100 to check the two promises it makes.
  const clampAt = (track: string, vw: number) => {
    const m = /clamp\((\d+)px,\s*(\d+)vw\s*-\s*(\d+)px,\s*(\d+)px\)/.exec(track);
    assert.ok(m, `${track} is not a clamp(min, Avw - Bpx, max)`);
    const [min, a, b, max] = m!.slice(1).map(Number) as [number, number, number, number];
    return { at: Math.min(max, Math.max(min, (a * vw) / 100 - b)), min, max };
  };
  const detail = tracks('.files-body').split(/\s+(?=clamp)/)[1]!;
  // The rail stays 208: narrower, its longest fixed name wraps (measured, see the rule's comment).
  assert.equal(tracks('.files-panel'), '208px minmax(0, 1fr)', 'the rail is no longer a fixed 208px');
  assert.equal(clampAt(detail, 1440).at, 320, 'the detail column is not 320 at the design width');
  const given = 320 - clampAt(detail, 1100).at;
  assert.ok(given >= 80, `the detail column gives the listing only ${given}px at the 1100 minimum`);
});

test('the Received files footer says earlier files may be on the phone and unlisted; a shared folder does not', async () => {
  const pane = mount();
  try {
    pane.bridge.entries = [];
    await readyToSend(pane, [DOWNLOADS, TREE]);
    const note = () => pane.footer.queryAll('.files-footer-note').map((n) => n.textContent);
    const selected = () => pane.rail.queryAll('.files-root').filter((r) => r.className.includes('is-selected')).map((r) => r.textContent);
    const settle = async () => { for (let i = 0; i < 4; i += 1) await new Promise((r) => setImmediate(r)); };
    const RECEIVED_BEFORE_REINSTALL = (globalThis as Record<string, unknown>).RECEIVED_BEFORE_REINSTALL as string;

    // The pane opens on the shared folder: the absence half, with the footer drawn as its control.
    assert.deepEqual(selected(), ['DCIM'], 'control: the pane opened on the shared folder');
    assert.ok(pane.footer.textContent.length > 0, 'control: the footer is drawn');
    assert.deepEqual(note(), [], 'a shared folder is not Received files and carries no note');

    pane.rail.queryAll('.files-root').find((r) => r.textContent.includes('Received files'))!.dispatch('click');
    await settle();
    assert.deepEqual(selected(), ['Received files'], 'control: Received files is the open root');
    assert.equal(pane.table.queryAll('.state-block')[0]?.dataset.state, 'listed-empty',
      'control: it listed nothing — the case the note exists for');
    assert.deepEqual(note(), [RECEIVED_BEFORE_REINSTALL], 'Received files, empty: the note is in the footer');
  } finally {
    pane.restore();
  }
});

// ---- Roadmap row 6: the transfer list, and cancelling one item -------------------------------------

const tick = async (n = 5) => { for (let i = 0; i < n; i += 1) await new Promise((r) => setImmediate(r)); };
const transferRows = (pane: Pane) => pane.transfers.queryAll('.files-transfer');
function transferRow(pane: Pane, name: string): FakeElement {
  const found = transferRows(pane).filter((li) => li.queryAll('.files-transfer-name')[0]!.textContent === name);
  assert.equal(found.length, 1, `exactly one transfer row for ${name}`);
  return found[0]!;
}
const rowCancel = (li: FakeElement) => li.queryAll('.files-transfer-cancel');
const rowText = (li: FakeElement) => li.queryAll('.files-transfer-status')[0]!.textContent;

/** Five sends held open by the double: three writing, two queued. */
async function fiveHeld(pane: Pane, ids = true): Promise<Array<() => void>> {
  await readyToSend(pane, [TREE]);
  pane.bridge.picked = [1, 2, 3, 4, 5].map((n) => ({ source: `/m/${n}.bin`, name: `${n}.bin`, size: 1000 }));
  if (ids) pane.bridge.onAgreed = (source) => pane.view.onPushAgreed({ source, transferId: `t-${source}`, name: source.slice(3) });
  const releases: Array<() => void> = [];
  const original = pane.bridge.fsSend.bind(pane.bridge);
  pane.bridge.fsSend = async (options: { source: string }) => {
    const result = original(options);
    await new Promise<void>((r) => { releases.push(r); });
    return result;
  };
  await pane.view.pickAndOffer();
  cardButton(pane, 'Send').click();
  await tick();
  return releases;
}

test('row 6: with nothing moving, the list is drawn and says so in words', async () => {
  const pane = mount();
  try {
    await readyToSend(pane);
    assert.ok(pane.rail.children.length > 0, 'control: the rail drew its folders');
    assert.equal(pane.transfers.queryAll('.files-rail-title')[0]!.textContent, 'TRANSFERS');
    assert.equal(transferRows(pane).length, 0);
    assert.equal(pane.transfers.queryAll('.files-transfers-empty')[0]!.textContent, 'Nothing is being sent or copied.');
  } finally {
    pane.restore();
  }
});

test('row 6: sends in flight and queued are one list, each row with its own Cancel', async () => {
  const pane = mount();
  try {
    await fiveHeld(pane);
    assert.deepEqual(
      transferRows(pane).map((li) => [li.queryAll('.files-transfer-name')[0]!.textContent, li.dataset.state, li.dataset.direction]),
      [['1.bin', 'moving', 'to-phone'], ['2.bin', 'moving', 'to-phone'], ['3.bin', 'moving', 'to-phone'], ['4.bin', 'waiting', 'to-phone'], ['5.bin', 'waiting', 'to-phone']],
    );
    assert.ok(transferRows(pane).every((li) => rowCancel(li).length === 1), 'every unsettled send can be cancelled');
    assert.equal(pane.transfers.queryAll('.files-transfers-empty').length, 0);
  } finally {
    pane.restore();
  }
});

test('row 6: cancelling a queued file cancels only it — nothing is asked of the phone, it never starts, the rest carry on', async () => {
  const pane = mount();
  try {
    const releases = await fiveHeld(pane);
    rowCancel(transferRow(pane, '5.bin'))[0]!.click();
    await tick();
    assert.deepEqual(pane.bridge.cancelled, [], 'a file that never started has nothing to cancel on the phone');
    assert.deepEqual(pane.bridge.aborted, []);
    const five = transferRow(pane, '5.bin');
    assert.equal(five.dataset.state, 'ended');
    assert.equal(rowText(five), 'Cancelled before it started. Nothing was sent to the phone.');
    while (releases.length) { releases.shift()!(); await tick(); }
    assert.deepEqual(pane.bridge.sent, ['/m/1.bin', '/m/2.bin', '/m/3.bin', '/m/4.bin'], 'the other four ran; 5.bin never did');
    assert.equal(cardButton(pane, 'Stop').textContent, 'Stop', 'the batch was not stopped');
  } finally {
    pane.restore();
  }
});

test('row 6: cancelling a file in flight cancels that one transfer on the phone, and the phone’s answer names the partial it kept', async () => {
  const pane = mount();
  try {
    const releases = await fiveHeld(pane);
    pane.view.onTransferEvent({ type: 'fs.transfer.progress', payload: { transferId: 't-/m/2.bin', bytes: 400 } });
    rowCancel(transferRow(pane, '2.bin'))[0]!.click();
    await tick();
    assert.deepEqual(pane.bridge.cancelled, ['t-/m/2.bin'], 'that transfer and no neighbour');
    const asked = transferRow(pane, '2.bin');
    assert.equal(asked.dataset.state, 'cancelling', 'asked, not yet answered');
    assert.equal(rowCancel(asked).length, 0, 'no second Cancel');
    pane.view.onTransferEvent({ type: 'fs.transfer.done', payload: { transferId: 't-/m/2.bin', ok: false, code: 'TRANSFER_FAILED', bytes: 500, message: '2.bin stopped after 500 bytes and can be resumed.' } });
    const ended = transferRow(pane, '2.bin');
    assert.equal(ended.dataset.state, 'ended');
    assert.equal(rowText(ended), 'Cancelled. 500 B of 1000 B reached the phone and is kept there as “2.bin.part” in DCIM; sending the same file again resumes it.');
    assert.equal(transferRow(pane, '1.bin').dataset.state, 'moving', 'the neighbour is untouched');
    for (const r of releases) r();
    await tick();
  } finally {
    pane.restore();
  }
});

test('row 6: a file that had finished writing and commits anyway says it had already finished', async () => {
  const pane = mount();
  try {
    const releases = await fiveHeld(pane);
    releases.shift()!(); // 1.bin's write finishes: confirming
    await tick();
    rowCancel(transferRow(pane, '1.bin'))[0]!.click();
    await tick();
    pane.view.onTransferEvent({ type: 'fs.transfer.done', payload: { transferId: 't-/m/1.bin', ok: true, bytes: 1000, verified: true } });
    const one = transferRow(pane, '1.bin');
    assert.equal(one.dataset.state, 'ended');
    assert.match(rowText(one), /^Already finished — it arrived before the cancel reached the phone\. Arrived · checksum matched/);
    for (const r of releases) r();
    await tick();
  } finally {
    pane.restore();
  }
});

test('row 6: a file still being checked has its hash abandoned, and is cancelled by id if the agreement still arrives', async () => {
  const pane = mount();
  try {
    await readyToSend(pane, [TREE]);
    pane.bridge.picked = [{ source: '/m/1.bin', name: '1.bin', size: 1000 }];
    let agree: (() => void) | null = null;
    pane.bridge.onAgreed = (source) => { agree = () => pane.view.onPushAgreed({ source, transferId: 't-late', name: '1.bin' }); };
    const original = pane.bridge.fsSend.bind(pane.bridge);
    let release: (() => void) | null = null;
    pane.bridge.fsSend = async (options: { source: string }) => {
      const result = original(options);
      await new Promise<void>((r) => { release = r; });
      return result;
    };
    await pane.view.pickAndOffer();
    cardButton(pane, 'Send').click();
    await tick();
    rowCancel(transferRow(pane, '1.bin'))[0]!.click();
    await tick();
    assert.deepEqual(pane.bridge.aborted, ['/m/1.bin'], 'the hash is abandoned');
    assert.deepEqual(pane.bridge.cancelled, [], 'no id yet');
    agree!();
    await tick();
    assert.deepEqual(pane.bridge.cancelled, ['t-late'], 'the hash had finished: the phone is asked to stop it by id');
    assert.equal(cardButton(pane, 'Stop').textContent, 'Stop', 'a per-item cancel never stops the batch');
    release!();
    await tick();
  } finally {
    pane.restore();
  }
});

test('row 6: cancelling the last unsettled files ends the batch — the send finishes and the folder is re-read', async () => {
  const pane = mount();
  try {
    await readyToSend(pane, [TREE]);
    pane.bridge.picked = [1, 2, 3, 4].map((n) => ({ source: `/m/${n}.bin`, name: `${n}.bin`, size: 1000 }));
    pane.bridge.onAgreed = (source) => pane.view.onPushAgreed({ source, transferId: `t-${source}`, name: source.slice(3) });
    // The link drops under all three writes: each is held for a reconnect, and 4.bin waits behind them.
    // The hold's own clock is stopped, so nothing but the cancels can move the batch.
    (pane.view as unknown as { schedule: () => unknown }).schedule = () => undefined;
    pane.bridge.sendResults = [1, 2, 3].map(() => ({ ok: false, reason: 'socket closed', interrupted: true }));
    const lists = () => pane.bridge.calls.filter((c) => c === 'fsList').length;
    await pane.view.pickAndOffer();
    cardButton(pane, 'Send').click();
    await tick();
    assert.deepEqual(transferRows(pane).map((li) => li.dataset.state), ['held', 'held', 'held', 'waiting'], 'control: three held, one queued');
    const before = lists();
    // The queued file first: once the held ones are gone the connection is no longer the obstacle, and
    // a queued file left behind would rightly start.
    for (const name of ['4.bin', '1.bin', '2.bin', '3.bin']) {
      rowCancel(transferRow(pane, name))[0]!.click();
      await tick();
    }
    assert.ok(transferRows(pane).every((li) => li.dataset.state === 'ended'));
    assert.equal(pane.bridge.sent.length, 3, 'nothing new started');
    assert.ok(lists() > before, 'the send finished: the folder was re-read from the phone');
    assert.equal(cardButton(pane, 'Done').textContent, 'Done');
  } finally {
    pane.restore();
  }
});

test('row 6: a copy offers Cancel only once the phone has agreed it; Cancel stops that transfer and the row says what happened', async () => {
  for (const [label, result, expected] of [
    ['cancelled', { ok: false, cancelled: true, reason: 'Cancelled. Nothing was saved.' }, 'Cancelled. Nothing was saved.'],
    ['too late', { ok: true, path: '/r/report.pdf', bytes: 300, verified: true }, 'Already finished — it was copied to this Mac before the cancel reached it.'],
  ] as const) {
    const pane = mount();
    try {
      await loaded(pane);
      const { calls } = withPullControls(pane);
      const finish = await startPull(pane);
      const row = () => transferRow(pane, 'report.pdf');
      assert.equal(row().dataset.direction, 'to-mac');
      assert.equal(rowCancel(row()).length, 0, `${label}: nothing to name before the phone agreed`);
      view5c(pane).onPullAgreed({ transferId: 't-9', rootId: TREE.rootId, id: 'f3', name: 'report.pdf', resumedFrom: 0, blocks: false });
      assert.equal(rowCancel(row()).length, 1, `${label}: an agreed copy can be cancelled — the old path too`);
      rowCancel(row())[0]!.click();
      await tick();
      assert.deepEqual(calls.filter((c) => c.startsWith('stop:')), ['stop:t-9:cancel']);
      assert.equal(row().dataset.state, 'cancelling');
      await finish(result as Record<string, unknown>);
      assert.equal(row().dataset.state, 'ended');
      assert.equal(rowText(row()), expected);
      // The row click's selection prefetch (250 ms) fires after this; let it, before the DOM goes.
      await new Promise((r) => setTimeout(r, 300));
      await tick();
    } finally {
      pane.restore();
    }
  }
});

test('row 6: a paused copy is on the list with the Cancel it already had, and Clear removes ended rows', async () => {
  const pane = mount();
  try {
    await loaded(pane);
    const { calls, setPaused } = withPullControls(pane);
    setPaused([{ rootId: TREE.rootId, id: 'f2', name: 'IMG_2.jpg', size: 900, verifiedBytes: 300, updatedAtMs: 1 }]);
    pane.view.setPhoneName('Galaxy'); // the pane re-reads paused copies when the phone is named
    await tick();
    const paused = transferRow(pane, 'IMG_2.jpg');
    assert.equal(paused.dataset.state, 'paused');
    rowCancel(paused)[0]!.click();
    await tick();
    assert.deepEqual(calls.filter((c) => c.startsWith('cancelPaused')), [`cancelPaused:${TREE.rootId}:f2`]);
    assert.equal(rowText(transferRow(pane, 'IMG_2.jpg')), 'Cancelled. The part that had arrived on this Mac was deleted.');
    pane.transfers.queryAll('.files-transfers-clear')[0]!.click();
    assert.equal(transferRows(pane).length, 0);
    assert.equal(pane.transfers.queryAll('.files-transfers-empty').length, 1);
  } finally {
    pane.restore();
  }
});

test('row 6: a send into the Downloads root names its partial as the hidden pending copy the platform keeps there', async () => {
  const pane = mount();
  try {
    await readyToSend(pane, [DOWNLOADS]);
    pane.bridge.picked = [{ source: '/m/a.bin', name: 'a.bin', size: 1000 }];
    pane.bridge.onAgreed = (source) => pane.view.onPushAgreed({ source, transferId: 't-a', name: 'a.bin' });
    let release: (() => void) | null = null;
    const original = pane.bridge.fsSend.bind(pane.bridge);
    pane.bridge.fsSend = async (options: { source: string }) => {
      const result = original(options);
      await new Promise<void>((r) => { release = r; });
      return result;
    };
    await pane.view.pickAndOffer();
    cardButton(pane, 'Send').click();
    await tick();
    rowCancel(transferRow(pane, 'a.bin'))[0]!.click();
    await tick();
    pane.view.onTransferEvent({ type: 'fs.transfer.done', payload: { transferId: 't-a', ok: false, bytes: 0, code: 'TRANSFER_FAILED' } });
    assert.match(rowText(transferRow(pane, 'a.bin')), /^Cancelled\. Anything that reached the phone is kept there as a hidden, unfinished copy of “a\.bin” in /);
    release!();
    await tick();
  } finally {
    pane.restore();
  }
});

test('row 6: a copy cancelled within the selection’s 250 ms is not started again by that selection’s prefetch', async () => {
  // Seen while writing row 6: the click that selected report.pdf scheduled a speculative copy; the
  // double-click started the copy at once; Cancel ended it — and 250 ms later the prefetch, finding
  // the file neither copying nor on this Mac, started it again. Measured before the fix: 1 pull, then 2.
  const pane = mount();
  try {
    await loaded(pane);
    withPullControls(pane);
    let pulls = 0;
    let resolve!: (r: unknown) => void;
    pane.bridge.fsPull = (() => { pulls += 1; return new Promise((r) => { resolve = r; }); }) as never;
    const row = pane.table.queryAll('.files-row').find((r) => r.textContent.includes('report.pdf'))!;
    row.dispatch('click');
    row.dispatch('dblclick');
    await tick();
    view5c(pane).onPullAgreed({ transferId: 't-9', rootId: TREE.rootId, id: 'f3', name: 'report.pdf', resumedFrom: 0, blocks: false });
    rowCancel(transferRow(pane, 'report.pdf'))[0]!.click();
    await tick();
    resolve({ ok: false, cancelled: true, reason: 'Cancelled. Nothing was saved.' });
    await tick();
    assert.equal(pulls, 1, 'control: one copy was started and cancelled');
    await new Promise((r) => setTimeout(r, 300));
    await tick();
    assert.equal(pulls, 1, 'the cancel stands');
    assert.equal(rowText(transferRow(pane, 'report.pdf')), 'Cancelled. Nothing was saved.');
  } finally {
    pane.restore();
  }
});

test('row 6: the detail’s own Cancel (a block copy) withdraws the prefetch too — the same race, the other button', async () => {
  const pane = mount();
  try {
    await loaded(pane);
    withPullControls(pane);
    let pulls = 0;
    let resolve!: (r: unknown) => void;
    pane.bridge.fsPull = (() => { pulls += 1; return new Promise((r) => { resolve = r; }); }) as never;
    const row = pane.table.queryAll('.files-row').find((r) => r.textContent.includes('report.pdf'))!;
    row.dispatch('click');
    row.dispatch('dblclick');
    await tick();
    view5c(pane).onPullAgreed({ transferId: 't-9', rootId: TREE.rootId, id: 'f3', name: 'report.pdf', resumedFrom: 0, blocks: true });
    one(pane, 'files-pull-cancel')[0]!.click();
    await tick();
    resolve({ ok: false, cancelled: true, reason: 'Cancelled. Nothing was saved.' });
    await tick();
    assert.equal(pulls, 1, 'control: one copy was started and cancelled');
    await new Promise((r) => setTimeout(r, 300));
    await tick();
    assert.equal(pulls, 1, 'the cancel stands');
  } finally {
    pane.restore();
  }
});

test('row 6: a cancel withdraws only its own file’s prefetch — another file selected meanwhile is still prefetched', async () => {
  // Cancel touches the one item. Double-click report.pdf, then select IMG_2.jpg: the pending
  // speculative copy is now IMG_2.jpg's, and cancelling report.pdf must not drop it.
  const pane = mount();
  try {
    await loaded(pane);
    withPullControls(pane);
    const pulled: string[] = [];
    let resolve!: (r: unknown) => void;
    pane.bridge.fsPull = ((o: { id: string }) => { pulled.push(o.id); return new Promise((r) => { if (o.id === 'f3') resolve = r; }); }) as never;
    const rowOf = (name: string) => pane.table.queryAll('.files-row').find((r) => r.textContent.includes(name))!;
    rowOf('report.pdf').dispatch('click');
    rowOf('report.pdf').dispatch('dblclick');
    await tick();
    view5c(pane).onPullAgreed({ transferId: 't-9', rootId: TREE.rootId, id: 'f3', name: 'report.pdf', resumedFrom: 0, blocks: false });
    rowOf('IMG_2.jpg').dispatch('click');
    rowCancel(transferRow(pane, 'report.pdf'))[0]!.click();
    await tick();
    resolve({ ok: false, cancelled: true, reason: 'Cancelled. Nothing was saved.' });
    await tick();
    assert.deepEqual(pulled, ['f3'], 'control: only the double-clicked file so far');
    await new Promise((r) => setTimeout(r, 300));
    await tick();
    assert.deepEqual(pulled, ['f3', 'f2'], 'IMG_2.jpg’s own prefetch still ran; report.pdf was not restarted');
  } finally {
    pane.restore();
  }
});

test('row 6: cancelling a paused copy just selected withdraws its prefetch — it is not started again 250 ms later', async () => {
  const pane = mount();
  try {
    await loaded(pane);
    const { setPaused } = withPullControls(pane);
    setPaused([{ rootId: TREE.rootId, id: 'f2', name: 'IMG_2.jpg', size: 900, verifiedBytes: 300, updatedAtMs: 1 }]);
    pane.view.setPhoneName('Galaxy');
    await tick();
    const pulled: string[] = [];
    pane.bridge.fsPull = ((o: { id: string }) => { pulled.push(o.id); return new Promise(() => {}); }) as never;
    pane.table.queryAll('.files-row').find((r) => r.textContent.includes('IMG_2.jpg'))!.dispatch('click');
    rowCancel(transferRow(pane, 'IMG_2.jpg'))[0]!.click();
    await tick();
    setPaused([]);
    await new Promise((r) => setTimeout(r, 300));
    await tick();
    assert.deepEqual(pulled, [], 'the paused copy the person cancelled is not started again');
    assert.equal(rowText(transferRow(pane, 'IMG_2.jpg')), 'Cancelled. The part that had arrived on this Mac was deleted.');
  } finally {
    pane.restore();
  }
});

test('row 6: the detail’s paused-copy Cancel withdraws the prefetch too — the third button on the same race', async () => {
  const pane = mount();
  try {
    await loaded(pane);
    const { setPaused } = withPullControls(pane);
    setPaused([{ rootId: TREE.rootId, id: 'f2', name: 'IMG_2.jpg', size: 900, verifiedBytes: 300, updatedAtMs: 1 }]);
    pane.view.setPhoneName('Galaxy');
    await tick();
    const pulled: string[] = [];
    pane.bridge.fsPull = ((o: { id: string }) => { pulled.push(o.id); return new Promise(() => {}); }) as never;
    pane.table.queryAll('.files-row').find((r) => r.textContent.includes('IMG_2.jpg'))!.dispatch('click');
    await tick();
    one(pane, 'files-pull-cancel-paused')[0]!.click();
    setPaused([]);
    await tick();
    await new Promise((r) => setTimeout(r, 300));
    await tick();
    assert.deepEqual(pulled, [], 'the paused copy the person cancelled is not started again');
  } finally {
    pane.restore();
  }
});

// ---- B10, B1: moving a waiting send up or down in the transfer list -------------------------------

const rowMove = (li: FakeElement, way: 'up' | 'down') => li.queryAll('.files-transfer-move').filter((b) => b.dataset.move === way);

test('B1: waiting sends carry Move up / Move down, named for the file; sends in flight carry none', async () => {
  const pane = mount();
  try {
    await fiveHeld(pane);
    for (const name of ['1.bin', '2.bin', '3.bin']) {
      assert.equal(transferRow(pane, name).queryAll('.files-transfer-move').length, 0, `${name} is sending: it cannot be moved`);
    }
    const four = transferRow(pane, '4.bin');
    assert.equal(rowMove(four, 'up').length, 1);
    assert.equal(rowMove(four, 'up')[0]!.disabled, true, '4.bin cannot move ahead of the files already sending');
    assert.equal(rowMove(four, 'down')[0]!.disabled, false);
    assert.match(rowMove(four, 'down')[0]!.getAttribute('aria-label')!, /^Move 4\.bin down/);
    assert.equal(rowMove(transferRow(pane, '5.bin'), 'down')[0]!.disabled, true, 'the last waiting file cannot move down');
  } finally {
    pane.restore();
  }
});

test('B1: moving 5.bin up makes it the next file sent, and asks nothing of the phone', async () => {
  const pane = mount();
  try {
    const releases = await fiveHeld(pane);
    rowMove(transferRow(pane, '5.bin'), 'up')[0]!.click();
    await tick();
    assert.deepEqual(
      transferRows(pane).map((li) => li.queryAll('.files-transfer-name')[0]!.textContent),
      ['1.bin', '2.bin', '3.bin', '5.bin', '4.bin'],
      'the list shows the new order',
    );
    assert.deepEqual(pane.bridge.cancelled, [], 'a move is the Mac’s own order: nothing goes to the phone');
    assert.deepEqual(pane.bridge.sent, ['/m/1.bin', '/m/2.bin', '/m/3.bin'], 'control: still three in flight, nothing started by the move');
    releases.shift()!();
    await tick();
    assert.equal(pane.bridge.sent[3], '/m/5.bin', 'the moved file is the next one started');
    while (releases.length) { releases.shift()!(); await tick(); }
    assert.deepEqual(pane.bridge.sent, ['/m/1.bin', '/m/2.bin', '/m/3.bin', '/m/5.bin', '/m/4.bin']);
  } finally {
    pane.restore();
  }
});

// ---- B10, B2: pausing and resuming one send from the transfer list --------------------------------

const rowPause = (li: FakeElement) => li.queryAll('.files-transfer-pause');

test('B2: pausing a file in flight stops that one transfer on the phone; the answer lands as paused, naming what the phone kept', async () => {
  const pane = mount();
  try {
    const releases = await fiveHeld(pane);
    pane.view.onTransferEvent({ type: 'fs.transfer.progress', payload: { transferId: 't-/m/2.bin', bytes: 400 } });
    const two = rowPause(transferRow(pane, '2.bin'));
    assert.equal(two.length, 1);
    assert.equal(two[0]!.dataset.action, 'pause');
    assert.match(two[0]!.getAttribute('aria-label')!, /^Pause sending 2\.bin/);
    two[0]!.click();
    await tick();
    assert.deepEqual(pane.bridge.cancelled, ['t-/m/2.bin'], 'the same stop as Cancel, for that transfer only');
    const asked = transferRow(pane, '2.bin');
    assert.equal(rowPause(asked).length, 0, 'asked, not answered: no second press');
    assert.equal(rowText(asked), 'Pausing — waiting for the phone to say whether it stopped');
    pane.view.onTransferEvent({ type: 'fs.transfer.done', payload: { transferId: 't-/m/2.bin', ok: false, code: 'TRANSFER_FAILED', bytes: 500, message: '2.bin stopped after 500 bytes and can be resumed.' } });
    const paused = transferRow(pane, '2.bin');
    assert.equal(paused.dataset.state, 'paused');
    assert.equal(
      rowText(paused),
      'Paused. 500 B of 1000 B reached the phone and is kept there as “2.bin.part” in DCIM. Resume continues from it if the phone still has it, or starts the file again.',
    );
    assert.equal(rowPause(paused)[0]!.dataset.action, 'resume');
    assert.equal(rowCancel(paused).length, 1, 'a paused file can still be cancelled');
    assert.ok(pane.bridge.sent.includes('/m/4.bin'), 'the freed slot started the next waiting file');
    assert.equal(transferRow(pane, '1.bin').dataset.state, 'moving', 'the neighbour is untouched');
    for (const r of releases) r();
    await tick();
    assert.equal(transferRow(pane, '2.bin').dataset.state, 'paused', 'its write ending later changes nothing');
  } finally {
    pane.restore();
  }
});

test('B2: Resume sends the paused file again, and the row says the phone resumed from what it kept', async () => {
  const pane = mount();
  try {
    const releases = await fiveHeld(pane);
    rowPause(transferRow(pane, '2.bin'))[0]!.click();
    await tick();
    pane.view.onTransferEvent({ type: 'fs.transfer.done', payload: { transferId: 't-/m/2.bin', ok: false, bytes: 500 } });
    await tick();
    // The second agreement for 2.bin resumes at the phone's offset; ids differ per attempt.
    let attempt = 0;
    pane.bridge.onAgreed = (source) => {
      if (source === '/m/2.bin') attempt += 1;
      pane.view.onPushAgreed(source === '/m/2.bin'
        ? { source, transferId: `t-/m/2.bin-${attempt}`, name: '2.bin', offset: 500 }
        : { source, transferId: `t-${source}`, name: source.slice(3) });
    };
    rowPause(transferRow(pane, '2.bin'))[0]!.click();
    await tick();
    assert.equal(transferRow(pane, '2.bin').dataset.state, 'waiting', 'back in the queue');
    while (releases.length) { releases.shift()!(); await tick(); }
    assert.equal(pane.bridge.sent.filter((s) => s === '/m/2.bin').length, 2, 'sent a second time');
    assert.match(rowText(transferRow(pane, '2.bin')), /^Resumed from 500 B/);
  } finally {
    pane.restore();
  }
});

test('B2: a waiting file paused is not started, asks nothing of the phone, and starts once resumed', async () => {
  const pane = mount();
  try {
    const releases = await fiveHeld(pane);
    rowPause(transferRow(pane, '5.bin'))[0]!.click();
    await tick();
    assert.deepEqual(pane.bridge.cancelled, []);
    assert.equal(transferRow(pane, '5.bin').dataset.state, 'paused');
    assert.match(rowText(transferRow(pane, '5.bin')), /^Paused before it started/);
    while (releases.length) { releases.shift()!(); await tick(); }
    assert.deepEqual(pane.bridge.sent, ['/m/1.bin', '/m/2.bin', '/m/3.bin', '/m/4.bin'], 'control: four ran, the paused one did not');
    rowPause(transferRow(pane, '5.bin'))[0]!.click();
    await tick();
    while (releases.length) { releases.shift()!(); await tick(); }
    assert.equal(pane.bridge.sent[4], '/m/5.bin', 'resumed, it starts');
  } finally {
    pane.restore();
  }
});

test('B2: a file whose bytes are all written offers no Pause — only the phone’s verdict is left', async () => {
  const pane = mount();
  try {
    const releases = await fiveHeld(pane);
    releases.shift()!(); // 1.bin's write finishes: confirming
    await tick();
    assert.equal(rowPause(transferRow(pane, '1.bin')).length, 0);
    assert.equal(rowPause(transferRow(pane, '2.bin')).length, 1, 'control: a file still writing has one');
    for (const r of releases) r();
    await tick();
  } finally {
    pane.restore();
  }
});

test('B2: a block copy’s row offers Pause — the detail card’s own stop — and an old-path copy’s row does not', async () => {
  for (const blocks of [true, false]) {
    const pane = mount();
    try {
      await loaded(pane);
      const { calls } = withPullControls(pane);
      const finish = await startPull(pane);
      const row = () => transferRow(pane, 'report.pdf');
      view5c(pane).onPullAgreed({ transferId: 't-9', rootId: TREE.rootId, id: 'f3', name: 'report.pdf', resumedFrom: 0, blocks });
      if (!blocks) {
        assert.equal(rowPause(row()).length, 0, 'old path: it cannot resume, so no Pause');
        assert.equal(rowCancel(row()).length, 1, 'control: the row is drawn, with its Cancel');
      } else {
        assert.equal(rowPause(row()).length, 1);
        rowPause(row())[0]!.click();
        await tick();
        assert.deepEqual(calls.filter((c) => c.startsWith('stop:')), ['stop:t-9:pause']);
        assert.equal(rowText(row()), 'Pausing…');
        assert.equal(rowPause(row()).length, 0, 'no second press');
      }
      await finish({ ok: false, paused: true, stoppedBy: 'person', reason: 'Paused.' });
      await new Promise((r) => setTimeout(r, 300));
      await tick();
    } finally {
      pane.restore();
    }
  }
});

// ---- B10, B3: other panes' transfers in the list, read-only ---------------------------------------

test('B3: a Photos save and a share are drawn in the list, labelled with their pane, with no button on either', async () => {
  const pane = mount();
  try {
    await readyToSend(pane);
    const view = pane.view as unknown as { setOtherTransfers(origin: string, rows: unknown[]): void };
    view.setOtherTransfers('photos', [{ key: 'p0', origin: 'photos', name: 'Photo', waiting: false, text: 'Saving: 12 MB of 48 MB (25%)', tone: 'live', bar: { value: 12, max: 48 } }]);
    view.setOtherTransfers('share', [{ key: 'o-1', origin: 'share', name: 'pass.pdf', waiting: true, text: 'Wants to send you a file', tone: 'neutral', bar: null }]);
    const photo = transferRow(pane, 'Photo');
    assert.equal(photo.queryAll('.files-transfer-dir')[0]!.textContent, 'To Mac · Photos');
    assert.equal(rowText(photo), 'Saving: 12 MB of 48 MB (25%)');
    assert.equal(photo.queryAll('progress').length, 1, 'the phone’s count, as a bar');
    const share = transferRow(pane, 'pass.pdf');
    assert.equal(share.queryAll('.files-transfer-dir')[0]!.textContent, 'To Mac · Shared');
    assert.equal(share.dataset.state, 'waiting');
    for (const li of [photo, share]) assert.equal(li.queryAll('button').length, 0, 'read-only: nothing here can act on it');
    view.setOtherTransfers('photos', []);
    assert.equal(transferRows(pane).filter((li) => li.queryAll('.files-transfer-name')[0]!.textContent === 'Photo').length, 0, 'gone when the save ends');
    assert.equal(transferRow(pane, 'pass.pdf').dataset.state, 'waiting', 'control: the other pane’s row is untouched');
  } finally {
    pane.restore();
  }
});

test('B2: the paused attempt’s write ending after Resume changes nothing about the new attempt', async () => {
  const pane = mount();
  try {
    const releases = await fiveHeld(pane);
    rowPause(transferRow(pane, '2.bin'))[0]!.click();
    await tick();
    // The phone answers first; 2.bin's own write is still held open.
    pane.view.onTransferEvent({ type: 'fs.transfer.done', payload: { transferId: 't-/m/2.bin', ok: false, bytes: 500 } });
    await tick();
    rowPause(transferRow(pane, '2.bin'))[0]!.click(); // Resume
    await tick();
    assert.equal(transferRow(pane, '2.bin').dataset.state, 'waiting', 'control: resumed, back in the queue');
    releases[1]!(); // the paused attempt's write ends now
    await tick();
    const batch = (pane.view as unknown as { batch: { items: Array<{ source: string; phase: string }> } }).batch;
    assert.equal(batch.items.find((i) => i.source === '/m/2.bin')!.phase, 'queued', 'the old write does not move the new attempt');
    for (const r of releases) r();
    await tick();
  } finally {
    pane.restore();
  }
});

test('B2: with only paused files left, the pane says the send is paused — and the batch still holds Send until Resume, Cancel or Stop', async () => {
  const pane = mount();
  try {
    const releases = await fiveHeld(pane);
    for (const name of ['4.bin', '5.bin']) {
      rowPause(transferRow(pane, name))[0]!.click();
      await tick();
    }
    while (releases.length) { releases.shift()!(); await tick(); }
    for (const n of [1, 2, 3]) {
      pane.view.onTransferEvent({ type: 'fs.transfer.done', payload: { transferId: `t-/m/${n}.bin`, ok: true, bytes: 1000, verified: true } });
      await tick();
    }
    assert.match(pane.detail.queryAll('.files-detail-title')[0]!.textContent, /^Paused — 3 of 5 files arrived/);
    assert.equal(pane.drop.textContent, 'A send is paused. Resume, cancel or stop it to send more.');
    assert.equal(cardButton(pane, 'Stop').textContent, 'Stop', 'Stop is what ends it');
    cardButton(pane, 'Stop').click();
    await tick();
    assert.equal(cardButton(pane, 'Done').textContent, 'Done', 'Stop settles the paused files');
    assert.match(pane.drop.textContent, /^Drop files here/, 'control: a settled batch frees the drop again');
  } finally {
    pane.restore();
  }
});

test('defect 267: an only-paused send releases Overview’s “sending” and the detail column, and still holds Send', async () => {
  const pane = mount();
  try {
    const states: Array<{ push: boolean | null; sending: boolean }> = [];
    (pane.view as unknown as { onSendStateChanged: unknown }).onSendStateChanged = (s: { push: boolean | null; sending: boolean }) => states.push(s);
    pane.bridge.entries = D_ENTRIES;
    const releases = await fiveHeld(pane);
    assert.equal(states.at(-1)!.sending, true, 'control: a batch moving is a send running');
    for (const name of ['4.bin', '5.bin']) {
      rowPause(transferRow(pane, name))[0]!.click();
      await tick();
    }
    while (releases.length) { releases.shift()!(); await tick(); }
    for (const n of [1, 2, 3]) {
      pane.view.onTransferEvent({ type: 'fs.transfer.done', payload: { transferId: `t-/m/${n}.bin`, ok: true, bytes: 1000, verified: true } });
      await tick();
    }
    assert.match(pane.detail.queryAll('.files-detail-title')[0]!.textContent, /^Paused — 3 of 5 files arrived/, 'control: only paused files are left');
    assert.equal(states.at(-1)!.sending, false, 'nothing is moving: Overview is not told a send is running');
    assert.equal(pane.tools.queryAll('.files-send-button')[0]!.disabled, true, 'Send stays held until Resume, Cancel or Stop');

    const name = 'report.pdf';
    const row = fileRows(pane).find((r) => r.textContent.includes(name));
    assert.ok(row, 'control: the folder lists the file to select');
    pane.bridge.fsPull = (() => new Promise(() => {})) as never; // the selection's prefetch: held, never written
    row.dispatch('click');
    await new Promise((r) => setTimeout(r, 300));
    await tick();
    const titles = pane.detail.queryAll('.files-detail-title').map((t) => t.textContent);
    assert.match(titles[0]!, /^Paused — 3 of 5 files arrived/, 'the paused send stays on show, with its Resume');
    assert.ok(titles.some((t) => t.includes(name)), `${name}, selected meanwhile, gets its own details — a file selected meanwhile gets its own details: ${JSON.stringify(titles)}`);

    rowPause(transferRow(pane, '4.bin'))[0]!.click(); // Resume
    await tick();
    assert.equal(states.at(-1)!.sending, true, 'control: Resume makes it a send running again');
  } finally {
    pane.restore();
  }
});
