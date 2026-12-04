import assert from 'node:assert/strict';
import test from 'node:test';

import '../renderer/photos';

/**
 * The Photos pane's pure half — the copy and the formatting.
 *
 * Same seam as `calls.test.ts`: `photos.ts` is a plain `<script>` with no top-level side effects,
 * so importing it executes nothing and the rules come back off the global it hangs them on. The
 * point is to run the code that draws the words, not a second copy of them — which on this pane
 * matters more than usual, because the words *are* the feature: this is the first pane whose job
 * is to explain that it works and does not entirely work.
 */
const labels = (globalThis as Record<string, unknown>).__photoLabels as {
  partialNotice(advertised: boolean): { headline: string; detail: string } | null;
  accessNotice(
    advertised: boolean,
    limitedReason: string | null,
  ): { kind: 'partial'; headline: string; detail: string } | null;
  albumCount(count: number): string;
  itemSummary(item: {
    kind: 'image' | 'video';
    size: number;
    width: number | null;
    height: number | null;
    dateMs: number;
    durationMs: number | null;
  }): string;
  fileSize(bytes: number): string;
  clockOf(ms: number): string;
  albumSource(bucket: { bucketName: string; packageName?: string; appName?: string }): string;
};

test('the partial notice names the missing half and what still works', () => {
  const notice = labels.partialNotice(false)!;
  // Not "limited functionality" and not "coming soon": a user who is about to double-click a photo
  // has to learn, before they do, that the full-size original is the part that is not here.
  assert.match(notice.detail, /full-size originals/i);
  assert.match(notice.detail, /file channel/i);
  assert.match(notice.headline, /thumbnails/i);

  // And it must not read as a failure. The pane works; a feature arriving in two halves is not an
  // error, and the vocabulary of failure here would say "the link is down" to someone whose link
  // is fine.
  for (const text of [notice.headline, notice.detail]) {
    assert.doesNotMatch(text, /error|failed|broken|cannot connect/i);
  }
});

test('the notice disappears the moment the capability is advertised', () => {
  // The banner and the chip are driven by one fact, so they cannot disagree. This is the stale-copy
  // defect the pane replaced on its way in — text describing the build, going stale where nothing
  // could see it — turned into an assertion instead of a habit.
  assert.equal(labels.partialNotice(true), null);
  assert.notEqual(labels.partialNotice(false), null);
});

test('an album owned by an app is labelled with the app, never the package id', () => {
  // The package-id rule at its landing point on this pane. The phone sends both; only one is drawn.
  assert.equal(
    labels.albumSource({
      bucketName: 'WhatsApp Images',
      packageName: 'com.whatsapp',
      appName: 'WhatsApp',
    }),
    '',
    'feedback round 1, item 3: the name already says WhatsApp, so a WhatsApp subtitle says it twice',
  );
  assert.equal(
    labels.albumSource({ bucketName: 'Camera', packageName: 'com.snapchat.android', appName: 'Snapchat' }),
    'Snapchat',
    'an app the name does not mention is still named',
  );
  // A bucket with no package segment gets no source line at all, rather than an invented one. If
  // this returned the bucket name, every album would sprout a redundant subtitle and the rule
  // would be indistinguishable from no rule.
  assert.equal(labels.albumSource({ bucketName: 'Camera' }), '');
});

test('a package id is never what a person reads, even when resolution failed', () => {
  // AppLabels on the phone falls back to the package id, so `appName` can *be* the package id.
  // That is the phone's honest fallback and the Mac must not second-guess it — but it must also
  // never draw `packageName` itself, which is the field this pane could most easily leak.
  const drawn = labels.albumSource({
    bucketName: 'Playo',
    packageName: 'com.techmash.playo',
    appName: 'com.techmash.playo',
  });
  assert.equal(drawn, 'com.techmash.playo');
});

test('sizes are readable, and the boundary between units is not off by one', () => {
  assert.equal(labels.fileSize(512), '512 B');
  assert.equal(labels.fileSize(1024), '1.0 KB');
  assert.equal(labels.fileSize(1536), '1.5 KB');
  assert.equal(labels.fileSize(3_874_112), '3.7 MB');
  // Ten and above loses the decimal, so a column of sizes stays the same width.
  assert.equal(labels.fileSize(12 * 1024 * 1024), '12 MB');
  assert.equal(labels.fileSize(2 * 1024 * 1024 * 1024), '2.0 GB');
});

test('a video length reads as a clock, with a padded seconds field', () => {
  assert.equal(labels.clockOf(64_000), '1:04');
  assert.equal(labels.clockOf(3_000), '0:03');
  assert.equal(labels.clockOf(600_000), '10:00');
});

test('the summary skips what the phone did not send rather than drawing a gap', () => {
  const withoutDimensions = labels.itemSummary({
    kind: 'image',
    size: 1024,
    width: null,
    height: null,
    dateMs: Date.UTC(2024, 4, 15, 12, 8),
    durationMs: null,
  });
  // No leading separator, no "null × null" — a missing field is absent, not empty.
  assert.doesNotMatch(withoutDimensions, /null|undefined|NaN/);
  assert.ok(!withoutDimensions.startsWith(' · '));
  assert.match(withoutDimensions, /^1\.0 KB · /);

  const video = labels.itemSummary({
    kind: 'video',
    size: 10 * 1024 * 1024,
    width: 1920,
    height: 1080,
    dateMs: Date.UTC(2024, 4, 15, 12, 8),
    durationMs: 64_000,
  });
  assert.match(video, /1920 × 1080/);
  assert.match(video, /1:04/);
});

test('a count is grouped, because six figures of photos is otherwise unreadable', () => {
  // This phone's Camera bucket really does hold 16,369 items.
  assert.equal(labels.albumCount(16369), (16369).toLocaleString());
  assert.notEqual(labels.albumCount(16369), '16369');
});

// ---- Day headings, and the boundary a test has to sit either side of ------------------------------

/**
 * `dayHeading` takes `nowMs` as a parameter, which is what makes these tests possible at all.
 *
 * `CLAUDE.md`'s defect 67 is the case where a suite proves a decision and is silent about the state,
 * because the field under test is written somewhere a test cannot reach. Midnight is the same shape
 * of problem — it cannot be reached by waiting — so the transition is a parameter and every test
 * below crosses it on purpose.
 */
const headings = (globalThis as Record<string, unknown>).__photoLabels as {
  dayHeading(dateMs: number, nowMs: number): string;
  groupByDay(items: ReadonlyArray<{ id: string; dateMs: number }>, nowMs: number): Array<{
    heading: string;
    items: Array<{ id: string }>;
  }>;
};

/** 15 May 2024, 14:30 local — the design's own week. */
const NOW = new Date(2024, 4, 15, 14, 30).getTime();
const at = (y: number, m: number, d: number, h = 12) => new Date(y, m, d, h).getTime();

test('a photo from this morning is Today, and one from 00:00 today still is', () => {
  assert.equal(headings.dayHeading(at(2024, 4, 15, 9), NOW), 'Today');
  assert.equal(headings.dayHeading(new Date(2024, 4, 15, 0, 0, 0, 0).getTime(), NOW), 'Today');
});

test('one millisecond before midnight is Yesterday, not Today', () => {
  // The boundary in the direction that matters: a photo taken at 23:59:59.999 is emphatically not
  // "today" to the person who took it, and an off-by-one here is invisible except at that minute.
  const lastMoment = new Date(2024, 4, 15, 0, 0, 0, 0).getTime() - 1;
  assert.equal(headings.dayHeading(lastMoment, NOW), 'Yesterday');
});

test('inside the last week a weekday name, beyond it a date', () => {
  // 12 May 2024 was a Sunday; three days back is inside the window.
  assert.equal(headings.dayHeading(at(2024, 4, 12), NOW), 'Sunday');
  // Eight days back is outside it, and a weekday name would be ambiguous rather than helpful.
  assert.match(headings.dayHeading(at(2024, 4, 7), NOW), /^7 May$|^May 7$/);
});

test('a photo from another year carries the year; one from this year does not', () => {
  assert.match(headings.dayHeading(at(2023, 4, 14), NOW), /2023/);
  assert.doesNotMatch(headings.dayHeading(at(2024, 3, 14), NOW), /2024/);
});

test('midnight is a real day boundary, not now minus 86,400,000', () => {
  // The two days a year a day is not 24 hours are exactly when subtraction puts yesterday's photos
  // under Today. Asserted through the local-midnight path rather than by picking a DST date, which
  // would make the test depend on the runner's timezone.
  const justAfterMidnight = new Date(2024, 4, 15, 0, 0, 1).getTime();
  const nowJustAfterMidnight = new Date(2024, 4, 15, 0, 0, 30).getTime();
  assert.equal(headings.dayHeading(justAfterMidnight, nowJustAfterMidnight), 'Today');
  const twentyThreeHoursEarlier = justAfterMidnight - 23 * 3600 * 1000;
  assert.equal(headings.dayHeading(twentyThreeHoursEarlier, nowJustAfterMidnight), 'Yesterday');
});

test('groupByDay cuts on the heading changing and preserves arrival order', () => {
  const items = [
    { id: 'a', dateMs: at(2024, 4, 15, 11) },
    { id: 'b', dateMs: at(2024, 4, 15, 9) },
    { id: 'c', dateMs: at(2024, 4, 14, 20) },
    { id: 'd', dateMs: at(2024, 3, 2) },
  ];
  const groups = headings.groupByDay(items, NOW);
  assert.deepEqual(
    groups.map((g) => [g.heading, g.items.map((i) => i.id)]),
    [
      ['Today', ['a', 'b']],
      ['Yesterday', ['c']],
      [groups[2].heading, ['d']],
    ],
  );
});

test('groupByDay does not sort — a day arriving twice draws twice', () => {
  // Deliberate. `media.list` owns the ordering and its whole paging argument rests on that; a
  // second expression of the same rule here is the shape that makes a test assert a copy. So an
  // out-of-order stream produces a visible repeat rather than a silently repaired one.
  const groups = headings.groupByDay(
    [
      { id: 'a', dateMs: at(2024, 4, 15, 11) },
      { id: 'b', dateMs: at(2024, 4, 14, 11) },
      { id: 'c', dateMs: at(2024, 4, 15, 8) },
    ],
    NOW,
  );
  assert.deepEqual(groups.map((g) => g.heading), ['Today', 'Yesterday', 'Today']);
});

// ---- The album rail's duplicate names -------------------------------------------------------------

/**
 * The duplicate-album disambiguators are gone and there is deliberately no test here.
 *
 * Two were built — the item count, then `newestMs` — and both were removed after being drawn: the
 * count repeated the row's own second column, and the date was identical on the two rows it was
 * meant to separate. `photos.ts` carries the measurement and defect 88 carries the fix, which is a
 * wire change. A test asserting the absence of a feature nobody built would be the fourth version
 * of the same mistake.
 */

// ---- The detail card, and the rows it refuses to draw ---------------------------------------------

const facts = (globalThis as Record<string, unknown>).__photoLabels as unknown as {
  detailFacts(item: Record<string, unknown>): Array<[string, string, boolean]>;
  PHOTO_ACTION_REFUSAL: string;
};

const photo = (over: Record<string, unknown> = {}) => ({
  id: '1',
  kind: 'image',
  mime: 'image/jpeg',
  size: 3_874_112,
  width: 4032,
  height: 3024,
  dateMs: at(2024, 4, 15, 12),
  durationMs: null,
  ...over,
});

test('the detail card draws no Camera or ISO row — there is no EXIF on this wire', () => {
  // The design's grid reads Taken / Camera / ISO / Size. `media.list` sends none of the middle two,
  // and a row labelled `ISO` over an empty value is worse than its absence.
  const labels = facts.detailFacts(photo()).map(([label]) => label);
  assert.deepEqual(labels, ['Kind', 'Taken', 'Size', 'Type']);
  assert.equal(labels.includes('Camera'), false);
  assert.equal(labels.includes('ISO'), false);
});

test('dimensions join the size row when the provider has them, and are absent when it has not', () => {
  const withDims = facts.detailFacts(photo()).find(([l]) => l === 'Size')!;
  assert.equal(withDims[1], '3.7 MB · 4032 × 3024');
  // Null width/height is ordinary — a file another app wrote that the provider never measured.
  const without = facts.detailFacts(photo({ width: null, height: null })).find(([l]) => l === 'Size')!;
  assert.equal(without[1], '3.7 MB');
  assert.doesNotMatch(without[1], /×|null|undefined/);
});

test('a video gains a Length row; a photo has none', () => {
  const video = facts.detailFacts(photo({ kind: 'video', durationMs: 15_400, mime: 'video/mp4' }));
  assert.deepEqual(video.map(([l]) => l), ['Kind', 'Taken', 'Size', 'Length', 'Type']);
  assert.equal(video.find(([l]) => l === 'Length')![1], '0:15');
  assert.equal(video.find(([l]) => l === 'Kind')![1], 'Video');
  // The control: the same call over a photo does not grow the row.
  assert.equal(facts.detailFacts(photo()).some(([l]) => l === 'Length'), false);
});

test('the owning app appears as a name and the package id never does', () => {
  const owned = facts.detailFacts(photo({ ownerAppName: 'WhatsApp', ownerPackage: 'com.whatsapp' }));
  const saved = owned.find(([l]) => l === 'Saved by')!;
  assert.equal(saved[1], 'WhatsApp');
  // The package-id rule, asserted on the pane that has the most chances to break it.
  assert.equal(
    owned.some(([, value]) => value.includes('com.whatsapp')),
    false,
    'a package id reached a row a person reads',
  );
});

test('the refusal line names all three removed controls and claims nothing about failure', () => {
  // Removed, not greyed: Share, Set as Mac wallpaper and Delete from phone have no verb in
  // `media.*`, which is four verbs and no more. One sentence replaces three controls.
  const line = facts.PHOTO_ACTION_REFUSAL;
  for (const word of ['Sharing', 'wallpaper', 'deleting']) {
    assert.ok(line.includes(word), `the refusal does not name ${word}`);
  }
  // It must not read as a failure or a degradation — nothing broke, these were never built.
  assert.doesNotMatch(line, /fail|error|unavailable|try again|not right now/i);
});

// ---- Feature C: the stage, and what its caption may claim (2026-09-23) --------------------------

const stage = (globalThis as Record<string, unknown>).__photoLabels as unknown as {
  photoStageView(input: Record<string, unknown>): {
    show: string;
    caption: string;
    tone: string;
    action: null | { label: string; kind: string };
    busy: boolean;
  };
  detailFacts(item: Record<string, unknown>, original?: Record<string, unknown>): Array<[string, string, boolean]>;
};

const view = (over: Record<string, unknown> = {}) =>
  stage.photoStageView({
    kind: 'image',
    mime: 'image/jpeg',
    size: 3_874_112,
    durationMs: null,
    preview512: 'b64',
    gridThumb: true,
    original: undefined,
    originalsServed: true,
    canPlay: true,
    ...over,
  });

test('the stage calls the thumbnail a preview, never an original, and states only a measured size', () => {
  const unmeasured = view();
  assert.equal(unmeasured.show, 'preview512');
  assert.equal(unmeasured.caption, 'Preview, the phone’s thumbnail', 'no size claimed before one is measured');
  assert.doesNotMatch(unmeasured.caption, /Original|512/);
  // Measured on the SM-S938B: a 512 request answered with 640 × 480.
  assert.match(view({ previewSize: { w: 640, h: 480 } }).caption, /^Preview · 640 × 480, the phone’s thumbnail$/);
});

test('"Original · w × h" appears only from a decode, and the size is the decoded one', () => {
  // The listing says 4032 × 3024; the decoded bytes say 3024 × 4032 (a rotated portrait). The
  // caption must carry the measurement, never the listing's number.
  const v = view({ original: { phase: 'ready', url: 'sidekick-media://preview/t', width: 3024, height: 4032, delivered: 1, total: 1 } });
  assert.equal(v.show, 'original');
  assert.equal(v.caption, 'Original · 3024 × 4032');
});

test('without the 512 preview the grid thumbnail is shown, and no size is claimed for it', () => {
  const v = view({ preview512: undefined });
  assert.equal(v.show, 'grid');
  assert.equal(v.caption, 'Preview · the grid’s thumbnail');
});

test('an original that will not decode is said, and the preview stays', () => {
  const v = view({ mime: 'image/heic', original: { phase: 'undecodable', delivered: 1, total: 1 } });
  assert.equal(v.show, 'preview512');
  assert.equal(v.tone, 'warning');
  assert.match(v.caption, /cannot display HEIC photos here/);
  assert.match(v.caption, /Save to Mac keeps the original/);
  assert.doesNotMatch(v.caption, /512/, 'no size claimed that was not measured');
  // Measured on the SM-S938B: a HEIC's preview decoded at 453 × 806.
  const measured = view({ mime: 'image/heic', previewSize: { w: 453, h: 806 }, original: { phase: 'undecodable', delivered: 1, total: 1 } });
  assert.match(measured.caption, /the phone’s preview \(453 × 806\)\./);
});

test('a video offers Play — real bytes on request, never autoplay — and an unlisted type is offered, not refused', () => {
  const idle = view({ kind: 'video', mime: 'video/mp4', durationMs: 64_000 });
  assert.deepEqual(idle.action, { label: 'Play', kind: 'play' });
  assert.match(idle.caption, /1:04/);
  // Not listed is not refused: Chromium answers '' for video/quicktime, which it can often play.
  const unlisted = view({ kind: 'video', mime: 'video/quicktime', size: 50_000_000, canPlay: false });
  assert.deepEqual(unlisted.action, { label: 'Try anyway · 48 MB', kind: 'play' });
  assert.match(unlisted.caption, /does not list QUICKTIME video as supported\. It may still play/);
  assert.doesNotMatch(unlisted.caption, /cannot play/, 'no refusal claimed before the player has refused');
  // Only the player's own refusal (`error`) produces "cannot play".
  const refused = view({ kind: 'video', mime: 'video/quicktime', canPlay: false, original: { phase: 'unsupported', delivered: 0, total: 0 } });
  assert.equal(refused.action, null);
  assert.match(refused.caption, /cannot play this QUICKTIME video/);
});

test('loading shows the phone’s byte count; a failure offers a retry in red', () => {
  const loading = view({ kind: 'video', original: { phase: 'loading', delivered: 1_048_576, total: 10_485_760 } });
  assert.equal(loading.busy, true);
  assert.match(loading.caption, /Loading the video · 1\.0 MB of 10 MB/);
  const failed = view({ original: { phase: 'failed', delivered: 0, total: 1, reason: 'the socket dropped' } });
  assert.equal(failed.tone, 'danger');
  assert.deepEqual(failed.action, { label: 'Try again', kind: 'retry' });
});

test('a phone not offering originals says so instead of offering a load that cannot happen', () => {
  const v = view({ originalsServed: false, size: 90_000_000 });
  assert.equal(v.action, null);
  assert.match(v.caption, /Full size needs the file channel/);
});

test('the file name appears once the original’s ack has carried it, and not before', () => {
  const item = { id: '1', kind: 'image', mime: 'image/jpeg', size: 10, width: 4, height: 3, dateMs: 0, durationMs: null };
  assert.equal(stage.detailFacts(item).some(([l]) => l === 'Name'), false);
  const named = stage.detailFacts(item, { name: 'IMG_2041.jpg', width: 3, height: 4 });
  assert.deepEqual(named[0], ['Name', 'IMG_2041.jpg', false]);
  assert.equal(named.find(([l]) => l === 'Size')![1], '10 B · 3 × 4', 'decoded size wins over the listing');
});

test('the stage takes the photo’s real shape: decoded, then the rotated preview, then the listing', () => {
  const shape = ((globalThis as Record<string, unknown>).__photoLabels as {
    stageShape(s: Record<string, unknown>): { w: number; h: number } | null;
  }).stageShape;
  // Measured on the SM-S938B: listed 4000 × 2252, preview 288 × 512, decoded 2252 × 4000.
  const listed = { w: 4000, h: 2252 };
  assert.deepEqual(shape({ listed, preview: null, decoded: null }), listed, 'the listing is only the first guess');
  assert.deepEqual(shape({ listed, preview: { w: 288, h: 512 }, decoded: null }), { w: 288, h: 512 }, 'the rotated preview beats it');
  assert.deepEqual(shape({ listed, preview: { w: 288, h: 512 }, decoded: { w: 2252, h: 4000 } }), { w: 2252, h: 4000 });
  assert.equal(shape({ listed: null, preview: null, decoded: null }), null);
  assert.deepEqual(shape({ listed: { w: 0, h: 0 }, preview: null, decoded: { w: 3, h: 4 } }), { w: 3, h: 4 });
});

// ---- defect 139: the phone's three photo states, drawn as the phone's checklist words them ------

const PHONE_REASON =
  'Some photos allowed — only the photos and videos chosen on the phone are shared. ' +
  'Change the selection on the phone, in Set up Sidekick.';

test('selected-only access: advertised with a limited reason draws "Some photos allowed" and the phone\'s sentence', () => {
  const notice = labels.accessNotice(true, PHONE_REASON);
  assert.ok(notice, 'a limited capability must say so');
  assert.equal(notice.headline, 'Some photos allowed');
  assert.equal(notice.detail, PHONE_REASON, 'the phone\'s sentence, verbatim, never a Mac paraphrase');
});

test('full access: advertised with no limited reason draws no notice', () => {
  assert.equal(labels.accessNotice(true, null), null);
  assert.equal(labels.accessNotice(true, '   '), null);
});

test('no access: not advertised keeps the thumbnails-only notice, whatever limited says', () => {
  assert.deepEqual(labels.accessNotice(false, null), { kind: 'partial', ...labels.partialNotice(false)! });
  assert.match(labels.accessNotice(false, PHONE_REASON)!.headline, /thumbnails/i);
});

// ---- defect 89: same-named albums told apart by the shortest distinguishing folder tail ----------

const places = ((globalThis as Record<string, unknown>).__photoLabels as {
  albumPlaces(albums: Array<{ bucketId: string; bucketName: string; count: number; newestMs: number; coverId: string; relativePath?: string; profileUserId?: number }>): Map<string, string>;
}).albumPlaces;

const alb = (bucketId: string, bucketName: string, relativePath?: string, profileUserId?: number) =>
  ({ bucketId, bucketName, count: 1, newestMs: 0, coverId: '1', ...(relativePath ? { relativePath } : {}), ...(profileUserId ? { profileUserId } : {}) });

test('same-named albums get the shortest folder tail that separates them; unique names get nothing', () => {
  // The shape measured on the SM-S938B (synthetic names here): one name in three folders.
  const m = places([
    alb('a', 'Pictures', 'Android/media/com.example/Example/Media/Pictures/'),
    alb('b', 'Pictures', 'Example/Media/Pictures/'),
    alb('c', 'Pictures', 'DCIM/Pictures/'),
    alb('d', 'Camera', 'DCIM/Camera/'),
  ]);
  assert.equal(m.get('a'), 'com.example/Example/Media');
  assert.equal(m.get('b'), 'Example/Media');
  assert.equal(m.get('c'), 'DCIM');
  assert.equal(m.has('d'), false, 'a unique name is already clear');
  // Every label in a group is different from every other — the property the rail needs.
  assert.equal(new Set(['a', 'b', 'c'].map((id) => m.get(id))).size, 3);
});

test('an older phone (no path) gets no label rather than a guess', () => {
  const m = places([alb('a', 'Pictures'), alb('b', 'Pictures', 'DCIM/Pictures/')]);
  assert.equal(m.size, 0);
});

test('the two causes measured on hardware: an identical path on another profile, and an album at the top of storage', () => {
  // Five pairs on the SM-S938B: the same relativePath on /storage/emulated/0 and /95.
  const m = places([
    alb('a', 'Pictures', 'Android/media/com.example/Example/Media/Pictures/'),
    alb('b', 'Pictures', 'Android/media/com.example/Example/Media/Pictures/', 95),
    alb('c', 'Pictures', 'Example/Media/Pictures/'),
    // Three groups: one member at depth 1.
    alb('d', 'Screenshots', 'Screenshots/'),
    alb('e', 'Screenshots', 'DCIM/Screenshots/'),
  ]);
  assert.equal(m.get('a'), 'Main profile · com.example/Example/Media', 'the profile leads: it is what an ellipsis must not cut');
  assert.equal(m.get('b'), 'Other profile · com.example/Example/Media');
  assert.equal(m.get('c'), 'Example/Media');
  assert.equal(m.get('d'), 'Top of storage');
  assert.equal(m.get('e'), 'DCIM');
  for (const group of [['a', 'b', 'c'], ['d', 'e']]) {
    const labels = group.map((id) => m.get(id));
    assert.equal(new Set(labels).size, labels.length, `distinct: ${labels.join(' | ')}`);
    assert.ok(labels.every(Boolean));
  }
});

// ---- S9 (2026-10-07): a saved original says how it was checked --------------------------------------

test('S9: a saved original says checksum matched only when the pull says so; anything else is unchecked', () => {
  const sentence = (globalThis as Record<string, unknown>).photoCheckSentence as (v: boolean | undefined) => string;
  assert.match(sentence(true), /checksum matched/);
  for (const v of [false, undefined]) {
    assert.match(sentence(v), /nothing compared the bytes/);
    assert.doesNotMatch(sentence(v), /matched|verified/);
  }
});

test('S9: the saved line carries the check sentence from the pull result', async () => {
  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const code = readFileSync(join(__dirname, 'photos.ts'), 'utf8');
  assert.match(code, /`Saved \$\{fileSize\(this\.lastPull\.bytes\)\} to \$\{this\.lastPull\.path\}\. \$\{photoCheckSentence\(this\.lastPull\.verified\)\}`/);
});
