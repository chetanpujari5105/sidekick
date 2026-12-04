// `npm run dist:signed`: the Developer ID build — signed, notarised, stapled — once the owner has an Apple
// Developer Program membership. Prepared in 2.1.2 so the only thing missing is the account.
//
// Needs, in the environment (never in a file in this repo):
//   APPLE_SIGN_IDENTITY          the keychain name, e.g. "Developer ID Application: Chetan Pujari (ABCDE12345)"
//   APPLE_ID                     the Apple Account email used for notarisation
//   APPLE_APP_SPECIFIC_PASSWORD  an app-specific password for that account (appleid.apple.com)
//   APPLE_TEAM_ID                the 10-character Team ID
//
// The afterPack hook (build/adhoc-sign.mjs) still writes the fuses and Sidekick's executable UUID; with
// SIDEKICK_DEVELOPER_ID=1 it skips its ad-hoc signature and electron-builder signs and notarises instead.
// The check at the end gates: a build that Gatekeeper does not accept as notarised is not a release.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SIDEKICK_EXECUTABLE_UUID } from '../build/machoUuid.mjs';

const desktop = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const needed = ['APPLE_SIGN_IDENTITY', 'APPLE_ID', 'APPLE_APP_SPECIFIC_PASSWORD', 'APPLE_TEAM_ID'];
const missing = needed.filter((name) => !process.env[name]);
if (missing.length) {
  console.error(`dist:signed: missing ${missing.join(', ')}. See the header of scripts/dist-signed.mjs.`);
  process.exit(1);
}
const identity = process.env.APPLE_SIGN_IDENTITY;
if (!identity.startsWith('Developer ID Application:')) {
  console.error(`dist:signed: APPLE_SIGN_IDENTITY must be a "Developer ID Application: …" certificate, got "${identity}".`);
  process.exit(1);
}

const run = (cmd, args, env = {}) => {
  const r = spawnSync(cmd, args, { cwd: desktop, stdio: 'inherit', env: { ...process.env, ...env } });
  if (r.status !== 0) process.exit(r.status ?? 1);
};
// D14 / steps doc C4: disable-library-validation is needed only while ad-hoc (no Team ID). Drop it here.
const entitlements = path.join(tmpdir(), 'sidekick-entitlements.signed.plist');
writeFileSync(
  entitlements,
  readFileSync(path.join(desktop, 'build', 'entitlements.mac.plist'), 'utf8')
    .replace(/[ \t]*<key>com\.apple\.security\.cs\.disable-library-validation<\/key>\s*<true\/>\n?/, ''),
);
run('npm', ['run', 'build']);
run(
  'npx',
  [
    'electron-builder', '--mac', '--publish', 'never',
    // electron-builder takes the name without its "Developer ID Application: " prefix.
    `-c.mac.identity=${identity.replace(/^Developer ID Application:\s*/, '')}`,
    '-c.mac.notarize=true',
    `-c.mac.entitlements=${entitlements}`,
    `-c.mac.entitlementsInherit=${entitlements}`,
  ],
  { SIDEKICK_DEVELOPER_ID: '1' },
);

const app = path.join(desktop, 'release', 'mac-arm64', 'Sidekick.app');
if (!existsSync(app)) {
  console.error(`dist:signed: ${app} was not produced`);
  process.exit(1);
}
// The afterPack hook's own dwarfdump gate runs only on the ad-hoc path, so check the UUID here too.
const uuid = spawnSync('dwarfdump', ['--uuid', path.join(app, 'Contents', 'MacOS', 'Sidekick')], { encoding: 'utf8' }).stdout;
if (!uuid.includes(`UUID: ${SIDEKICK_EXECUTABLE_UUID} `)) {
  console.error(`dist:signed: the main executable does not carry Sidekick's UUID:\n${uuid}`);
  process.exit(1);
}
const signature = spawnSync('codesign', ['-dv', '--verbose=4', app], { encoding: 'utf8' }).stderr;
const verdict = spawnSync('spctl', ['-a', '-vv', '-t', 'exec', app], { encoding: 'utf8' }).stderr;
execFileSync('xcrun', ['stapler', 'validate', app], { stdio: 'inherit' });
if (!signature.includes(`TeamIdentifier=${process.env.APPLE_TEAM_ID}`) || !/accepted/.test(verdict) || !/Notarized Developer ID/.test(verdict)) {
  console.error(`dist:signed: Gatekeeper did not accept the build as notarised.\n${signature}\n${verdict}`);
  process.exit(1);
}
console.log(`dist:signed: OK — ${verdict.trim()}`);
