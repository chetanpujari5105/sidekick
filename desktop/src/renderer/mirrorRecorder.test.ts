import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../shared/mirrorRecording';
import './mirrorRecorder';

/**
 * Roadmap item 14, the page half: the recorder that turns decoded mirror frames into a video file.
 *
 * The real class, imported; what is faked is the browser's canvas and `MediaRecorder`, which Node
 * does not have. What this cannot reach — that Chromium's encoder accepts these frames and the
 * container plays elsewhere — is measured in the running app with synthetic frames and read back
 * with `ffprobe` (`docs/testing.md` → *Row 14*).
 */

// The page loads captureFit.js before this file; the fit rule has one home and it is that file.
(globalThis as Record<string, unknown>).containedPicture = (require('./captureFit') as { containedPicture: unknown }).containedPicture;

type Draw = { op: string; args: unknown[] };

class FakeSurface {
  readonly draws: Draw[] = [];
  frames = 0;
  constructor(public width: number, public height: number) {}
  getContext() {
    return {
      clearRect: (...args: unknown[]) => this.draws.push({ op: 'clear', args }),
      drawImage: (...args: unknown[]) => this.draws.push({ op: 'draw', args }),
    };
  }
  captureStream(fps: number) {
    assert.equal(fps, 0, 'frames are requested one by one, from decoded frames, not sampled');
    return { getVideoTracks: () => [{ requestFrame: () => { this.frames += 1; }, stop: () => undefined }] };
  }
}

class FakeRecorder {
  state = 'inactive';
  timeslice: number | null = null;
  ondataavailable: ((e: { data: { size: number; arrayBuffer: () => Promise<ArrayBuffer> } }) => void) | null = null;
  onstop: (() => void) | null = null;
  constructor(public readonly options: { mimeType: string; videoBitsPerSecond: number }) {}
  start(timeslice: number) {
    this.state = 'recording';
    this.timeslice = timeslice;
  }
  emit(bytes: number[]) {
    const data = new Uint8Array(bytes);
    this.ondataavailable?.({ data: { size: data.length, arrayBuffer: async () => data.buffer } });
  }
  stop() {
    this.state = 'inactive';
    // The recorder's last chunk closes the container and arrives after stop(), before onstop.
    setTimeout(() => {
      this.emit([9]);
      this.onstop?.();
    }, 1);
  }
}

class FakeBridge {
  calls: string[] = [];
  chunks: number[][] = [];
  beginResult: { ok: true; id: string } | { ok: false; reason: string } = { ok: true, id: 'rec-1' };
  chunkStop: (null | 'length' | 'size')[] = [];
  endEnded: string | null = null;
  async mirrorRecordBegin(options: { ext: string }) {
    this.calls.push(`begin:${options.ext}`);
    return this.beginResult;
  }
  async mirrorRecordChunk(id: string, data: Uint8Array) {
    // A slower first answer must not let the second chunk overtake it.
    await new Promise((r) => setTimeout(r, this.chunks.length === 0 ? 10 : 0));
    this.chunks.push([...data]);
    return { ok: true as const, stop: this.chunkStop.shift() ?? null };
  }
  async mirrorRecordEnd(id: string, ended: string) {
    this.calls.push(`end:${id}:${ended}`);
    return { ok: true as const, path: '/m/Sidekick recording.mp4', bytes: 2 * 1024 * 1024, durationMs: 4_000, ended: (this.endEnded ?? ended) as 'person' };
  }
}

function make(supported: (mime: string) => boolean = () => true) {
  const bridge = new FakeBridge();
  const surfaces: FakeSurface[] = [];
  const recorders: FakeRecorder[] = [];
  const states: string[] = [];
  const Recorder = (globalThis as Record<string, unknown>).MirrorRecorder as new (...args: unknown[]) => {
    state: string;
    start(source: { width: number; height: number }, framesDecoded: number): Promise<string | null>;
    frame(source: { width: number; height: number }): void;
    stop(ended: string): Promise<string | null>;
  };
  const recorder = new Recorder(
    bridge,
    {
      createSurface: (w: number, h: number) => {
        const s = new FakeSurface(w, h);
        surfaces.push(s);
        return s;
      },
      isTypeSupported: supported,
      // Immediate here; the one test about the pause replaces it with one it controls.
      wait: async () => undefined,
      createRecorder: (_stream: unknown, options: { mimeType: string; videoBitsPerSecond: number }) => {
        const r = new FakeRecorder(options);
        recorders.push(r);
        return r;
      },
    },
    (state: string) => states.push(state),
  );
  return { bridge, surfaces, recorders, states, recorder };
}

const phone = { width: 1080, height: 2340 };
const settle = (ms = 30) => new Promise((r) => setTimeout(r, ms));

test('nothing painted yet: refused in words, and the main process is never asked', async () => {
  const t = make();
  const said = await t.recorder.start(phone, 0);
  assert.equal(said, 'There is no picture to record yet.');
  assert.deepEqual(t.bridge.calls, []);
  assert.equal(t.recorder.state, 'idle');
});

test('a recording takes the picture at the size on screen, at the set bitrate, in MP4 where it can', async () => {
  const t = make();
  assert.equal(await t.recorder.start(phone, 5), null);
  assert.deepEqual(t.bridge.calls, ['begin:mp4']);
  assert.equal(t.surfaces[0]!.width, 1080);
  assert.equal(t.surfaces[0]!.height, 2340);
  assert.equal(t.recorders[0]!.options.mimeType, 'video/mp4;codecs=avc1');
  assert.equal(t.recorders[0]!.options.videoBitsPerSecond, 8_000_000);
  assert.equal(t.recorders[0]!.timeslice, 1000, 'chunks go to the main process every second, not all at the end');
  assert.equal(t.recorder.state, 'recording');
  assert.equal(t.surfaces[0]!.frames, 1, 'the picture already on screen is the first frame');
});

test('an odd-sized picture is recorded on an even-sized frame, because H.264 refuses odd sizes', async () => {
  const t = make();
  await t.recorder.start({ width: 1079, height: 2341 }, 1);
  assert.equal(t.surfaces[0]!.width, 1080);
  assert.equal(t.surfaces[0]!.height, 2342);
});

test('each decoded frame becomes one recorded frame; frames before Record are not recorded', async () => {
  const t = make();
  t.recorder.frame(phone); // before start: nothing to draw on
  await t.recorder.start(phone, 1);
  t.recorder.frame(phone);
  t.recorder.frame(phone);
  assert.equal(t.surfaces[0]!.frames, 3);
});

test('the phone turning mid-recording letterboxes into the frame the recording started with', async () => {
  const t = make();
  await t.recorder.start(phone, 1);
  t.recorder.frame({ width: 2340, height: 1080 });
  const surface = t.surfaces[0]!;
  assert.equal(surface.width, 1080, 'the recording keeps one size');
  const last = surface.draws.filter((d) => d.op === 'draw').pop()!;
  const [, left, top, width, height] = last.args as number[];
  assert.equal(left, 0);
  assert.equal(width, 1080);
  assert.ok(Math.abs(height! - 1080 * (1080 / 2340)) < 0.01, String(height));
  assert.ok(Math.abs(top! - (2340 - height!) / 2) < 0.01, 'centred, with bars above and below');
  // The bars are cleared, not painted a colour, before every frame.
  assert.equal(surface.draws[surface.draws.length - 2]!.op, 'clear');
});

test('Stop sends every chunk in order, adds a last frame so a still screen still lasts until Stop, and reports the file', async () => {
  const t = make();
  await t.recorder.start(phone, 1);
  t.recorders[0]!.emit([1, 1]);
  t.recorders[0]!.emit([2]);
  const framesBefore = t.surfaces[0]!.frames;
  const said = await t.recorder.stop('person');
  assert.equal(t.surfaces[0]!.frames, framesBefore + 1, 'a final frame at the moment of Stop');
  assert.deepEqual(t.bridge.chunks, [[1, 1], [2], [9]], 'in the order recorded, the closing chunk last');
  assert.deepEqual(t.bridge.calls, ['begin:mp4', 'end:rec-1:person']);
  assert.equal(said, 'Saved a 4 s recording (2.0 MB) to /m/Sidekick recording.mp4.');
  assert.equal(t.recorder.state, 'idle');
});

test('the recorder is stopped only after the last frame has had time to be captured', async () => {
  // Measured 2026-11-15 in the running app: requestFrame() followed at once by stop() left the last
  // frame out, so a recording of a still screen ended 4 s early — 6.01 s for a 10 s recording, by ffprobe.
  const t = make();
  let releaseWait: () => void = () => {};
  const waits: number[] = [];
  (t.recorder as unknown as { env: { wait: (ms: number) => Promise<void> } }).env.wait = (ms) => {
    waits.push(ms);
    return new Promise<void>((r) => (releaseWait = r));
  };
  await t.recorder.start(phone, 1);
  const stopping = t.recorder.stop('person');
  await settle(5);
  assert.deepEqual(waits, [250]);
  assert.equal(t.recorders[0]!.state, 'recording', 'stopped before the last frame could be captured');
  releaseWait();
  await stopping;
  assert.equal(t.recorders[0]!.state, 'inactive');
});

test('a cap the main process reports stops the recorder, and the sentence is the main process’s reason', async () => {
  const t = make();
  t.bridge.chunkStop = ['length'];
  t.bridge.endEnded = 'length';
  await t.recorder.start(phone, 1);
  t.recorders[0]!.emit([1]);
  await settle();
  assert.equal(t.recorders[0]!.state, 'inactive', 'the cap stopped it with nobody pressing anything');
  assert.ok(t.bridge.calls.includes('end:rec-1:length'));
  assert.equal(t.recorder.state, 'idle');
});

test('a refused start says the main process’s sentence and leaves nothing running', async () => {
  const t = make();
  t.bridge.beginResult = { ok: false, reason: 'There is not enough free space on this Mac to record.' };
  const said = await t.recorder.start(phone, 1);
  assert.equal(said, 'There is not enough free space on this Mac to record.');
  assert.equal(t.recorders.length, 0);
  assert.equal(t.recorder.state, 'idle');
});

test('no supported container: refused in words before the main process is asked', async () => {
  const t = make(() => false);
  const said = await t.recorder.start(phone, 1);
  assert.match(said ?? '', /cannot record video/);
  assert.deepEqual(t.bridge.calls, []);
});

test('a stop asked for while the start is still being answered ends the recording as soon as it begins', async () => {
  const t = make();
  const starting = t.recorder.start(phone, 1);
  const stopping = t.recorder.stop('session');
  await starting;
  // A deadline, so a stop that is lost fails here rather than hanging the suite.
  const said = await Promise.race([stopping, new Promise<string>((r) => setTimeout(() => r('TIMED OUT'), 500))]);
  assert.match(said ?? '', /Saved/);
  assert.ok(t.bridge.calls.includes('end:rec-1:session'));
  assert.equal(t.recorder.state, 'idle');
});

test('the state is reported on every change, so the button can never disagree with the recorder', async () => {
  const t = make();
  await t.recorder.start(phone, 1);
  await t.recorder.stop('person');
  assert.deepEqual(t.states, ['starting', 'recording', 'stopping', 'idle']);
});
