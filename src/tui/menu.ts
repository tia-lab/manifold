import type { ExtensionContext } from '@earendil-works/pi-coding-agent';

export type MenuAction = 'activate' | 'init' | 'inspect' | 'doctor' | 'pause' | 'resume'
  | 'reconcile' | 'rebind' | 'release' | 'profile' | 'report' | 'messages' | 'map' | 'quit';
export type MenuItem = { action: MenuAction; label: string; hint: string };
export type MenuView = { title: string; lines: string[]; items: MenuItem[] };

/**
 * The single human-facing Manifold screen: one native TUI prompt with the status header and the
 * actions valid in the current state. Resolves with the chosen action; the caller performs it and
 * reopens the menu, so every command lives behind one entry point.
 */
export async function showManifoldMenu(ctx: ExtensionContext, view: MenuView): Promise<MenuAction | undefined> {
  const options = view.items.map(item => item.label + ' — ' + item.hint);
  const choice = await ctx.ui.select([view.title, ...view.lines, '', 'Choose an action:'].join('\n'), options);
  if (!choice) return undefined;
  const label = choice.split(' — ')[0];
  return view.items.find(item => item.label === label)?.action;
}
