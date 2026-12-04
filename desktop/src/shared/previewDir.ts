import { createHash } from 'node:crypto';
import { join } from 'node:path';

/**
 * Defect 264: the folder that holds originals fetched **for viewing**, one per profile.
 *
 * It used to be `<temp>/sidekick-preview` for every instance. Each instance empties its preview folder at start, on
 * link drop and at quit (`main/mediaPreview.ts`), so two instances on one Mac — a development copy beside the
 * packaged app — deleted each other's previews from under their `sidekick-media://` tokens. Keyed by a digest of the
 * profile folder: the same profile finds its own folder again after a restart (so the start-up clear still empties
 * what a crash left), a different profile never touches it, and the temp listing does not carry the user's path.
 *
 * Main-process only (not loaded by the page), so it may use `node:` modules and `export`.
 */
export function previewDirFor(tempDir: string, userDataDir: string): string {
  const key = createHash('sha256').update(userDataDir).digest('hex').slice(0, 16);
  return join(tempDir, `sidekick-preview-${key}`);
}
