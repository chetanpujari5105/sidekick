/**
 * The guided reconnect (roadmap row 2): four checks a person makes when the phone will not connect,
 * in the order they make them — same network → Local Network allowed → Sidekick running on the
 * phone → paired — and, for each, what this Mac actually knows.
 *
 * ### The two rules that make it honest
 *
 * - **It never writes a reason of its own.** When a step is the problem, its text is the status's
 *   `lastError`, verbatim: the sentence `classifyLinkError` / `reachSentence` already wrote and every
 *   other surface already shows. The guide's only decision is *which step that sentence is about*,
 *   and it decides that from `lastFailureKind` and `lastReach` — closed sets — never from the prose.
 *   The one problem with no `lastError` (a Mac with no phone paired) reuses the two sentences the
 *   pairing screen already draws.
 * - **It claims a step passed only on evidence this Mac holds.** A phone that answered TLS proves the
 *   network, the Local Network permission and the app; a TCP refusal proves local sends work and
 *   nothing more (it may be another device at that address); a timeout proves nothing. Anything it
 *   cannot see is a **check** — an instruction with no verdict — and anything that cannot be judged
 *   until an earlier step is fixed is **after**. macOS gives apps no way to read the Local Network
 *   switch, so that step is never *passed* from a setting, only from a reply.
 *
 * Plain script, no `export` — the page loads this with a `<script>` tag (defect 94).
 */

type GuideStepId = 'network' | 'local-network' | 'phone-app' | 'pairing';

/**
 * - `ok` — passed, on evidence this Mac holds.
 * - `problem` — the step the Mac's own reason is about.
 * - `check` — this Mac cannot see it; the text says what to look at, and claims nothing.
 * - `after` — cannot be judged until a step above it is fixed.
 */
type GuideStepState = 'ok' | 'problem' | 'check' | 'after';

interface GuideStep {
  id: GuideStepId;
  title: string;
  state: GuideStepState;
  text: string;
}

interface ReconnectGuide {
  headline: string;
  steps: GuideStep[];
}

interface ReconnectGuideInput {
  phase?: string;
  pairing?: 'unpaired' | 'paired' | 'repudiated';
  lastError?: string;
  lastFailureKind?: string;
  /** `ReachDiagnosis` as the status carries it: the round's outcome kind, and the Local Network suspicion. */
  lastReach?: { kind: string; localNetworkSuspected: boolean };
}

const GUIDE_STEP_IDS: GuideStepId[] = ['network', 'local-network', 'phone-app', 'pairing'];
const GUIDE_STEP_TITLES = ['Same network', 'Local Network allowed', 'Sidekick open on the phone', 'Paired'];

/** Passed, and what proved it. Each is a fact the Mac observed, never a setting it read. */
const GUIDE_OK: Record<GuideStepId, string> = {
  network: 'This Mac reached the phone.',
  'local-network': 'This Mac’s messages on the local network are getting replies.',
  'phone-app': 'Sidekick on the phone answered.',
  pairing: 'Paired, and the phone accepted this Mac.',
};

/**
 * Passed, for a Mac with **no phone paired**. The evidence is the same reply, but an unpaired Mac has
 * nothing to identify the phone by — a refusal says *a* phone running Sidekick answered, not that it is
 * yours. Found on hardware (2026-11-15): a throwaway profile was refused by the gateway's Sidekick and
 * the paired wording said *"This Mac reached the phone"*, a claim no unpaired Mac can make.
 */
const GUIDE_OK_UNPAIRED: Record<GuideStepId, string> = {
  network: 'A phone running Sidekick answered this Mac on this network.',
  'local-network': GUIDE_OK['local-network'],
  'phone-app': 'Sidekick answered on a phone at that address. This Mac cannot tell which phone until it is paired.',
  pairing: GUIDE_OK.pairing,
};

/** What to look at, for a step this Mac cannot see. Instructions only: none of these is a verdict. */
const GUIDE_CHECK: Record<GuideStepId, string> = {
  network: 'Check that the phone and this Mac are on the same Wi-Fi, or that this Mac has joined the phone’s hotspot.',
  'local-network':
    'macOS gives apps no way to read this switch, so check it yourself: System Settings → Privacy & Security → ' +
    'Local Network, with Sidekick turned on.',
  'phone-app': 'Open Sidekick on the phone and leave it on screen while this Mac tries.',
  pairing: 'This Mac still has the phone stored. If Sidekick on the phone no longer lists this Mac, scan a new code.',
};

const GUIDE_AFTER = 'Fix the step above first. This one cannot be checked until then.';

/**
 * The pairing screen's own two sentences: `linkTone.pairingLabel` for an unpaired Mac and the
 * screen's subtitle (`navModel.ts`). Reused, not reworded — `reconnectGuide.test.ts` holds both
 * homes to them.
 */
const GUIDE_UNPAIRED = 'No phone paired. Scan this code once. After that the Mac reconnects on its own.';

/** Reach outcomes whose sentence is about the network, not about anything past it. */
const NETWORK_KINDS = new Set(['silent', 'no-route', 'nothing-to-try', 'bad-address']);

function reconnectGuide(input: ReconnectGuideInput): ReconnectGuide {
  const state: Record<GuideStepId, GuideStepState> = { network: 'check', 'local-network': 'check', 'phone-app': 'check', pairing: 'check' };
  const reason = input.lastError;
  let pairingText: string | null = null;

  if (input.phase === 'connected') {
    for (const id of GUIDE_STEP_IDS) state[id] = 'ok';
  } else {
    if (input.lastFailureKind === 'certificate-refused' || input.pairing === 'repudiated') {
      // The phone's TLS stack answered and refused our certificate: it was reached, over a local
      // network that delivers, by an app that is running. What failed is the trust.
      state.network = 'ok';
      state['local-network'] = 'ok';
      state['phone-app'] = 'ok';
      if (reason) state.pairing = 'problem';
    } else if (input.lastFailureKind === 'unreachable' && input.lastReach) {
      const { kind, localNetworkSuspected } = input.lastReach;
      if (localNetworkSuspected || kind === 'host-unreachable') {
        // Outranks every other outcome, as it does in `reachSentence`: every address fails for the
        // same reason, so nothing past this step can be judged.
        state['local-network'] = 'problem';
        state['phone-app'] = 'after';
        state.pairing = 'after';
      } else if (NETWORK_KINDS.has(kind)) {
        state.network = 'problem';
        state['local-network'] = 'after';
        state['phone-app'] = 'after';
        state.pairing = 'after';
      } else if (kind === 'refused') {
        // A reply from the local network, so sends work. Not proof the phone is the one answering.
        state['local-network'] = 'ok';
        state['phone-app'] = 'problem';
        state.pairing = 'after';
      } else if (kind === 'handshake-stalled') {
        state.network = 'ok';
        state['local-network'] = 'ok';
        state['phone-app'] = 'problem';
        state.pairing = 'after';
      }
    }
    if (input.pairing === 'unpaired') {
      // Known without any attempt: this Mac trusts no phone.
      state.pairing = 'problem';
      // A certificate refusal while unpaired is the ordinary state of an unpaired Mac (`pairingHealth`)
      // and says nothing about why; the pairing screen's own sentence is the reason.
      pairingText = GUIDE_UNPAIRED;
    }
  }

  const steps = GUIDE_STEP_IDS.map((id, index): GuideStep => {
    const s = state[id];
    const text =
      s === 'ok'
        ? (input.pairing === 'unpaired' ? GUIDE_OK_UNPAIRED : GUIDE_OK)[id]
        : s === 'problem'
          ? id === 'pairing' && pairingText !== null
            ? pairingText
            : (reason ?? GUIDE_CHECK[id])
          : s === 'after'
            ? GUIDE_AFTER
            : GUIDE_CHECK[id];
    return { id, title: GUIDE_STEP_TITLES[index]!, state: s, text };
  });

  const first = steps.findIndex((step) => step.state === 'problem');
  let headline: string;
  if (input.phase === 'connected') headline = 'Connected. Nothing to fix.';
  else if (first >= 0) headline = `The problem this Mac can see is step ${first + 1}: ${steps[first]!.title}.`;
  else if (reason) headline = reason;
  else if (input.phase === 'idle' || input.phase === undefined)
    headline = 'This Mac is not trying to connect now. Connect starts a try, and these steps fill in from what it finds.';
  else headline = 'Trying now. These steps fill in when this try ends.';

  return { headline, steps };
}

if (typeof globalThis !== 'undefined') {
  const g = globalThis as unknown as Record<string, unknown>;
  g.reconnectGuide = reconnectGuide;
  g.GUIDE_STEP_TITLES = GUIDE_STEP_TITLES;
}

if (typeof module !== 'undefined') {
  module.exports = { reconnectGuide, GUIDE_STEP_TITLES, GUIDE_UNPAIRED };
}
