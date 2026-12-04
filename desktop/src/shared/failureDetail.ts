/**
 * The sentence an Activity row carries for a refusal, from whatever shape the caller answered with.
 *
 * Moved out of `main.ts` (where four call sites shared it and no test could reach it) for the owner's
 * ruling of 2026-11-13: **an Activity row carries a plain sentence and no machine code.** It used to
 * append ` (CODE)` to every detail, which put `CLIP_IMAGE_NOT_NEGOTIATED_SAID` in front of a person.
 * The code is still worth having — in the log — so [failureCode] hands it to the caller for that.
 *
 * It never returns an empty string: a `Send failed` row with a blank details column is a row that tells
 * you something went wrong and refuses to say what, which is worse than not recording it.
 */
export function describeFailure(result: unknown): string {
  const r = result as { reason?: unknown; error?: unknown } | null | undefined;
  const reason = typeof r?.reason === 'string' && r.reason.trim() ? r.reason : undefined;
  const error = typeof r?.error === 'string' && r.error.trim() ? r.error : undefined;
  return reason ?? error ?? 'Sidekick did not record why.';
}

/** The machine code on a refusal, for a log line. `null` when there is none. */
export function failureCode(result: unknown): string | null {
  const r = result as { code?: unknown } | null | undefined;
  return typeof r?.code === 'string' && r.code ? r.code : null;
}
