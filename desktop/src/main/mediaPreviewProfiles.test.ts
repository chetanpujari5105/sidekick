/**
 * Defect 264, at the layer the defect is in: `clearPreviews` — the start-up, link-drop and quit wipe — must empty
 * this profile's folder and leave another profile's alone. `previewDir.test.ts` proves the naming rule; this proves
 * the wipe goes through it (a test of the rule alone stays green if `mediaPreview.ts` keeps its own path).
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'preview-profiles-'));
const temp = join(root, 'T');
mkdirSync(temp);
const paths: Record<string, string> = { temp, userData: join(root, 'profile-a'), logs: join(root, 'logs') };
const moduleWithLoad = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
const realLoad = moduleWithLoad._load;
moduleWithLoad._load = function (request: string, ...rest: unknown[]) {
  if (request === 'electron') {
    return {
      app: { getPath: (name: string) => paths[name] ?? join(root, name), isPackaged: false, getName: () => 'test' },
      protocol: { registerSchemesAsPrivileged() {}, handle() {} },
    };
  }
  return realLoad.call(this, request, ...rest);
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
const mp = require('./mediaPreview') as typeof import('./mediaPreview');
after(() => rmSync(root, { recursive: true, force: true }));

function seed(profile: string): string {
  paths.userData = join(root, profile);
  const dir = mp.previewDir();
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'photo.jpg');
  writeFileSync(file, 'x');
  return file;
}

test('264: clearing one profile leaves the other profile\'s previews on disk', () => {
  const a = seed('profile-a');
  const b = seed('profile-b');
  paths.userData = join(root, 'profile-a');
  mp.clearPreviews('app start');
  assert.equal(existsSync(a), false, 'this profile\'s own preview is emptied — the start-up clear still works');
  assert.equal(existsSync(b), true, 'the other instance\'s preview survives');
});

test('264: the quit and link-drop clears are the same wipe, scoped the same way', () => {
  const a = seed('profile-a');
  const b = seed('profile-b');
  paths.userData = join(root, 'profile-b');
  mp.clearPreviews('link dropped');
  assert.equal(existsSync(b), false);
  assert.equal(existsSync(a), true);
  paths.userData = join(root, 'profile-a');
  mp.clearPreviews('app quit');
  assert.equal(existsSync(a), false);
});

test('264, control: the folder this instance writes into is the one it clears', async () => {
  paths.userData = join(root, 'profile-c');
  const folder = await mp.previewFolder();
  assert.equal(folder, mp.previewDir());
  writeFileSync(join(folder, 'v.mp4'), 'x');
  mp.clearPreviews('app start');
  assert.equal(existsSync(folder), false);
});
