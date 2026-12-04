/**
 * What the phone did with a `clip.push`, read once from its ack and said the same way everywhere — the log
 * line, the Activity row and the press notice (defect 238).
 *
 * `docs/protocol.md` → *The `clip.push` ack therefore says what the receiver did*: `applied`, and
 * `arrival` — `APPLY`, `OFFER` or `KEEP_ONLY`. `OFFER` means a notification is on screen and the owner
 * has not tapped it yet. It is the phone's **default** (auto-apply is off out of the box), and it is a
 * state, not a failure: the entry is one tap from the phone's clipboard. Reading only `applied` folded
 * it into `KEEP_ONLY` and reported every ordinary copy as *"Phone did not apply it — the phone did not
 * say why"*.
 *
 * An ack with no `arrival` (a phone older than the field) and `applied: false` is read as **kept**, the
 * claim that says less: nothing on screen is promised that the phone did not say it showed.
 */

export type PushArrival = 'applied' | 'offered' | 'kept';

export interface PushAck {
  /** What was pushed — a press can send either, so the reading carries it rather than its caller. */
  what: 'text' | 'image';
  bytes: number;
  applied: boolean;
  arrival: PushArrival;
  /** The phone's sentence, present only when something could not be delivered. */
  note?: string;
}

const NO_REASON = 'the phone did not say why';

export function pushAckOf(what: 'text' | 'image', bytes: number, ack: Record<string, unknown> | undefined): PushAck {
  const applied = ack?.applied === true;
  const arrival: PushArrival = applied ? 'applied' : ack?.arrival === 'OFFER' ? 'offered' : 'kept';
  const note = typeof ack?.reason === 'string' ? ack.reason : undefined;
  return { what, bytes, applied, arrival, ...(note !== undefined ? { note } : {}) };
}

/** The clause in the sender's log line. */
export function pushLogWords(a: PushAck): string {
  if (a.arrival === 'applied') return 'applied on the phone';
  if (a.arrival === 'offered') return 'offered on the phone — waiting for a tap there';
  return `NOT applied — ${a.note ?? NO_REASON}`;
}

/** The Activity row. `how` is the detail for a delivered entry, e.g. `3.9 kB, automatically`. */
export function pushActivity(a: PushAck, how: string): { title: string; detail: string } {
  const image = a.what === 'image';
  if (a.arrival === 'applied') return { title: image ? 'Image sent to phone' : 'Sent to phone', detail: how };
  if (a.arrival === 'offered') {
    return { title: image ? 'Image offered on the phone' : 'Offered on the phone', detail: `${how} — waiting for a tap on the phone` };
  }
  return { title: image ? 'Phone did not apply the image' : 'Phone did not apply it', detail: a.note ?? NO_REASON };
}

/** The Clipboard pane's notice after a press. */
export function pushNotice(a: PushAck): string {
  if (a.arrival === 'applied') return `Sent ${a.bytes} bytes to the phone.`;
  if (a.arrival === 'offered') return `Sent ${a.bytes} bytes to the phone. It is waiting there for a tap on Copy to this phone.`;
  return `Sent ${a.bytes} bytes, but the phone did not put it on its clipboard — ${a.note ?? NO_REASON}.`;
}
