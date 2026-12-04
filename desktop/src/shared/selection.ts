/**
 * What a click does to a selection, for every pane that holds one — Files and Photos (feedback round 1,
 * item 5).
 *
 * ### Why one rule
 *
 * Files had its own `selectOn`; Photos had none at all. Two copies of a selection rule drift — the
 * ⌘-click fix below would land in one and not the other — so the decision lives here and both panes
 * call it with the order they actually drew.
 *
 * ### The rule, as Finder has it
 *
 * - **Click** replaces the selection with the item, and makes it the anchor.
 * - **⇧-click** selects the range from the anchor to the item, over the order **as drawn** (sorted,
 *   filtered) — never over a copy in another order, or the range is one the person cannot see. The
 *   anchor stays where it was, so a second ⇧-click re-draws the range from the same place. An anchor
 *   that is not in the drawn order (scrolled out of what is loaded, filtered away) falls back to a
 *   plain click rather than guessing at a range whose far end is not there.
 * - **⌘-click** (or Ctrl) toggles the item and makes it the anchor. Toggling off the last item leaves
 *   **nothing selected**, which is what Finder does; Files used to refuse that and keep it selected.
 * - **Select all** takes every drawn item, in drawn order, anchored at the first.
 *
 * `current` is the one item the detail card describes. It follows the click, and when a ⌘-click
 * removes it, it moves to the first item still selected in drawn order — so the card never describes
 * something no longer selected.
 *
 * Plain script, the `filesRoots.ts` shape: no `export`, the bindings at the foot.
 */

interface SelectionState {
  /** Selected ids, in drawn order. */
  ids: string[];
  anchor: string | null;
  current: string | null;
}

function selectionAfterClick(
  state: SelectionState,
  id: string,
  order: readonly string[],
  mods: { extend: boolean; toggle: boolean },
): SelectionState {
  if (mods.extend && state.anchor !== null) {
    const from = order.indexOf(state.anchor);
    const to = order.indexOf(id);
    if (from !== -1 && to !== -1) {
      const [lo, hi] = from <= to ? [from, to] : [to, from];
      return { ids: order.slice(lo, hi + 1), anchor: state.anchor, current: id };
    }
  }
  if (mods.toggle) {
    const held = new Set(state.ids);
    if (held.has(id)) {
      held.delete(id);
      const ids = order.filter((one) => held.has(one));
      const current = state.current !== null && state.current !== id && held.has(state.current) ? state.current : (ids[0] ?? null);
      return { ids, anchor: id, current };
    }
    held.add(id);
    return { ids: order.filter((one) => held.has(one)), anchor: id, current: id };
  }
  return { ids: [id], anchor: id, current: id };
}

function selectionOfAll(order: readonly string[]): SelectionState {
  return { ids: [...order], anchor: order[0] ?? null, current: order[0] ?? null };
}

/**
 * Whether ⌘A (or Edit ▸ Select All) belongs to a pane rather than to the page's text: not while a text
 * field has focus, where it must still select the field's text.
 */
function selectAllBelongsToPane(active: { tagName?: string; isContentEditable?: boolean; type?: string } | null): boolean {
  if (!active) return true;
  if (active.isContentEditable) return false;
  const tag = (active.tagName ?? '').toUpperCase();
  if (tag === 'TEXTAREA') return false;
  if (tag === 'INPUT') {
    const type = (active.type ?? 'text').toLowerCase();
    return ['button', 'checkbox', 'radio', 'range', 'submit', 'reset', 'color', 'file', 'image'].includes(type);
  }
  return true;
}

{
  const g = globalThis as Record<string, unknown>;
  g.selectionAfterClick = selectionAfterClick;
  g.selectionOfAll = selectionOfAll;
  g.selectAllBelongsToPane = selectAllBelongsToPane;
}

if (typeof module !== 'undefined') {
  module.exports = { selectionAfterClick, selectionOfAll, selectAllBelongsToPane };
}
