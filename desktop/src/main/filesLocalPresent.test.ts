import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { localCopyPresent } from './files';

// Defect 249: whether a copy the pane remembers is still the file it pulled. Reaches the real
// filesystem through `lstat`; not reached: the IPC hop and the produced-files gate in main.ts.
test('249: a copy counts as on this Mac only while a regular file of the phone file\'s size is at its path', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cs249-'));
  try {
    const file = join(dir, 'a.bin');
    writeFileSync(file, Buffer.alloc(3));
    assert.equal(await localCopyPresent(file, 3), true, 'control: the copy as pulled');
    assert.equal(await localCopyPresent(file, 4), false, 'a different size is not the file that was pulled');
    assert.equal(await localCopyPresent(join(dir, 'gone.bin'), 3), false, 'moved away');
    mkdirSync(join(dir, 'd'));
    assert.equal(await localCopyPresent(join(dir, 'd'), 0), false, 'a folder at the path is not the copy');
    symlinkSync(file, join(dir, 'link.bin'));
    assert.equal(await localCopyPresent(join(dir, 'link.bin'), 3), false, 'lstat: a link to a file is not the file this app wrote');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
