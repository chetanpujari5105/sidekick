/**
 * Resume records for interrupted **pre-hashed** Files pulls — the non-block path, where the phone's
 * `fs.transfer.begin` ack carries a whole-file `sha256` (DEC-19 option A, docs/protocol.md → *A
 * pre-hashed Files pull may resume when the agreed digest is unchanged*).
 *
 * Separate from [PullResumeStore] on purpose (owner, 2026-11-26): that store's records are block
 * records, its `pausedPulls()` would list these as paused block pulls, and its cap refuses a pull.
 *
 * - **16 records, 7 days** — copied from the block store as a choice, not a measurement.
 * - **At 16, a new interruption is simply not recorded** ([save] returns false). Nothing is evicted
 *   and no pull is refused: an unrecorded interruption restarts from 0, which is what every pull on
 *   this path did before.
 * - **Expiry drops the record only.** The partial is left where it is — today's treatment of every
 *   partial with no record — so this file adds no deletion path of its own.
 *
 * Records live in the app's private data folder, keyed by the paired phone's fingerprint + `rootId` +
 * document id, so a record is never offered to a different phone.
 */
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { PullResumeStore } from './pullResume';

export const MAX_PREHASH_RECORDS = 16;
export const MAX_PREHASH_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export interface PrehashPullRecord {
  v: 1;
  /** The paired phone's pinned certificate fingerprint. */
  phone: string;
  rootId: string;
  id: string;
  /** The agreed size and digest from the ack of the attempt that was interrupted. */
  size: number;
  sha256: string;
  /** The final name the pull was heading for; the partial is `pullPartPathFor(destination)`. */
  destination: string;
  /** Bytes the partial held when the attempt stopped. */
  bytes: number;
  createdAtMs: number;
  updatedAtMs: number;
}

type Key = { phone: string; rootId: string; id: string };

export class PrehashPullStore {
  constructor(private readonly dir: string) {}

  private pathOf(k: Key): string {
    return join(this.dir, `${PullResumeStore.keyOf(k.phone, k.rootId, k.id)}.json`);
  }

  /** Every readable record; a file that does not parse as one is left alone. */
  async all(): Promise<PrehashPullRecord[]> {
    const names = await fs.readdir(this.dir).catch(() => [] as string[]);
    const out: PrehashPullRecord[] = [];
    for (const n of names) {
      if (!/^[0-9a-f]{64}\.json$/.test(n)) continue;
      const r = await fs.readFile(join(this.dir, n), 'utf8').then((t) => JSON.parse(t) as PrehashPullRecord, () => null);
      if (r?.v === 1 && typeof r.sha256 === 'string' && typeof r.destination === 'string') out.push(r);
    }
    return out;
  }

  async find(phone: string, rootId: string, id: string): Promise<PrehashPullRecord | null> {
    const r = await fs.readFile(this.pathOf({ phone, rootId, id }), 'utf8').then((t) => JSON.parse(t) as PrehashPullRecord, () => null);
    return r?.v === 1 && r.phone === phone && r.rootId === rootId && r.id === id && typeof r.sha256 === 'string' ? r : null;
  }

  /** Drops records older than 7 days — the record only, never a partial. Returns how many. */
  async sweep(nowMs: number): Promise<number> {
    let n = 0;
    for (const r of await this.all()) {
      if (nowMs - r.createdAtMs <= MAX_PREHASH_AGE_MS) continue;
      await this.remove(r);
      n += 1;
    }
    return n;
  }

  /**
   * Writes [record] atomically, readable by this user only — unless it would be a 17th live record,
   * in which case nothing is written and this returns false. Replacing a file's own record always fits.
   */
  async save(record: PrehashPullRecord, nowMs: number): Promise<boolean> {
    await this.sweep(nowMs);
    if (!(await this.find(record.phone, record.rootId, record.id)) && (await this.all()).length >= MAX_PREHASH_RECORDS) return false;
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    const target = this.pathOf(record);
    const tmp = `${target}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(record), { mode: 0o600 });
    await fs.rename(tmp, target);
    return true;
  }

  async remove(k: Key): Promise<void> {
    await fs.rm(this.pathOf(k), { force: true });
  }
}
