import { open, rename, stat, unlink, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { log } from './logger';

/**
 * Roadmap item 14, the main half: where a mirror recording's bytes go, and what stops it.
 *
 * The page records the canvas and hands this process its chunks; this process owns the file, the
 * free-space check, both caps and the name. **The caps run on this process's clock**, never on a
 * renderer timer — a hidden page's timers fired once in 76 s in defect 247's measurement, so a cap
 * that waited on the page could overrun by a minute. At the length cap the page is asked to stop
 * ([onCap]); if it has not ended the recording [FINISH_GRACE_MS] later, this process finishes the
 * file itself.
 *
 * The bytes land in `name.part` and are renamed when the recording ends, so a half-written file is
 * never sitting at a name that looks finished. Nothing here reads, decodes or logs the picture.
 */

const rules = require('../shared/mirrorRecording') as {
  RECORDING_MAX_MS: number;
  RECORDING_MAX_BYTES: number;
  RECORDING_DISK_FLOOR_BYTES: number;
  recordingExtAllowed: (ext: unknown) => boolean;
  recordingCapReached: (progress: { elapsedMs: number; bytes: number }) => 'length' | 'size' | null;
  recordingHasRoom: (freeBytes: number) => boolean;
};

/** How long after the length cap the page has to end the recording before this process does. */
export const FINISH_GRACE_MS = 15_000;

/**
 * Chunks past the byte cap are still taken up to this much more — the recorder's final chunk, which
 * closes the container, arrives after it is told to stop — and refused beyond it.
 */
const FINAL_CHUNK_ALLOWANCE = 32 * 1024 * 1024;

export type RecordingEnded = 'person' | 'length' | 'size' | 'session' | 'quit';

export type RecordingSaved = { ok: true; path: string; bytes: number; durationMs: number; ended: RecordingEnded };
type Refused = { ok: false; reason: string };

interface Active {
  id: string;
  part: string;
  final: string;
  handle: FileHandle;
  startedAt: number;
  bytes: number;
  capped: 'length' | 'size' | null;
  timers: unknown[];
  /** Serialises writes and the end, so a chunk can never land after the file was closed. */
  queue: Promise<unknown>;
}

export interface RecordingSinkDeps {
  folder: () => Promise<string>;
  now: () => number;
  freeBytes: (folder: string) => Promise<number>;
  /** Second-resolution, filesystem-safe. */
  stamp: () => string;
  setTimer: (run: () => void, ms: number) => unknown;
  clearTimer: (timer: unknown) => void;
  /** The page is asked to stop. */
  onCap: (reason: 'length' | 'size') => void;
}

function gigabytes(bytes: number): string {
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

export class RecordingSink {
  private active: Active | null = null;
  /** What main finished by itself, kept so a late `end` from the page can report it. */
  private finishedByMain = new Map<string, RecordingSaved | Refused>();
  private counter = 0;
  private tally = { saved: 0, refused: 0 };

  constructor(private readonly deps: RecordingSinkDeps) {}

  private tallyText(): string {
    return `${this.tally.saved} saved / ${this.tally.refused} refused or failed since start`;
  }

  async begin(options: { ext: unknown }): Promise<{ ok: true; id: string } | Refused> {
    if (this.active) return this.refuse('A recording is already running.');
    if (!rules.recordingExtAllowed(options.ext)) return this.refuse('That recording type cannot be saved.');
    const ext = options.ext as string;
    const folder = await this.deps.folder();
    const free = await this.deps.freeBytes(folder).catch(() => NaN);
    if (!rules.recordingHasRoom(free)) {
      const need = rules.RECORDING_MAX_BYTES + rules.RECORDING_DISK_FLOOR_BYTES;
      return this.refuse(
        `There is not enough free space on this Mac to record. Sidekick needs ${gigabytes(need)} free and there is ` +
          `${Number.isFinite(free) ? gigabytes(free) : 'an unknown amount'}.`,
      );
    }
    const final = await this.freeName(folder, `Sidekick recording ${this.deps.stamp()}`, ext);
    const part = `${final}.part`;
    let handle: FileHandle;
    try {
      handle = await open(part, 'wx');
    } catch (error) {
      return this.refuse(`The recording could not be started (${String(error)}).`);
    }
    this.counter += 1;
    const id = `rec-${this.counter}`;
    const active: Active = { id, part, final, handle, startedAt: this.deps.now(), bytes: 0, capped: null, timers: [], queue: Promise.resolve() };
    this.active = active;
    active.timers.push(
      this.deps.setTimer(() => this.capReached(active, 'length'), rules.RECORDING_MAX_MS),
      this.deps.setTimer(() => {
        if (this.active === active) void this.finish(active, 'length', true);
      }, rules.RECORDING_MAX_MS + FINISH_GRACE_MS),
    );
    log.info('video', `Recording started → ${part}`);
    return { ok: true, id };
  }

  async chunk(id: string, data: Uint8Array): Promise<{ ok: true; stop: 'length' | 'size' | null } | Refused> {
    const active = this.active;
    if (!active || active.id !== id) return { ok: false, reason: 'That recording is not running.' };
    if (active.bytes + data.byteLength > rules.RECORDING_MAX_BYTES + FINAL_CHUNK_ALLOWANCE) {
      this.capReached(active, 'size');
      return { ok: true, stop: 'size' };
    }
    active.bytes += data.byteLength;
    active.queue = active.queue.then(() => active.handle.write(data));
    await active.queue.catch(() => undefined);
    const cap = rules.recordingCapReached({ elapsedMs: this.deps.now() - active.startedAt, bytes: active.bytes });
    if (cap) this.capReached(active, cap);
    return { ok: true, stop: active.capped };
  }

  async end(id: string, ended: RecordingEnded): Promise<RecordingSaved | Refused> {
    const already = this.finishedByMain.get(id);
    if (already) {
      this.finishedByMain.delete(id);
      return already;
    }
    const active = this.active;
    if (!active || active.id !== id) return { ok: false, reason: 'That recording is not running.' };
    // A cap the page was told about is the reason, whatever button it pressed in the meantime.
    return this.finish(active, active.capped ?? ended, false);
  }

  /** Whether a recording is running — what the quit coordinator waits on. */
  running(): boolean {
    return this.active !== null;
  }

  /** Quit: every running recording is finished, never left as a `.part`. */
  async endAll(ended: RecordingEnded): Promise<Array<RecordingSaved | Refused>> {
    return this.active ? [await this.finish(this.active, ended, false)] : [];
  }

  private capReached(active: Active, reason: 'length' | 'size'): void {
    if (this.active !== active || active.capped) return;
    active.capped = reason;
    log.info('video', `Recording reached its ${reason} limit after ${active.bytes} bytes in ${this.deps.now() - active.startedAt} ms; asking the page to stop`);
    this.deps.onCap(reason);
  }

  private async finish(active: Active, ended: RecordingEnded, byMain: boolean): Promise<RecordingSaved | Refused> {
    if (this.active === active) this.active = null;
    for (const timer of active.timers) this.deps.clearTimer(timer);
    const durationMs = this.deps.now() - active.startedAt;
    const result = await (active.queue = active.queue.then(
      async (): Promise<RecordingSaved | Refused> => {
        await active.handle.close();
        if (active.bytes === 0) {
          await unlink(active.part).catch(() => undefined);
          return this.refuse('Nothing was recorded, so no file was saved.');
        }
        await rename(active.part, active.final);
        this.tally.saved += 1;
        log.info(
          'video',
          `Recording saved to ${active.final}: ${active.bytes} bytes, ${durationMs} ms, ended by ${ended}` +
            `${byMain ? ' (finished by the main process: the page did not end it)' : ''} — ${this.tallyText()}`,
        );
        return { ok: true, path: active.final, bytes: active.bytes, durationMs, ended };
      },
      async (error): Promise<Refused> => {
        await active.handle.close().catch(() => undefined);
        await unlink(active.part).catch(() => undefined);
        return this.refuse(`The recording could not be written (${String(error)}), so it was not saved.`);
      },
    ));
    if (byMain) this.finishedByMain.set(active.id, result);
    return result;
  }

  private refuse(reason: string): Refused {
    this.tally.refused += 1;
    log.warn('video', `Recording refused or failed: ${reason} — ${this.tallyText()}`);
    return { ok: false, reason };
  }

  /** `name.ext`, or `name (2).ext` and so on — an existing file is never overwritten. */
  private async freeName(folder: string, stem: string, ext: string): Promise<string> {
    for (let n = 1; ; n += 1) {
      const candidate = join(folder, n === 1 ? `${stem}.${ext}` : `${stem} (${n}).${ext}`);
      const taken = await Promise.all([stat(candidate), stat(`${candidate}.part`)].map((p) => p.then(() => true, () => false)));
      if (!taken.some(Boolean)) return candidate;
    }
  }
}
