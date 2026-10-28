import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { Theme } from '@earendil-works/pi-coding-agent';
import type { Component, Focusable, TUI } from '@earendil-works/pi-tui';
import { matchesKey, truncateToWidth, visibleWidth } from '@earendil-works/pi-tui';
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
    const limit = Math.max(8, rows - 2);
    this.cachedWidth = width;
    // Keep the closing border even when the terminal is shorter than the content.
    this.cachedLines = rendered.length <= limit ? rendered
      : [...rendered.slice(0, limit - 1), rendered[rendered.length - 1]!];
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

/**
 * Pure render: a fully opaque box. Every line is padded to exactly `width` visible
 * columns so the underlying UI can never show through, which is what an overlay needs.
 */
export function renderOverlay(view: MenuView, width: number, selected: number,
  theme: OverlayTheme): string[] {
  const w = Math.max(8, width);
  const inner = w - 2;
  const border = (text: string) => theme.fg('dim', text);
  const pad = (text: string, length: number) => text + ' '.repeat(Math.max(0, length - visibleWidth(text)));
  const row = (text = '') => {
    const available = Math.max(1, inner - 2);
    const safe = truncateToWidth(text, available);
    return border('│') + ' ' + pad(safe, available) + ' ' + border('│');
  };
  const lines: string[] = [border('╭' + '─'.repeat(inner) + '╮'), row(theme.fg('accent', view.title))];
  for (const line of view.lines) lines.push(row(theme.fg('dim', line)));
  lines.push(border('├' + '─'.repeat(inner) + '┤'));
  view.items.forEach((item, index) => {
    const marker = index === selected ? theme.fg('accent', '› ') : '  ';
    lines.push(row(marker + item.label + '  ' + theme.fg('dim', item.hint)));
  });
  const active = view.items[selected];
  if (active) {
    lines.push(row(''));
    lines.push(row(theme.fg('dim', 'Selected: ') + active.label));
    lines.push(row(theme.fg('dim', active.hint)));
  }
  lines.push(border('├' + '─'.repeat(inner) + '┤'));
  lines.push(row(theme.fg('dim', '↑↓ or j/k move · enter select · esc close · r refresh')));
  lines.push(border('╰' + '─'.repeat(inner) + '╯'));
  return lines;
}
