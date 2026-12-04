/**
 * One filter control for Messages, Clipboard and Activity (UI polish plan S6).
 *
 * The three panes drew three styles for the same job: Messages a lime-filled pill with outlined
 * siblings, Clipboard plain-text tabs with a tinted active one, Activity outlined chips. They now
 * share this one, the Messages pill, which is also the Calls strip's look. Calls keeps its own
 * builder because the owner asked for that pane to be left as it is (feedback round 1, item 7).
 *
 * **What is unified is the drawing, not which counts appear.** Each pane passes `count: null` where
 * its own rule draws none: Messages leaves the total and zeros off, while Clipboard and Activity
 * count every filter because the counts are each other's denominator. Both rules have recorded
 * reasons in their panes. The count is a separate span with a leading space, so the button reads
 * "Unread 3" to a screen reader and to `textContent`, and the flex gap sets the visual spacing.
 *
 * `hook` is the pane's own class, kept for its tests and its layout; it carries no visuals.
 */
function filterTab(options: {
  label: string;
  count: number | null;
  selected: boolean;
  hook: string;
  onSelect: () => void;
}): HTMLButtonElement {
  const tab = document.createElement('button');
  tab.type = 'button';
  tab.className = `filter-tab ${options.hook}`;
  tab.setAttribute('role', 'tab');
  tab.setAttribute('aria-selected', String(options.selected));
  const label = document.createElement('span');
  label.textContent = options.label;
  tab.appendChild(label);
  if (options.count !== null) {
    const count = document.createElement('span');
    count.className = 'filter-tab-count mono';
    count.textContent = ` ${options.count}`;
    tab.appendChild(count);
  }
  tab.addEventListener('click', options.onSelect);
  return tab;
}

{
  const g = globalThis as Record<string, unknown>;
  g.filterTab = filterTab;
}
