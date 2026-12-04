// The main executable's Mach-O UUID (LC_UUID), read and rewritten in place.
//
// macOS's Local Network privacy tracks a program partly by this UUID (Apple TN3179: "If your main
// executable has no UUID, or shares a UUID with other programs, local network privacy may behave
// weirdly"). Stock Electron ships the same UUID in every app built on one Electron version, and on
// the owner's Mac the system mapped Sidekick's UUID to `com.github.Electron` too (2026-12-04). So the
// afterPack hook stamps a fixed Sidekick UUID before anything is signed.
//
// Fixed, not random per build: a UUID that changes every release would make every update a new
// program to macOS, and a new Local Network prompt each time.

export const SIDEKICK_EXECUTABLE_UUID = 'DCFC96F2-7C27-4AB9-9A43-55B161A76C3F';

const MH_MAGIC_64 = 0xfeedfacf;
const FAT_MAGIC = 0xcafebabe;
const LC_UUID = 0x1b;

function uuidOffset(binary) {
  if (binary.length >= 4 && binary.readUInt32BE(0) === FAT_MAGIC) {
    // shortcut: thin arm64 only, which is what electron-builder.yml builds; patch each slice if a universal build is added.
    throw new Error('machoUuid: a universal (fat) binary is not handled; the build is arm64 only');
  }
  if (binary.length < 32 || binary.readUInt32LE(0) !== MH_MAGIC_64) throw new Error('machoUuid: not a 64-bit Mach-O');
  const ncmds = binary.readUInt32LE(16);
  let at = 32;
  for (let i = 0; i < ncmds; i++) {
    const cmd = binary.readUInt32LE(at);
    const size = binary.readUInt32LE(at + 4);
    if (cmd === LC_UUID) return at + 8;
    if (size < 8) break;
    at += size;
  }
  throw new Error('machoUuid: no LC_UUID load command');
}

const format = (hex) =>
  `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`.toUpperCase();

export function readMachOUuid(binary) {
  const at = uuidOffset(binary);
  return format(binary.subarray(at, at + 16).toString('hex'));
}

/** Writes [uuid] into [binary]'s LC_UUID and returns the UUID it replaced. */
export function setMachOUuid(binary, uuid) {
  if (!/^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/i.test(uuid)) {
    throw new Error(`machoUuid: not a UUID: ${uuid}`);
  }
  const at = uuidOffset(binary);
  const old = format(binary.subarray(at, at + 16).toString('hex'));
  Buffer.from(uuid.replace(/-/g, ''), 'hex').copy(binary, at);
  return old;
}
