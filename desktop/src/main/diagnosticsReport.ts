/**
 * The text behind the pairing screen's "Copy diagnostics" button (2.1.2): one file a person can send
 * when their phone will not connect.
 *
 * It reuses the log rather than keeping a second record: every address tried is already a
 * `Trying <host>:<port> (<via>)` line, every failure a `<host> failed: <reason>` line, and every round a
 * `No phone answered — … diagnosis …` summary. Only connection tags are kept, so nothing a person copied,
 * texted or stored in contacts can reach the file.
 */

/** `<iso> <level> [tag] text`, the logger's line format. */
const KEPT_TAGS = /^\S+ [A-Z] \[(app|link|discovery|pairing|identity)\] /;
const MAX_LINES = 400;

export interface DiagnosticsInput {
  appVersion: string;
  macOS: string;
  arch: string;
  status: { phase?: string; paired?: boolean; lastError?: string; lastReach?: { kind: string; localNetworkSuspected: boolean } } | null;
  gateway: string | null;
  macAddress: string;
  /** `tailLog`'s order: newest first. */
  logNewestFirst: string[];
}

export function diagnosticsReport(input: DiagnosticsInput): string {
  const s = input.status;
  const lines = input.logNewestFirst.filter((line) => KEPT_TAGS.test(line));
  const kept = lines.slice(0, MAX_LINES).reverse();
  return [
    'Sidekick diagnostics',
    `Sidekick ${input.appVersion} · macOS ${input.macOS} · ${input.arch}`,
    `Link: ${s?.phase ?? 'unknown'} · paired: ${s?.paired ? 'yes' : 'no'}`,
    `Last round: ${s?.lastReach ? `${s.lastReach.kind}${s.lastReach.localNetworkSuspected ? ' (Local Network suspected)' : ''}` : 'none yet'}`,
    `Last error: ${s?.lastError ?? 'none'}`,
    `This Mac: ${input.macAddress} · default gateway: ${input.gateway ?? 'none'}`,
    '',
    `Connection log, oldest first (${kept.length} of ${input.logNewestFirst.length} recent lines; other features left out):`,
    ...kept,
    '',
  ].join('\n');
}
