import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FakeElement, installFakeDocument, installFakeWindow, el } from './domDouble.testkit';
// The page loads these two before `notifications.js` and this file does the same wiring: every
// string the pane puts in front of a person comes from `notifyLabels.ts`, which reads `appLabel.ts`.
import '../shared/appLabel';
import './notifyLabels';
// The state vocabulary, and the icons it draws — loaded before the pane, as the page does.
import './icons';
import './stateBlock';
import '../shared/mediaSessionRow';
import '../shared/notificationAccess';
import '../shared/notifGroups';
import './notifications';

/**
 * The notifications pane's view class, driven for real.
 *
 * Its debt-list reason was the single word *"Phase 4"*. What it protects is the pane's counting:
 * **five different sentences over four kinds of empty and one non-empty**, each with a denominator
 * beside it, and a sidebar badge that has to agree with the list it sends people to.
 *
 * The group-summary rule is the sharpest of them. Android's collapse header has no title and no
 * text, so drawing one produces an app name, a time, a Dismiss button and nothing else — a blank
 * card in a list somebody reads every day. The phone reports the whole shade and the Mac decides,
 * which means every count on this pane is a count of `visible`, not of what arrived, and the two
 * numbers differ by exactly the thing that is not drawn.
 */

type Notif = {
  key: string;
  package: string;
  appName: string;
  title?: string;
  text?: string;
  whenMs: number;
  category?: string;
  ongoing: boolean;
  clearable: boolean;
  isGroupSummary: boolean;
  canReply: boolean;
  replyLabel?: string;
  actions: { title: string; isReply: boolean }[];
};

class FakeBridge {
  list: Notif[] = [];
  readonly calls: string[] = [];
  private changed: ((list: Notif[]) => void) | null = null;

  async notifList() {
    this.calls.push('notifList');
    return this.list;
  }
  async notifReply(key: string, text: string) {
    this.calls.push(`notifReply:${key}:${text}`);
    return { ok: true };
  }
  async notifAction(key: string, index: number) {
    this.calls.push(`notifAction:${key}:${index}`);
    return { ok: true };
  }
  async notifDismiss(key: string) {
    this.calls.push(`notifDismiss:${key}`);
    return { ok: true };
  }
  onNotifChanged(cb: (list: Notif[]) => void) {
    this.changed = cb;
  }
  fire(list: Notif[]): void {
    this.list = list;
    this.changed?.(list);
  }
}

installFakeDocument();
installFakeWindow();

/**
 * The pane calls `shell.setNotificationCount`, which is a real coupling and not an accident: the
 * badge and the list are the same claim in two places and the pane owns both. The double records
 * what it was told, so the agreement can be asserted.
 */
const badge: { counts: number[] } = { counts: [] };
(globalThis as Record<string, unknown>).shell = {
  setNotificationCount: (n: number) => badge.counts.push(n),
};

interface Pane {
  bridge: FakeBridge;
  card: FakeElement;
  note: FakeElement;
  list: FakeElement;
  notice: FakeElement;
  filters: FakeElement;
  detail: FakeElement;
  sound: FakeElement;
  view: {
    setAdvertised(on: boolean, reason?: string): void;
    setMediaSession(state: Record<string, unknown> | null): void;
    refresh(): Promise<void>;
  };
}

function mount(): Pane {
  const bridge = new FakeBridge();
  const parts = {
    card: el('div'),
    note: el('p'),
    list: el('div'),
    notice: el('div'),
    filters: el('div'),
    detail: el('aside'),
    sound: el('label'),
  };
  const View = (globalThis as Record<string, unknown>).NotificationsView as new (
    ...args: unknown[]
  ) => Pane['view'];
  const view = new View(
    parts.card,
    parts.note,
    parts.list,
    parts.notice,
    parts.filters,
    parts.detail,
    bridge,
    parts.sound,
  );
  return { bridge, ...parts, view };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

function notif(key: string, over: Partial<Notif> = {}): Notif {
  return {
    key,
    package: 'com.example.chat',
    appName: 'Chat',
    title: `Title ${key}`,
    text: `Text ${key}`,
    whenMs: 1_700_000_000_000,
    ongoing: false,
    clearable: true,
    isGroupSummary: false,
    canReply: false,
    actions: [],
    ...over,
  };
}

// ---- The group-summary rule and the counts that depend on it -------------------------------------

test('a group summary is not drawn, and the badge counts what the list counts', () => {
  const pane = mount();
  badge.counts.length = 0;
  pane.view.setAdvertised(true);
  pane.bridge.fire([notif('a'), notif('summary', { isGroupSummary: true }), notif('b')]);

  // A collapse header has no title and no text: drawing one produces an app name, a time and a
  // Dismiss button — `Shell 11:41 PM Dismiss`, observed on One UI.
  assert.equal(pane.list.queryAll('.notif-row').length, 2);
  // The badge must send people to a pane showing the number the badge showed.
  assert.equal(badge.counts.at(-1), 2);
});

test('the hidden count is on screen, so a number can be reconciled with the phone’s', () => {
  const pane = mount();
  pane.view.setAdvertised(true);
  pane.bridge.fire([notif('a'), notif('s1', { isGroupSummary: true }), notif('s2', { isGroupSummary: true })]);
  // This number gets read against the phone's own `Replayed N active (M summaries)`, and a count
  // that cannot be reconciled makes a working feature look broken.
  assert.match(pane.note.textContent, /2 group headers hidden/);

  pane.bridge.fire([notif('a')]);
  // The control: with nothing hidden the clause is gone, so its presence above is the condition
  // and not a sentence that is always there.
  assert.ok(!pane.note.textContent.includes('hidden'));
});

test('the reply denominator is beside the total, because it explains the rows with no box', () => {
  const pane = mount();
  pane.view.setAdvertised(true);
  pane.bridge.fire([notif('a', { canReply: true }), notif('b'), notif('c')]);
  // "12 notifications" says nothing about whether reply is working; "1 of them can be replied to"
  // is the number that tells somebody why most rows have no box.
  assert.match(pane.note.textContent, /3 showing, 1 of them can be replied to/);
});

// ---- Four empties, four sentences ----------------------------------------------------------------

test('an empty shade, a shade of only headers, an empty filter and an unavailable pane are four', () => {
  const pane = mount();
  pane.view.setAdvertised(true);

  pane.bridge.fire([]);
  assert.match(pane.note.textContent, /Nothing on the phone’s notification shade right now/);

  // Nothing to show and nothing at all are different facts, and the header count tells them apart.
  pane.bridge.fire([notif('s', { isGroupSummary: true })]);
  assert.match(pane.note.textContent, /the shade holds only 1 group header/);

  // An empty *filter* over a non-empty shade names the filter and says how many are elsewhere.
  pane.bridge.fire([notif('a')]);
  const reply = pane.filters.queryAll('button').find((b) => b.textContent.startsWith('Can reply'));
  assert.ok(reply, 'control: the Can reply filter is drawn');
  reply.click();
  assert.match(pane.list.textContent, /Nothing matches “Can reply”/);
  assert.match(pane.list.textContent, /has 1 other notification/);
});

test('un-advertised draws the phone’s own sentence, and the pane stays rather than vanishing', () => {
  const pane = mount();
  badge.counts.length = 0;
  pane.view.setAdvertised(false, 'Notification access is not granted on the phone.');
  // The pane stays and explains itself. The reason is the phone's, verbatim — this side cannot know
  // which switch is off and a Mac-side paraphrase is defect 27's shape.
  assert.ok(!pane.card.classList.contains('hidden'));
  assert.match(pane.list.textContent, /Notification access is not granted on the phone/);
  // And the badge goes to zero: a count over a feature the phone is not offering is a stale claim.
  assert.equal(badge.counts.at(-1), 0);
});

test('un-advertised with no reason hides the card entirely', () => {
  // An ungranted permission and an empty shade look identical on screen. With no sentence to show,
  // the card goes rather than drawing an empty list somebody would read as "no notifications".
  const pane = mount();
  pane.view.setAdvertised(false);
  assert.ok(pane.card.classList.contains('hidden'));
});

/**
 * Sidekick handoff §6, row N1: *"There is no Muted filter."* No mute concept exists on the wire, so
 * the pill could only ever open a state explaining its own emptiness. Asserted on the filter list
 * itself, with the control that the other filters are drawn.
 */
test('there is no Muted filter, and the real three are drawn', () => {
  const pane = mount();
  pane.view.setAdvertised(true);
  pane.bridge.fire([notif('a')]);
  const labels = pane.filters.queryAll('button').map((b) => b.textContent);
  assert.equal(labels.length, 3, `control: the filters were drawn (${labels.join(' / ')})`);
  assert.ok(!labels.some((l) => /muted/i.test(l)), 'a Muted filter is drawn');
});

test('a row carries a Reply pill only where the phone says it can reply', () => {
  const pane = mount();
  pane.view.setAdvertised(true);
  pane.bridge.fire([notif('a', { canReply: true }), notif('b', { canReply: false })]);
  const rows = pane.list.queryAll('.notif-row');
  assert.equal(rows.length, 2, 'control: both rows drawn');
  assert.equal(rows[0]!.queryAll('.notif-reply-pill').length, 1);
  assert.equal(rows[1]!.queryAll('.notif-reply-pill').length, 0, 'a read-only row drew a Reply pill');
});

// ---- The list and its inspector -------------------------------------------------------------------

test('choosing a row draws it in the detail column; nothing chosen says so', () => {
  const pane = mount();
  pane.view.setAdvertised(true);
  pane.bridge.fire([notif('a', { title: 'From R. Sharma' }), notif('b')]);
  assert.match(pane.detail.textContent, /Choose a notification/);

  pane.list.queryAll('.notif-row')[0].click();
  assert.match(pane.detail.textContent, /From R\. Sharma/);
});

test('a draft survives a notification arriving while somebody is typing', async () => {
  const pane = mount();
  pane.view.setAdvertised(true);
  pane.bridge.fire([notif('a', { canReply: true, replyLabel: 'Reply' })]);
  pane.list.queryAll('.notif-row')[0].click();

  const box = pane.detail.queryAll('input')[0];
  assert.ok(box, 'control: the reply box is drawn for a replyable notification');
  box.value = 'half a sentence';
  box.dispatch('input');

  // The list re-renders on every event. A draft held on the element would be destroyed with it,
  // which is why it is keyed by notification instead.
  pane.bridge.fire([notif('a', { canReply: true, replyLabel: 'Reply' }), notif('b')]);
  assert.equal(pane.detail.queryAll('input')[0]?.value, 'half a sentence');
});

test('a quick reply fills the field rather than sending', () => {
  const pane = mount();
  pane.view.setAdvertised(true);
  pane.bridge.fire([notif('a', { canReply: true, replyLabel: 'Reply' })]);
  pane.list.queryAll('.notif-row')[0].click();

  const quick = pane.detail.queryAll('button').find((b) => b.textContent === 'On my way');
  assert.ok(quick, 'control: the canned replies are drawn');
  quick.click();
  // A mis-tap is a word to delete, not a message in somebody else's conversation.
  assert.deepEqual(pane.bridge.calls.filter((c) => c.startsWith('notifReply')), []);
  assert.equal(pane.detail.queryAll('input')[0]?.value, 'On my way');
});

test('a package id never reaches a sentence on its own', () => {
  // Defect 28's rule, on the pane most likely to break it. Every string here comes from
  // notifyLabels.ts, and an app with no resolvable label falls back to the package — which is
  // honest — but never as the only thing a person reads.
  const pane = mount();
  pane.view.setAdvertised(true);
  pane.bridge.fire([notif('a', { appName: '', package: 'com.techmash.playo' })]);
  pane.list.queryAll('.notif-row')[0].click();

  const rendered = pane.list.textContent + pane.detail.textContent;
  assert.ok(rendered.length > 0, 'control: something was drawn');
  // The id may appear as a handle. What it may not do is appear with nothing around it, so the
  // assertion is that the pane still produced a label-shaped string for the app.
  assert.ok(
    pane.list.queryAll('.app-name').every((n) => n.textContent.trim().length > 0),
    'an app name was drawn blank',
  );
});


// ---- The media-session row (handoff §5c, component 16) -------------------------------------------

/**
 * The row is drawn **only** where the notification's package is the one holding an active session.
 * Asserted with a second, ordinary notification in the same list as the control — a test that drew
 * one row would pass with the correlation deleted and every row turned into a media row.
 */
test('the playing app\u2019s row becomes the media row, and no other row does', () => {
  const pane = mount();
  pane.view.setAdvertised(true);
  pane.view.setMediaSession({
    active: true,
    package: 'com.spotify.music',
    appName: 'Spotify',
    title: 'Teardrop',
    artist: 'Massive Attack',
    playing: true,
    canSkipNext: true,
    canSkipPrevious: false,
  });
  pane.bridge.fire([
    notif('a', { package: 'com.spotify.music', appName: 'Spotify', title: 'Teardrop' }),
    notif('b', { package: 'com.google.android.gm', appName: 'Mail', title: 'Katherine Johnson' }),
  ]);

  const rows = pane.list.queryAll('.notif-row');
  assert.equal(rows.length, 2, 'control: both rows drawn');
  assert.equal(rows[0]!.queryAll('.notif-media-transport').length, 1);
  assert.equal(rows[1]!.queryAll('.notif-media-transport').length, 0, 'an ordinary row grew a transport');
  // Only the controls the session offers: next yes, previous no — so two buttons, not three.
  assert.equal(rows[0]!.queryAll('.notif-media-button').length, 2);
});

test('the session ending puts the row back to an ordinary notification', () => {
  const pane = mount();
  pane.view.setAdvertised(true);
  pane.view.setMediaSession({ active: true, package: 'com.spotify.music', title: 'Teardrop', playing: true });
  pane.bridge.fire([notif('a', { package: 'com.spotify.music', title: 'Teardrop' })]);
  assert.equal(pane.list.queryAll('.notif-media-transport').length, 1, 'control: the row was a media row');

  pane.view.setMediaSession({ active: false });
  assert.equal(pane.list.queryAll('.notif-media-transport').length, 0);
  assert.equal(pane.list.queryAll('.notif-row').length, 1, 'the row itself vanished with the session');
});

test('un-advertised for the phone’s real reason says where on the phone to fix it (plan M2)', () => {
  const pane = mount();
  pane.view.setAdvertised(false, 'missing Notification access');
  const text = pane.list.textContent;
  assert.match(text, /Your phone isn’t sharing its notifications/);
  assert.match(text, /Missing Notification access\./);
  assert.match(text, /Set up Sidekick → Show notifications on your Mac/);
});

/**
 * UI polish plan S4 (2026-11-12): while the phone is not offering notifications there is nothing to
 * inspect and nothing to make a sound, so the pane draws its reason and neither a blank detail card nor
 * a lone *Sound* checkbox. Both come back with the feature. (The same setting stays in Settings →
 * Notifications in every state.)
 */
test('S4: unavailable draws the reason without a blank detail card or a lone Sound control', async () => {
  const pane = mount();
  pane.view.setAdvertised(false, 'missing Notification access');
  await settle();
  assert.match(pane.list.textContent, /notification/i, 'control: the reason is drawn');
  assert.equal(pane.detail.hidden, true, 'a blank detail card is drawn beside the reason');
  assert.equal(pane.sound.hidden, true, 'Sound floats beside a list that cannot exist');
  pane.view.setAdvertised(true);
  await settle();
  assert.equal(pane.detail.hidden, false, 'the detail column did not come back with the feature');
  assert.equal(pane.sound.hidden, false, 'Sound did not come back with the feature');
});

// ---- Roadmap row 5: grouped by app, Mac-side only --------------------------------------------------

const groupRule = (globalThis as Record<string, unknown>).notifGroups as (
  rows: Notif[],
) => Array<{ package: string; headed: boolean; rows: Notif[] }>;
const headerName = (globalThis as Record<string, unknown>).groupHeaderNameOf as (one: Notif, n: number) => string;

/** The list's children in order, as `H:<package>:<count>` for a header and the key for a row. */
function sequence(list: FakeElement): string[] {
  return list.children.map((child) =>
    child.className.split(' ').includes('notif-group-head')
      ? `H:${child.dataset.group}:${child.dataset.count}`
      : child.dataset.key ?? '?',
  );
}

const chat = { package: 'com.example.chat', appName: 'Chat' };
const mail = { package: 'com.example.mail', appName: 'Mail' };
const bank = { package: 'com.example.bank', appName: 'Bank' };

test('row 5: rows are drawn grouped by app, a header over each app with two or more, in the rule’s order', () => {
  const pane = mount();
  pane.view.setAdvertised(true);
  const arrived = [
    notif('a', chat),
    notif('b', mail),
    notif('c', chat),
    notif('d', bank),
    notif('e', mail),
  ];
  pane.bridge.fire(arrived);

  // The rule is called, not restated: whatever it returns is what the list must read.
  const expected = groupRule(arrived).flatMap((g) => [
    ...(g.headed ? [`H:${g.package}:${g.rows.length}`] : []),
    ...g.rows.map((r) => r.key),
  ]);
  assert.deepEqual(sequence(pane.list), expected);
  // And the control that the rule did something here, so the equality above is not two flat lists.
  assert.deepEqual(sequence(pane.list), [
    'H:com.example.chat:2', 'a', 'c',
    'H:com.example.mail:2', 'b', 'e',
    'd',
  ]);
});

test('row 5: header counts are of the rows drawn, and add up with the lone rows to the row count', () => {
  const pane = mount();
  pane.view.setAdvertised(true);
  pane.bridge.fire([
    notif('a', { ...chat, canReply: true }),
    notif('b', { ...chat, canReply: true }),
    notif('c', { ...chat }),
    notif('d', { ...mail, canReply: true }),
    notif('e', { ...mail }),
  ]);
  // Under All: chat 3, mail 2.
  assert.deepEqual(
    pane.list.queryAll('.notif-group-head').map((h) => h.dataset.count),
    ['3', '2'],
  );

  // Under Can reply: chat holds 2 of its 3, mail 1 of its 2 — so mail loses its header and the
  // chat header says 2, not 3. A header counting the unfiltered app would disagree with the rows
  // under it.
  pane.filters.queryAll('button').find((b) => b.textContent.startsWith('Can reply'))!.click();
  const heads = pane.list.queryAll('.notif-group-head');
  assert.deepEqual(heads.map((h) => [h.dataset.group, h.dataset.count]), [['com.example.chat', '2']]);
  const rows = pane.list.queryAll('.notif-row');
  assert.equal(rows.length, 3, 'control: the filter drew three rows');
  const headed = heads.reduce((n, h) => n + Number(h.dataset.count), 0);
  // Each row carries its package on `data-group`, so a lone row is one whose app drew no header.
  assert.ok(rows.every((r) => r.dataset.group), 'control: every row names its group');
  const lone = rows.filter((r) => !heads.some((h) => h.dataset.group === r.dataset.group)).length;
  assert.equal(lone, 1);
  assert.equal(headed + lone, rows.length);
});

test('row 5: a header is a named heading that is not counted as a notification anywhere', () => {
  const pane = mount();
  badge.counts.length = 0;
  pane.view.setAdvertised(true);
  const a = notif('a', chat);
  pane.bridge.fire([a, notif('b', chat), notif('c', mail)]);
  const [head] = pane.list.queryAll('.notif-group-head');
  assert.ok(head, 'control: a header was drawn');
  assert.equal(head.getAttribute('role'), 'heading');
  assert.equal(head.getAttribute('aria-label'), headerName(a, 2));
  assert.equal(head.queryAll('.notif-group-name')[0]?.textContent, 'Chat');
  // Rows, the badge and the note all still count notifications: three, not three plus a header.
  assert.equal(pane.list.queryAll('.notif-row').length, 3);
  assert.equal(badge.counts.at(-1), 3);
  assert.match(pane.note.textContent, /^3 showing/);
});

test('row 5: a header at the top of the viewport does not throw the reader back to the top', () => {
  // The double lays nothing out, so the offsets here are a stated hypothesis about the browser:
  // a header 30px tall straddling the fold, the first chat row below it. Before row 5 every child
  // of the list was a row with a key; a header has none, and the anchor used to give up at the
  // first child crossing the fold and pin the list to the top on the next arrival.
  const pane = mount();
  pane.view.setAdvertised(true);
  const list = [notif('a', chat), notif('c', chat), notif('b', mail)];
  pane.bridge.fire(list);
  const [header, a, c, b] = pane.list.children;
  assert.equal(header!.className.includes('notif-group-head'), true, 'control: the first child is a header');
  header!.offsetTop = 0; header!.offsetHeight = 30;
  a!.offsetTop = 30; a!.offsetHeight = 70;
  c!.offsetTop = 100; c!.offsetHeight = 70;
  b!.offsetTop = 170; b!.offsetHeight = 70;
  pane.list.scrollTop = 10;

  pane.bridge.fire(list);
  // Anchored on row `a`, which sat 20px below the fold. The rebuilt row is at offset 0 in a double
  // that lays nothing out, so the restore lands at 0 - 20; giving up would have written 0.
  assert.equal(pane.list.scrollTop, -20);
});
