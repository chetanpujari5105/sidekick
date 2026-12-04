import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FakeElement, installFakeDocument, installFakeWindow, el } from './domDouble.testkit';
import './icons';
import './stateBlock';
import './overflowTitle';
import '../shared/returnRefresh';
import '../shared/selection';
// The page loads transferPace.js before photos.js; a save's speed line is drawn by its rules.
import '../shared/transferPace';
import './photos';

/**
 * The photos pane's view class, driven for real.
 *
 * Its debt-list reason was *"the grid paged and measured through `probe.mjs`; no view-level test
 * yet"*, and the probe reading stays the stronger evidence for the **grid** — 33 pages over 16,369
 * items, with 6 of 32 boundaries landing inside a tie group. Nothing in a double can produce that.
 *
 * What this covers is the half the probe could not isolate, and every one of these was a real
 * defect first:
 *
 *  - the **cursor** is the last row echoed back untouched, `before` *and* `beforeId`. Rebuilding it
 *    from anything else starts skipping the rows that share a second — a burst on a camera roll,
 *    which makes it certain rather than unlucky;
 *  - the scroll trigger requires **something to scroll**. A grid shorter than its own viewport
 *    satisfies "near the bottom" permanently, and the first version fetched page after page with
 *    `scrollTop` at 0 — 240 tiles became 360 while nobody touched it;
 *  - `loading` clears **after** the state is updated. Clearing it first left a window in which a
 *    scroll started a second fetch with the same cursor, and the page came back twice;
 *  - a repeat is **counted and warned about**, never silently dropped. A repeat is exactly what a
 *    broken cursor looks like, and a pane that de-duplicated in silence would hide it.
 */

type Bucket = { bucketId: string; bucketName: string; count: number; newestMs: number; coverId: string };
type Item = { id: string; dateMs: number; mimeType: string; width: number; height: number; durationMs?: number };

class FakeBridge {
  buckets: Bucket[] = [];
  bucketsFail: { reason: string; fixHint?: string } | null = null;
  /** Pages handed out in order, so a cursor can be checked against what was asked for. */
  pages: { items: Item[]; hasMore: boolean }[] = [];
  readonly listCalls: { bucketId?: string; before?: number; beforeId?: string }[] = [];
  readonly thumbCalls: string[][] = [];
  thumbs: Array<[string, string]> = [];
  originals: { path: string; bytes: number; elapsedMs: number } | null = null;

  async mediaBuckets() {
    if (this.bucketsFail) return { ok: false as const, ...this.bucketsFail };
    return { ok: true as const, data: this.buckets };
  }
  async mediaList(options: { bucketId?: string; before?: number; beforeId?: string }) {
    this.listCalls.push({ ...options });
    const page = this.pages.shift() ?? { items: [], hasMore: false };
    return { ok: true as const, data: page };
  }
  async mediaThumbs(options: { ids: string[] }) {
    this.thumbCalls.push(options.ids);
    return { ok: true as const, data: this.thumbs };
  }
  readonly originalCalls: string[] = [];
  readonly previewCalls: string[] = [];
  async mediaPreviewThumb(options: { id: string }) {
    this.previewCalls.push(options.id);
    return { ok: true as const, data: { data: '' } };
  }
  async mediaOriginal(options?: { id: string }) {
    if (options) this.originalCalls.push(options.id);
    if (!this.originals) return { ok: false as const, reason: 'no' };
    return { ok: true as const, data: this.originals };
  }
}

installFakeDocument();
installFakeWindow();

interface Pane {
  bridge: FakeBridge;
  card: FakeElement;
  banner: FakeElement;
  note: FakeElement;
  rail: FakeElement;
  tiles: FakeElement;
  detail: FakeElement;
  view: { setAdvertised(on: boolean): void; refresh(): Promise<void>; onReturn(trigger: string, nowMs?: number): Promise<void> };
}

function mount(): Pane {
  const bridge = new FakeBridge();
  const parts = {
    card: el('div'),
    banner: el('div'),
    note: el('p'),
    rail: el('div'),
    tiles: el('div'),
    detail: el('aside'),
  };
  const View = (globalThis as Record<string, unknown>).PhotosView as new (
    ...args: unknown[]
  ) => Pane['view'];
  const view = new View(
    bridge,
    parts.card,
    parts.banner,
    parts.note,
    parts.rail,
    parts.tiles,
    parts.detail,
  );
  return { bridge, ...parts, view };
}

const item = (id: string, dateMs: number): Item => ({
  id,
  dateMs,
  mimeType: 'image/jpeg',
  width: 4000,
  height: 3000,
});
const bucket = (id: string, count: number): Bucket => ({
  bucketId: id,
  bucketName: `Album ${id}`,
  count,
  newestMs: 2_000,
  coverId: `${id}-cover`,
});

// ---- The cursor ----------------------------------------------------------------------------------

test('the cursor is the last row echoed back untouched — both fields', async () => {
  const pane = mount();
  pane.bridge.buckets = [bucket('camera', 3)];
  // Two items sharing a second: the exact shape a burst produces, and the reason `beforeId` exists.
  pane.bridge.pages = [
    { items: [item('c', 1000), item('b', 1000)], hasMore: true },
    { items: [item('a', 900)], hasMore: false },
  ];
  await pane.view.refresh();

  assert.equal(pane.bridge.listCalls.length, 1, 'control: one page has been asked for');
  assert.deepEqual(pane.bridge.listCalls[0].before, undefined, 'the first page carries no cursor');

  // Force the second page the way the scroll would, through the pane's own trigger.
  pane.tiles.scrollHeight = 2000;
  pane.tiles.clientHeight = 500;
  pane.tiles.scrollTop = 1600;
  pane.tiles.dispatch('scroll');
  await new Promise((r) => setTimeout(r, 0));

  assert.equal(pane.bridge.listCalls.length, 2);
  // Rounding this, or rebuilding it from anything but the row the phone sent, is how a boundary
  // starts skipping the rows that share a second with it.
  assert.equal(pane.bridge.listCalls[1].before, 1000);
  assert.equal(pane.bridge.listCalls[1].beforeId, 'b');
});

test('a grid with nothing to scroll does not page itself forever', async () => {
  const pane = mount();
  pane.bridge.buckets = [bucket('camera', 100)];
  pane.bridge.pages = [{ items: [item('a', 1000)], hasMore: true }];
  await pane.view.refresh();
  assert.equal(pane.bridge.listCalls.length, 1, 'control: the first page was fetched');

  // `scrollTop + clientHeight >= scrollHeight - 400` is true the moment a short pane opens. The
  // first version had only that, and 240 tiles became 360 while nobody touched it.
  pane.tiles.scrollHeight = 300;
  pane.tiles.clientHeight = 300;
  pane.tiles.scrollTop = 0;
  pane.tiles.dispatch('scroll');
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(pane.bridge.listCalls.length, 1, 'a scroll trigger must require something to scroll');
});

test('a repeated id is counted and warned about, never silently dropped', async () => {
  const warnings: string[] = [];
  const realWarn = console.warn;
  console.warn = (line: string) => warnings.push(line);
  try {
    const pane = mount();
    pane.bridge.buckets = [bucket('camera', 3)];
    pane.bridge.pages = [
      { items: [item('a', 1000)], hasMore: true },
      { items: [item('a', 1000), item('b', 900)], hasMore: false },
    ];
    await pane.view.refresh();
    pane.tiles.scrollHeight = 2000;
    pane.tiles.clientHeight = 500;
    pane.tiles.scrollTop = 1600;
    pane.tiles.dispatch('scroll');
    await new Promise((r) => setTimeout(r, 0));

    // Drawn once — but the point is the line, not the de-duplication. A repeat is exactly what a
    // broken cursor looks like, and a pane that de-duplicated in silence would hide it.
    assert.equal(pane.tiles.queryAll('.photos-tile').length, 2);
    assert.equal(warnings.length, 1, 'the repeat was dropped without a word');
    assert.match(warnings[0], /1 ids already held/);
    assert.match(warnings[0], /2 distinct drawn/);
  } finally {
    console.warn = realWarn;
  }
});

// ---- The states ----------------------------------------------------------------------------------

test('a refused fetch replaces the grid; a partial capability sits above a working one', async () => {
  const refused = mount();
  refused.bridge.bucketsFail = { reason: 'Photos permission is not granted.', fixHint: 'Grant it on the phone.' };
  await refused.view.refresh();
  assert.equal(refused.banner.hidden, false);
  assert.match(refused.banner.textContent, /not sharing its photos/);
  assert.match(refused.banner.textContent, /Photos permission is not granted/);
  assert.match(refused.banner.textContent, /Grant it on the phone/);
  // The grid is gone, because a refusal is about the whole pane.
  assert.equal(refused.tiles.queryAll('.photos-tile').length, 0);

  // Not advertised is **partial**, not refused: the three read verbs answer either way and what the
  // capability decides is whether full-size originals work. So the notice sits above a grid that
  // still draws — which is the distinction P5 exists for.
  const partial = mount();
  partial.bridge.buckets = [bucket('camera', 1)];
  partial.bridge.pages = [{ items: [item('a', 1000)], hasMore: false }];
  await partial.view.refresh();
  assert.equal(partial.banner.hidden, false, 'control: a notice is drawn while unadvertised');
  assert.equal(partial.tiles.queryAll('.photos-tile').length, 1, 'the grid still works');
  assert.ok(!partial.banner.textContent.includes('not sharing its photos'));
});

test('a full capability says nothing about itself at all', async () => {
  const pane = mount();
  pane.bridge.buckets = [bucket('camera', 1)];
  pane.bridge.pages = [{ items: [item('a', 1000)], hasMore: false }];
  pane.view.setAdvertised(true);
  await pane.view.refresh();
  // No banner. There is nothing left to explain, and a pane that narrated its own health in the
  // healthy case would train people to ignore the line that matters.
  assert.equal(pane.banner.hidden, true);
});

test('an empty album is a different sentence from a pane with no feature', async () => {
  const pane = mount();
  pane.bridge.buckets = [bucket('camera', 0)];
  pane.bridge.pages = [{ items: [], hasMore: false }];
  pane.view.setAdvertised(true);
  await pane.view.refresh();
  assert.equal(pane.tiles.queryAll('.photos-empty').length, 1);
  assert.equal(pane.banner.hidden, true, 'an empty album is not a broken pane');
});

// ---- The rail ------------------------------------------------------------------------------------

test('All photos is a synthetic album whose count is the sum, and it leads', async () => {
  const pane = mount();
  pane.bridge.buckets = [bucket('camera', 120), bucket('screenshots', 30)];
  pane.bridge.pages = [{ items: [], hasMore: false }];
  await pane.view.refresh();

  const names = pane.rail.queryAll('.photos-album-name').map((n) => n.textContent);
  assert.deepEqual(names, ['All photos', 'Album camera', 'Album screenshots']);
  // The count is the denominator a page-by-page fetch has to sum to — it is the only number that
  // can tell a working pager from one that stalls after its first page.
  assert.match(pane.rail.textContent, /150/);
});

test('no albums means no synthetic All photos row', async () => {
  const pane = mount();
  pane.bridge.buckets = [];
  await pane.view.refresh();
  // The control on the test above: an "All photos" row over an empty phone would be an album that
  // does not exist, with a count of zero, at the top of an empty rail.
  assert.equal(pane.rail.queryAll('.photos-album-name').length, 0);
});

// ---- Thumbnails ----------------------------------------------------------------------------------

test('thumbnails are asked for once per page, for that page’s ids', async () => {
  const pane = mount();
  pane.bridge.buckets = [bucket('camera', 2)];
  pane.bridge.pages = [{ items: [item('a', 1000), item('b', 900)], hasMore: false }];
  await pane.view.refresh();
  assert.deepEqual(pane.bridge.thumbCalls, [['a', 'b']]);
});

// ---- Defect 88: the shape the fix rests on --------------------------------------------------------

/**
 * The tiles live inside a `.photos-grid` inside a `.photos-group` inside the scroller — never as
 * direct children of the scroller itself.
 *
 * **This test would not have caught defect 88 and it is important to say so.** The defect was two
 * CSS declarations in one rule; a DOM double has no layout, so a grid whose rows have collapsed and
 * a grid whose rows are correct produce the identical tree. `stylesheets.test.ts` is where that
 * check lives, because that is the only file in the repo that can see a stylesheet.
 *
 * What this covers is the *other half* of the same fix: the structure the CSS now assumes. If the
 * grouping is ever flattened back to tiles-under-the-scroller, `.photos-grid` stops existing, every
 * tile becomes a child of an element with `max-height` and no `display: grid`, and the pane silently
 * reverts to a single column. That is reachable from here, and it is the half a stylesheet check
 * cannot see.
 */
test('tiles are grouped by day, inside a grid that is not the scroller', async () => {
  const pane = mount();
  pane.bridge.buckets = [bucket('camera', 3)];
  // Anchored to **local midnight**, not to `now - N hours`. The first version used hours-ago and
  // went red on its own control at 01:44, because "one hour ago" and "two hours ago" straddled
  // midnight and produced three groups. A test whose result depends on the hour the suite runs at
  // is a test that will be green on the machine that wrote it and red at 00:30 on somebody else's.
  const midnight = new Date();
  midnight.setHours(0, 0, 0, 0);
  const todayAt = (h: number) => new Date(midnight).setHours(h);
  const daysBack = (d: number) => new Date(midnight).setDate(midnight.getDate() - d);
  pane.bridge.pages = [
    {
      items: [
        item('a', todayAt(11)),
        item('b', todayAt(9)),
        // Far enough back to be a different heading whatever day of the week the suite runs on.
        item('c', daysBack(40)),
      ],
      hasMore: false,
    },
  ];
  await pane.view.refresh();

  const groups = pane.tiles.queryAll('.photos-group');
  assert.equal(groups.length, 2, 'control: three items across two days made two groups');
  assert.equal(groups[0]!.queryAll('.photos-group-title').length, 1, 'a group has one heading');

  // The load-bearing assertion: every tile has a `.photos-grid` parent, and the scroller has none
  // of its own.
  const grids = pane.tiles.queryAll('.photos-grid');
  assert.equal(grids.length, 2, 'one grid per day-group');
  const tilesInGrids = grids.reduce((n, g) => n + g.queryAll('.photos-tile').length, 0);
  assert.equal(tilesInGrids, 3, 'every tile sits inside a grid');
  assert.equal(
    pane.tiles.children.every((child) => child.className.includes('photos-group')),
    true,
    'the scroller holds only groups — a tile directly under it is defect 88 coming back',
  );
});

test('an album with nothing in it draws no groups and no grids at all', async () => {
  // The control for the test above: it must be able to see zero, or "two groups" says nothing.
  const pane = mount();
  pane.bridge.buckets = [bucket('empty', 0)];
  pane.bridge.pages = [{ items: [], hasMore: false }];
  await pane.view.refresh();
  assert.equal(pane.tiles.queryAll('.photos-group').length, 0);
  assert.equal(pane.tiles.queryAll('.photos-grid').length, 0);
  assert.equal(pane.tiles.queryAll('.photos-empty').length, 1, 'and the empty sentence is drawn');
});

// ---- A page is appended, not the whole grid rebuilt ----------------------------------------------
//
// Measured by the overnight UI harness (2026-10-06, synthetic 6,000-photo roll, this Mac): every page
// rebuilt every tile already drawn — twice, once for the page and once when its thumbnails arrived —
// so the 31st page cost 417 ms with a 336 ms main-thread block, growing linearly with the scroll.
// Selecting a tile rebuilt the grid too. These pin the incremental path and, as the control that it
// draws the same thing, compare it with a full draw of the same items in one page.

function walk(node: FakeElement, out: FakeElement[] = []): FakeElement[] {
  for (const child of node.children) {
    out.push(child);
    walk(child, out);
  }
  return out;
}
const tilesOf = (pane: Pane) =>
  walk(pane.tiles).filter((e) => (e.className ?? '').split(' ').includes('photos-tile'));
const headingsOf = (pane: Pane) =>
  walk(pane.tiles).filter((e) => e.className === 'photos-group-title').map((e) => e.textContent);
const scrollToBottom = async (pane: Pane) => {
  pane.tiles.scrollHeight = 2000;
  pane.tiles.clientHeight = 500;
  pane.tiles.scrollTop = 1600;
  pane.tiles.dispatch('scroll');
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
};

const DAY = 86_400_000;
const noon = (daysAgo: number, minute = 0) => {
  const d = new Date();
  d.setHours(12, minute, 0, 0);
  return d.getTime() - daysAgo * DAY;
};

test('a second page is appended: the first page’s tiles stay, and the grid matches a full draw', async () => {
  const pane = mount();
  pane.bridge.buckets = [bucket('camera', 5)];
  // The page boundary falls inside one day, so the append has to join that day's grid.
  pane.bridge.pages = [
    { items: [item('a', noon(3, 30)), item('b', noon(3, 20))], hasMore: true },
    { items: [item('c', noon(3, 10)), item('d', noon(5)), item('e', noon(6))], hasMore: false },
  ];
  await pane.view.refresh();
  const first = new Map(tilesOf(pane).map((t) => [t.dataset.id, t]));
  assert.deepEqual([...first.keys()], ['a', 'b'], 'control: the first page is drawn');

  await scrollToBottom(pane);
  const after = tilesOf(pane);
  assert.deepEqual(after.map((t) => t.dataset.id), ['a', 'b', 'c', 'd', 'e']);
  assert.equal(after[0], first.get('a'), 'tile a was rebuilt by the second page');
  assert.equal(after[1], first.get('b'), 'tile b was rebuilt by the second page');

  // The control: one page holding all five draws the same headings in the same order.
  const whole = mount();
  whole.bridge.buckets = [bucket('camera', 5)];
  whole.bridge.pages = [{ items: ['a', 'b', 'c', 'd', 'e'].map((id, i) => item(id, [noon(3, 30), noon(3, 20), noon(3, 10), noon(5), noon(6)][i]!)), hasMore: false }];
  await whole.view.refresh();
  assert.deepEqual(headingsOf(pane), headingsOf(whole), 'the appended grid is grouped differently from a full draw');
  assert.equal(headingsOf(pane).length, 3, 'control: three days, three headings');
});

test('thumbnails arriving fill the tiles already drawn, in place', async () => {
  const pane = mount();
  pane.bridge.buckets = [bucket('camera', 2)];
  pane.bridge.pages = [
    { items: [item('a', noon(1))], hasMore: true },
    { items: [item('b', noon(2))], hasMore: false },
  ];
  await pane.view.refresh();
  const a = tilesOf(pane)[0]!;
  assert.ok(walk(a).some((e) => e.className === 'photos-thumb-pending'), 'control: no thumbnail yet');
  pane.bridge.thumbs = [['a', 'QUFBQQ=='], ['b', 'QkJCQg==']];
  await scrollToBottom(pane);
  const [a2, b2] = tilesOf(pane);
  assert.equal(a2, a, 'tile a was rebuilt when thumbnails arrived');
  assert.ok(walk(a2!).some((e) => e.tagName.toUpperCase() === 'IMG'), 'tile a never got its thumbnail');
  assert.ok(walk(b2!).some((e) => e.tagName.toUpperCase() === 'IMG'), 'tile b never got its thumbnail');
  assert.ok(!walk(a2!).some((e) => e.className === 'photos-thumb-pending'), 'the placeholder stayed beside the image');
});

test('selecting a tile moves the highlight without rebuilding the grid', async () => {
  const pane = mount();
  pane.bridge.buckets = [bucket('camera', 2)];
  pane.bridge.pages = [{ items: [item('a', noon(1)), item('b', noon(1, 5))], hasMore: false }];
  await pane.view.refresh();
  const [a, b] = tilesOf(pane);
  a!.click();
  b!.click();
  const [a2, b2] = tilesOf(pane);
  assert.equal(a2, a, 'selection rebuilt tile a');
  assert.equal(b2, b, 'selection rebuilt tile b');
  assert.ok(b2!.className.split(' ').includes('on'), 'the selected tile is not marked');
  assert.ok(!a2!.className.split(' ').includes('on'), 'the previous selection is still marked');
});

// ---- Coming back to the pane (UX batch 2026-10-10, section 1b) -----------------------------------
/*
 * Measured on the SM-S938B before this existed: a photo taken while Photos stayed open never
 * appeared, and leaving and returning showed it only by reloading the whole grid from page one.
 */

test('a photo taken while away appears on top on return; pages already scrolled through stay', async () => {
  const pane = mount();
  pane.bridge.buckets = [bucket('camera', 3)];
  pane.bridge.pages = [
    { items: [item('a', noon(1, 30)), item('b', noon(1, 20))], hasMore: true },
    { items: [item('c', noon(1, 10))], hasMore: false },
  ];
  await pane.view.onReturn('route', 1_000);
  await scrollToBottom(pane);
  assert.deepEqual(tilesOf(pane).map((t) => t.dataset.id), ['a', 'b', 'c'], 'control: two pages drawn');
  const callsBefore = pane.bridge.listCalls.length;
  const thumbsBefore = pane.bridge.thumbCalls.length;

  pane.bridge.buckets = [bucket('camera', 4)];
  pane.bridge.pages = [{ items: [item('n', noon(0)), item('a', noon(1, 30)), item('b', noon(1, 20))], hasMore: true }];
  await pane.view.onReturn('focus', 10_000);

  assert.deepEqual(tilesOf(pane).map((t) => t.dataset.id), ['n', 'a', 'b', 'c'], 'the new photo is not on top, or page two was thrown away');
  assert.equal(pane.bridge.listCalls.length - callsBefore, 1, 'exactly one list request for a return');
  assert.equal(pane.bridge.listCalls.at(-1)!.before, undefined, 'a return asks for the first page, not the next one');
  assert.deepEqual(pane.bridge.thumbCalls.slice(thumbsBefore), [['n']], 'thumbnails are asked only for what is new');
});

test('a focus and a route inside the gap are one ask, and the first return ever is a full load', async () => {
  const pane = mount();
  pane.bridge.buckets = [bucket('camera', 1)];
  pane.bridge.pages = [{ items: [item('a', noon(1))], hasMore: false }];
  await pane.view.onReturn('focus', 1_000);
  assert.deepEqual(tilesOf(pane).map((t) => t.dataset.id), ['a'], 'the first return did not load the pane');
  const after = pane.bridge.listCalls.length;
  await pane.view.onReturn('route', 1_500);
  assert.equal(pane.bridge.listCalls.length, after, 'a route half a second after a focus asked the phone again');
  await pane.view.onReturn('reconnect', 1_600);
  assert.equal(pane.bridge.listCalls.length, after + 1, 'a reconnect must always ask');
});

// ---- Feedback round 1, item 4: the full-window viewer ---------------------------------------------

async function viewerPane(count = 3): Promise<Pane> {
  const pane = mount();
  pane.view.setAdvertised(true);
  pane.bridge.buckets = [bucket('camera', count)];
  pane.bridge.pages = [{ items: Array.from({ length: count }, (_, i) => item(`p${i}`, 10_000 - i)), hasMore: false }];
  await pane.view.refresh();
  return pane;
}
const viewerTiles = (pane: Pane) => pane.tiles.queryAll('.photos-tile');
const viewerOf = (pane: Pane) => pane.card.queryAll('#photo-viewer')[0];
const settle = () => new Promise((r) => setTimeout(r, 0));

test('a single click selects; a double-click opens the viewer on that photo', async () => {
  const pane = await viewerPane();
  assert.equal(viewerTiles(pane).length, 3, 'control: three tiles drawn');
  viewerTiles(pane)[1]!.dispatch('click');
  assert.equal(viewerOf(pane), undefined, 'a click is a selection — Shift- and Cmd-click need it to stay one');
  viewerTiles(pane)[1]!.dispatch('dblclick');
  const viewer = viewerOf(pane);
  assert.ok(viewer, 'the viewer opened');
  assert.equal(viewer!.getAttribute('role'), 'dialog');
  assert.match(viewer!.queryAll('.photo-viewer-title')[0]!.textContent, /^2 of 3 · /);
  assert.ok(viewer!.focusCount > 0, 'focus moved into the viewer, so its keys work at once');
});

test('Space or Return on a tile opens the viewer too', async () => {
  const pane = await viewerPane();
  viewerTiles(pane)[2]!.dispatch('keydown', { key: ' ' });
  assert.match(viewerOf(pane)!.queryAll('.photo-viewer-title')[0]!.textContent, /^3 of 3 · /);
});

test('the arrow keys move the selection with the viewer, and stop at the ends', async () => {
  const pane = await viewerPane();
  viewerTiles(pane)[1]!.dispatch('dblclick');
  const viewer = viewerOf(pane)!;
  const title = () => viewer.queryAll('.photo-viewer-title')[0]!.textContent;
  viewer.dispatch('keydown', { key: 'ArrowRight' });
  await settle();
  assert.match(title(), /^3 of 3 · /);
  assert.ok(viewerTiles(pane)[2]!.classList.contains('on'), 'the grid’s selection followed, so the side panel describes it');
  assert.ok(!viewerTiles(pane)[1]!.classList.contains('on'));
  assert.equal((viewer.queryAll('.photo-viewer-next')[0] as unknown as { disabled: boolean }).disabled, true);
  viewer.dispatch('keydown', { key: 'ArrowRight' });
  await settle();
  assert.match(title(), /^3 of 3 · /, 'no wrap past the last photo');
  viewer.dispatch('keydown', { key: 'ArrowLeft' });
  viewer.dispatch('keydown', { key: 'ArrowLeft' });
  await settle();
  assert.match(title(), /^1 of 3 · /);
  assert.equal((viewer.queryAll('.photo-viewer-prev')[0] as unknown as { disabled: boolean }).disabled, true);
});

test('a held arrow does not ask for a preview of every photo it passes', async () => {
  const pane = await viewerPane(5);
  viewerTiles(pane)[0]!.dispatch('dblclick');
  await settle();
  const before = pane.bridge.previewCalls.length;
  const viewer = viewerOf(pane)!;
  for (let i = 0; i < 3; i += 1) viewer.dispatch('keydown', { key: 'ArrowRight', repeat: true });
  await settle();
  assert.equal(pane.bridge.previewCalls.length, before, 'nothing asked while the key is held');
  await new Promise((r) => setTimeout(r, 220));
  assert.deepEqual(pane.bridge.previewCalls.slice(before), ['p3'], 'one ask, for the photo it stopped on');
});

test('Esc closes the viewer and puts focus back on the tile it was showing', async () => {
  const pane = await viewerPane();
  viewerTiles(pane)[0]!.dispatch('dblclick');
  viewerOf(pane)!.dispatch('keydown', { key: 'ArrowRight' });
  await settle();
  const focusBefore = viewerTiles(pane)[1]!.focusCount;
  viewerOf(pane)!.dispatch('keydown', { key: 'Escape' });
  assert.equal(viewerOf(pane), undefined, 'closed');
  assert.equal(viewerTiles(pane)[1]!.focusCount, focusBefore + 1, 'focus returned to the photo last shown, not the one opened');
});

test('Save to Mac in the viewer saves the photo on screen', async () => {
  const pane = await viewerPane();
  pane.bridge.originals = { path: '/Users/x/Downloads/Sidekick/p2.jpg', bytes: 1000, elapsedMs: 5 };
  viewerTiles(pane)[2]!.dispatch('dblclick');
  const save = () => viewerOf(pane)!.queryAll('#photo-viewer-save')[0]!;
  assert.equal(save().textContent, 'Save to Mac');
  save().click();
  for (let i = 0; i < 4; i += 1) await settle();
  assert.deepEqual(pane.bridge.originalCalls, ['p2']);
  assert.equal(save().textContent, 'Saved');
  assert.match(save().title, /p2\.jpg$/, 'where it went is one hover away');
});

test('every icon the viewer asks for resolves', () => {
  const { VIEWER_ICONS } = (globalThis as Record<string, any>).__photoLabels as { VIEWER_ICONS: string[] };
  const { ICON_NAMES } = require('./icons') as { ICON_NAMES: ReadonlySet<string> | string[] };
  const names = new Set(ICON_NAMES as Iterable<string>);
  assert.ok(VIEWER_ICONS.length >= 4, 'control: the list is not empty');
  for (const name of VIEWER_ICONS) assert.ok(names.has(name), `${name} is not in icons.ts`);
});

test('the viewer opts out of the window’s drag regions, so its buttons take a real click', () => {
  // Electron unions every `-webkit-app-region: drag` rect under the pointer regardless of z-order, and
  // the shell's title-bar band sits exactly under the viewer's bar. CDP and AX clicks bypass that
  // hit-test, so no probe can see this — only the rule can be checked.
  const { readFileSync } = require('node:fs') as typeof import('node:fs');
  const css = readFileSync(require('node:path').join(__dirname, 'styles.css'), 'utf8');
  const rule = (selector: string) => {
    const at = css.indexOf(`${selector} {`);
    assert.notEqual(at, -1, `${selector} has a rule`);
    return css.slice(at, css.indexOf('}', at));
  };
  assert.match(rule('.photo-viewer'), /-webkit-app-region:\s*no-drag/);
  assert.match(rule('.photo-viewer-bar button'), /-webkit-app-region:\s*no-drag/);
  assert.match(rule('.photo-viewer-bar'), /padding:[^;]*\b88px/, 'the bar clears the traffic lights at x 20');
});

// ---- Feedback round 1, item 6: the pane fills the window ------------------------------------------

test('Photos is viewport-bounded like Files and Messages, and adds columns rather than growing tiles', () => {
  // Measured before: at 1728×1080 and 2560×1440 the grid stopped at 721px (a fixed 560px scroller)
  // and four columns drew 400px tiles from 126px thumbnails. The node test cannot lay out a page, so
  // it checks the chain that makes the layout; the geometry itself was measured on the running app
  // (docs/feedback-round-1.md §6).
  const { readFileSync } = require('node:fs') as typeof import('node:fs');
  const css = readFileSync(require('node:path').join(__dirname, 'styles.css'), 'utf8');
  const rule = (selector: string) => {
    const at = css.indexOf(`${selector} {`);
    assert.notEqual(at, -1, `${selector} has a rule`);
    return css.slice(at, css.indexOf('}', at));
  };
  for (const selector of ['.screen[data-screen="photos"]', '.pane.pane-photos', '.photos-grid-wrap']) {
    assert.match(rule(selector), /\bflex:\s*1\b/, `${selector} does not take the space left`);
  }
  for (const selector of ['.screen[data-screen="photos"]', '.pane.pane-photos', '.photos-panel', '.photos-rail', '.photos-scroll']) {
    assert.match(rule(selector), /min-height:\s*0\b/, `${selector} breaks the min-height: 0 chain`);
  }
  for (const selector of ['.photos-rail', '.photos-scroll']) {
    assert.doesNotMatch(rule(selector), /max-height:\s*\d+px/, `${selector} is capped at a fixed height again`);
  }
  assert.match(rule('.photos-grid'), /grid-template-columns:\s*repeat\(auto-fill,/, 'a fixed column count grows the tiles instead');
  // The photo gives way before Save to Mac does: at 1440×852 a fixed 360px frame put the button below the
  // column's edge.
  assert.match(rule('.photos-stage-frame'), /flex:\s*0 1 auto/, 'the stage frame cannot shrink');
  assert.match(rule('.photos-detail-card:has(> .photos-stage)'), /display:\s*flex/, 'the card around the stage is not a flex column, so nothing in it can shrink');
});

// ---- Feedback round 1, item 5: multi-select, Save N, drag to Finder -------------------------------
/*
 * Reproduced on the running app before this existed: Photos had no multi-select at all — ⇧- and
 * ⌘-click selected one photo, ⌘A selected the window's text, and a tile could not be dragged out.
 */

class DragBridge extends FakeBridge {
  readonly previewOriginalCalls: string[] = [];
  readonly dragCalls: string[][] = [];
  dragResult: { ok: boolean; missing?: string[] } = { ok: true };
  async mediaPreviewOriginal(options: { id: string }) {
    this.previewOriginalCalls.push(options.id);
    return { ok: true as const, data: { url: `file:///cache/${options.id}`, name: `${options.id}.jpg`, bytes: 10, mime: 'image/jpeg' } };
  }
  async mediaDrag(options: { ids: string[] }) {
    this.dragCalls.push([...options.ids]);
    return this.dragResult;
  }
}

/** `Image` decodes at once in the double: `onload` on the next tick, with a size. */
(globalThis as Record<string, unknown>).Image = class {
  naturalWidth = 40;
  naturalHeight = 30;
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  set src(_: string) {
    setTimeout(() => this.onload?.(), 0);
  }
};

async function multiPane(count = 4, hasMore = false): Promise<Pane & { bridge: DragBridge }> {
  const pane = mount();
  const bridge = new DragBridge();
  Object.assign(bridge, { buckets: [bucket('camera', count)], pages: [{ items: Array.from({ length: count }, (_, i) => ({ ...item(`p${i}`, 10_000 - i), kind: 'image', mime: 'image/jpeg', size: 1000 })), hasMore }] });
  (pane.view as unknown as { bridge: unknown }).bridge = bridge;
  pane.view.setAdvertised(true);
  await pane.view.refresh();
  return { ...pane, bridge };
}
const onIds = (pane: Pane) => viewerTiles(pane).filter((t) => t.className.split(' ').includes('on')).map((t) => t.dataset.id);
const drain = async () => {
  for (let i = 0; i < 20; i += 1) await settle();
};

test('⇧-click selects a range and ⌘-click toggles, over the grid as drawn', async () => {
  const pane = await multiPane();
  viewerTiles(pane)[0]!.dispatch('click');
  viewerTiles(pane)[2]!.dispatch('click', { shiftKey: true });
  assert.deepEqual(onIds(pane), ['p0', 'p1', 'p2'], '⇧-click did not select the range');
  viewerTiles(pane)[1]!.dispatch('click', { metaKey: true });
  assert.deepEqual(onIds(pane), ['p0', 'p2'], '⌘-click did not take one out');
  viewerTiles(pane)[3]!.dispatch('click');
  assert.deepEqual(onIds(pane), ['p3'], 'a plain click did not replace the selection');
  assert.equal(viewerTiles(pane)[3]!.getAttribute('aria-selected'), 'true');
});

test('⌘A selects every loaded photo, and the card says so when more are on the phone', async () => {
  const pane = await multiPane(3, true);
  const event = { key: 'a', metaKey: true };
  viewerTiles(pane)[0]!.dispatch('keydown', event);
  assert.deepEqual(onIds(pane), ['p0', 'p1', 'p2'], '⌘A did not select the grid');
  const text = walk(pane.detail).map((e) => e.textContent).join(' ');
  assert.match(text, /3 photos selected/);
  assert.match(text, /loaded so far/, 'with more on the phone, "all" must say it means the loaded ones');
  assert.ok(pane.detail.queryAll('#photos-selection-save')[0], 'no Save N to Mac on the selection card');
  assert.equal(pane.detail.queryAll('#photos-selection-save')[0]!.textContent, 'Save 3 to Mac');
});

test('dragging several photos hands main their ids, in order, once all are on this Mac', async () => {
  const pane = await multiPane();
  viewerTiles(pane)[0]!.dispatch('click');
  viewerTiles(pane)[2]!.dispatch('click', { shiftKey: true });
  await drain();
  assert.deepEqual(pane.bridge.previewOriginalCalls, ['p0', 'p1', 'p2'], 'the selection was not fetched ahead of the drag, one at a time');
  viewerTiles(pane)[1]!.dispatch('dragstart');
  await drain();
  assert.deepEqual(pane.bridge.dragCalls, [['p0', 'p1', 'p2']], 'the drag did not carry the whole selection');
});

test('a drag with one photo still on the phone hands Finder nothing and says why', async () => {
  const pane = await multiPane();
  viewerTiles(pane)[0]!.dispatch('click');
  viewerTiles(pane)[1]!.dispatch('click', { metaKey: true });
  // Dragged before the prefetch has had a tick to land.
  viewerTiles(pane)[0]!.dispatch('dragstart');
  assert.deepEqual(pane.bridge.dragCalls, [], 'a partial drag reached Finder');
  assert.match(walk(pane.detail).map((e) => e.textContent).join(' '), /drag again/);
});

test('dragging a tile outside the selection drags that tile alone', async () => {
  const pane = await multiPane();
  viewerTiles(pane)[0]!.dispatch('click');
  viewerTiles(pane)[1]!.dispatch('click', { shiftKey: true });
  await drain();
  viewerTiles(pane)[3]!.dispatch('dragstart');
  assert.deepEqual(onIds(pane), ['p3'], 'the dragged tile did not become the selection');
});

test('Save N to Mac saves each selected photo, one after another', async () => {
  const pane = await multiPane();
  pane.bridge.originals = { path: '/Users/x/Downloads/p.jpg', bytes: 10, elapsedMs: 1 };
  viewerTiles(pane)[1]!.dispatch('click');
  viewerTiles(pane)[3]!.dispatch('click', { metaKey: true });
  pane.detail.queryAll('#photos-selection-save')[0]!.click();
  await drain();
  assert.deepEqual(pane.bridge.originalCalls, ['p1', 'p3']);
});

test('pure: the selection headline counts photos and videos apart, and drag readiness says the cap', () => {
  const g = (globalThis as Record<string, unknown>).__photoLabels as Record<string, unknown>;
  const headline = g.selectionHeadline as (items: { kind: string }[]) => string;
  const ready = g.dragReadiness as (n: number, here: number, max: number) => string;
  assert.equal(headline([{ kind: 'image' }, { kind: 'image' }]), '2 photos selected');
  assert.equal(headline([{ kind: 'image' }, { kind: 'video' }]), '1 photo and 1 video selected');
  assert.equal(ready(3, 3, 12), 'Ready — drag them to Finder.');
  assert.match(ready(3, 1, 12), /^1 of 3 on this Mac/);
  assert.match(ready(13, 13, 12), /up to 12/);
});

test('stepping in the viewer collapses a multi-selection to the photo on screen', async () => {
  const pane = await multiPane();
  viewerTiles(pane)[0]!.dispatch('click');
  viewerTiles(pane)[2]!.dispatch('click', { shiftKey: true });
  assert.deepEqual(onIds(pane), ['p0', 'p1', 'p2'], 'control: three selected');
  viewerTiles(pane)[2]!.dispatch('keydown', { key: ' ' });
  viewerOf(pane)!.dispatch('keydown', { key: 'ArrowRight' });
  await drain();
  assert.deepEqual(onIds(pane), ['p3'], 'the grid behind the viewer still shows the old selection');
});

test('opening the viewer over a multi-selection still fetches the photo on screen, and keeps the selection', async () => {
  const pane = await multiPane();
  viewerTiles(pane)[0]!.dispatch('keydown', { key: 'a', metaKey: true });
  assert.equal(onIds(pane).length, 4, 'control: ⌘A selected all four');
  viewerTiles(pane)[0]!.dispatch('keydown', { key: ' ' });
  assert.match(viewerOf(pane)!.queryAll('.photo-viewer-title')[0]!.textContent, /^1 of 4 · /);
  await drain();
  assert.ok(pane.bridge.previewCalls.includes('p0'), 'the viewer opened on a photo nothing fetched');
  assert.equal(onIds(pane).length, 4, 'Space is a look, as Quick Look is in Finder — it does not drop the selection');
});

// ---- Owner's call after round 1: Save N asks first when N is more than 5 ---------------------------
/*
 * Measured: ⌘A on the Camera roll put "Save 120 to Mac" — 822 MB — behind one click, with 1.4 GiB free.
 * Above five photos the first click asks, naming the count and the size; the second click saves.
 */

const saveButton = (pane: Pane) => pane.detail.queryAll('#photos-selection-save')[0];
const confirmButton = (pane: Pane) => pane.detail.queryAll('#photos-selection-save-confirm')[0];
const cancelButton = (pane: Pane) => pane.detail.queryAll('#photos-selection-save-cancel')[0];

test('Save N with more than five photos asks first, naming the count and the size', async () => {
  const pane = await multiPane(6);
  pane.bridge.originals = { path: '/Users/x/Downloads/p.jpg', bytes: 10, elapsedMs: 1 };
  viewerTiles(pane)[0]!.dispatch('keydown', { key: 'a', metaKey: true });
  assert.equal(saveButton(pane)!.textContent, 'Save 6 to Mac', 'control: the card offers the save');
  saveButton(pane)!.click();
  await drain();
  assert.deepEqual(pane.bridge.originalCalls, [], 'six photos were saved on one click');
  const text = walk(pane.detail).map((e) => e.textContent).join(' ');
  assert.match(text, /Save 6 photos to this Mac\? 5\.9 KB/, 'the question does not name the count and size');
  assert.ok(confirmButton(pane), 'no confirm button');
  confirmButton(pane)!.click();
  await drain();
  assert.deepEqual(pane.bridge.originalCalls, ['p0', 'p1', 'p2', 'p3', 'p4', 'p5'], 'the confirm did not save all six');
});

test('five photos or fewer save on the first click, and Cancel leaves the selection unsaved', async () => {
  const five = await multiPane(5);
  five.bridge.originals = { path: '/Users/x/Downloads/p.jpg', bytes: 10, elapsedMs: 1 };
  viewerTiles(five)[0]!.dispatch('keydown', { key: 'a', metaKey: true });
  saveButton(five)!.click();
  await drain();
  assert.equal(five.bridge.originalCalls.length, 5, 'five photos asked for a confirmation they do not need');

  const six = await multiPane(6);
  six.bridge.originals = { path: '/Users/x/Downloads/p.jpg', bytes: 10, elapsedMs: 1 };
  viewerTiles(six)[0]!.dispatch('keydown', { key: 'a', metaKey: true });
  saveButton(six)!.click();
  cancelButton(six)!.click();
  await drain();
  assert.deepEqual(six.bridge.originalCalls, [], 'Cancel saved anyway');
  assert.equal(saveButton(six)!.textContent, 'Save 6 to Mac', 'Cancel did not put the card back');
});

test('a running save shows its progress as "n of N" on the card', async () => {
  const pane = await multiPane(6);
  let release: () => void = () => {};
  pane.bridge.originals = { path: '/Users/x/Downloads/p.jpg', bytes: 10, elapsedMs: 1 };
  const original = pane.bridge.mediaOriginal.bind(pane.bridge);
  pane.bridge.mediaOriginal = async (o?: { id: string }) => {
    await new Promise<void>((r) => (release = r));
    return original(o);
  };
  viewerTiles(pane)[0]!.dispatch('keydown', { key: 'a', metaKey: true });
  saveButton(pane)!.click();
  confirmButton(pane)!.click();
  await settle();
  const progress = () => pane.detail.queryAll('#photos-selection-progress')[0]?.textContent;
  assert.equal(progress(), 'Saving 1 of 6', 'no "n of N" while the first photo saves');
  release();
  await settle(); await settle();
  assert.equal(progress(), 'Saving 2 of 6', 'the count did not advance after the first photo');
});

// ── Photos → Save to Mac progress (2026-11-15) ───────────────────────────────────────────────────
//
// The phone already reports `fs.transfer.progress` for `media.original` (`docs/protocol.md` →
// `media.original`), so this needs no wire change: main names the save's `transferId` when the phone
// agrees, and the pane draws bytes, speed and time left by the send's rules in `transferPace.ts`.

const MB = 1024 * 1024;

type SaveView = {
  onSaveAgreed(ticket: { id: string; transferId: string; size: number }): void;
  onTransferEvent(envelope: unknown): void;
  clock: () => number;
  every: (run: () => void, ms: number) => unknown;
};

/** One photo selected, its save held open until [release] is called. */
async function heldSave(result = { path: '/Users/x/Downloads/Sidekick/p0.jpg', bytes: 48 * MB, elapsedMs: 2_000 }) {
  const pane = await multiPane(2);
  const view = pane.view as unknown as SaveView;
  let now = 0;
  view.clock = () => now;
  const ticks: Array<() => void> = [];
  view.every = (run) => {
    ticks.push(run);
    return ticks.length;
  };
  pane.bridge.originals = result;
  let release: () => void = () => {};
  const original = pane.bridge.mediaOriginal.bind(pane.bridge);
  pane.bridge.mediaOriginal = async (o?: { id: string }) => {
    await new Promise<void>((r) => (release = r));
    return original(o);
  };
  viewerTiles(pane)[0]!.dispatch('click');
  pane.detail.queryAll('.photos-detail-save')[0]!.click();
  await settle();
  const progress = (envelope: { transferId: string; bytes: number; total?: number; phase?: string }) =>
    view.onTransferEvent({ type: 'fs.transfer.progress', payload: { total: 48 * MB, ...envelope } });
  return {
    pane,
    view,
    at: (ms: number) => (now = ms),
    tick: () => ticks.forEach((run) => run()),
    progress,
    line: () => pane.detail.queryAll('#photos-save-progress')[0]?.textContent,
    release: async () => {
      release();
      for (let i = 0; i < 4; i += 1) await settle();
    },
  };
}

test('Save to Mac shows the bytes, the speed and the time left from the phone’s own progress, for this save only', async () => {
  const s = await heldSave();
  assert.equal(s.line(), 'Saving: asking the phone…', 'control: the line exists before the phone agrees, and claims no bytes');
  s.view.onSaveAgreed({ id: 'p0', transferId: 'tf-save', size: 48 * MB });
  s.at(0);
  s.progress({ transferId: 'tf-save', bytes: 0 });
  s.at(1_000);
  s.progress({ transferId: 'tf-save', bytes: 12 * MB });
  assert.equal(s.line(), 'Saving: 12 MB of 48 MB (25%) · 12 MB/s · about 3 s left');
  // A preview fetch of the same photo is a different transfer and must not move this line.
  s.progress({ transferId: 'tf-preview', bytes: 40 * MB });
  assert.match(s.line()!, /^Saving: 12 MB of 48 MB/);
  await s.release();
});

test('a save whose bytes stop moving says Waiting…, from the 1-second tick with no event to redraw it', async () => {
  const s = await heldSave();
  s.view.onSaveAgreed({ id: 'p0', transferId: 'tf-save', size: 48 * MB });
  s.at(0);
  s.progress({ transferId: 'tf-save', bytes: 0 });
  s.at(1_000);
  s.progress({ transferId: 'tf-save', bytes: 12 * MB });
  s.at(4_100);
  s.tick();
  assert.equal(s.line(), 'Saving: 12 MB of 48 MB (25%) · Waiting…');
  await s.release();
});

test('a finished save says its average speed beside where it went', async () => {
  const s = await heldSave();
  await s.release();
  const saved = s.pane.detail.queryAll('.photos-detail-saved')[0]!.textContent;
  assert.match(saved, /^Saved 48 MB to \/Users\/x\/Downloads\/Sidekick\/p0\.jpg\./);
  assert.match(saved, /Averaged 24 MB\/s\.$/);
  assert.equal(s.line(), undefined, 'the progress line goes when the save ends');
});

test('a save over in under a second says it was too quick rather than a figure about nothing', async () => {
  const s = await heldSave({ path: '/Users/x/Downloads/Sidekick/p0.jpg', bytes: 3 * MB, elapsedMs: 400 });
  await s.release();
  assert.match(s.pane.detail.queryAll('.photos-detail-saved')[0]!.textContent, /Finished too quickly to measure a speed\.$/);
});

test('Save N shows the photo in flight beside "n of N"', async () => {
  const pane = await multiPane(6);
  const view = pane.view as unknown as SaveView;
  view.clock = () => 0;
  view.every = () => 0;
  let release: () => void = () => {};
  pane.bridge.originals = { path: '/Users/x/Downloads/p.jpg', bytes: 10, elapsedMs: 1 };
  const original = pane.bridge.mediaOriginal.bind(pane.bridge);
  pane.bridge.mediaOriginal = async (o?: { id: string }) => {
    await new Promise<void>((r) => (release = r));
    return original(o);
  };
  viewerTiles(pane)[0]!.dispatch('keydown', { key: 'a', metaKey: true });
  saveButton(pane)!.click();
  confirmButton(pane)!.click();
  await settle();
  view.onSaveAgreed({ id: 'p0', transferId: 'tf-1', size: 4 * MB });
  view.onTransferEvent({ type: 'fs.transfer.progress', payload: { transferId: 'tf-1', bytes: MB, total: 4 * MB } });
  assert.equal(pane.detail.queryAll('#photos-selection-progress')[0]?.textContent, 'Saving 1 of 6');
  assert.equal(pane.detail.queryAll('#photos-save-progress')[0]?.textContent, 'Saving: 1.0 MB of 4.0 MB (25%)');
  release();
  await settle();
});

test('the viewer’s Save button carries the percentage while it saves', async () => {
  const pane = await viewerPane();
  const view = pane.view as unknown as SaveView;
  view.every = () => 0;
  let release: () => void = () => {};
  pane.bridge.originals = { path: '/Users/x/Downloads/Sidekick/p2.jpg', bytes: 1000, elapsedMs: 5 };
  const original = pane.bridge.mediaOriginal.bind(pane.bridge);
  pane.bridge.mediaOriginal = async (o?: { id: string }) => {
    await new Promise<void>((r) => (release = r));
    return original(o);
  };
  viewerTiles(pane)[2]!.dispatch('dblclick');
  const save = () => viewerOf(pane)!.queryAll('#photo-viewer-save')[0]!;
  save().click();
  await settle();
  assert.equal(save().textContent, 'Saving…', 'control: no percentage before the phone reports one');
  view.onSaveAgreed({ id: 'p2', transferId: 'tf-v', size: 1000 });
  view.onTransferEvent({ type: 'fs.transfer.progress', payload: { transferId: 'tf-v', bytes: 400, total: 1000 } });
  assert.equal(save().textContent, 'Saving… 40%');
  release();
  for (let i = 0; i < 4; i += 1) await settle();
  assert.equal(save().textContent, 'Saved');
});

// ---- B6 morning, 2026-11-15: after a refused save (defects 253, 254, 255) ---------------------------
//
// Seen on hardware: the owner had deleted a photo on the phone; Save to Mac on it came back
// NOT_FOUND. The pane then said the phone was not sharing its photos over an empty grid (253), the
// detail showed the previous photo's saved line (254), and the save said nothing of its own (255).

const GONE = { ok: false as const, reason: 'That photo is no longer on the phone.', code: 'NOT_FOUND' };

/** A grid of three, with `p0` refused and every other photo saved. Saves are not held. */
async function refusingPane() {
  const pane = await viewerPane(3);
  (pane.view as unknown as SaveView).every = () => 0;
  pane.bridge.mediaOriginal = async (o?: { id: string }) => {
    if (o) pane.bridge.originalCalls.push(o.id);
    return o?.id === 'p0' ? GONE : { ok: true as const, data: { path: `/Users/x/Downloads/Sidekick/${o?.id}.jpg`, bytes: 3 * MB, elapsedMs: 2_000 } };
  };
  return pane;
}
const pressSave = async (pane: Pane) => {
  pane.detail.queryAll('.photos-detail-save')[0]!.click();
  for (let i = 0; i < 4; i += 1) await settle();
};

test('253: one refused save leaves the pane alone — no "not sharing" banner, and the grid stays', async () => {
  const pane = await refusingPane();
  assert.equal(viewerTiles(pane).length, 3, 'control: three tiles before');
  viewerTiles(pane)[0]!.dispatch('click');
  await pressSave(pane);
  assert.ok(pane.banner.hidden || !pane.banner.textContent.includes('not sharing'), 'one missing photo was worded as a revoked permission');
  assert.equal(viewerTiles(pane).length, 3, 'the grid was emptied by one refused save');
});

test('255: a refused save says so, in the phone’s words, on that photo — and not on the next one', async () => {
  const pane = await refusingPane();
  viewerTiles(pane)[0]!.dispatch('click');
  await pressSave(pane);
  assert.deepEqual(pane.bridge.originalCalls, ['p0'], 'control: the save was asked for');
  const refused = pane.detail.queryAll('.photos-detail-save-refused');
  assert.equal(refused.length, 1, 'the refused save said nothing of its own');
  assert.equal(refused[0]!.textContent, 'Not saved: That photo is no longer on the phone.');
  viewerTiles(pane)[1]!.dispatch('click');
  assert.equal(pane.detail.queryAll('.photos-detail-save-refused').length, 0, 'p0’s refusal was drawn under p1');
});

test('255: Reveal in Finder that cannot find the saved file says so on that photo, not as a pane failure', async () => {
  const pane = await refusingPane();
  (pane.bridge as unknown as { revealSaved: (o: { path: string }) => Promise<unknown> }).revealSaved = async () => ({ ok: false, reason: 'That file is not there any more.' });
  viewerTiles(pane)[1]!.dispatch('click');
  await pressSave(pane);
  const reveal = pane.detail.queryAll('#photos-reveal-saved');
  assert.equal(reveal.length, 1, 'control: the saved photo offers Reveal in Finder');
  reveal[0]!.click();
  for (let i = 0; i < 4; i += 1) await settle();
  assert.ok(pane.banner.hidden || !pane.banner.textContent.includes('not sharing'), 'a moved file was worded as a revoked permission');
  assert.equal(viewerTiles(pane).length, 3, 'the grid was emptied');
  assert.equal(pane.detail.queryAll('.photos-detail-save-refused')[0]?.textContent, 'Not found: That file is not there any more.');
});
test('254: the saved line belongs to the photo it was saved from', async () => {
  const pane = await refusingPane();
  viewerTiles(pane)[1]!.dispatch('click');
  await pressSave(pane);
  const saved = () => pane.detail.queryAll('.photos-detail-saved').map((n) => n.textContent);
  assert.equal(saved().length, 1, 'control: the save drew its line');
  assert.match(saved()[0]!, /p1\.jpg/);
  viewerTiles(pane)[2]!.dispatch('click');
  assert.deepEqual(saved(), [], 'p1’s saved line was drawn under p2');
  viewerTiles(pane)[1]!.dispatch('click');
  assert.equal(saved().length, 1, 'coming back to p1 shows its line again');
});

test('255: a refused save from the viewer says so in the viewer, and not on the next photo', async () => {
  const pane = await refusingPane();
  viewerTiles(pane)[0]!.dispatch('dblclick');
  viewerOf(pane)!.queryAll('#photo-viewer-save')[0]!.click();
  for (let i = 0; i < 4; i += 1) await settle();
  const v = viewerOf(pane);
  assert.ok(v, 'the viewer stayed open');
  const refused = () => viewerOf(pane)!.queryAll('.photo-viewer-refused').filter((n) => !n.hidden).map((n) => n.textContent);
  assert.equal(v.queryAll('#photo-viewer-save')[0]!.textContent, 'Not saved');
  assert.deepEqual(refused(), ['Not saved: That photo is no longer on the phone.'], 'the refused save said nothing in the viewer');
  viewerTiles(pane)[1]!.dispatch('dblclick');
  assert.equal(viewerOf(pane)!.queryAll('#photo-viewer-save')[0]!.textContent, 'Save to Mac');
  assert.deepEqual(refused(), [], 'p0’s refusal followed the viewer to p1');
});

test('255: Save N goes on past a refused photo and says which share was not saved — for that selection only', async () => {
  const pane = await refusingPane();
  viewerTiles(pane)[0]!.dispatch('click');
  viewerTiles(pane)[1]!.dispatch('click', { metaKey: true });
  viewerTiles(pane)[2]!.dispatch('click', { metaKey: true });
  pane.detail.queryAll('#photos-selection-save')[0]!.click();
  await drain();
  const refused = () => pane.detail.queryAll('.photos-selection-refused').map((n) => n.textContent);
  assert.deepEqual(refused(), ['1 of 3 not saved: That photo is no longer on the phone.'], 'a refusal inside Save N said nothing');
  assert.deepEqual(pane.detail.queryAll('.photos-detail-saved').map((n) => n.textContent), ['Last saved to /Users/x/Downloads/Sidekick/p2.jpg.'], 'the batch stopped at the refused photo');
  assert.ok(pane.banner.hidden, 'control: no pane banner');
  viewerTiles(pane)[2]!.dispatch('click', { metaKey: true });
  assert.deepEqual(refused(), [], 'the batch’s line was drawn over a different selection');
});

// ---- B10, B3: the save in flight, published for the Files pane's Transfers list --------------------

type SaveRow = { key: string; origin: string; name: string; waiting: boolean; text: string; tone: string; bar: { value: number; max: number } | null };

test('B3: a save in flight is published as a read-only row in the pane’s own words, and withdrawn when it ends', async () => {
  const s = await heldSave();
  const seen: Array<SaveRow | null> = [];
  (s.view as unknown as { onSaveChanged: (row: SaveRow | null) => void }).onSaveChanged = (row) => seen.push(row);
  s.view.onSaveAgreed({ id: 'p0', transferId: 'tf-save', size: 48 * MB });
  s.at(0);
  s.progress({ transferId: 'tf-save', bytes: 0 });
  s.at(1_000);
  s.progress({ transferId: 'tf-save', bytes: 12 * MB });
  const last = seen[seen.length - 1]!;
  assert.ok(last, 'a row while it is moving');
  assert.equal(last.text, s.line(), 'the same words as the pane’s own progress line');
  assert.equal(last.origin, 'photos');
  assert.equal(last.key, 'p0');
  assert.equal(last.waiting, false);
  assert.match(last.name, /^(Photo|Video)/);
  assert.deepEqual(last.bar, { value: 12 * MB, max: 48 * MB });
  await s.release();
  assert.equal(seen[seen.length - 1], null, 'withdrawn when the save ends');
});

// ---- A phone that is not connected is not a phone refusing (2026-10-15) ---------------------------
/*
 * Read on the branch build with the link down: Photos said "The phone is not sharing its photos"
 * (kind permission) while Camera, beside it, said "Your phone is not connected". The pane had one
 * headline for every failed album fetch, and a link that is down was worded as the phone's refusal.
 */

const headlineOf = (pane: Pane) =>
  walk(pane.banner).filter((e) => e.className === 'state-headline').map((e) => e.textContent);

test('disconnected: the banner says the phone is not connected, never that it is not sharing', async () => {
  const pane = mount();
  (pane.view as unknown as { setConnected(on: boolean): void }).setConnected(false);
  pane.bridge.bucketsFail = { reason: 'The Mac is not connected to the phone, so that was not sent.' };
  await pane.view.refresh();
  assert.equal(pane.banner.hidden, false);
  assert.deepEqual(headlineOf(pane), ['Your phone is not connected']);
  assert.doesNotMatch(pane.banner.textContent, /not sharing/);
});

test('connected: a phone that refuses its photos keeps the existing sentence', async () => {
  const pane = mount();
  (pane.view as unknown as { setConnected(on: boolean): void }).setConnected(true);
  pane.bridge.bucketsFail = { reason: 'Photos permission is not granted.', fixHint: 'Grant it on the phone.' };
  await pane.view.refresh();
  assert.deepEqual(headlineOf(pane), ['The phone is not sharing its photos']);
  assert.match(pane.banner.textContent, /Photos permission is not granted/);
});

test('reconnecting turns the not-connected banner back into whatever the phone answers', async () => {
  const pane = mount();
  const view = pane.view as unknown as { setConnected(on: boolean): void };
  view.setConnected(false);
  pane.bridge.bucketsFail = { reason: 'The Mac is not connected to the phone, so that was not sent.' };
  await pane.view.refresh();
  assert.deepEqual(headlineOf(pane), ['Your phone is not connected']);
  view.setConnected(true);
  assert.deepEqual(headlineOf(pane), ['The phone is not sharing its photos'], 'a stale failure, now worded as the phone’s, until the next fetch');
});

test('wiring: renderer.ts tells the pane the link phase from the same status that sets its capability', () => {
  const { readFileSync } = require('node:fs') as typeof import('node:fs');
  const { join } = require('node:path') as typeof import('node:path');
  const src = readFileSync(join(__dirname, 'renderer.ts'), 'utf8');
  assert.match(src, /photos\.setAdvertised\(/, 'control: the capability call is where this test looks');
  assert.match(src, /photos\.setConnected\(status\?\.phase === 'connected'\)/);
});
