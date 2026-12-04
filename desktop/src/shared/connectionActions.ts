/**
 * Which of Settings → Connection's link actions a phase can use (UI polish plan S7).
 *
 * The pane used to draw all three in every state, so while connected *Connect* and *Retry now* sat
 * beside the link they would only interrupt. Connected: *Disconnect*. Anything else: *Connect* and
 * *Retry now* — there is no link to disconnect. The renderer hides the rest; order and labels stay
 * as drawn.
 *
 * Plain script, the `selection.ts` shape: no `export`, the bindings at the foot.
 */

const CONNECTION_ACTIONS = ['Connect', 'Disconnect', 'Retry now'] as const;

function connectionActions(phase: string | null | undefined): string[] {
  return phase === 'connected' ? ['Disconnect'] : ['Connect', 'Retry now'];
}

{
  const g = globalThis as Record<string, unknown>;
  g.connectionActions = connectionActions;
  g.CONNECTION_ACTIONS = CONNECTION_ACTIONS;
}

if (typeof module !== 'undefined') {
  module.exports = { connectionActions, CONNECTION_ACTIONS };
}
