import type { Theme } from '@earendil-works/pi-coding-agent';
import type { Component, Focusable, TUI } from '@earendil-works/pi-tui';
import { matchesKey, truncateToWidth, visibleWidth } from '@earendil-works/pi-tui';
import { safeError } from '../errors.ts';
import { filters, visibleItems } from './message-feed.ts';
import type { FeedItem, FeedSnapshot } from './message-feed.ts';

export type MessagesAction = { action: 'ack'; messageId: string } |
  { action: 'post'; roomId: string } | undefined;
type ThemeLike = Pick<Theme, 'fg'>;

export class MessagesOverlay implements Component, Focusable {
  focused = true;
  private snapshot: FeedSnapshot;
  private filterIndex = 0;
  private selected = 0;
  private status = '';
  private cachedWidth: number | undefined;
  private cachedLines: string[] | undefined;
  private readonly timer: ReturnType<typeof setInterval>;
  private closed = false;
  private readonly tui: TUI;
  private readonly theme: ThemeLike;
  private readonly load: () => FeedSnapshot;
  private readonly done: (result: MessagesAction) => void;

  constructor(tui: TUI, theme: ThemeLike, load: () => FeedSnapshot, done: (result: MessagesAction) => void) {
    this.tui = tui; this.theme = theme; this.load = load; this.done = done;
    this.snapshot = this.read();
    this.timer = setInterval(() => this.refresh(false), 1000);
    this.timer.unref?.();
  }

  private read(): FeedSnapshot {
    try { return this.load(); } catch (error) { this.status = safeError(error).message; return { items: [], rooms: [] }; }
  }

  private activeFilter() {
    const all = filters(this.snapshot);
    this.filterIndex = Math.max(0, Math.min(this.filterIndex, all.length - 1));
    return all[this.filterIndex]!;
  }

  private items(): FeedItem[] { return visibleItems(this.snapshot, this.activeFilter()); }

  private selectedItem(): FeedItem | undefined {
    const items = this.items();
    this.selected = Math.max(0, Math.min(this.selected, items.length - 1));
    return items[this.selected];
  }

  private refresh(user: boolean): void {
    if (this.closed) return;
    const current = this.selectedItem()?.key;
    const filterKey = this.activeFilter().key;
    try {
      this.snapshot = this.load();
      const all = filters(this.snapshot);
      const nextFilter = all.findIndex(filter => filter.key === filterKey);
      this.filterIndex = nextFilter < 0 ? 0 : nextFilter;
      const items = this.items();
      const nextSelected = current ? items.findIndex(item => item.key === current) : 0;
      this.selected = nextSelected < 0 ? Math.min(this.selected, Math.max(0, items.length - 1)) : nextSelected;
      if (user) this.status = 'Refreshed.';
    } catch (error) { this.status = safeError(error).message; }
    this.invalidate();
    this.tui.requestRender();
  }

  render(width: number): string[] {
    if (this.cachedLines && this.cachedWidth === width) return this.cachedLines;
    const w = Math.max(8, width), inner = w - 2;
    const border = (text: string) => this.theme.fg('dim', text);
    const pad = (text: string, length: number) => text + ' '.repeat(Math.max(0, length - visibleWidth(text)));
    const row = (text = '') => {
      const available = Math.max(1, inner - 2);
      return border('│') + ' ' + pad(truncateToWidth(text, available), available) + ' ' + border('│');
    };
    const filtersNow = filters(this.snapshot);
    const active = this.activeFilter();
    const bar = filtersNow.map((filter, index) => index === this.filterIndex
      ? this.theme.fg('accent', filter.label) : this.theme.fg('dim', filter.label)).join(' │ ');
    const items = this.items();
    const item = this.selectedItem();
    const rows = Math.max(8, (this.tui.terminal?.rows ?? 40) - 2);
    const feedHeight = Math.max(3, rows - 9);
    const start = Math.max(0, Math.min(this.selected - Math.floor(feedHeight / 2), Math.max(0, items.length - feedHeight)));
    const lines: string[] = [border('╭' + '─'.repeat(inner) + '╮'),
      row(this.theme.fg('accent', 'Messages · live · ' + active.key)),
      row(bar), border('├' + '─'.repeat(inner) + '┤')];
    if (!items.length) lines.push(row(this.theme.fg('dim', 'No messages in this filter.')));
    for (const visible of items.slice(start, start + feedHeight)) {
      const index = items.indexOf(visible);
      const marker = index === this.selected ? this.theme.fg('accent', '› ') : '  ';
      const unread = visible.unread ? this.theme.fg('accent', '● ') : '  ';
      const who = visible.kind === 'room' ? (visible.roomName ?? 'room') : 'DM';
      const direction = visible.kind === 'dm' && visible.recipient ? ' → ' + visible.recipient : '';
      const time = new Date(visible.at).toISOString().slice(11, 16);
      lines.push(row(marker + unread + time + ' ' + who + ' ' + visible.sender + direction + ': ' +
        visible.body.replace(/\s+/g, ' ')));
    }
    lines.push(border('├' + '─'.repeat(inner) + '┤'));
    if (item) lines.push(row(this.theme.fg('dim', item.body.replace(/\s+/g, ' '))));
    else lines.push(row(this.theme.fg('dim', '')));
    if (this.status) lines.push(row(this.theme.fg('dim', this.status)));
    lines.push(row(this.theme.fg('dim', '↑↓ select · ←→ tab/filter · a ACK unread · p post room · r refresh · esc close')));
    lines.push(border('╰' + '─'.repeat(inner) + '╯'));
    this.cachedWidth = w; this.cachedLines = lines;
    return lines;
  }

  handleInput(data: string): void {
    if (this.closed) return;
    if (matchesKey(data, 'up') || data === 'k') {
      this.selected = Math.max(0, this.selected - 1); this.invalidate(); this.tui.requestRender(); return;
    }
    if (matchesKey(data, 'down') || data === 'j') {
      this.selected = Math.min(Math.max(0, this.items().length - 1), this.selected + 1); this.invalidate(); this.tui.requestRender(); return;
    }
    if (matchesKey(data, 'left') || data === 'h' || matchesKey(data, 'right') || data === 'l' || data === '\t') {
      const all = filters(this.snapshot);
      this.filterIndex = (this.filterIndex + (matchesKey(data, 'right') || data === 'l' || data === '\t' ? 1 : -1) + all.length) % all.length;
      this.selected = 0; this.status = ''; this.invalidate(); this.tui.requestRender(); return;
    }
    if (data === 'a') {
      const item = this.selectedItem();
      if (!item) { this.status = 'No message selected.'; }
      else if (!item.ackId) { this.status = 'Selected message is already read.'; }
      else this.finish({ action: 'ack', messageId: item.ackId });
      this.invalidate(); this.tui.requestRender(); return;
    }
    if (data === 'p') {
      const filter = this.activeFilter();
      if (filter.kind !== 'room' || !filter.roomId) this.status = 'Filter a room before posting.';
      else this.finish({ action: 'post', roomId: filter.roomId });
      this.invalidate(); this.tui.requestRender(); return;
    }
    if (data === 'r') { this.refresh(true); return; }
    if (matchesKey(data, 'escape') || data === '\u001b' || data === 'q') this.finish(undefined);
  }

  invalidate(): void { this.cachedWidth = undefined; this.cachedLines = undefined; }
  dispose(): void { this.closed = true; clearInterval(this.timer); }
  private finish(action: MessagesAction): void { if (this.closed) return; this.dispose(); this.done(action); }
}
