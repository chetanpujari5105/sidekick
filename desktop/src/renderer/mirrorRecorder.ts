/**
 * Recording the mirror — roadmap item 14, the page half.
 *
 * Takes the frames the mirror has **already decoded** and turns them into a video with Chromium's
 * `MediaRecorder`; the main process owns the file (`main/mirrorRecording.ts`). No phone command and
 * no wire message: the same reasoning as Capture. Rules — container, caps, sentences — live in
 * `shared/mirrorRecording.ts`.
 *
 * Three decisions worth knowing before changing this:
 *
 * - **Its own canvas, fixed at the size on screen when Record was pressed.** The mirror canvas
 *   resizes when the phone turns; the recording does not. A turned picture is letterboxed into the
 *   frame the recording started with, with the fit rule from `captureFit.ts` (one home for it).
 * - **One recorded frame per decoded frame** (`captureStream(0)` plus `requestFrame`), so nothing is
 *   invented and nothing is sampled on a timer a hidden page would throttle (defect 247). A still
 *   phone screen sends few frames; Stop adds **one last frame at the moment of Stop**, so a recording
 *   of a still screen lasts until Stop rather than ending at its last change.
 * - **Chunks go to the main process every second**, in order, so a long recording never sits in this
 *   page's memory and a cap the main process enforces is heard within a second.
 *
 * Script-safe: no `export`. Loaded as a classic `<script>` after `captureFit.js` and
 * `../shared/mirrorRecording.js`.
 */

// `containedPicture` (captureFit.ts), `recordingType`, `recordingSavedSentence` and
// `RECORDING_BITS_PER_SECOND` (shared/mirrorRecording.ts) are page globals, loaded before this file.

type RecorderEnded = 'person' | 'length' | 'size' | 'session' | 'quit';
type RecorderState = 'idle' | 'starting' | 'recording' | 'stopping';

/** What a recorded frame is drawn from: the mirror canvas in the product, a synthetic one in a check. */
type RecordSource = { width: number; height: number };

interface RecordSurface {
  width: number;
  height: number;
  getContext(kind: '2d'): {
    clearRect(x: number, y: number, w: number, h: number): void;
    drawImage(source: unknown, x: number, y: number, w: number, h: number): void;
  } | null;
  captureStream(fps: number): { getVideoTracks(): Array<{ requestFrame?: () => void; stop(): void }> };
}

interface RecorderLike {
  state: string;
  ondataavailable: ((event: { data: { size: number; arrayBuffer(): Promise<ArrayBuffer> } }) => void) | null;
  onstop: (() => void) | null;
  start(timeslice: number): void;
  stop(): void;
}

interface RecorderEnv {
  createSurface(width: number, height: number): RecordSurface;
  isTypeSupported(mime: string): boolean;
  createRecorder(stream: unknown, options: { mimeType: string; videoBitsPerSecond: number }): RecorderLike;
  /** A pause before the recorder is stopped. Optional; a plain timer when absent. */
  wait?(ms: number): Promise<void>;
}

type RecordRefused = { ok: false; reason: string };
interface RecordBridge {
  mirrorRecordBegin(options: { ext: string }): Promise<{ ok: true; id: string } | RecordRefused>;
  mirrorRecordChunk(id: string, data: Uint8Array): Promise<{ ok: true; stop: 'length' | 'size' | null } | RecordRefused>;
  mirrorRecordEnd(
    id: string,
    ended: RecorderEnded,
  ): Promise<{ ok: true; path: string; bytes: number; durationMs: number; ended: RecorderEnded } | RecordRefused>;
}

/** The browser's own canvas and recorder. The only place this file touches either. */
function browserRecorderEnv(): RecorderEnv {
  return {
    createSurface: (width, height) => {
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      return canvas as unknown as RecordSurface;
    },
    isTypeSupported: (mime) => typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(mime),
    createRecorder: (stream, options) => new MediaRecorder(stream as MediaStream, options) as unknown as RecorderLike,
  };
}

const RECORD_TIMESLICE_MS = 1000;

/**
 * How long the last frame is given to be captured before the recorder stops. Measured 2026-11-15 in
 * the running app: `requestFrame()` followed at once by `stop()` left that frame out, and a 10 s
 * recording of a still screen came out 6.01 s long by `ffprobe`. A hidden page may run this timer up
 * to a second late, which only makes Stop slower; it cannot make the frame go missing.
 */
const RECORD_FINAL_FRAME_MS = 250;

/** H.264 refuses odd dimensions. */
function evenUp(n: number): number {
  const whole = Math.max(2, Math.ceil(n));
  return whole % 2 === 0 ? whole : whole + 1;
}

class MirrorRecorder {
  state: RecorderState = 'idle';
  private id: string | null = null;
  private surface: RecordSurface | null = null;
  private track: { requestFrame?: () => void; stop(): void } | null = null;
  private recorder: RecorderLike | null = null;
  private last: RecordSource | null = null;
  private sends: Promise<unknown> = Promise.resolve();
  private ended: RecorderEnded = 'person';
  private finished: Promise<string | null> | null = null;
  /** A stop asked for while the start was still being answered. */
  private stopWhenStarted: RecorderEnded | null = null;

  constructor(
    private readonly bridge: RecordBridge,
    private readonly env: RecorderEnv,
    private readonly onChange: (state: RecorderState) => void,
  ) {}

  private set(state: RecorderState): void {
    this.state = state;
    this.onChange(state);
  }

  /** Starts recording [source]; returns a sentence when it cannot, null when it started. */
  async start(source: RecordSource, framesDecoded: number): Promise<string | null> {
    if (this.state !== 'idle') return null;
    if (framesDecoded === 0 || source.width === 0 || source.height === 0) return 'There is no picture to record yet.';
    const type = recordingType((mime) => this.env.isTypeSupported(mime));
    if (!type) return 'This Mac cannot record video here: none of the formats Sidekick records is available.';
    this.set('starting');
    const begun = await this.bridge.mirrorRecordBegin({ ext: type.ext });
    if (!begun.ok) {
      this.stopWhenStarted = null;
      this.set('idle');
      return begun.reason;
    }
    const id = begun.id;
    this.id = id;
    this.ended = 'person';
    this.sends = Promise.resolve();
    const surface = this.env.createSurface(evenUp(source.width), evenUp(source.height));
    const stream = surface.captureStream(0);
    const track = stream.getVideoTracks()[0] ?? null;
    const recorder = this.env.createRecorder(stream, { mimeType: type.mime, videoBitsPerSecond: RECORDING_BITS_PER_SECOND });
    this.surface = surface;
    this.track = track;
    this.recorder = recorder;

    recorder.ondataavailable = (event) => {
      if (event.data.size === 0) return;
      const data = event.data;
      this.sends = this.sends.then(async () => {
        const answer = await this.bridge.mirrorRecordChunk(id, new Uint8Array(await data.arrayBuffer()));
        if (answer.ok && answer.stop) void this.stop(answer.stop);
      });
    };
    this.finished = new Promise<string | null>((resolve) => {
      recorder.onstop = () => {
        void this.sends
          .catch(() => undefined)
          .then(() => this.bridge.mirrorRecordEnd(id, this.ended))
          .then(
            (result) => (result.ok ? recordingSavedSentence(result) : result.reason),
            (error: unknown) => `The recording was not saved (${String(error)}).`,
          )
          .then((sentence) => {
            this.track?.stop();
            this.id = null;
            this.surface = null;
            this.track = null;
            this.recorder = null;
            this.last = null;
            this.finished = null;
            this.set('idle');
            resolve(sentence);
          });
      };
    });

    recorder.start(RECORD_TIMESLICE_MS);
    this.set('recording');
    this.frame(source);
    const pending = this.stopWhenStarted;
    this.stopWhenStarted = null;
    if (pending) void this.stop(pending);
    return null;
  }

  /** One decoded frame: drawn into the recording's own frame, letterboxed, and recorded once. */
  frame(source: RecordSource): void {
    // The surface exists only from the start being answered until the recording has ended, so it
    // is the one guard: before Record and after it is saved there is nothing to draw on.
    const surface = this.surface;
    const context = surface?.getContext('2d');
    if (!surface || !context || source.width === 0 || source.height === 0) return;
    const fit = containedPicture({ width: surface.width, height: surface.height }, source);
    // Cleared rather than filled: an encoder drops alpha, so cleared bars record as black.
    context.clearRect(0, 0, surface.width, surface.height);
    context.drawImage(source, fit.left, fit.top, fit.width, fit.height);
    this.track?.requestFrame?.();
    this.last = source;
  }

  /** Stops and saves; resolves with the sentence to show. Safe to call more than once. */
  async stop(ended: RecorderEnded): Promise<string | null> {
    if (this.state === 'idle') return null;
    if (this.state === 'starting') {
      this.stopWhenStarted = this.stopWhenStarted ?? ended;
      // Resolves once the start has been answered and the recording it began has ended.
      return new Promise((resolve) => {
        const wait = (): void => {
          if (this.state === 'starting') setTimeout(wait, 5);
          else if (this.finished) void this.finished.then(resolve);
          else resolve(null);
        };
        wait();
      });
    }
    if (this.state === 'stopping') return this.finished;
    const finished = this.finished;
    this.ended = ended;
    this.set('stopping');
    // A last frame at the moment of Stop, so a still screen's recording lasts until now.
    if (this.last) {
      this.frame(this.last);
      await (this.env.wait ? this.env.wait(RECORD_FINAL_FRAME_MS) : new Promise<void>((r) => setTimeout(r, RECORD_FINAL_FRAME_MS)));
    }
    this.recorder?.stop();
    return finished;
  }
}

{
  const g = globalThis as Record<string, unknown>;
  g.MirrorRecorder = MirrorRecorder;
  g.browserRecorderEnv = browserRecorderEnv;
}
