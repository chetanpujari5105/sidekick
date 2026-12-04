/**
 * The Photos pane: albums, a thumbnail grid, and one honest sentence about what it cannot do.
 *
 * Built against the design canvas — 188px `ALBUMS` rail and grid inside one panel, 320px detail
 * card beside it — on **three** of the photo browser's four verbs.
 *
 * ### This pane draws the state the four-state model had never exercised
 *
 * `docs/mac-ui-design-proposals.md` names four states that must not look alike, and the third —
 * *the phone has this feature and is not fully offering it* — had no drawn version anywhere in the
 * app, because until now every feature was either finished or absent. Photos is the first that is
 * neither: `media.buckets`, `media.list` and `media.thumb` all answer, `media.original` does not
 * exist, and so the `photos` capability is **not advertised** and the chip stays grey while the
 * pane works.
 *
 * That inconsistency is deliberate and it is drawn deliberately. The rule it follows:
 *
 *  - **The pane does not gate on the capability.** Gating would turn a partly-working feature into
 *    a dead one, and would tell the user "unavailable" about something they can see working.
 *  - **It says which half is missing, in the same words as the thing they will try.** Not
 *    "limited functionality" — *"Full-size originals need the file channel, which is the next
 *    slice. Thumbnails work now."* A user who double-clicks a photo has already been told why
 *    nothing opens.
 *  - **`--warning`, never `--destructive`.** A feature arriving in two halves is not a failure, and
 *    red in a connection product reads as "the link is down".
 *
 * The genuinely unavailable state is still here and still separate: with the photos permission
 * ungranted the phone answers `PERMISSION_DENIED`, and that draws the phone's own sentence and its
 * fix hint, with no grid at all. Those two must not look alike either — one says *this works, but
 * not all of it*, the other says *this does not work yet, and here is the switch*.
 *
 * Module-free like the other panes: the page is CSP-locked and loads plain scripts, so a top-level
 * `export` would emit a module the renderer cannot require. The pure half hangs on `globalThis` for
 * `photos.test.ts`.
 */

interface MediaBucketRow {
  bucketId: string;
  bucketName: string;
  count: number;
  newestMs: number;
  coverId: string;
  packageName?: string;
  appName?: string;
  relativePath?: string;
  profileUserId?: number;
}

interface MediaItemRow {
  id: string;
  kind: 'image' | 'video';
  mime: string;
  size: number;
  width: number | null;
  height: number | null;
  dateMs: number;
  durationMs: number | null;
  ownerPackage?: string;
  ownerAppName?: string;
}

interface PhotosResult<T> {
  ok: boolean;
  data?: T;
  reason?: string;
  fixHint?: string;
  code?: string;
}

interface PhotosBridge {
  mediaBuckets(): Promise<PhotosResult<MediaBucketRow[]>>;
  mediaList(options: {
    bucketId?: string;
    limit?: number;
    before?: number;
    beforeId?: string;
  }): Promise<PhotosResult<{ items: MediaItemRow[]; hasMore: boolean }>>;
  mediaThumbs(options: { ids: string[]; maxEdge?: number }): Promise<
    PhotosResult<Array<[string, string]>>
  >;
  mediaOriginal(options: { id: string }): Promise<
    PhotosResult<{ path: string; bytes: number; elapsedMs: number; verified?: boolean }>
  >;
  /** Feature C. Optional so a double without them still constructs, and the stage says so. */
  mediaPreviewThumb?(options: { id: string }): Promise<
    PhotosResult<{ data: string | null; error: string | null }>
  >;
  mediaPreviewOriginal?(options: { id: string }): Promise<
    PhotosResult<{ url: string; name: string; bytes: number; mime: string }>
  >;
  revealSaved?(options: { path: string }): Promise<PhotosResult<{ path: string }>>;
  /** Feedback round 1, item 5: drag photos already on this Mac to Finder, by media id. */
  mediaDrag?(options: { ids: string[] }): Promise<{ ok: boolean; missing?: string[] }>;
}

/**
 * Images at or below this size load their original automatically when selected (after a short
 * dwell, so arrowing through a grid does not pull every photo passed over). Larger images and every
 * video wait for a click: 40 MB is ~1 s on the measured 300 Mbit/s LAN, and a 2 GB video is not
 * something to fetch because a tile was clicked.
 */
const AUTO_ORIGINAL_MAX = 40 * 1024 * 1024;
const ORIGINAL_DWELL_MS = 350;
/** How long a held arrow key in the viewer must be still before the 512 px preview is asked for. */
const VIEWER_SETTLE_MS = 160;
/**
 * The most photos one drag can carry: the preview cache holds 12 originals (`main/mediaPreview.ts`), so a
 * thirteenth would evict the first before Finder took it. Save to Mac takes any number.
 */
const PHOTOS_DRAG_MAX = 12;
/**
 * Above this many, Save to Mac asks first. ⌘A on a Camera roll put 822 MB behind one click on a Mac with
 * 1.4 GiB free; five is a handful someone picked by hand, six is usually a Select All.
 */
const SAVE_CONFIRM_ABOVE = 5;
/** Every icon the viewer asks `icons.ts` for — enumerated so a test can check each one resolves. */
const VIEWER_ICONS = ['close', 'fullscreen', 'chevron-left', 'chevron-right'] as const;

/** What the stage knows about one item's full-size bytes. */
interface OriginalState {
  phase: 'loading' | 'ready' | 'failed' | 'undecodable' | 'unsupported';
  url?: string;
  name?: string;
  mime?: string;
  bytes?: number;
  /** Pixel size **measured from the decoded bytes**, never copied from the listing. */
  width?: number;
  height?: number;
  transferId?: string;
  delivered: number;
  total: number;
  reason?: string;
}

/** What the stage should show, and the one sentence it may say about it. */
interface StageView {
  show: 'original' | 'preview512' | 'grid' | 'none';
  caption: string;
  tone: 'neutral' | 'warning' | 'danger';
  action: null | { label: string; kind: 'play' | 'load' | 'retry' };
  busy: boolean;
}

/**
 * The stage's decision, pure: which picture, which caption, which action.
 *
 * **The caption is a claim about resolution, so it is only ever made from a measurement.**
 * "Original · 4032 × 3024" appears only when the original has been decoded and its natural size
 * read; the 512 preview is always called a preview; the grid's 256 is called 256. Nothing is
 * upscaled and called sharp.
 */
function photoStageView(input: {
  kind: 'image' | 'video';
  mime: string;
  size: number;
  durationMs: number | null;
  preview512: string | null | undefined;
  gridThumb: boolean;
  original: OriginalState | undefined;
  originalsServed: boolean;
  canPlay: boolean;
  /** The preview's **decoded** size. The phone may return more than 512 (640 × 480 was measured). */
  previewSize?: { w: number; h: number } | null;
}): StageView {
  const o = input.original;
  const picture: StageView['show'] = input.preview512 ? 'preview512' : input.gridThumb ? 'grid' : 'none';
  // A resolution is stated only when it was measured: the preview's decoded size, never the size
  // that was asked for — the phone answered a 512 request with 640 × 480 for a 1280 × 960 photo.
  const previewWords =
    picture === 'preview512'
      ? input.previewSize
        ? `Preview · ${input.previewSize.w} × ${input.previewSize.h}, the phone’s thumbnail`
        : 'Preview, the phone’s thumbnail'
      : picture === 'grid'
        ? 'Preview · the grid’s thumbnail'
        : input.preview512 === null
          ? 'The phone could not make a preview of this one. It is still on the phone.'
          : 'Loading preview…';
  const progress = o && o.total > 0 ? ` · ${fileSize(o.delivered)} of ${fileSize(o.total)}` : '';

  if (o?.phase === 'ready') {
    if (input.kind === 'video') {
      return {
        show: 'original',
        caption: o.width && o.height ? `Original video · ${o.width} × ${o.height}` : 'Original video',
        tone: 'neutral',
        action: null,
        busy: false,
      };
    }
    return {
      show: 'original',
      caption: o.width && o.height ? `Original · ${o.width} × ${o.height}` : 'Original',
      tone: 'neutral',
      action: null,
      busy: false,
    };
  }
  if (o?.phase === 'loading') {
    return {
      show: picture,
      caption: `${input.kind === 'video' ? 'Loading the video' : 'Loading the original'}${progress}`,
      tone: 'neutral',
      action: null,
      busy: true,
    };
  }
  if (o?.phase === 'undecodable') {
    return {
      show: picture,
      caption:
        `This Mac cannot display ${mimeLabel(input.mime)} here, so this is the phone’s preview` +
        (input.previewSize ? ` (${input.previewSize.w} × ${input.previewSize.h})` : '') +
        '. Save to Mac keeps the original exactly as it is.',
      tone: 'warning',
      action: null,
      busy: false,
    };
  }
  // A refusal is claimed only after the player has actually refused the bytes (`error`).
  if (o?.phase === 'unsupported') {
    return {
      show: picture,
      caption:
        `This Mac’s player cannot play this ${mimeLabel(input.mime)} video. Save to Mac to open it ` +
        'in another app.',
      tone: 'warning',
      action: null,
      busy: false,
    };
  }
  // Before trying, `canPlayType === ''` is only the player's *list* — Chromium answers no for
  // `video/quicktime`, a type it can often decode. So it is said as what it is, with the choice.
  if (input.kind === 'video' && !input.canPlay && !o && input.originalsServed) {
    return {
      show: picture,
      caption:
        `This Mac’s player does not list ${mimeLabel(input.mime)} video as supported. It may still ` +
        'play — or Save to Mac to open it in another app.',
      tone: 'warning',
      action: { label: `Try anyway · ${fileSize(input.size)}`, kind: 'play' },
      busy: false,
    };
  }
  if (o?.phase === 'failed') {
    return {
      show: picture,
      caption: `The original did not load — ${o.reason ?? 'the transfer did not finish.'}`,
      tone: 'danger',
      action: { label: 'Try again', kind: 'retry' },
      busy: false,
    };
  }
  if (!input.originalsServed) {
    return {
      show: picture,
      caption: `${previewWords}. Full size needs the file channel, which this phone is not offering.`,
      tone: 'neutral',
      action: null,
      busy: false,
    };
  }
  if (input.kind === 'video') {
    return {
      show: picture,
      caption: `Video${input.durationMs ? ` · ${clockOf(input.durationMs)}` : ''} · ${fileSize(input.size)}`,
      tone: 'neutral',
      action: { label: 'Play', kind: 'play' },
      busy: false,
    };
  }
  return {
    show: picture,
    caption: previewWords,
    tone: 'neutral',
    action: input.size > AUTO_ORIGINAL_MAX ? { label: `Load full size · ${fileSize(input.size)}`, kind: 'load' } : null,
    busy: false,
  };
}

/**
 * The shape the stage's frame takes — **the picture's real shape, as best known so far**.
 *
 * `media.list`'s width and height are the *stored* pixels and ignore EXIF rotation, so a Samsung
 * portrait photo is listed as 4000 × 2252. Measured on the SM-S938B, 2026-09-23: 5 of the first 6
 * camera photos listed as landscape decoded as 2252 × 4000, and a frame shaped from the listing
 * showed each through a 248 × 140 slot. The phone's 512 preview is made with the rotation applied,
 * and the decoded original is the truth — so those win, in that order, and the listing is only the
 * first guess.
 */
function stageShape(shapes: {
  listed: { w: number; h: number } | null;
  preview: { w: number; h: number } | null;
  decoded: { w: number; h: number } | null;
}): { w: number; h: number } | null {
  const ok = (s: { w: number; h: number } | null) => (s && s.w > 0 && s.h > 0 ? s : null);
  return ok(shapes.decoded) ?? ok(shapes.preview) ?? ok(shapes.listed);
}

/** `image/heic` → `HEIC photos`, for a sentence. The subtype is the useful word. */
function mimeLabel(mime: string): string {
  const sub = (mime.split('/')[1] ?? mime).replace(/^x-/, '').toUpperCase();
  return mime.startsWith('image/') ? `${sub} photos` : sub;
}

/**
 * How many items one page asks for. The phone caps this at 500; 120 fills the grid twice over.
 *
 * Named `PHOTOS_PAGE` rather than `PAGE` because every renderer file is loaded as a plain script
 * into one global scope — `sms.ts` already has a `PAGE`, and two `const`s with one name is a
 * redeclaration the compiler catches and the browser would not.
 */
const PHOTOS_PAGE = 120;

/**
 * What the pane can and cannot do, as one sentence each — or null when it can do all of it.
 *
 * **Driven by the capability, not by a constant**, which is the whole point. `photos` goes green at
 * the moment the phone has all four verbs *and* serves the bulk channel; this notice must disappear
 * in that same moment, because a banner saying "thumbnails only" over a pane that opens originals
 * is the stale-copy defect this pane replaced on its way in. One condition, one source of truth: if
 * the phone is advertising `photos`, full-size works and the banner is gone.
 *
 * Pure, and hung on the global, because it is the copy this pane exists to get right and a test
 * that asserted a second copy of it would be asserting nothing. See `photos.test.ts`.
 */
function partialNotice(advertised: boolean): { headline: string; detail: string } | null {
  if (advertised) return null;
  return {
    headline: 'Thumbnails only, for now',
    detail:
      'Albums and thumbnails come from the phone over the control channel. Full-size originals ' +
      'need the file channel, which this phone is not offering — so opening a photo at full size ' +
      'is not available right now.',
  };
}

/**
 * The pane's one notice about how much of the library it can see (defect 139), in three states that
 * match the phone's Set up Sidekick row:
 *
 * - **not advertised** → [partialNotice]'s "Thumbnails only", unchanged;
 * - **advertised, `limited`** → *Some photos allowed*, with the phone's own sentence verbatim — the
 *   person picked some photos on the phone, and a pane that looked complete would be wrong;
 * - **advertised, whole** → no notice.
 *
 * The headline is the phone row's words; the body is never a Mac-side paraphrase of the reason.
 */
function accessNotice(
  advertised: boolean,
  limitedReason: string | null,
): { kind: 'partial'; headline: string; detail: string } | null {
  const partial = partialNotice(advertised);
  if (partial) return { kind: 'partial', ...partial };
  const reason = limitedReason?.trim();
  if (!reason) return null;
  return { kind: 'partial', headline: 'Some photos allowed', detail: reason };
}

/** `2,841 items` — a count a person reads, with the thousands separator their locale uses. */
function albumCount(count: number): string {
  return `${count.toLocaleString()}`;
}

/** `4032 × 3024 · 3.7 MB · 15 May 2024, 12:08`, skipping whatever the phone did not send. */
/**
 * The viewer's neighbour of [id] in [ids], [delta] steps away — or null at either end. No wrap: the
 * last loaded photo is not followed by the first, as in Photos (feedback round 1, item 4).
 */
function viewerNeighbour(ids: string[], id: string, delta: 1 | -1): string | null {
  const at = ids.indexOf(id);
  if (at < 0) return null;
  return ids[at + delta] ?? null;
}

/** *3 photos selected*, *2 photos and 1 video selected* — what the set is, in plain words (item 5). */
function selectionHeadline(items: { kind: string }[]): string {
  const videos = items.filter((one) => one.kind === 'video').length;
  const photos = items.length - videos;
  const n = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;
  if (videos === 0) return `${n(photos, 'photo')} selected`;
  if (photos === 0) return `${n(videos, 'video')} selected`;
  return `${n(photos, 'photo')} and ${n(videos, 'video')} selected`;
}

/** *6 photos*, *2 videos*, *6 photos and videos* — the noun for a save question. */
function selectionNoun(items: { kind: string }[]): string {
  const videos = items.filter((one) => one.kind === 'video').length;
  const photos = items.length - videos;
  if (videos === 0) return `${photos} photo${photos === 1 ? '' : 's'}`;
  if (photos === 0) return `${videos} video${videos === 1 ? '' : 's'}`;
  return `${items.length} photos and videos`;
}

/** Whether a drag can carry the selection yet, said before the person tries. */
function dragReadiness(selected: number, onThisMac: number, max: number): string {
  if (selected > max) return `A drag to Finder takes up to ${max} at a time. Save to Mac takes any number.`;
  if (onThisMac >= selected) return 'Ready — drag them to Finder.';
  return `${onThisMac} of ${selected} on this Mac — drag them to Finder once they are all here.`;
}

/** The viewer's top line: where this photo is in the album, and when it was taken. */
function viewerTitle(index: number, loaded: number, more: boolean, item: MediaItemRow): string {
  const when = new Date(item.dateMs).toLocaleDateString([], { day: 'numeric', month: 'long', year: 'numeric' });
  // `of 120+` while more pages exist: the count is what is loaded, and saying so is cheaper than a
  // number that changes under the pointer.
  return `${index + 1} of ${loaded}${more ? '+' : ''} · ${when}`;
}

/** An icon button for the viewer's dark surface, named for assistive technology and hover alike. */
function viewerButton(className: string, icon: (typeof VIEWER_ICONS)[number], label: string, hint: string): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = `photo-viewer-icon ${className}`;
  button.setAttribute('aria-label', label);
  button.title = hint;
  button.appendChild(iconSvg(icon, 18));
  return button;
}

function itemSummary(item: MediaItemRow): string {
  const parts: string[] = [];
  if (item.width && item.height) parts.push(`${item.width} × ${item.height}`);
  parts.push(fileSize(item.size));
  if (item.kind === 'video' && item.durationMs) parts.push(clockOf(item.durationMs));
  parts.push(
    new Date(item.dateMs).toLocaleDateString([], {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
    }),
  );
  return parts.join(' · ');
}

/**
 * S9 (2026-10-07): what a saved original says about how it was checked. `true` only when a digest the phone
 * agreed before the copy matched what arrived; anything else — no digest (the phone hashes only up to
 * 64 MiB, so most videos), or an older main process that did not say — is said as unchecked. Never upgraded.
 */
function photoCheckSentence(verified: boolean | undefined): string {
  return verified === true
    ? 'Its checksum matched the one the phone agreed before the copy.'
    : 'No checksum was agreed in advance, so nothing compared the bytes.';
}
(globalThis as Record<string, unknown>).photoCheckSentence = photoCheckSentence;

function fileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

/**
 * A save in flight, in words: the phone's byte count, the speed and the time left by the send's rules
 * (`shared/transferPace.ts`), or *Waiting…* when no byte has moved for three seconds. Before the phone
 * has agreed there is no count to draw, and the line says what is happening instead of a zero.
 */
function saveProgressText(p: SaveProgress, nowMs: number): string {
  if (p.transferId === null) return 'Saving: asking the phone…';
  if (p.total <= 0) return `Saving: ${fileSize(p.bytes)} so far`;
  const percent = Math.floor((Math.min(p.bytes, p.total) * 100) / p.total);
  const pace = paceText(p.pace, false, nowMs, true);
  return `Saving: ${fileSize(p.bytes)} of ${fileSize(p.total)} (${percent}%)` + (pace === null ? '' : ` · ${pace}`);
}
(globalThis as Record<string, unknown>).saveProgressText = saveProgressText;

/** One Save to Mac in flight: which transfer it is, and what the phone has reported of it. */
interface SaveProgress {
  id: string;
  /** B3: what the Transfers list calls it — a media row carries no file name. */
  kind?: 'image' | 'video';
  /** Null until the phone agrees; progress is matched by this, never by the media id. */
  transferId: string | null;
  bytes: number;
  total: number;
  pace: TransferPace;
}

/** `1:04` for a video length. */
function clockOf(ms: number): string {
  const total = Math.round(ms / 1000);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

/**
 * The heading over one day's photos — `Today`, `Yesterday`, `Saturday`, `14 May 2024`.
 *
 * `nowMs` is a parameter rather than a `Date.now()` inside, and that is the whole reason this
 * function is testable at all. `CLAUDE.md`'s worked example for defect 67 is a field whose value
 * the test supplies by hand while the product fills it in from somewhere a test cannot reach — the
 * diagnostic being *what writes this, and is that code in the test's reach?* Here the answer is
 * "the caller", every caller is in this file, and the boundary a test needs to sit either side of
 * is midnight, which is not reachable by waiting.
 *
 * Midnight is local and computed by `setHours(0,0,0,0)`, not by subtracting 86,400,000 — a day is
 * not always 24 hours, and on the two days a year it is not, arithmetic on milliseconds puts
 * yesterday's photos under `Today`.
 */
function dayHeading(dateMs: number, nowMs: number): string {
  const midnight = new Date(nowMs);
  midnight.setHours(0, 0, 0, 0);
  const startOfToday = midnight.getTime();
  const startOfYesterday = new Date(startOfToday - 1).setHours(0, 0, 0, 0);

  if (dateMs >= startOfToday) return 'Today';
  if (dateMs >= startOfYesterday) return 'Yesterday';

  // Inside the last week, a weekday name is what a person actually holds in their head. Beyond it,
  // a weekday is ambiguous and a date is not.
  const sixDaysBack = new Date(startOfToday);
  sixDaysBack.setDate(sixDaysBack.getDate() - 6);
  if (dateMs >= sixDaysBack.getTime()) {
    return new Date(dateMs).toLocaleDateString([], { weekday: 'long' });
  }

  const then = new Date(dateMs);
  return then.toLocaleDateString([], {
    day: 'numeric',
    month: 'long',
    // The year only when it is not this one — "14 May 2024" in the design, "14 May" this year.
    ...(then.getFullYear() === new Date(nowMs).getFullYear() ? {} : { year: 'numeric' }),
  });
}

/**
 * The items, cut into the day-groups the design draws, **in the order they arrived**.
 *
 * It does not sort. `media.list` already returns `date DESC, id DESC` and the pager's whole
 * correctness argument rests on that ordering being the phone's; re-sorting here would put a second
 * expression of the same rule in a second place, which is the mistake `CLAUDE.md` names as the one
 * that makes a test assert a copy. A group therefore closes as soon as the heading changes, and a
 * day that appears twice in the stream would draw twice — which is a visible defect report rather
 * than a silently repaired one.
 */
function groupByDay(
  items: readonly MediaItemRow[],
  nowMs: number,
): Array<{ heading: string; items: MediaItemRow[] }> {
  const groups: Array<{ heading: string; items: MediaItemRow[] }> = [];
  for (const item of items) {
    const heading = dayHeading(item.dateMs, nowMs);
    const open = groups[groups.length - 1];
    if (open && open.heading === heading) open.items.push(item);
    else groups.push({ heading, items: [item] });
  }
  return groups;
}

/** One tile's thumbnail. A function of its own so a full draw and an in-place fill make the same image. */
function thumbImage(data: string): HTMLElement {
  const img = document.createElement('img');
  img.className = 'photos-thumb';
  img.src = `data:image/jpeg;base64,${data}`;
  img.alt = '';
  return img;
}

/**
 * ### Defect 89 — the duplicate album names, measured and then *not* worked around
 *
 * The rail on this handset draws **150 albums**, among them two rows both reading *WhatsApp
 * Images* (500 items and 5,781), three *WhatsApp Video*, four *WhatsApp Documents*, and names like
 * `1389444597` and `1650884749188`.
 *
 * Measured on the device rather than guessed at. `bucket_display_name` is the **leaf directory name
 * only**, so two different directories collide the moment their last segment matches:
 *
 * ```
 * bucket_id=-1829889111  Android/media/com.whatsapp/WhatsApp/Media/WhatsApp Images/
 * bucket_id=318896427    Android/media/com.whatsapp/WhatsApp/Media/WhatsApp Images/
 * bucket_id=278607672    WhatsApp/Media/WhatsApp Images/          ← the pre-scoped-storage location
 * bucket_id=1432227631   Android/.Trash/com.sec.android.gallery3d/…/WhatsApp Images/
 * ```
 *
 * **The fourth one is Samsung Gallery's trash**, and it is the real finding: this pane is showing
 * somebody their deleted photographs as an ordinary album. It is not flagged `is_trashed` either —
 * that column returns nothing on this device, because Samsung Gallery moves files into its own
 * `.Trash` directory rather than using `MediaStore`'s trash. Only the path separates them.
 *
 * The numeric names are the same class of thing and are **not ours to fix**: they are real
 * directories some app created and named with a Unix timestamp. `CLAUDE.md`'s package-id rule
 * covers a package id appearing where a sentence belongs; a folder's own name is not that, and
 * prettifying it would invent a name for a place the user can navigate to.
 *
 * ### Two disambiguators were built here and both were removed, which is the part worth keeping
 *
 * The first appended the item count. It drew `Instagram / 34 / 34 items` — the same number twice,
 * three lines deep — because **the count is already the row's own second column**. True, and it
 * added nothing.
 *
 * The second appended `newestMs` as *Latest 4 Sep 2026*. On the real data **both** WhatsApp Images
 * rows carry the same latest date, so it disambiguated nothing and truncated to
 * `WhatsApp · Latest Sep 4, …` in a 188px rail.
 *
 * Both were found by looking at the running app, not by a test — and each was a true sentence that
 * did not answer the question. So nothing is drawn: the count already differs and is already on the
 * row, which is the whole of what this wire supports. Telling these apart properly needs
 * `relativePath` on `media.buckets`, and hiding the trash bucket needs it too. That is **defect
 * 89**, it is a wire change, and it is recorded rather than half-applied.
 */

/**
 * The label under an album, which is where the package-id rule lands on this pane.
 *
 * A bucket owned by an app carries `packageName` **and** `appName` from the phone. What a person
 * reads is the app name; the package id is never drawn. `AppLabels` on the phone already falls back
 * to the package id when it cannot resolve one, so `appName` is always present when
 * `packageName` is — this function does not need to reconstruct that fallback and must not invent
 * a different one.
 */
function albumSource(bucket: MediaBucketRow): string {
  const app = bucket.appName ?? '';
  // Feedback round 1, item 3: *WhatsApp Images* over *WhatsApp* says the app twice. When the album's
  // own name already names the app, the line adds nothing and is not drawn.
  if (app && bucket.bucketName.toLocaleLowerCase().includes(app.toLocaleLowerCase())) return '';
  return app;
}

/**
 * **Defect 89's second half: albums that share a name, told apart by where they are.** For every name
 * that appears on more than one album, each such album gets the **shortest tail of its parent folder
 * path that no other album with that name shares** — `WhatsApp/Media` against `com.whatsapp/WhatsApp/Media`,
 * never the whole path when a segment will do. A unique name gets nothing (the row is already clear),
 * and an album with no path (an older phone) gets nothing rather than a guess. The two earlier attempts
 * (the count, the latest date) are recorded above; this is the one the path makes possible.
 */
function albumPlaces(albums: MediaBucketRow[]): Map<string, string> {
  const out = new Map<string, string>();
  const byName = new Map<string, MediaBucketRow[]>();
  for (const a of albums) byName.set(a.bucketName, [...(byName.get(a.bucketName) ?? []), a]);
  for (const group of byName.values()) {
    const withPath = group.filter((a) => a.relativePath);
    if (group.length < 2 || withPath.length < 2) continue;
    const parents = new Map(withPath.map((a) => {
      const segs = a.relativePath!.replace(/\/+$/, '').split('/').filter(Boolean);
      return [a.bucketId, segs.slice(0, -1)] as const;
    }));
    for (const a of withPath) {
      const mine = parents.get(a.bucketId)!;
      // At the top of storage (`Pictures/`) there is no parent to name — measured, three groups.
      let label = mine.length === 0 ? 'Top of storage' : mine.join('/');
      for (let k = 1; k <= mine.length; k += 1) {
        const tail = mine.slice(-k).join('/');
        // Only albums on a different path compete for the tail; a same-path sibling is told apart by its profile below.
        const clash = withPath.some((o) => o.relativePath !== a.relativePath && parents.get(o.bucketId)!.slice(-k).join('/') === tail);
        if (!clash) { label = tail; break; }
      }
      // An identical path on two Android users (measured: /storage/emulated/0 and /95, five pairs) is
      // separated by the profile, the one thing that differs. No app name is guessed for the profile.
      const samePath = withPath.some((o) => o !== a && o.relativePath === a.relativePath);
      // The profile leads (feedback round 1, item 3): it is the only part that separates the pair, and at
      // the end it was the part the rail's ellipsis cut off. The full path is the line's tooltip.
      if (samePath) label = `${a.profileUserId ? 'Other profile' : 'Main profile'} · ${label}`;
      out.set(a.bucketId, label);
    }
  }
  return out;
}

/**
 * The id of the synthetic first album.
 *
 * `media.list` with no `bucketId` already returns every bucket merged under one ordering, so "All
 * photos" costs nothing on the wire and is what the design canvas puts at the top of the rail. It
 * is also the better default than "whichever bucket holds the newest file", which on this handset
 * opened the pane on `Download`.
 */
const ALL_PHOTOS = '__all__';

class PhotosView {
  private albums: MediaBucketRow[] = [];
  private items: MediaItemRow[] = [];
  private thumbs = new Map<string, string>();
  private selectedAlbum: string | null = null;
  private selectedItem: string | null = null;
  /**
   * What the tile region draws right now, when it draws the plain grid — so a page can be appended,
   * a thumbnail dropped into its tile and a selection moved, without rebuilding every tile.
   *
   * Measured before it existed (overnight UI harness, 2026-10-06, synthetic 6,000-photo roll on this
   * Mac): each page rebuilt every tile already drawn, twice — once for the page and once when its
   * thumbnails arrived — and the 31st page cost 417 ms with a 336 ms main-thread block, growing
   * linearly with the scroll. `null` whenever the region holds anything else (a failure, the empty
   * state), which sends every caller back to the full draw.
   */
  private drawn: {
    album: string | null;
    count: number;
    /** The `nowMs` the headings were computed against, reused so an append cannot straddle midnight. */
    nowMs: number;
    lastHeading: string | null;
    lastGrid: HTMLElement | null;
    tiles: Map<string, HTMLElement>;
  } | null = null;
  private hasMore = false;
  private loading = false;

  /** Ids `media.list` returned that this pane already held. Must stay 0; see [loadMore]. */
  private repeats = 0;
  private failure: { reason: string; fixHint?: string } | null = null;
  private connected = true;

  /** True when the phone advertises `photos` — all four verbs and a served bulk channel. */
  private advertised = false;
  /** The phone's `limited` sentence for `photos`, or null when access is whole (defect 139). */
  private limitedReason: string | null = null;

  /** The id currently being pulled at full size, so the button can say so and not be pressed twice. */
  private pulling: string | null = null;

  /** Where the last pull landed, for the one line that tells the user their file exists. */
  private lastPull: { path: string; bytes: number; elapsedMs: number; verified?: boolean } | null = null;
  /** What the last finished save says about its speed (`paceFinishedText`), drawn after where it went. */
  private lastPullPace: string | null = null;

  /**
   * The save in flight, matched to the phone's `fs.transfer.progress` by its own `transferId`. A
   * preview fetch of the same photo is a different transfer and never moves it.
   */
  private saveProgress: SaveProgress | null = null;
  /**
   * B10, B3: the save in flight as a read-only row for the Files pane's Transfers list, in this pane's
   * own words ([saveProgressText]); null when no save is moving. Set by `renderer.ts`; read-only because
   * a save has no cancel.
   */
  onSaveChanged:
    | ((row: { key: string; origin: 'photos'; name: string; waiting: false; text: string; tone: string; bar: { value: number; max: number } | null } | null) => void)
    | null = null;
  /** The clock and the once-a-second redraw, as fields so `photosView.test.ts` can drive both. */
  clock: () => number = () => Date.now();
  every: (run: () => void, ms: number) => unknown = (run, ms) => {
    const handle = setInterval(run, ms);
    (handle as unknown as { unref?: () => void }).unref?.();
    return handle;
  };
  stopEvery: (handle: unknown) => void = (handle) => clearInterval(handle as ReturnType<typeof setInterval>);

  /** 512 px previews by id. `null` means the phone answered that it has none. */
  private preview512 = new Map<string, string | null>();
  /** The 512 preview's decoded size — the first reading that carries the photo's rotation. */
  private previewShape = new Map<string, { w: number; h: number }>();
  private previewAsked = new Set<string>();

  /** Full-size bytes fetched for viewing, by media id. Never the receive folder — see mediaPreview.ts. */
  private originals = new Map<string, OriginalState>();
  private originalTimer: ReturnType<typeof setTimeout> | null = null;
  /** One original at a time: one bulk socket per file is the protocol's own shape. */
  private originalInFlight: string | null = null;

  /**
   * Every selected photo, beside [selectedItem] — the one the detail card and the viewer describe
   * (feedback round 1, item 5). One photo selected is a set of one; the rule is `shared/selection.ts`.
   */
  private selectedIds = new Set<string>();
  private selectionAnchor: string | null = null;
  /** Originals waiting to be fetched for a multi-photo drag, one at a time. */
  private fetchQueue: string[] = [];
  /** A multi-photo save in progress, so the card can say how far it is. */
  private saving: { done: number; total: number } | null = null;
  /** Save was pressed for more than [SAVE_CONFIRM_ABOVE] photos and the card is asking. Any change of selection drops it. */
  private saveAsk = false;
  /** What the last refused drag needs the person to know, until the selection changes. */
  private dragNote: string | null = null;

  /** The media id the last finished save was for, so the viewer says *Saved* only for that photo. */
  private lastPullId: string | null = null;
  /**
   * Defect 255: the last refused save (or Reveal in Finder), for the photo it was refused on. Drawn
   * where the saved line goes, in the phone's own words. The preview's *did not load* line is about a
   * different fetch: a save can be refused when the preview loaded, and the other way round.
   */
  private lastSaveRefusal: { id: string; text: string } | null = null;
  /**
   * The last Save N's refusals, keyed to the selection it saved, so the line is drawn over that
   * selection and no other (the defect-254 rule, for the batch).
   */
  private lastBatch: { key: string; total: number; refused: string[] } | null = null;

  /**
   * The full-window viewer (feedback round 1, item 4), or null when closed. It shows
   * [selectedItem]: moving through it moves the selection, so the side panel always describes the
   * photo on screen.
   */
  private viewer: {
    root: HTMLElement;
    picture: HTMLElement;
    img: HTMLImageElement;
    video: HTMLVideoElement | null;
    videoId: string | null;
    title: HTMLElement;
    caption: HTMLElement;
    /** Defect 255: a refused save, said in the viewer. The caption is about resolution; this is about the save. */
    refused: HTMLElement;
    action: HTMLButtonElement;
    save: HTMLButtonElement;
    prev: HTMLButtonElement;
    next: HTMLButtonElement;
    returnTo: string | null;
  } | null = null;
  /** A held arrow key defers the 512 px ask until it stops — see [stepViewer]. */
  private viewerSettle: ReturnType<typeof setTimeout> | null = null;

  /**
   * The stage for the selected item, **kept across redraws**. Removing a `<video>` from the
   * document pauses it, so a redraw that rebuilt the stage would stop a playing video on every
   * progress tick. It is rebuilt only when the selection changes.
   */
  private stage: {
    id: string;
    root: HTMLElement;
    frame: HTMLElement;
    img: HTMLImageElement;
    video: HTMLVideoElement | null;
    caption: HTMLElement;
    action: HTMLButtonElement;
  } | null = null;

  constructor(
    private readonly bridge: PhotosBridge,
    private readonly card: HTMLElement,
    private readonly banner: HTMLElement,
    private readonly note: HTMLElement,
    private readonly rail: HTMLElement,
    private readonly tiles: HTMLElement,
    private readonly detail: HTMLElement,
  ) {
    this.tiles.addEventListener('scroll', () => {
      // Three conditions, and the third is the one whose absence made this load forever. A grid
      // shorter than its own viewport satisfies "near the bottom" permanently — `0 + clientHeight
      // >= scrollHeight - 400` is true the moment the pane opens — so the first version fetched
      // page after page with `scrollTop` still at 0, and 240 tiles became 360 while nobody
      // touched it. A scroll trigger has to require something to scroll.
      if (!this.hasMore || this.loading) return;
      if (this.tiles.scrollHeight <= this.tiles.clientHeight) return;
      const nearBottom =
        this.tiles.scrollTop + this.tiles.clientHeight >= this.tiles.scrollHeight - 400;
      if (nearBottom) void this.loadMore();
    });
    // The rail's width follows the window now (feedback round 1, item 3), so which names are clipped
    // changes without a re-render. Absent in the DOM double, which has no layout to observe.
    if (typeof ResizeObserver !== 'undefined') {
      new ResizeObserver(() => this.titleClippedAlbums()).observe(this.rail);
    }
  }

  /**
   * Called by the renderer whenever the phone's capability set changes.
   *
   * Only redraws — it never refetches. The three read verbs answer whether or not `photos` is
   * advertised, so a capability change alters what the pane *says about itself*, not what it holds.
   */
  /**
   * Whether the link is up, from the same status that sets the capability (renderer.ts).
   *
   * Only the banner reads it: a failed album fetch with the link down is the link, not the phone
   * refusing, and must not be headed *the phone is not sharing its photos*. Starts `true` so a pane
   * told nothing words its failures exactly as it always did.
   */
  setConnected(connected: boolean): void {
    if (this.connected === connected) return;
    this.connected = connected;
    this.render();
  }

  setAdvertised(advertised: boolean, limitedReason: string | null = null): void {
    if (this.advertised === advertised && this.limitedReason === limitedReason) return;
    this.advertised = advertised;
    this.limitedReason = limitedReason;
    this.render();
  }

  /** Loads albums, then the first page of the biggest one. Safe to call again. */
  async refresh(): Promise<void> {
    const result = await this.bridge.mediaBuckets();
    if (!result.ok) {
      this.failure = { reason: result.reason ?? 'The phone did not answer.', fixHint: result.fixHint };
      this.albums = [];
      this.items = [];
      this.everLoaded = false;
      this.render();
      return;
    }
    this.failure = null;
    this.albums = PhotosView.albumsFrom(result.data ?? []);
    if (this.selectedAlbum === null && this.albums.length) this.selectedAlbum = ALL_PHOTOS;
    this.render();
    await this.loadAlbum();
    this.everLoaded = this.failure === null;
  }

  private static albumsFrom(buckets: MediaBucketRow[]): MediaBucketRow[] {
    const total = buckets.reduce((sum, one) => sum + one.count, 0);
    return buckets.length
      ? [
          {
            bucketId: ALL_PHOTOS,
            bucketName: 'All photos',
            count: total,
            newestMs: buckets[0]?.newestMs ?? 0,
            coverId: buckets[0]?.coverId ?? '',
          },
          ...buckets,
        ]
      : [];
  }

  /** True once a full load has succeeded; until then a return is a full load. */
  private everLoaded = false;
  private lastAskedAtMs: number | null = null;
  private newestInFlight: Promise<void> | null = null;

  /**
   * The pane was returned to — routed to, the window refocused or shown, or the link came back.
   *
   * Measured on hardware 2026-10-10 before this existed: a photo taken while the pane stayed open
   * never appeared, and leaving and returning showed it only by reloading the whole grid. Now the
   * first page of the album is asked for and merged on top (`shared/returnRefresh.ts`), so new
   * photos appear first and someone scrolled down keeps their place.
   */
  async onReturn(trigger: ReturnTrigger, nowMs = Date.now()): Promise<void> {
    const inFlight = this.newestInFlight !== null || this.loading;
    if (!shouldRefreshOnReturn({ trigger, nowMs, lastAskedAtMs: this.lastAskedAtMs, inFlight })) return;
    this.lastAskedAtMs = nowMs;
    if (!this.everLoaded) {
      await this.refresh();
      return;
    }
    this.newestInFlight = this.refreshNewest().finally(() => {
      this.newestInFlight = null;
    });
    await this.newestInFlight;
  }

  private async refreshNewest(): Promise<void> {
    const album = this.selectedAlbum;
    if (album === null) return;
    const [buckets, page] = await Promise.all([
      this.bridge.mediaBuckets(),
      this.bridge.mediaList({ ...(album === ALL_PHOTOS ? {} : { bucketId: album }), limit: PHOTOS_PAGE }),
    ]);
    // The person moved to another album while this was asked: what came back describes a list no
    // longer on screen.
    if (album !== this.selectedAlbum) return;
    if (buckets.ok) this.albums = PhotosView.albumsFrom(buckets.data ?? []);
    if (!page.ok || !page.data) {
      // A background check that failed leaves what is shown alone; the next return asks again.
      this.renderRail();
      return;
    }
    const merge = mergeFirstPage(this.items, page.data.items, page.data.hasMore, (one) => one.id);
    if (merge.reset) {
      await this.loadAlbum();
      return;
    }
    if (merge.added === 0 && merge.removed === 0) {
      this.renderRail();
      return;
    }
    const anchor = this.scrollAnchor();
    const held = new Set(this.items.map((one) => one.id));
    this.items = merge.items;
    if (!page.data.hasMore) this.hasMore = false;
    if (this.selectedItem !== null && !this.items.some((one) => one.id === this.selectedItem)) this.selectedItem = null;
    for (const id of [...this.selectedIds]) if (!this.items.some((one) => one.id === id)) this.selectedIds.delete(id);
    this.render();
    this.restoreAnchor(anchor);
    await this.fillThumbs(page.data.items.filter((one) => !held.has(one.id)).map((one) => one.id));
  }

  /**
   * Where the reader is: the first tile at the top of the grid and its offset, or `top` when the
   * grid is scrolled to the top — then new items should simply appear there.
   */
  private scrollAnchor(): { kind: 'top' } | { kind: 'tile'; id: string; offset: number } {
    if (this.tiles.scrollTop <= 0 || typeof this.tiles.getBoundingClientRect !== 'function') return { kind: 'top' };
    const box = this.tiles.getBoundingClientRect();
    for (const [id, tile] of this.drawn?.tiles ?? []) {
      const r = tile.getBoundingClientRect();
      if (r.bottom > box.top) return { kind: 'tile', id, offset: r.top - box.top };
    }
    return { kind: 'top' };
  }

  private restoreAnchor(anchor: { kind: 'top' } | { kind: 'tile'; id: string; offset: number }): void {
    if (anchor.kind === 'top') {
      this.tiles.scrollTop = 0;
      return;
    }
    const tile = this.drawn?.tiles.get(anchor.id);
    if (!tile) return;
    const box = this.tiles.getBoundingClientRect();
    this.tiles.scrollTop += tile.getBoundingClientRect().top - box.top - anchor.offset;
  }

  private async loadAlbum(): Promise<void> {
    this.items = [];
    this.selectedItem = null;
    this.selectedIds = new Set();
    this.selectionAnchor = null;
    this.fetchQueue = [];
    this.dragNote = null;
    this.hasMore = false;
    await this.loadMore();
  }

  private async loadMore(): Promise<void> {
    if (this.loading || this.selectedAlbum === null) return;
    if (this.items.length > 0 && !this.hasMore) return;
    this.loading = true;

    // The cursor is the last item received, echoed back untouched. Rounding it, or rebuilding it
    // from anything but the row the phone sent, is how a page boundary starts skipping the rows
    // that share a second with it — which on a camera roll is a burst, and certain rather than
    // unlucky.
    const last = this.items[this.items.length - 1];
    let page = { items: [] as MediaItemRow[], hasMore: false };
    let fresh: MediaItemRow[] = [];
    try {
      const result = await this.bridge.mediaList({
        ...(this.selectedAlbum === ALL_PHOTOS ? {} : { bucketId: this.selectedAlbum }),
        limit: PHOTOS_PAGE,
        ...(last ? { before: last.dateMs, beforeId: last.id } : {}),
      });
      if (!result.ok) {
        this.failure = {
          reason: result.reason ?? 'The phone did not answer.',
          fixHint: result.fixHint,
        };
        this.render();
        return;
      }
      page = result.data ?? { items: [], hasMore: false };

      // The duplicates are counted, not silently dropped. The first version cleared `loading`
      // before appending, so a scroll arriving in that window started a second fetch **with the
      // same cursor** and the page came back twice — 360 tiles carrying 248 distinct photos. The
      // race is fixed below by clearing the flag in `finally`; this stays because a repeat is
      // exactly what a broken cursor looks like, and a pane that de-duplicated in silence would
      // hide it. A count that never moves is the evidence; a count that moves is a defect report.
      const known = new Set(this.items.map((one) => one.id));
      fresh = page.items.filter((one) => !known.has(one.id));
      this.repeats += page.items.length - fresh.length;
      if (this.repeats > 0) {
        console.warn(
          `[photos] media.list returned ${page.items.length - fresh.length} ids already held ` +
            `(${this.repeats} since launch, ${this.items.length + fresh.length} distinct drawn)`,
        );
      }
      this.items = this.items.concat(fresh);
      this.hasMore = page.hasMore;
    } finally {
      // After the state is updated, never before it: the window between "no longer loading" and
      // "the page is in `items`" is where the duplicate fetch above came from.
      this.loading = false;
    }
    if (this.appendPage(fresh)) {
      this.renderBanner();
      this.renderRail();
      this.renderDetail();
    } else {
      this.render();
    }
    await this.fillThumbs(page.items.map((one) => one.id));
  }

  private async fillThumbs(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    const result = await this.bridge.mediaThumbs({ ids, maxEdge: 256 });
    if (!result.ok) return;
    let selectedArrived = false;
    for (const [id, data] of result.data ?? []) {
      this.thumbs.set(id, data);
      if (this.drawn) this.applyThumb(id, data);
      if (id === this.selectedItem) selectedArrived = true;
    }
    // In place when the grid is drawn; a full draw only when it is not (a failure, the empty state).
    if (!this.drawn) this.render();
    else if (selectedArrived) this.renderDetail();
  }

  private render(): void {
    this.renderBanner();
    this.renderRail();
    this.renderTiles();
    this.renderDetail();
  }

  /**
   * The banner, which carries the two states this pane can be in and never blurs them.
   *
   * A refusal from the phone replaces the grid; the partial notice sits above a working one.
   */
  /**
   * The banner, which carries the two states this pane can be in and never blurs them.
   *
   * A refusal from the phone replaces the grid; the partial notice sits above a working one. Both
   * are **compact** state blocks now (D67) rather than `photos-banner`, which was five rules and
   * its own headline/detail/fix typography — one of six private vocabularies for the same facts.
   * Compact because this is a full-width notice above a working pane, not an empty region.
   *
   * The tones come from the component: `permission` and `partial` are both amber, which is the
   * approved map — the phone refusing and the feature arriving in halves are both *a real
   * limitation the user may be able to act on*, and neither is a failure.
   */
  private renderBanner(): void {
    this.banner.replaceChildren();
    const failure = this.failure;
    if (failure && !this.connected) {
      // The link is down: say that, in the words Camera uses for the same state. The phone has not
      // refused anything, and "not sharing" would send someone to its permission settings for nothing.
      this.banner.hidden = false;
      this.banner.appendChild(
        stateBlock({
          kind: 'blocked',
          headline: 'Your phone is not connected',
          body: ['Photos come from your phone, so they appear here again when it reconnects.'],
          compact: true,
        }),
      );
      return;
    }
    if (failure) {
      this.banner.hidden = false;
      this.banner.appendChild(
        stateBlock({
          kind: 'permission',
          headline: 'The phone is not sharing its photos',
          // The phone's own sentences, verbatim and unjoined — see `stateBlock`'s `body`.
          body: [failure.reason, ...(failure.fixHint ? [failure.fixHint] : [])],
          compact: true,
        }),
      );
      return;
    }
    const notice = accessNotice(this.advertised, this.limitedReason);
    if (!notice) {
      // Full capability: no banner at all. The pane says nothing about itself because there is
      // nothing left to explain.
      this.banner.hidden = true;
      return;
    }
    this.banner.hidden = false;
    this.banner.appendChild(
      stateBlock({ kind: 'partial', headline: notice.headline, body: notice.detail, compact: true }),
    );
  }

  private renderRail(): void {
    this.rail.textContent = '';
    const places = albumPlaces(this.albums);
    for (const album of this.albums) {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = `photos-album${album.bucketId === this.selectedAlbum ? ' on' : ''}`;
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', String(album.bucketId === this.selectedAlbum));

      const name = photoLine('photos-album-name', album.bucketName);
      const count = photoLine('photos-album-count', albumCount(album.count));
      row.appendChild(name);
      row.appendChild(count);

      const source = albumSource(album);
      if (source) row.appendChild(photoLine('photos-album-source', source));
      const place = places.get(album.bucketId);
      if (place) {
        const line = photoLine('photos-album-source', place);
        line.title = album.relativePath ?? place;
        row.appendChild(line);
      }

      row.dataset.albumName = album.bucketName;
      row.addEventListener('click', () => {
        if (this.selectedAlbum === album.bucketId) return;
        this.selectedAlbum = album.bucketId;
        this.render();
        void this.loadAlbum();
      });
      this.rail.appendChild(row);
    }
    this.titleClippedAlbums();
  }

  /**
   * The full name as a tooltip on any album name the rail still clips (feedback round 1, item 3) —
   * after layout, and again whenever the rail changes width, because the clipping is a fact about the
   * width and a tooltip set while narrow must not outlive it.
   */
  private titleClippedAlbums(): void {
    for (const row of Array.from(this.rail.querySelectorAll<HTMLElement>('.photos-album'))) {
      const name = row.querySelector<HTMLElement>('.photos-album-name');
      if (name) titleWhenClipped(name, row.dataset.albumName ?? name.textContent ?? '');
    }
  }

  private renderTiles(): void {
    this.tiles.textContent = '';
    this.drawn = null;
    if (this.failure) return;

    if (this.items.length === 0) {
      // The design's own empty state, kept rather than replaced by the generic nothing-here card:
      // an album with no photos is a different sentence from a pane with no feature.
      const empty = document.createElement('div');
      empty.className = 'photos-empty';
      empty.appendChild(photoLine('photos-empty-headline', 'Nothing in this album'));
      empty.appendChild(
        photoLine(
          'photos-empty-detail',
          this.loading
            ? 'Asking the phone…'
            : 'Photos you add on your phone appear here the next time this pane is opened.',
        ),
      );
      this.tiles.appendChild(empty);
      return;
    }

    // One `Date.now()` for the whole render, so a grid that happens to be drawn across midnight
    // cannot put its first rows under `Today` and its last under `Yesterday`.
    const nowMs = Date.now();
    this.drawn = { album: this.selectedAlbum, count: 0, nowMs, lastHeading: null, lastGrid: null, tiles: new Map() };
    this.drawGroups(this.items);
  }

  /**
   * Draws `items` after whatever the grid already holds. The first run joins the last drawn day when
   * its heading matches — `groupByDay` groups consecutive runs, so this is exactly the grouping a
   * full draw of all the items would make (`photosView.test.ts` compares the two).
   */
  private drawGroups(items: MediaItemRow[]): void {
    const drawn = this.drawn;
    if (!drawn) return;
    for (const group of groupByDay(items, drawn.nowMs)) {
      let grid = group.heading === drawn.lastHeading ? drawn.lastGrid : null;
      if (!grid) {
        const section = document.createElement('div');
        section.className = 'photos-group';
        section.appendChild(photoLine('photos-group-title', group.heading));

        grid = document.createElement('div');
        grid.className = 'photos-grid';
        grid.setAttribute('role', 'grid');
        grid.setAttribute('aria-label', group.heading);
        section.appendChild(grid);
        this.tiles.appendChild(section);
        drawn.lastHeading = group.heading;
        drawn.lastGrid = grid;
      }
      for (const item of group.items) {
        const tile = this.tileFor(item);
        drawn.tiles.set(item.id, tile);
        grid.appendChild(tile);
      }
      drawn.count += group.items.length;
    }
  }

  /**
   * A fresh page, appended to the grid in place. False — and nothing drawn — unless the grid on
   * screen is exactly the items before this page, for this album; the caller then draws in full.
   */
  private appendPage(fresh: MediaItemRow[]): boolean {
    const drawn = this.drawn;
    if (!drawn || this.failure || drawn.album !== this.selectedAlbum) return false;
    if (drawn.count !== this.items.length - fresh.length || drawn.count === 0) return false;
    this.drawGroups(fresh);
    return true;
  }

  /** A thumbnail into the tile already drawn for it, replacing its placeholder or older image. */
  private applyThumb(id: string, data: string): void {
    const tile = this.drawn?.tiles.get(id);
    if (!tile) return;
    for (const old of Array.from(tile.children)) {
      const cls = (old as HTMLElement).className;
      if (cls === 'photos-thumb' || cls === 'photos-thumb-pending') old.remove();
    }
    tile.prepend(thumbImage(data));
  }

  /** One tile. Extracted so the grouping loop above reads as grouping and nothing else. */
  private tileFor(item: MediaItemRow): HTMLElement {
    {
      const tile = document.createElement('button');
      tile.type = 'button';
      tile.className = `photos-tile${this.selectedIds.has(item.id) ? ' on' : ''}`;
      tile.setAttribute('aria-selected', String(this.selectedIds.has(item.id)));
      tile.setAttribute('role', 'gridcell');
      // A stable handle on the tile, so a check can count distinct photos rather than distinct
      // aria-labels. Two photos of the same size taken in the same second share a label and are
      // not the same photo — a driving rule this repo already carries, applied to its own UI.
      tile.dataset.id = item.id;
      tile.setAttribute(
        'aria-label',
        `${item.kind === 'video' ? 'Video' : 'Photo'}, ${itemSummary(item)}`,
      );

      const data = this.thumbs.get(item.id);
      if (data) {
        tile.appendChild(thumbImage(data));
      } else {
        tile.appendChild(photoLine('photos-thumb-pending', ''));
      }

      if (item.kind === 'video') {
        const badge = photoLine('photos-tile-badge', item.durationMs ? clockOf(item.durationMs) : 'Video');
        tile.appendChild(badge);
      }

      tile.addEventListener('click', (event) => this.clickTile(item, event as MouseEvent));
      // Feedback round 1, item 4: double-click, Space or Return opens the viewer, as in Photos and
      // Finder. A single click stays a selection, which Shift- and Cmd-click need it to be.
      tile.addEventListener('dblclick', () => this.openViewer(item.id));
      tile.addEventListener('keydown', (event) => {
        const key = (event as KeyboardEvent).key;
        const k = event as KeyboardEvent;
        if ((k.metaKey || k.ctrlKey) && !k.altKey && key.toLowerCase() === 'a') {
          // Before the page's own ⌘A, which selects every label in the window (item 5).
          event.preventDefault();
          this.selectAll();
          return;
        }
        if (key !== ' ' && key !== 'Enter') return;
        event.preventDefault();
        this.openViewer(item.id);
      });
      // Drag to Finder (item 5): only what is already on this Mac, by media id — see [dragOut].
      tile.draggable = true;
      tile.addEventListener('dragstart', (event) => this.dragOut(item, event as DragEvent));
      return tile;
    }
  }

  /**
   * Selects [item]: the highlight moves between two tiles (the grid is not rebuilt for a click), the
   * side panel follows, and the preview fetch starts — unless [settle] is false, which a held arrow
   * key in the viewer uses so that it does not ask for a preview of every photo it passes.
   */
  private select(item: MediaItemRow, settle = true): void {
    this.applySelection({ ids: [item.id], anchor: item.id, current: item.id }, settle);
  }

  /** A click on a tile: plain, ⇧ or ⌘ — the rule is `shared/selection.ts`, shared with Files. */
  private clickTile(item: MediaItemRow, event: MouseEvent): void {
    const order = this.items.map((one) => one.id);
    this.applySelection(
      selectionAfterClick(
        { ids: order.filter((id) => this.selectedIds.has(id)), anchor: this.selectionAnchor, current: this.selectedItem },
        item.id,
        order,
        { extend: event.shiftKey === true, toggle: event.metaKey === true || event.ctrlKey === true },
      ),
    );
  }

  /** ⌘A and Edit ▸ Select All: every **loaded** photo — the card says when more are on the phone. */
  selectAll(): void {
    if (this.viewer || this.items.length === 0) return;
    this.applySelection(selectionOfAll(this.items.map((one) => one.id)));
  }

  /**
   * Makes [next] the selection: the highlight is repainted on the tiles already drawn (the grid is not
   * rebuilt for a click), the side panel follows, and a single photo starts its preview fetch.
   */
  private applySelection(next: { ids: string[]; anchor: string | null; current: string | null }, settle = true): void {
    this.selectedIds = new Set(next.ids);
    this.selectionAnchor = next.anchor;
    this.selectedItem = next.current;
    this.dragNote = null;
    this.saveAsk = false;
    this.fetchQueue = this.fetchQueue.filter((id) => this.selectedIds.has(id));
    if (this.drawn) {
      for (const [id, tile] of this.drawn.tiles) {
        const on = this.selectedIds.has(id);
        tile.classList.toggle('on', on);
        tile.setAttribute('aria-selected', String(on));
      }
      this.renderDetail();
    } else {
      this.render();
    }
    const current = next.current === null ? null : this.items.find((one) => one.id === next.current);
    if (settle && current && next.ids.length === 1) this.onSelected(current);
    if (next.ids.length > 1) this.prefetchForDrag();
  }

  /** The selected photos, in drawn order. */
  private selectedItems(): MediaItemRow[] {
    return this.items.filter((one) => this.selectedIds.has(one.id));
  }

  /**
   * Fetches the originals a multi-photo drag will need, as soon as the selection is made — Finder will
   * take only a file that exists when the drag begins, the reason Files fetches its selection too.
   * Images under the auto-fetch size only, and only when the selection fits one drag; videos and large
   * files wait for the drag or for Save, which is the person asking.
   */
  private prefetchForDrag(): void {
    const items = this.selectedItems();
    if (items.length > PHOTOS_DRAG_MAX || !this.advertised || !this.bridge.mediaPreviewOriginal) return;
    for (const one of items) {
      if (one.kind === 'image' && one.size <= AUTO_ORIGINAL_MAX) this.queueFetch(one.id);
    }
  }

  private queueFetch(id: string): void {
    const state = this.originals.get(id);
    if (state && state.phase !== 'failed') return;
    if (!this.fetchQueue.includes(id)) this.fetchQueue.push(id);
    this.pumpFetches();
  }

  /** One original at a time; the next starts when the last settles (`loadOriginal`'s finally). */
  private pumpFetches(): void {
    while (this.originalInFlight === null && this.fetchQueue.length > 0) {
      const id = this.fetchQueue.shift()!;
      const item = this.items.find((one) => one.id === id);
      if (!item) continue;
      const state = this.originals.get(id);
      if (state && state.phase !== 'failed') continue;
      void this.loadOriginal(item);
      return;
    }
  }

  /** Whether an original's bytes are on this Mac (whatever this Mac can do with them). */
  private static onThisMac(state: OriginalState | undefined): boolean {
    return !!state && (state.phase === 'ready' || state.phase === 'undecodable' || state.phase === 'unsupported');
  }

  /**
   * A drag to Finder. Dragging a tile outside the selection drags that tile and makes it the selection,
   * as in Files. All-or-nothing: if any original is not on this Mac yet the drag hands Finder nothing,
   * the fetches start, and the card says to drag again — a partial drag is a silent wrong answer.
   */
  private dragOut(item: MediaItemRow, event: DragEvent): void {
    event.preventDefault(); // the native drag is started by main, with real files
    if (!this.selectedIds.has(item.id)) this.select(item);
    const items = this.selectedIds.size > 1 ? this.selectedItems() : [item];
    if (!this.bridge.mediaDrag || !this.advertised) return;
    if (items.length > PHOTOS_DRAG_MAX) {
      this.dragNote = `A drag to Finder takes up to ${PHOTOS_DRAG_MAX} photos at a time. Save to Mac takes any number.`;
      this.renderDetail();
      return;
    }
    const waiting = items.filter((one) => !PhotosView.onThisMac(this.originals.get(one.id)));
    if (waiting.length > 0) {
      for (const one of waiting) this.queueFetch(one.id);
      this.dragNote = `Getting ${waiting.length === 1 ? 'it' : `${waiting.length} of them`} onto this Mac first — drag again when ${waiting.length === 1 ? 'it is' : 'they are'} here.`;
      this.renderDetail();
      return;
    }
    const ids = items.map((one) => one.id);
    void this.bridge.mediaDrag({ ids }).then((result) => {
      if (result.ok) return;
      // The cache let some go (it holds 12). Forget them, fetch them again, and say so.
      for (const id of result.missing ?? []) this.originals.delete(id);
      for (const id of result.missing ?? []) this.queueFetch(id);
      this.dragNote = 'Some of these had to be fetched again — drag again in a moment.';
      this.renderDetail();
    });
  }

  /** Save to Mac for every selected photo, one after another — `pull` runs one at a time. */
  private async saveSelection(): Promise<void> {
    const items = this.selectedItems();
    if (this.saving || items.length === 0) return;
    this.saving = { done: 0, total: items.length };
    this.lastBatch = null;
    const refused: string[] = [];
    try {
      const failedBefore = this.failure;
      for (const one of items) {
        this.renderDetail();
        const outcome = await this.pull(one);
        // Defect 255: one refused photo is about that photo. The rest still save, and the card says
        // how many did not and why, rather than ending on a count that reads as all of them.
        if (outcome.kind === 'refused') refused.push(outcome.reason);
        // A pane-wide failure (the listing itself failed) is still on screen; do not bury it.
        if (this.failure !== failedBefore) break;
        if (this.saving) this.saving = { ...this.saving, done: this.saving.done + 1 };
      }
    } finally {
      this.saving = null;
      this.lastBatch = { key: PhotosView.selectionKey(items), total: items.length, refused };
      this.render();
    }
  }

  private static selectionKey(items: readonly MediaItemRow[]): string {
    return items.map((one) => one.id).sort().join('\n');
  }

  /** Opens the full-window viewer on [id], selecting it first. */
  openViewer(id: string): void {
    const item = this.items.find((one) => one.id === id);
    if (!item) return;
    if (this.selectedItem !== id) this.select(item);
    else this.onSelected(item);
    if (!this.viewer) this.viewer = this.buildViewer(id);
    this.stage?.video?.pause();
    this.renderViewer();
    this.viewer.root.focus();
  }

  /** Closes the viewer and puts focus back on the tile it was showing. */
  closeViewer(): void {
    const viewer = this.viewer;
    if (!viewer) return;
    this.viewer = null;
    if (this.viewerSettle !== null) clearTimeout(this.viewerSettle);
    this.viewerSettle = null;
    if (typeof document !== 'undefined' && document.fullscreenElement === viewer.root) void document.exitFullscreen?.();
    viewer.video?.pause();
    viewer.root.remove();
    const back = this.selectedItem ? this.drawn?.tiles.get(this.selectedItem) : null;
    back?.focus();
  }

  /**
   * ← / →. Stops at the ends rather than wrapping, as Photos does; past the last loaded photo it asks
   * for the next page and steps once it lands. [held] is a repeating key: the selection still moves
   * at once, and the preview is asked for only when the key has been still for a moment.
   */
  private async stepViewer(delta: 1 | -1, held = false): Promise<void> {
    if (!this.viewer || !this.selectedItem) return;
    let next = viewerNeighbour(this.items.map((one) => one.id), this.selectedItem, delta);
    if (next === null && delta === 1 && this.hasMore && !held) {
      await this.loadMore();
      if (!this.viewer || !this.selectedItem) return;
      next = viewerNeighbour(this.items.map((one) => one.id), this.selectedItem, delta);
    }
    const item = next === null ? null : this.items.find((one) => one.id === next);
    if (!item) return;
    if (this.viewerSettle !== null) clearTimeout(this.viewerSettle);
    this.viewerSettle = null;
    this.select(item, !held);
    if (held) {
      this.viewerSettle = setTimeout(() => {
        this.viewerSettle = null;
        if (this.selectedItem === item.id) this.onSelected(item);
      }, VIEWER_SETTLE_MS);
    }
    this.drawn?.tiles.get(item.id)?.scrollIntoView?.({ block: 'nearest' });
    this.renderViewer();
  }

  private buildViewer(id: string): NonNullable<PhotosView['viewer']> {
    const root = document.createElement('div');
    root.className = 'photo-viewer';
    root.id = 'photo-viewer';
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-modal', 'true');
    root.setAttribute('aria-label', 'Photo viewer');
    root.tabIndex = -1;

    const bar = document.createElement('div');
    bar.className = 'photo-viewer-bar';
    const close = viewerButton('photo-viewer-close', 'close', 'Close', 'Close (Esc)');
    close.addEventListener('click', () => this.closeViewer());
    const title = photoLine('photo-viewer-title', '');
    const full = viewerButton('photo-viewer-full', 'fullscreen', 'Full Screen', 'Full Screen (F)');
    full.addEventListener('click', () => this.toggleViewerFullScreen());
    const save = document.createElement('button');
    save.type = 'button';
    save.className = 'button primary-action photo-viewer-save';
    save.id = 'photo-viewer-save';
    save.addEventListener('click', () => {
      const current = this.items.find((one) => one.id === this.selectedItem);
      if (current) void this.pull(current);
    });
    bar.append(close, title, full, save);

    const prev = viewerButton('photo-viewer-nav photo-viewer-prev', 'chevron-left', 'Previous', 'Previous (←)');
    prev.addEventListener('click', () => void this.stepViewer(-1));
    const next = viewerButton('photo-viewer-nav photo-viewer-next', 'chevron-right', 'Next', 'Next (→)');
    next.addEventListener('click', () => void this.stepViewer(1));

    const picture = document.createElement('div');
    picture.className = 'photo-viewer-picture';
    const img = document.createElement('img');
    img.className = 'photo-viewer-media';
    img.alt = '';
    picture.appendChild(img);

    const foot = document.createElement('div');
    foot.className = 'photo-viewer-foot';
    const caption = photoLine('photo-viewer-caption', '');
    caption.setAttribute('aria-live', 'polite');
    const refused = photoLine('photo-viewer-refused', '');
    refused.setAttribute('aria-live', 'polite');
    refused.hidden = true;
    const action = document.createElement('button');
    action.type = 'button';
    action.className = 'button photo-viewer-action';
    action.addEventListener('click', () => {
      const current = this.items.find((one) => one.id === this.selectedItem);
      if (current) this.queueFetch(current.id);
    });
    foot.append(caption, refused, action);

    root.append(bar, prev, picture, next, foot);
    root.addEventListener('keydown', (event) => this.onViewerKey(event as KeyboardEvent, root));

    const host = (typeof document !== 'undefined' && document.body) || this.card;
    host.appendChild(root);
    return { root, picture, img, video: null, videoId: null, title, caption, refused, action, save, prev, next, returnTo: id };
  }

  private onViewerKey(event: KeyboardEvent, root: HTMLElement): void {
    switch (event.key) {
      case 'Escape':
        // In full screen the platform takes Esc first and leaves full screen; this runs only after.
        event.preventDefault();
        this.closeViewer();
        return;
      case ' ':
        if ((event.target as HTMLElement | null)?.tagName === 'BUTTON' || (event.target as HTMLElement | null)?.tagName === 'VIDEO') return;
        event.preventDefault();
        this.closeViewer();
        return;
      case 'ArrowRight':
      case 'ArrowLeft':
        if ((event.target as HTMLElement | null)?.tagName === 'VIDEO') return; // the player seeks
        event.preventDefault();
        void this.stepViewer(event.key === 'ArrowRight' ? 1 : -1, event.repeat === true);
        return;
      case 'f':
      case 'F':
        if (event.metaKey || event.ctrlKey || event.altKey) return;
        event.preventDefault();
        this.toggleViewerFullScreen();
        return;
      case 'Tab': {
        // Focus stays inside the viewer while it is open (aria-modal).
        const stops = Array.from(root.querySelectorAll<HTMLElement>('button:not([disabled]):not([hidden]), video'));
        if (stops.length === 0) return;
        const at = stops.indexOf(document.activeElement as HTMLElement);
        const to = event.shiftKey ? (at <= 0 ? stops.length - 1 : at - 1) : (at === stops.length - 1 ? 0 : at + 1);
        event.preventDefault();
        stops[to]!.focus();
        return;
      }
    }
  }

  private toggleViewerFullScreen(): void {
    const root = this.viewer?.root;
    if (!root || typeof document === 'undefined') return;
    if (document.fullscreenElement === root) void document.exitFullscreen?.();
    else void root.requestFullscreen?.();
  }

  /** Brings the open viewer in line with the selection and what is known about it. */
  private renderViewer(): void {
    const viewer = this.viewer;
    if (!viewer) return;
    const index = this.items.findIndex((one) => one.id === this.selectedItem);
    const item = index < 0 ? null : this.items[index]!;
    if (!item || this.failure) {
      // The album changed under it, or the pane failed: the pane's own state says what happened.
      this.closeViewer();
      return;
    }
    const { view, src, videoUrl } = this.stageSource(item);

    if (videoUrl && viewer.videoId !== item.id) {
      viewer.video?.remove();
      const video = document.createElement('video');
      video.className = 'photo-viewer-media';
      video.controls = true;
      video.preload = 'metadata';
      video.playsInline = true;
      video.src = videoUrl;
      viewer.picture.appendChild(video);
      viewer.video = video;
      viewer.videoId = item.id;
    }
    if (!videoUrl && viewer.video) {
      viewer.video.pause();
      viewer.video.remove();
      viewer.video = null;
      viewer.videoId = null;
    }
    viewer.img.hidden = viewer.video !== null || src === '';
    if (!viewer.img.hidden && viewer.img.getAttribute('src') !== src) viewer.img.setAttribute('src', src);
    viewer.img.alt = `${item.kind === 'video' ? 'Video' : 'Photo'}, ${itemSummary(item)}`;
    viewer.picture.dataset.show = view.show;

    viewer.title.textContent = viewerTitle(index, this.items.length, this.hasMore, item);
    viewer.caption.textContent = view.caption;
    viewer.caption.dataset.tone = view.tone;
    viewer.action.hidden = view.action === null;
    if (view.action) viewer.action.textContent = view.action.label;

    viewer.prev.disabled = index <= 0;
    viewer.next.disabled = index >= this.items.length - 1 && !this.hasMore;

    viewer.save.hidden = !this.advertised;
    const busy = this.pulling === item.id;
    viewer.save.disabled = this.pulling !== null;
    const p = busy && this.saveProgress?.transferId && this.saveProgress.total > 0 ? this.saveProgress : null;
    const percent = p ? ` ${Math.floor((Math.min(p.bytes, p.total) * 100) / p.total)}%` : '';
    const refusal = !busy && this.lastSaveRefusal?.id === item.id ? this.lastSaveRefusal.text : null;
    viewer.refused.hidden = refusal === null;
    viewer.refused.textContent = refusal ?? '';
    viewer.save.textContent = busy
      ? `Saving…${percent}`
      : refusal !== null
        ? 'Not saved'
        : this.lastPullId === item.id && this.lastPull
          ? 'Saved'
          : 'Save to Mac';
    viewer.save.title = this.lastPullId === item.id && this.lastPull ? `Saved to ${this.lastPull.path}` : '';
  }

  /**
   * Pulls one photo at full size, over the bulk channel.
   *
   * Sequential by construction — the button is disabled while `pulling` is set. One bulk socket per
   * file is the protocol's own shape, and letting a user start six at once would open six sockets
   * to move six photos, which is what the control channel's `transferId` handshake exists to avoid.
   */
  private async pull(item: MediaItemRow): Promise<{ kind: 'saved' } | { kind: 'refused'; reason: string } | { kind: 'skipped' }> {
    if (this.pulling) return { kind: 'skipped' };
    this.pulling = item.id;
    this.saveProgress = { id: item.id, kind: item.kind, transferId: null, bytes: 0, total: item.size ?? 0, pace: PACE_NONE };
    // A stall sends no events, so without this nothing would redraw the line into *Waiting…*.
    const tick = this.every(() => this.renderSaveProgress(), 1_000);
    this.publishSave();
    this.render();
    try {
      const result = await this.bridge.mediaOriginal({ id: item.id });
      if (result.ok && result.data) {
        this.lastPull = result.data;
        this.lastPullId = item.id;
        if (this.lastSaveRefusal?.id === item.id) this.lastSaveRefusal = null;
        // The Mac's own elapsed time for the copy (`bulk.pull`), bytes over it — the send's rule.
        this.lastPullPace = paceFinishedText(this.saveProgress?.pace ?? PACE_NONE, {
          bytes: result.data.bytes,
          elapsedMs: typeof result.data.elapsedMs === 'number' ? result.data.elapsedMs : null,
          startOffset: 0,
        });
        return { kind: 'saved' };
      } else {
        // Defect 253: a refused save is about this photo, never the pane. It used to set
        // `this.failure`, the state for a phone that will not share photos at all — so one photo
        // deleted on the phone emptied the grid under *The phone is not sharing its photos*, with
        // the permission granted. What the save itself says is the detail's job (defect 255): the
        // phone's own sentence and fix hint — "no space" and "the socket dropped" want opposite responses.
        const reason = [result.reason ?? 'The transfer did not finish.', result.fixHint].filter(Boolean).join(' ');
        this.lastSaveRefusal = { id: item.id, text: `Not saved: ${reason}` };
        return { kind: 'refused', reason };
      }
    } finally {
      this.stopEvery(tick);
      this.pulling = null;
      this.saveProgress = null;
      this.publishSave();
      this.render();
    }
  }

  /** B3: tell the Transfers list what this pane is saving now, or that it is saving nothing. */
  private publishSave(): void {
    if (!this.onSaveChanged) return;
    const p = this.saveProgress;
    if (!p) {
      this.onSaveChanged(null);
      return;
    }
    const noun = p.kind === 'video' ? 'Video' : 'Photo';
    const many = this.saving && this.saving.total > 1 ? ` (${Math.min(this.saving.done + 1, this.saving.total)} of ${this.saving.total})` : '';
    this.onSaveChanged({
      key: p.id,
      origin: 'photos',
      name: `${noun}${many}`,
      waiting: false,
      text: saveProgressText(p, this.clock()),
      tone: 'live',
      bar: p.total > 0 ? { value: Math.min(p.bytes, p.total), max: p.total } : null,
    });
  }

  /** Main's `media-save-agreed`: the phone agreed this save, and its progress events are now ours. */
  onSaveAgreed(ticket: { id: string; transferId: string; size: number }): void {
    const p = this.saveProgress;
    if (!p || p.id !== ticket.id) return;
    this.saveProgress = { ...p, transferId: ticket.transferId, total: ticket.size > 0 ? ticket.size : p.total };
    this.renderSaveProgress();
  }

  /** Redraws only what a save's progress changes: its line, and the viewer's button. */
  private renderSaveProgress(): void {
    this.publishSave();
    if (!this.saveProgress) return;
    const text = saveProgressText(this.saveProgress, this.clock());
    const line = this.detail.querySelector('#photos-save-progress');
    if (line) line.textContent = text;
    if (this.viewer) this.renderViewer();
  }

  /**
   * Selection → the sharper preview now, the original after a short dwell.
   *
   * The dwell is re-tested when it fires: arrowing or clicking across a grid schedules and cancels,
   * so only the photo someone **stopped on** is fetched at full size.
   */
  private onSelected(item: MediaItemRow): void {
    void this.loadPreview512(item.id);
    if (this.originalTimer !== null) clearTimeout(this.originalTimer);
    this.originalTimer = null;
    if (item.kind !== 'image' || item.size > AUTO_ORIGINAL_MAX) return;
    this.originalTimer = setTimeout(() => {
      this.originalTimer = null;
      // Queued rather than called: a drag's prefetch may hold the one fetch slot, and a direct call
      // would return early and leave the photo someone stopped on never loading.
      if (this.selectedItem === item.id) this.queueFetch(item.id);
    }, ORIGINAL_DWELL_MS);
  }

  private async loadPreview512(id: string): Promise<void> {
    if (!this.bridge.mediaPreviewThumb || this.previewAsked.has(id)) return;
    this.previewAsked.add(id);
    const result = await this.bridge.mediaPreviewThumb({ id });
    if (!result.ok || !result.data) {
      this.previewAsked.delete(id); // a failed ask may be retried on the next selection
      return;
    }
    this.preview512.set(id, result.data.data);
    // Its decoded size is the photo's real shape (the phone applies EXIF rotation when it makes a
    // thumbnail); the listing's is not. Measured, never assumed.
    const data = result.data.data;
    if (data && typeof Image === 'function') {
      const im = new Image();
      im.onload = () => {
        this.previewShape.set(id, { w: im.naturalWidth, h: im.naturalHeight });
        if (this.selectedItem === id) this.updateStage();
      };
      im.src = `data:image/jpeg;base64,${data}`;
    }
    if (this.selectedItem === id) this.renderDetail();
  }

  /** Fetches the original **for viewing** — into the private preview cache, never the receive folder. */
  private async loadOriginal(item: MediaItemRow): Promise<void> {
    if (!this.bridge.mediaPreviewOriginal || !this.advertised) return;
    const known = this.originals.get(item.id);
    if (known && known.phase !== 'failed') return;
    if (this.originalInFlight !== null) return;
    // No refusal before trying. `canPlayType === ''` puts a warning and a sized *Try anyway* on the
    // stage (photoStageView); the fetch happens only when that is pressed, and only the player's own
    // `error` may then say "cannot play".
    this.originalInFlight = item.id;
    this.originals.set(item.id, { phase: 'loading', delivered: 0, total: item.size });
    this.renderDetail();
    try {
      const result = await this.bridge.mediaPreviewOriginal({ id: item.id });
      if (!result.ok || !result.data) {
        this.originals.set(item.id, {
          phase: 'failed',
          delivered: 0,
          total: item.size,
          reason: result.reason ?? 'the transfer did not finish.',
        });
        return;
      }
      const got = result.data;
      if (item.kind === 'image') {
        // Decoded **off-stage** first. Only a successful decode replaces the preview, and the
        // caption's pixel size is read from that decode — never from the listing.
        const probe = new Image();
        const decoded = await new Promise<{ w: number; h: number } | null>((resolve) => {
          probe.onload = () => resolve({ w: probe.naturalWidth, h: probe.naturalHeight });
          probe.onerror = () => resolve(null);
          probe.src = got.url;
        });
        this.originals.set(item.id, decoded
          ? { phase: 'ready', url: got.url, name: got.name, mime: got.mime, bytes: got.bytes, width: decoded.w, height: decoded.h, delivered: got.bytes, total: got.bytes }
          : { phase: 'undecodable', name: got.name, mime: got.mime, bytes: got.bytes, delivered: got.bytes, total: got.bytes });
      } else {
        this.originals.set(item.id, { phase: 'ready', url: got.url, name: got.name, mime: got.mime, bytes: got.bytes, delivered: got.bytes, total: got.bytes });
      }
    } finally {
      this.originalInFlight = null;
      if (this.selectedItem === item.id || this.selectedIds.has(item.id)) this.renderDetail();
      this.pumpFetches();
    }
  }

  /** The phone acked an original; its `fs.transfer.progress` for this id is now ours to draw. */
  onPreviewAgreed(ticket: { id: string; transferId: string; size: number }): void {
    const state = this.originals.get(ticket.id);
    if (!state || state.phase !== 'loading') return;
    this.originals.set(ticket.id, { ...state, transferId: ticket.transferId, total: ticket.size });
  }

  onTransferEvent(envelope: unknown): void {
    const message = envelope as { type?: string; payload?: Record<string, unknown> };
    if (message?.type !== 'fs.transfer.progress') return;
    const id = message.payload?.transferId;
    const bytes = message.payload?.bytes;
    if (typeof id !== 'string' || typeof bytes !== 'number') return;
    const save = this.saveProgress;
    if (save && save.transferId === id) {
      const total = typeof message.payload?.total === 'number' && message.payload.total > 0 ? message.payload.total : save.total;
      const verifying = message.payload?.phase === 'verifying';
      this.saveProgress = {
        ...save,
        bytes: Math.max(save.bytes, bytes),
        total,
        pace: paceAfterProgress(save.pace, { bytes, total, bytesPerSecond: message.payload?.bytesPerSecond, verifying, atMs: this.clock() }),
      };
      this.renderSaveProgress();
      return;
    }
    for (const [mediaId, state] of this.originals) {
      if (state.transferId === id && state.phase === 'loading') {
        this.originals.set(mediaId, { ...state, delivered: Math.max(state.delivered, bytes) });
        if (this.selectedItem === mediaId) this.updateStage();
        return;
      }
    }
  }

  /** The stage for [item]: reused while it stays selected, built fresh when the selection moves. */
  private stageFor(item: MediaItemRow): NonNullable<PhotosView['stage']> {
    if (this.stage && this.stage.id === item.id) return this.stage;
    const root = document.createElement('div');
    root.className = 'photos-stage';
    const frame = document.createElement('div');
    frame.className = 'photos-stage-frame';
    // The frame takes the photo's own shape where the phone reported one, so a portrait photo is a
    // portrait box — letterboxed by `contain` only when it has to be, never cropped.
    // Shaped in `updateStage`, from the best reading so far — see `stageShape`.
    const img = document.createElement('img');
    img.className = 'photos-stage-media';
    img.alt = '';
    // The panel's picture is a way into the viewer too (feedback round 1, item 4).
    img.addEventListener('click', () => {
      if (this.selectedItem) this.openViewer(this.selectedItem);
    });
    frame.appendChild(img);
    const action = document.createElement('button');
    action.type = 'button';
    action.className = 'button photos-stage-action';
    action.id = 'photos-stage-action';
    action.addEventListener('click', () => {
      const current = this.items.find((one) => one.id === this.selectedItem);
      if (current) this.queueFetch(current.id);
    });
    frame.appendChild(action);
    const caption = document.createElement('div');
    caption.className = 'photos-stage-caption';
    caption.setAttribute('aria-live', 'polite');
    root.append(frame, caption);
    this.stage = { id: item.id, root, frame, img, video: null, caption, action };
    return this.stage;
  }

  /** Brings the stage in line with what is known, touching only what changed. */
  private updateStage(): void {
    const item = this.items.find((one) => one.id === this.selectedItem);
    if (!item) return;
    const stage = this.stageFor(item);
    const original = this.originals.get(item.id);
    const { view, src } = this.stageSource(item);

    const wantVideo = view.show === 'original' && item.kind === 'video' && original?.url;
    if (wantVideo && !stage.video) {
      const video = document.createElement('video');
      video.className = 'photos-stage-media';
      // Real controls — play, pause, seek, time, volume, fullscreen — from the platform's own
      // player. No autoplay, muted or otherwise: the person pressed Play to fetch it, and the
      // player's own button is the second press that starts sound.
      video.controls = true;
      video.preload = 'metadata';
      video.playsInline = true;
      video.addEventListener('loadedmetadata', () => {
        const state = this.originals.get(item.id);
        if (state) this.originals.set(item.id, { ...state, width: video.videoWidth, height: video.videoHeight });
        this.updateStage();
      });
      video.addEventListener('error', () => {
        // A codec the player refuses — HEVC, say, where the platform decoder is absent. The type
        // looked playable; the bytes were not. Said, with the save still on offer.
        const state = this.originals.get(item.id);
        this.originals.set(item.id, { ...(state ?? { delivered: 0, total: 0 }), phase: 'unsupported', url: undefined });
        video.remove();
        stage.video = null;
        this.updateStage();
      });
      video.src = original!.url!;
      stage.img.hidden = true;
      stage.frame.insertBefore(video, stage.action);
      stage.video = video;
    }
    if (!wantVideo && stage.video) {
      stage.video.remove();
      stage.video = null;
    }

    if (!stage.video) {
      stage.img.hidden = src === '';
      if (src && stage.img.getAttribute('src') !== src) stage.img.setAttribute('src', src);
      stage.frame.dataset.show = view.show;
    }

    // The frame's shape: decoded original (or video) > the phone's rotated 512 preview > listing.
    const shape = stageShape({
      listed: item.width && item.height ? { w: item.width, h: item.height } : null,
      preview: this.previewShape.get(item.id) ?? null,
      decoded: original?.width && original?.height ? { w: original.width, h: original.height } : null,
    });
    const aspect = shape ? `${shape.w} / ${shape.h}` : '';
    if (stage.frame.style.aspectRatio !== aspect) stage.frame.style.aspectRatio = aspect;

    stage.caption.textContent = view.caption;
    stage.caption.dataset.tone = view.tone;
    stage.root.dataset.busy = String(view.busy);
    stage.action.hidden = view.action === null;
    if (view.action) stage.action.textContent = view.action.label;
    this.renderViewer();
  }

  /**
   * What to draw for [item] — the side panel's stage and the viewer read this one answer, so the two
   * can never show different pictures of the same photo.
   */
  private stageSource(item: MediaItemRow): { view: StageView; src: string; videoUrl: string | null } {
    const original = this.originals.get(item.id);
    const view = photoStageView({
      kind: item.kind,
      mime: item.mime,
      size: item.size,
      durationMs: item.durationMs,
      preview512: this.preview512.has(item.id) ? this.preview512.get(item.id) : undefined,
      gridThumb: this.thumbs.has(item.id),
      original,
      originalsServed: this.advertised && !!this.bridge.mediaPreviewOriginal,
      canPlay: item.kind !== 'video' || canPlayMime(item.mime),
      previewSize: this.previewShape.get(item.id) ?? null,
    });
    const src =
      view.show === 'original' && original?.url
        ? original.url
        : view.show === 'preview512'
          ? `data:image/jpeg;base64,${this.preview512.get(item.id)}`
          : view.show === 'grid'
            ? `data:image/jpeg;base64,${this.thumbs.get(item.id)}`
            : '';
    const videoUrl = view.show === 'original' && item.kind === 'video' && original?.url ? original.url : null;
    return { view, src, videoUrl };
  }

  /**
   * The design's right column: a preview card and an actions card.
   *
   * ### Three of the design's four Quick actions are removed, not greyed
   *
   * The canvas draws **Import to Mac**, **Share**, **Set as Mac wallpaper** and **Delete from
   * phone**. `media.*` is four verbs — `buckets`, `list`, `thumb`, `original` — and that is the
   * whole namespace, checked against `docs/protocol.md` rather than remembered:
   *
   * | Design's control | Verb it would need | Verdict |
   * |---|---|---|
   * | Import to Mac | `media.original` | **kept** — it exists, and it is gated on the phone advertising the bulk channel |
   * | Share | none | removed |
   * | Set as Mac wallpaper | none | removed |
   * | Delete from phone | none — `fs.delete` is a *SAF path* compare-and-delete and cannot address a `MediaStore` id | removed |
   *
   * Removed rather than disabled, because a greyed control is a promise that it might light up, and
   * these three are not waiting on a permission or a reconnect — nothing was ever built behind
   * them. One line of copy replaces all three, which is the same shape the Calls pane already uses
   * for Mute, speaker and keypad.
   *
   * ### And the metadata grid carries what the wire carries
   *
   * The design's grid reads Taken / Camera / ISO / Size. `media.list` sends no filename and no EXIF
   * at all, so **Camera and ISO are not drawn** — an empty row labelled `ISO` would be worse than
   * its absence, and inventing a value is not on the table. Taken and Size are real; kind, MIME and
   * the owning app are real and the design has no row for them, so they get one.
   */
  private renderDetail(): void {
    this.detail.textContent = '';
    if (this.selectedIds.size > 1) {
      this.stage = null;
      this.renderSelectionCard();
      return;
    }
    const item = this.items.find((one) => one.id === this.selectedItem);
    if (!item) {
      this.stage = null;
      // The shared empty state (component 11), not a stray sentence.
      this.detail.appendChild(
        stateBlock({
          kind: 'empty',
          icon: 'photos',
          headline: 'Nothing selected',
          body: 'Choose a photo to see its details and save it to this Mac.',
        }),
      );
      // `- 1` for the synthetic All photos row: counting it would report one more album than the
      // phone has, which is a small lie of exactly the kind this pane exists not to tell.
      const real = Math.max(0, this.albums.length - 1);
      this.note.textContent = real
        ? `${real} albums · ${albumCount(this.items.length)} loaded in this one`
        : '';
      return;
    }

    // ---- the preview card ----
    const card = document.createElement('section');
    card.className = 'photos-detail-card';

    // The stage is the same element for as long as this item stays selected, so a playing video
    // survives the redraw (see [stage]). Re-inserting it in the same task does not pause it.
    const stage = this.stageFor(item);
    card.appendChild(stage.root);
    this.updateStage();

    const original = this.originals.get(item.id);
    const facts = document.createElement('div');
    facts.className = 'photos-detail-facts';
    for (const [label, value, mono] of detailFacts(item, original)) {
      facts.appendChild(photoLine('photos-detail-fact-label', label));
      facts.appendChild(photoLine(`photos-detail-fact-value${mono ? ' mono' : ''}`, value));
    }
    card.appendChild(facts);
    this.detail.appendChild(card);

    // ---- the actions card ----
    const actions = document.createElement('section');
    actions.className = 'photos-detail-card';
    const title = document.createElement('h3');
    title.className = 'photos-detail-actions-title';
    title.textContent = 'Quick actions';
    actions.appendChild(title);

    if (this.advertised) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'button photos-detail-save';
      const busy = this.pulling === item.id;
      button.disabled = this.pulling !== null;
      button.textContent = busy ? 'Saving…' : 'Save to Mac';
      button.addEventListener('click', () => void this.pull(item));
      actions.appendChild(button);
      if (busy && this.saveProgress) actions.appendChild(this.saveProgressLine());
      if (!busy && this.lastSaveRefusal?.id === item.id) {
        actions.appendChild(photoLine('photos-detail-save-refused', this.lastSaveRefusal.text));
      }

      // Defect 254: the saved line (and its Reveal) belongs to the photo it was saved from. Without the
      // id check every photo opened after a save carried another photo's path and speed.
      if (this.lastPull && this.lastPullId === item.id && !busy) {
        // Where the file went, in full. A "saved" toast that does not say where leaves someone
        // hunting through Finder for a file they were told they already have.
        actions.appendChild(
          photoLine(
            'photos-detail-saved',
            `Saved ${fileSize(this.lastPull.bytes)} to ${this.lastPull.path}. ${photoCheckSentence(this.lastPull.verified)}` +
              (this.lastPullPace ? ` ${this.lastPullPace.charAt(0).toUpperCase()}${this.lastPullPace.slice(1)}.` : ''),
          ),
        );
        // Only once a file exists to show: the saved copy in the receive folder, never the
        // private preview cache, which is not the person's file.
        if (this.bridge.revealSaved) {
          const saved = this.lastPull.path;
          const reveal = document.createElement('button');
          reveal.type = 'button';
          reveal.className = 'button photos-detail-reveal';
          reveal.id = 'photos-reveal-saved';
          reveal.textContent = 'Reveal in Finder';
          reveal.addEventListener('click', () => {
            void this.bridge.revealSaved?.({ path: saved }).then((result) => {
              // Defects 253 and 255: a moved file is about this photo, never the pane.
              if (!result.ok) {
                this.lastSaveRefusal = { id: item.id, text: `Not found: ${result.reason ?? 'That file is not there any more.'}` };
                this.render();
              }
            });
          });
          actions.appendChild(reveal);
        }
      }
    } else {
      // Said here as well as in the banner, because this is the moment someone reaches for it: the
      // detail card is where the Save button lives, and its absence needs a sentence rather than an
      // empty space.
      actions.appendChild(
        photoLine(
          'photos-detail-limit',
          'The full-size original stays on the phone — this phone is not offering the file channel.',
        ),
      );
    }

    actions.appendChild(photoLine('photos-detail-refusal', PHOTO_ACTION_REFUSAL));
    this.detail.appendChild(actions);
  }

  /** The save-in-flight line, one id, redrawn in place by [renderSaveProgress]. */
  private saveProgressLine(): HTMLElement {
    const line = photoLine('photos-save-progress', saveProgressText(this.saveProgress!, this.clock()));
    line.id = 'photos-save-progress';
    return line;
  }

  /**
   * More than one photo selected: the card describes the **set** (item 5). How many, how big, whether
   * a drag can carry them yet — and after ⌘A with more still on the phone, that the set is the loaded
   * ones, because "all" would otherwise read as all 37,233.
   */
  private renderSelectionCard(): void {
    const items = this.selectedItems();
    const card = document.createElement('section');
    card.className = 'photos-detail-card photos-selection';
    card.setAttribute('aria-live', 'polite');
    card.appendChild(photoLine('photos-selection-headline', selectionHeadline(items)));
    const bytes = items.reduce((sum, one) => sum + one.size, 0);
    card.appendChild(photoLine('photos-selection-size', fileSize(bytes)));
    if (this.hasMore && items.length === this.items.length) {
      card.appendChild(photoLine('photos-selection-note', `These are the ${albumCount(items.length)} loaded so far — more of this album is still on the phone.`));
    }
    const here = items.filter((one) => PhotosView.onThisMac(this.originals.get(one.id))).length;
    card.appendChild(photoLine('photos-selection-drag', this.dragNote ?? dragReadiness(items.length, here, PHOTOS_DRAG_MAX)));
    if (this.advertised) {
      if (this.saving) {
        // The count, not a bar: each photo is its own transfer, so "3 of 120" is the honest unit.
        const progress = photoLine('photos-selection-progress', `Saving ${Math.min(this.saving.done + 1, this.saving.total)} of ${this.saving.total}`);
        progress.id = 'photos-selection-progress';
        progress.setAttribute('aria-live', 'polite');
        card.appendChild(progress);
        if (this.saveProgress) card.appendChild(this.saveProgressLine());
      } else if (this.saveAsk) {
        card.appendChild(photoLine('photos-selection-ask', `Save ${selectionNoun(items)} to this Mac? ${fileSize(bytes)} will be copied, one at a time.`));
        const row = document.createElement('div');
        row.className = 'photos-selection-ask-actions';
        const confirm = document.createElement('button');
        confirm.type = 'button';
        confirm.className = 'button primary-action';
        confirm.id = 'photos-selection-save-confirm';
        confirm.textContent = `Save ${items.length}`;
        confirm.addEventListener('click', () => {
          this.saveAsk = false;
          void this.saveSelection();
        });
        const cancel = document.createElement('button');
        cancel.type = 'button';
        cancel.className = 'button';
        cancel.id = 'photos-selection-save-cancel';
        cancel.textContent = 'Cancel';
        cancel.addEventListener('click', () => {
          this.saveAsk = false;
          this.renderDetail();
        });
        row.append(confirm, cancel);
        card.appendChild(row);
      } else {
        const save = document.createElement('button');
        save.type = 'button';
        save.className = 'button primary-action photos-selection-save';
        save.id = 'photos-selection-save';
        save.disabled = this.pulling !== null;
        save.textContent = `Save ${items.length} to Mac`;
        save.addEventListener('click', () => {
          if (items.length > SAVE_CONFIRM_ABOVE) {
            this.saveAsk = true;
            this.renderDetail();
            return;
          }
          void this.saveSelection();
        });
        card.appendChild(save);
      }
      if (this.lastPull && !this.saving) {
        card.appendChild(photoLine('photos-detail-saved', `Last saved to ${this.lastPull.path}.`));
      }
      const batch = this.lastBatch;
      if (!this.saving && batch && batch.refused.length > 0 && batch.key === PhotosView.selectionKey(items)) {
        const others = new Set(batch.refused).size > 1 ? ' (the first reason; others differ)' : '';
        card.appendChild(photoLine('photos-selection-refused', `${batch.refused.length} of ${batch.total} not saved: ${batch.refused[0]}${others}`));
      }
    }
    this.detail.appendChild(card);
  }
}

/**
 * The one line that replaces three removed controls.
 *
 * **New copy, and unratified.** `docs/empty-and-failure-states.md` has 83 sentences and none of them
 * fits: the closest is the Calls pane's *"Mute, speaker and keypad tones are on the phone. Nothing
 * on the wire carries them."* — the right shape with the wrong subject, so this is that shape with
 * this pane's nouns rather than a fourth new grammar. It is listed for the vocabulary decision
 * along with everything else and should be read against its siblings rather than on its own.
 */
const PHOTO_ACTION_REFUSAL =
  'Sharing, wallpaper and deleting are on the phone. Nothing on the wire carries them.';

/**
 * The detail card's label/value rows: `[label, value, mono]`, skipping whatever the phone did not
 * send.
 *
 * Pure and on the global, because the decision it makes is *which rows exist*, and a row that draws
 * an empty value is the defect this replaces. A test that asserted a second copy of the list would
 * assert nothing.
 */
function detailFacts(
  item: MediaItemRow,
  original?: { name?: string; width?: number; height?: number },
): Array<[string, string, boolean]> {
  const rows: Array<[string, string, boolean]> = [];
  // The file's name is not in `media.list` — only `media.original`'s ack carries it — so it appears
  // once the original has been fetched, and not before. No placeholder stands in for it.
  if (original?.name) rows.push(['Name', original.name, false]);
  rows.push(['Kind', item.kind === 'video' ? 'Video' : 'Photo', false]);
  rows.push([
    'Taken',
    new Date(item.dateMs).toLocaleString([], {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    }),
    false,
  ]);
  // The design's `3.2 MB · 4032 × 3024` on one row. `width`/`height` are null for a file another app
  // wrote and the provider never measured, which is ordinary rather than exceptional — so the
  // dimensions join the row when they exist and the row is just a size when they do not.
  // Pixel size: measured from the decoded original when there is one, else what the phone's
  // provider recorded, else nothing — never a guess.
  const w = original?.width ?? item.width;
  const h = original?.height ?? item.height;
  rows.push(['Size', w && h ? `${fileSize(item.size)} · ${w} × ${h}` : fileSize(item.size), true]);
  if (item.kind === 'video' && item.durationMs) {
    rows.push(['Length', clockOf(item.durationMs), true]);
  }
  rows.push(['Type', item.mime, true]);
  if (item.ownerAppName) rows.push(['Saved by', item.ownerAppName, false]);
  return rows;
}

/**
 * Whether this Mac's player claims it can play the type at all. `''` is a firm no; `maybe` and
 * `probably` are not promises — a codec inside an `mp4` can still be refused, which is what the
 * `<video>` element's `error` event catches after the bytes arrive.
 */
function canPlayMime(mime: string): boolean {
  if (typeof document === 'undefined') return true;
  const probe = document.createElement('video') as HTMLVideoElement;
  return typeof probe.canPlayType !== 'function' || probe.canPlayType(mime) !== '';
}

function photoLine(className: string, text: string): HTMLElement {
  const el = document.createElement('div');
  el.className = className;
  el.textContent = text;
  return el;
}

// Hung on the global for photos.test.ts, per the renderer's testable-seam rule: the test runs the
// code that draws the copy, rather than a second copy of the rule that can drift from it.
(globalThis as Record<string, unknown>).__photoLabels = {
  partialNotice,
  accessNotice,
  albumCount,
  itemSummary,
  fileSize,
  clockOf,
  albumSource,
  albumPlaces,
  dayHeading,
  groupByDay,
  detailFacts,
  photoStageView,
  stageShape,
  PHOTO_ACTION_REFUSAL,
  viewerNeighbour,
  viewerTitle,
  selectionHeadline,
  dragReadiness,
  PHOTOS_DRAG_MAX,
  VIEWER_ICONS,
};

// The view class, for `photosView.test.ts`. `photos.ts` touches no DOM at module scope, so a test
// can construct it against `domDouble.testkit.ts` — which is what takes it off
// `check-renderer-views.mjs`'s debt list, where its reason was "the grid paged and measured through
// probe.mjs; no view-level test yet". The probe reading stays the evidence for the *grid*; this
// covers the cursor, the paging guard and the states, which are the parts a probe could not isolate.
(globalThis as Record<string, unknown>).PhotosView = PhotosView;
