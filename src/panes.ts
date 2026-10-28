// Slice 3e pane layout planning: pure, no CLI, no Pi, no storage.
// A tab holds at most a 2x2 grid (four panes); overflow continues the label series
// (label, label-1, label-2 ...) so a lead can staff its own teams.

export const MAX_PANES_PER_TAB = 4;

export interface PaneSlot {
  pane: string;
  agent: string | null;
}
export interface TabSnapshot {
  tabId: string;
  label: string;
  panes: PaneSlot[];
}
export interface PaneOptions {
  newTab?: boolean;
  cwd?: string;
  exclude?: ReadonlySet<string>;
  env?: Readonly<Record<string, string>>;
}
export type PanePlan =
  | { action: 'reuse'; pane: string }
  | { action: 'split'; tabId: string; pane: string; direction: 'right' | 'down' }
  | { action: 'create'; label: string };

export function tabSeriesIndex(label: string, base: string): number | undefined {
  if (label === base) return 0;
  const prefix = base + '-';
  if (!label.startsWith(prefix)) return undefined;
  const suffix = label.slice(prefix.length);
  return /^\d{1,3}$/.test(suffix) ? Number(suffix) : undefined;
}

// Deterministic: the first tab of the label series with room; reuse a free pane,
// otherwise split one pane inside the 2x2 cap, otherwise start the next label.
export function planPane(tabs: TabSnapshot[], base: string, options: PaneOptions = {}): PanePlan {
  const series = tabs
    .map(tab => ({ tab, index: tabSeriesIndex(tab.label, base) }))
    .filter((entry): entry is { tab: TabSnapshot; index: number } => entry.index !== undefined)
    .sort((a, b) => a.index - b.index || (a.tab.tabId < b.tab.tabId ? -1 : 1));
  if (!options.newTab) for (const { tab } of series) {
    if (tab.panes.length >= MAX_PANES_PER_TAB) continue;
    const free = tab.panes.find(pane => pane.agent === null && !(options.exclude?.has(pane.pane)));
    if (free) return { action: 'reuse', pane: free.pane };
    const first = tab.panes[0];
    if (first) {
      // Exact 2x2: A right, A down, then the right pane down. Splitting the
      // first pane a third time produces the old 3+1 asymmetric layout.
      const target = tab.panes.length === 3 ? tab.panes[tab.panes.length - 1] : first;
      return { action: 'split', tabId: tab.tabId, pane: target.pane,
        direction: tab.panes.length === 1 ? 'right' : 'down' };
    }
  }
  const next = series.length ? Math.max(...series.map(entry => entry.index)) + 1 : 0;
  return { action: 'create', label: next === 0 ? base : base + '-' + next };
}
