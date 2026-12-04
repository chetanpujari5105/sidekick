import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * macOS's Local Network privacy keys on the main executable's Mach-O UUID (TN3179). Stock Electron
 * ships one UUID for every app built on the same version, and on the owner's Mac the system's
 * `networkextension.uuidcache.plist` mapped Sidekick's UUID to `com.github.Electron` as well — so the
 * packaged app's permission was not its own. The hook stamps a fixed Sidekick UUID before signing.
 */
interface MachoUuid {
  SIDEKICK_EXECUTABLE_UUID: string;
  readMachOUuid(binary: Buffer): string;
  setMachOUuid(binary: Buffer, uuid: string): string;
}
const load = async (): Promise<MachoUuid> => (await import('../../build/machoUuid.mjs')) as unknown as MachoUuid;

const ELECTRON_43_4_1_UUID = '4C4C4470-5555-3144-A124-518576DD11E3';

/** A minimal thin 64-bit Mach-O: header, one LC_SEGMENT_64-sized filler command, then LC_UUID. */
function fakeMachO(uuidHex: string): Buffer {
  const header = Buffer.alloc(32);
  header.writeUInt32LE(0xfeedfacf, 0);
  header.writeUInt32LE(2, 16); // ncmds
  header.writeUInt32LE(72 + 24, 20); // sizeofcmds
  const filler = Buffer.alloc(72);
  filler.writeUInt32LE(0x19, 0); // LC_SEGMENT_64
  filler.writeUInt32LE(72, 4);
  const uuid = Buffer.alloc(24);
  uuid.writeUInt32LE(0x1b, 0); // LC_UUID
  uuid.writeUInt32LE(24, 4);
  Buffer.from(uuidHex.replace(/-/g, ''), 'hex').copy(uuid, 8);
  return Buffer.concat([header, filler, uuid, Buffer.from('tail')]);
}

test('the Sidekick executable UUID is a fixed value and is not stock Electron’s', async () => {
  const { SIDEKICK_EXECUTABLE_UUID } = await load();
  // Fixed, not per build: a UUID that changes every release is a new program to macOS every release.
  assert.equal(SIDEKICK_EXECUTABLE_UUID, 'DCFC96F2-7C27-4AB9-9A43-55B161A76C3F');
  assert.notEqual(SIDEKICK_EXECUTABLE_UUID, ELECTRON_43_4_1_UUID);
});

test('setMachOUuid rewrites LC_UUID, returns the old one, and touches no other byte', async () => {
  const { setMachOUuid, readMachOUuid, SIDEKICK_EXECUTABLE_UUID } = await load();
  const binary = fakeMachO(ELECTRON_43_4_1_UUID);
  const before = Buffer.from(binary);
  assert.equal(readMachOUuid(binary), ELECTRON_43_4_1_UUID, 'control: the reader sees the original');
  assert.equal(setMachOUuid(binary, SIDEKICK_EXECUTABLE_UUID), ELECTRON_43_4_1_UUID);
  assert.equal(readMachOUuid(binary), SIDEKICK_EXECUTABLE_UUID);
  const changed = [...binary].map((byte, i) => (byte === before[i] ? -1 : i)).filter((i) => i >= 0);
  assert.ok(changed.length > 0 && changed.every((i) => i >= 32 + 72 + 8 && i < 32 + 72 + 24), `only the 16 UUID bytes change, got ${changed}`);
});

test('setMachOUuid refuses what it cannot patch rather than guessing', async () => {
  const { setMachOUuid } = await load();
  const good = 'DCFC96F2-7C27-4AB9-9A43-55B161A76C3F';
  assert.throws(() => setMachOUuid(Buffer.from('not a mach-o at all, just text'), good));
  const fat = Buffer.alloc(64);
  fat.writeUInt32BE(0xcafebabe, 0);
  assert.throws(() => setMachOUuid(fat, good), /universal/i);
  const noUuid = fakeMachO(ELECTRON_43_4_1_UUID);
  noUuid.writeUInt32LE(0x2, 32 + 72); // the LC_UUID command becomes something else
  assert.throws(() => setMachOUuid(noUuid, good), /LC_UUID/);
  assert.throws(() => setMachOUuid(fakeMachO(ELECTRON_43_4_1_UUID), 'not-a-uuid'));
});

test('a real Electron executable, patched, reads back the new UUID through dwarfdump', async () => {
  const { setMachOUuid, SIDEKICK_EXECUTABLE_UUID } = await load();
  const source = join(__dirname, '..', '..', 'node_modules', 'electron', 'dist', 'Electron.app', 'Contents', 'MacOS', 'Electron');
  const copy = join(mkdtempSync(join(tmpdir(), 'sidekick-uuid-')), 'Electron');
  copyFileSync(source, copy);
  const binary = readFileSync(copy);
  const old = setMachOUuid(binary, SIDEKICK_EXECUTABLE_UUID);
  writeFileSync(copy, binary);
  const out = execFileSync('dwarfdump', ['--uuid', copy], { encoding: 'utf8' });
  assert.match(out, new RegExp(`UUID: ${SIDEKICK_EXECUTABLE_UUID} `), `dwarfdump said: ${out}`);
  assert.notEqual(old, SIDEKICK_EXECUTABLE_UUID, 'control: the stock binary did not already carry it');
});

test('the afterPack hook stamps the UUID before it signs anything, and gates on reading it back', () => {
  const hook = readFileSync(join(__dirname, '..', '..', 'build', 'adhoc-sign.mjs'), 'utf8');
  const stamp = hook.indexOf('setMachOUuid(');
  const firstSign = hook.indexOf('sign(t)');
  assert.ok(stamp > 0, 'the hook stamps the main executable');
  assert.ok(stamp < firstSign, 'stamped before the first signature, or the seal would not cover it');
  assert.match(hook, /dwarfdump/, 'the packaged executable is read back after signing');
});
