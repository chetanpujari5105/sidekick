import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The Developer ID path, prepared before there is an account (2.1.2): `npm run dist:signed` needs only the
 * owner's four Apple values. Not reached here: a real signature or a notarisation — no identity exists.
 */
const desktop = join(__dirname, '..', '..');

test('dist:signed refuses, naming every missing Apple value, before it builds anything', () => {
  const env: Record<string, string> = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' };
  const run = spawnSync(process.execPath, [join(desktop, 'scripts', 'dist-signed.mjs')], { env, encoding: 'utf8' });
  assert.equal(run.status, 1);
  for (const name of ['APPLE_SIGN_IDENTITY', 'APPLE_ID', 'APPLE_APP_SPECIFIC_PASSWORD', 'APPLE_TEAM_ID']) {
    assert.match(run.stderr, new RegExp(name), name);
  }
  assert.doesNotMatch(run.stdout + run.stderr, /electron-builder version/, 'nothing was built');
});

test('dist:signed refuses an identity that is not a Developer ID Application certificate', () => {
  const env = {
    PATH: process.env.PATH ?? '',
    HOME: process.env.HOME ?? '',
    APPLE_SIGN_IDENTITY: 'Apple Development: someone (ABCDE12345)',
    APPLE_ID: 'a@b.c',
    APPLE_APP_SPECIFIC_PASSWORD: 'x',
    APPLE_TEAM_ID: 'ABCDE12345',
  };
  const run = spawnSync(process.execPath, [join(desktop, 'scripts', 'dist-signed.mjs')], { env, encoding: 'utf8' });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /Developer ID Application/);
});

test('with a Developer ID the hook still writes the fuses and the UUID, and leaves signing to electron-builder', () => {
  const hook = readFileSync(join(desktop, 'build', 'adhoc-sign.mjs'), 'utf8');
  const stamp = hook.indexOf('setMachOUuid(');
  const handOff = hook.indexOf("process.env.SIDEKICK_DEVELOPER_ID === '1'");
  const firstSign = hook.indexOf('sign(t)');
  assert.ok(stamp > 0 && handOff > stamp, 'the UUID is stamped on both paths');
  assert.ok(handOff < firstSign, 'the hand-off happens before any ad-hoc signature');
  assert.match(readFileSync(join(desktop, 'package.json'), 'utf8'), /"dist:signed": "node scripts\/dist-signed\.mjs"/);
  assert.match(readFileSync(join(desktop, 'scripts', 'dist-signed.mjs'), 'utf8'), /spawnSync\('dwarfdump'[\s\S]*includes\(`UUID: \$\{SIDEKICK_EXECUTABLE_UUID\} `\)/, 'the signed build is gated on the UUID too');
  assert.match(readFileSync(join(desktop, 'scripts', 'dist-signed.mjs'), 'utf8'), /`-c\.mac\.entitlements=\$\{entitlements\}`/, 'the signed build drops disable-library-validation (D14)');
});
