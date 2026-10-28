import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { Theme } from '@earendil-works/pi-coding-agent';
import type { Component, Focusable, TUI } from '@earendil-works/pi-tui';
import { matchesKey, truncateToWidth } from '@earendil-works/pi-tui';
import { showManifoldMenu } from './menu.ts';
import type { MenuAction, MenuView } from './menu.ts';

type OverlayTheme = Pick<Theme, 'fg'>;

/**
 * A Manifold overlay when the host supports custom components, with the plain select
 * prompt as a fallback for RPC and test hosts. Both return the same action type, so the
 * caller's action loop is unchanged.
 */
export async function showManifoldOverlay(ctx: ExtensionContext,
  createView: () => MenuView): Promise<MenuAction | undefined> {
  const ui = ctx.ui as typeof ctx.ui & { custom?: unknown };
  if (typeof ui.custom !== 'function') return showManifoldMenu(ctx, createView());
  return ctx.ui.custom<MenuAction | undefined>(
    (tui, theme, _keybindings, done) => new ManifoldOverlay(tui, theme, createView, done),
    { overlay: true, overlayOptions: { width: '92%', maxHeight: '85%', margin: 1 } },
  );
}

/**
 * The shell: status header, action list, selected detail and key legend. It owns no
 * Manifold state; the view factory rebuilds the snapshot from the live store.
 */
export class ManifoldOverlay implements Component, Focusable {
  focused = true;
  private selected = 0;
  private view: MenuView;
  private cachedWidth: number | undefined;
  private cachedLines: string[] | undefined;
  private readonly timer: ReturnType<typeof setInterval>;
  private closed = false;

  private readonly tui: TUI;
  private readonly theme: Theme;
  private readonly createView: () => MenuView;
  private readonly done: (result: MenuAction | undefined) => void;

  constructor(tui: TUI, theme: Theme, createView: () => MenuView,
    done: (result: MenuAction | undefined) => void) {
    this.tui = tui;
    this.theme = theme;
    this.createView = createView;
    this.done = done;
    this.view = this.createView();
    this.timer = setInterval(() => {
      if (this.closed) return;
      this.view = this.createView();
      this.selected = Math.max(0, Math.min(this.selected, this.view.items.length - 1));
      this.invalidate();
      this.tui.requestRender();
    }, 1000);
    this.timer.unref?.();
  }

  render(width: number): string[] {
    if (this.cachedLines && this.cachedWidth === width) return this.cachedLines;
    const rows = this.tui.terminal?.rows ?? 40;
    const rendered = renderOverlay(this.view, width, this.selected, this.theme);
    this.cachedWidth = width;
    this.cachedLines = rendered.slice(0, Math.max(4, Math.min(rendered.length, rows - 2)));
    return this.cachedLines;
  }

  handleInput(data: string): void {
    if (this.closed) return;
    if (matchesKey(data, 'up') || data === 'k') this.move(-1);
    else if (matchesKey(data, 'down') || data === 'j') this.move(1);
    else if (matchesKey(data, 'enter') || data === '\r' || data === '\n')
      this.finish(this.view.items[this.selected]?.action);
    else if (matchesKey(data, 'escape') || data === '\u001b' || data === 'q') this.finish(undefined);
    else if (data === 'r') {
      this.view = this.createView();
      this.selected = Math.max(0, Math.min(this.selected, this.view.items.length - 1));
      this.invalidate();
      this.tui.requestRender();
    }
  }

  invalidate(): void {
    this.cachedWidth = undefined;
    this.cachedLines = undefined;
  }

  dispose(): void {
    clearInterval(this.timer);
  }

  private move(delta: number): void {
    if (!this.view.items.length) return;
    this.selected = (this.selected + delta + this.view.items.length) % this.view.items.length;
    this.invalidate();
    this.tui.requestRender();
  }

  private finish(action: MenuAction | undefined): void {
    if (this.closed) return;
    this.closed = true;
    this.dispose();
    this.done(action);
  }
}

/** Pure render: every line is width-clamped and the selected action gets a detail block. */
export function renderOverlay(view: MenuView, width: number, selected: number,
  theme: OverlayTheme): string[] {
  const lines: string[] = [theme.fg('accent', view.title)];
  for (const line of view.lines) lines.push(theme.fg('dim', line));
  if (view.lines.length) lines.push(theme.fg('dim', '─'.repeat(Math.max(1, width))));
  view.items.forEach((item, index) => {
    const marker = index === selected ? theme.fg('accent', '› ') : '  ';
    lines.push(marker + item.label + '  ' + theme.fg('dim', item.hint));
  });
  const active = view.items[selected];
  if (active) lines.push('', theme.fg('dim', 'Selected: ') + active.label, theme.fg('dim', active.hint));
  lines.push('', theme.fg('dim', '↑↓ or j/k move · enter select · esc close · r refresh'));
  return lines.map(line => truncateToWidth(line, width));
}
