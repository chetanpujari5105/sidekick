import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { notificationAccessCopy, NOTIFICATION_ACCESS_SCREENS } from './notificationAccess';

/*
 * UI polish plan M2 (2026-11-12). The phone's reason for an unavailable `notifications` or `remote`
 * capability is "missing Notification access" — a fragment, shown verbatim with nothing saying where
 * to fix it. The reason stays the phone's (never paraphrased, never parsed); the Mac adds the one
 * thing it can say for certain: which screen of Sidekick on the phone holds the switch.
 */
test('the phone’s reason is kept, made a sentence, and followed by where to fix it', () => {
  const copy = notificationAccessCopy('missing Notification access');
  assert.equal(copy.headline, 'Your phone isn’t sharing its notifications');
  assert.deepEqual(copy.body, [
    'Missing Notification access.',
    'To turn it on, open Sidekick on your phone and go to Set up Sidekick → Show notifications on your Mac.',
  ]);
});

test('a reason that is already a sentence is not changed', () => {
  const reason =
    'Granted in Settings, but Android has not started the service — turn the switch off and on again to rebind it.';
  assert.equal(notificationAccessCopy(reason).body[0], reason);
});

test('with no reason from the phone, it still says what is off and where', () => {
  const copy = notificationAccessCopy(null);
  assert.equal(copy.body.length, 2);
  assert.match(copy.body[0]!, /Notification access is off/);
});

test('the screens it names are the phone’s own labels, read from the phone’s source', () => {
  // The Mac cannot see the phone's screens, so the names must be checked against what draws them.
  const root = join(__dirname, '..', '..', '..');
  const settings = readFileSync(
    join(root, 'sync-module/src/main/java/com/chetan/connectsuite/sync/ui/settings/SyncSettingsScreen.kt'),
    'utf8',
  );
  const plan = readFileSync(join(root, 'app/src/main/java/com/chetan/connectsuite/setup/SetupPlan.kt'), 'utf8');
  assert.equal(NOTIFICATION_ACCESS_SCREENS.length, 2);
  assert.ok(settings.includes(`title = "${NOTIFICATION_ACCESS_SCREENS[0]}"`), 'the Set up row is titled this');
  assert.ok(plan.includes(`"${NOTIFICATION_ACCESS_SCREENS[1]}"`), 'the notification row is titled this');
});
