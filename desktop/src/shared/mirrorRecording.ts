/**
 * Recording the mirror on the Mac — roadmap item 14.
 *
 * A recording is made **on this Mac, from the frames it has already decoded**. There is no message
 * for it on the wire and the phone is never asked: the same reason Capture needs none
 * (`docs/remaining.md` M4). So it records exactly what the mirror shows, which settles two facts a
 * person must be told **before** pressing Record rather than discover in the file:
 *
 * - **Protected screens record as black.** Android blanks `FLAG_SECURE` surfaces (lock screen,
 *   banking apps, DRM video) before they leave the phone; the mirror shows black, so the recording does.
 * - **There is no sound.** The link carries no audio at all (roadmap item 15 is that channel, unbuilt).
 *
 * The caps are enforced in the **main process** against its own clock and its own byte count, not by
 * a renderer timer: a hidden page's timers were measured firing once in 76 s (defect 247), and a cap
 * that waits on one is not a cap.
 *
 * Script-safe: no `export`. The renderer loads this as a classic `<script>`; main `require`s it.
 */

/** The longest recording, unless the person stops it first. */
const RECORDING_MAX_MS = 5 * 60_000;

/** The encoder's target. Set explicitly so that minutes bound bytes. */
const RECORDING_BITS_PER_SECOND = 8_000_000;

/**
 * The byte cap: about 1.4× five minutes at [RECORDING_BITS_PER_SECOND], so a recording meets the
 * length cap first and this one only catches an encoder overshooting its target.
 */
const RECORDING_MAX_BYTES = 400 * 1024 * 1024;

/** A recording may not start unless a full-length one would leave at least this much free. */
const RECORDING_DISK_FLOOR_BYTES = 1024 * 1024 * 1024;

/**
 * In preference order. MP4 first because QuickTime Player, the Mac's default video app, does not
 * open WebM; WebM only where this Chromium cannot record MP4.
 */
const RECORDING_TYPES: ReadonlyArray<{ mime: string; ext: string }> = [
  { mime: 'video/mp4;codecs=avc1', ext: 'mp4' },
  { mime: 'video/mp4', ext: 'mp4' },
  { mime: 'video/webm;codecs=vp9', ext: 'webm' },
  { mime: 'video/webm;codecs=vp8', ext: 'webm' },
  { mime: 'video/webm', ext: 'webm' },
];

/** The standing copy beside Record, visible at rest. */
const RECORDING_LIMITS: readonly string[] = [
  'Record saves what this window shows to your Movies folder, and stops by itself after 5 minutes.',
  'Protected screens — passwords, banking apps, some video apps — record as a blank screen, because Android blanks them before they leave the phone.',
  'There is no sound: the link to the phone carries no audio.',
];

/** The first container this recorder supports, or null — never a guess it will then refuse. */
function recordingType(isSupported: (mime: string) => boolean): { mime: string; ext: string } | null {
  for (const type of RECORDING_TYPES) {
    if (isSupported(type.mime)) return { mime: type.mime, ext: type.ext };
  }
  return null;
}

/** Main's check on the one value from the renderer that reaches a filename. */
function recordingExtAllowed(ext: unknown): boolean {
  return typeof ext === 'string' && RECORDING_TYPES.some((type) => type.ext === ext);
}

/** Which cap a recording has reached, or null. The length cap wins a tie: it is the one people are told. */
function recordingCapReached(progress: { elapsedMs: number; bytes: number }): 'length' | 'size' | null {
  if (progress.elapsedMs >= RECORDING_MAX_MS) return 'length';
  if (progress.bytes >= RECORDING_MAX_BYTES) return 'size';
  return null;
}

/** Whether a full-length recording would still leave the disk above its floor. */
function recordingHasRoom(freeBytes: number): boolean {
  return Number.isFinite(freeBytes) && freeBytes >= RECORDING_MAX_BYTES + RECORDING_DISK_FLOOR_BYTES;
}

/** `12 s`, `1 min 5 s`, `5 min`. */
function recordingDurationText(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 1) return 'under a second';
  if (s < 60) return `${s} s`;
  const minutes = Math.floor(s / 60);
  const seconds = s % 60;
  return seconds === 0 ? `${minutes} min` : `${minutes} min ${seconds} s`;
}

/** `3.0 MB`, `412 MB` — the units the Files pane uses. */
function recordingSizeText(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  if (mb < 1) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
}

/** Why a recording ended, said only when the person did not end it. */
const RECORDING_ENDED_BECAUSE: Record<string, string> = {
  person: '',
  length: ' It stopped by itself at the 5-minute limit.',
  size: ' It stopped by itself at the size limit.',
  session: ' It stopped because mirroring ended.',
  quit: ' It stopped because Sidekick was quitting.',
};

function recordingSavedSentence(saved: {
  path: string;
  durationMs: number;
  bytes: number;
  ended: 'person' | 'length' | 'size' | 'session' | 'quit';
}): string {
  return (
    `Saved a ${recordingDurationText(saved.durationMs)} recording (${recordingSizeText(saved.bytes)}) to ${saved.path}.` +
    (RECORDING_ENDED_BECAUSE[saved.ended] ?? '')
  );
}

{
  const g = globalThis as Record<string, unknown>;
  g.RECORDING_MAX_MS = RECORDING_MAX_MS;
  g.RECORDING_BITS_PER_SECOND = RECORDING_BITS_PER_SECOND;
  g.RECORDING_LIMITS = RECORDING_LIMITS;
  g.recordingType = recordingType;
  g.recordingSavedSentence = recordingSavedSentence;
  g.recordingDurationText = recordingDurationText;
}

if (typeof module !== 'undefined') {
  module.exports = {
    RECORDING_MAX_MS,
    RECORDING_MAX_BYTES,
    RECORDING_BITS_PER_SECOND,
    RECORDING_DISK_FLOOR_BYTES,
    RECORDING_LIMITS,
    recordingType,
    recordingExtAllowed,
    recordingCapReached,
    recordingHasRoom,
    recordingDurationText,
    recordingSavedSentence,
  };
}
