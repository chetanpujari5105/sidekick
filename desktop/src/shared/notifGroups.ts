/**
 * Roadmap row 5: the Notifications pane grouped by app. Mac-side only, by ruling (B7) — no per-app
 * filter, and nothing new on the wire. The phone still reports the whole shade; the Mac decides how
 * to lay it out, the same division the group-summary rule already uses.
 *
 * ### The three decisions, and why each is the one it is
 *
 *  1. **A group is one package, never one label.** `appName` is what `AppLabels.of` resolved, and
 *     two apps can resolve to the same word (two vendors' *Messages* apps, say). Grouping by label
 *     would put one app's rows under the other.
 *  2. **Order is the order the list arrived in.** Groups are placed where their first row was and
 *     each group keeps its rows in arrival order. Main sends the list newest first
 *     (`NotificationStore.all()`), so the app with the newest notification leads — but this rule
 *     does not sort, so it cannot disagree with the list about what "newest" means.
 *  3. **A header only at two rows or more.** Every row already draws its app's tile and name; a
 *     header over a lone row says the name twice and costs a row of the list for nothing.
 *
 * There is no collapse. Hiding one app's rows is a per-app filter by another name, which the ruling
 * excludes — and it would make the sidebar badge count rows the pane is not showing.
 *
 * Plain script, no `export` — the page loads this with a `<script>` tag (defect 94).
 */

/** How many rows an app needs before its group carries a header. */
const NOTIF_GROUP_HEADED_AT = 2;

interface NotifGroup<T> {
  package: string;
  /** Whether this group draws a header; false for an app with a single row. */
  headed: boolean;
  rows: T[];
}

function notifGroups<T extends { package: string }>(rows: T[]): Array<NotifGroup<T>> {
  const byPackage = new Map<string, NotifGroup<T>>();
  for (const one of rows) {
    let group = byPackage.get(one.package);
    if (!group) {
      group = { package: one.package, headed: false, rows: [] };
      byPackage.set(one.package, group);
    }
    group.rows.push(one);
  }
  // A Map iterates in insertion order, which is first-appearance order.
  const groups = [...byPackage.values()];
  for (const group of groups) group.headed = group.rows.length >= NOTIF_GROUP_HEADED_AT;
  return groups;
}

{
  const g = globalThis as Record<string, unknown>;
  g.notifGroups = notifGroups;
  g.NOTIF_GROUP_HEADED_AT = NOTIF_GROUP_HEADED_AT;
}

if (typeof module !== 'undefined') {
  module.exports = { notifGroups, NOTIF_GROUP_HEADED_AT };
}
