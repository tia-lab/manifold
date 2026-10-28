import type { ExtensionContext, Theme } from '@earendil-works/pi-coding-agent';
import type { Component, Focusable, TUI } from '@earendil-works/pi-tui';
import { matchesKey, truncateToWidth, visibleWidth } from '@earendil-works/pi-tui';
import { safeError } from '../errors.ts';
import type { Store } from '../storage/store.ts';
import type { Binding } from '../types/storage.ts';

export type MapMember = { agent: string; role: string; leftAt: number | null };
export type MapTeam = {
  id: string; name: string; template: string; state: string; createdBy: string;
  topology: { mode: string; convergerRole?: string };
  members: MapMember[];
  room: { id: string; closedAt: number | null } | null;
};
type TeamPage = { items?: MapTeam[]; next?: string | null };
export type MapFilterKey = 'active' | 'all' | 'retired';
export type MapFilter = { key: MapFilterKey; label: string; count: number };

const LIVE_STATES = new Set(['active', 'forming', 'draining']);

function allTeams(store: Store, binding: Binding): MapTeam[] {
  const teams: MapTeam[] = [];
  let after: string | undefined;
  for (;;) {
    const page = store.execute(binding, { op: 'org.teams', after, limit: 50 }) as TeamPage;
    teams.push(...(page.items ?? []));
    if (!page.next) return teams;
    after = page.next;
  }
}

export function shortId(id: string): string {
  return id.length > 8 ? id.slice(0, 8) + '…' : id;
}

export function activeMapMembers(team: MapTeam): MapMember[] {
  return team.members.filter(member => member.leftAt == null);
}

export function mapMemberLabel(member: MapMember, bindingId: string): string {
  return member.agent + (member.agent === bindingId ? '*' : '') + ' (' + member.role + ')';
}

export function mapTopology(team: MapTeam): string {
  const mode = team.topology.mode;
  return mode === 'hub' && team.topology.convergerRole
    ? 'hub:' + team.topology.convergerRole
    : mode;
}

export function mapMemberLines(team: MapTeam, bindingId: string): string[] {
  const members = activeMapMembers(team);
  if (!members.length) return ['  (no active members)'];
  if (team.topology.mode === 'hub') {
    const center = team.topology.convergerRole;
    const hub = members.find(member => member.role === center);
    if (hub) {
      const rest = members.filter(member => member !== hub);
      return ['  ⊙ ' + mapMemberLabel(hub, bindingId), ...rest.map((member, index) =>
        '  ' + (index === rest.length - 1 ? '└─ ' : '├─ ') + mapMemberLabel(member, bindingId))];
    }
  }
  if (team.topology.mode === 'mesh') {
    return ['  ' + members.map(member => mapMemberLabel(member, bindingId)).join(' · ') + '  (all ↔ all)'];
  }
  return ['  ' + members.map(member => mapMemberLabel(member, bindingId)).join(' → ')];
}

export function mapRoomStatus(room: { closedAt: number | null }): string {
  return room.closedAt == null ? '● open' : '○ closed';
}

function statePriority(team: MapTeam): number {
  return team.state === 'active' ? 0 : LIVE_STATES.has(team.state) ? 1 : 2;
}

export function filterMapTeams(teams: MapTeam[], filter: MapFilterKey): MapTeam[] {
  const selected = filter === 'active' ? teams.filter(team => LIVE_STATES.has(team.state))
    : filter === 'retired' ? teams.filter(team => team.state === 'retired' || team.state === 'archived')
      : teams;
  return [...selected].sort((a, b) => statePriority(a) - statePriority(b) ||
    (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : 1));
}

export function mapFilters(teams: MapTeam[]): MapFilter[] {
  return [
    { key: 'active', label: 'Active', count: filterMapTeams(teams, 'active').length },
    { key: 'all', label: 'All', count: teams.length },
    { key: 'retired', label: 'Retired', count: filterMapTeams(teams, 'retired').length },
  ];
}

/** Pure, width-agnostic rendering used by the fallback prompt and tests. */
export function renderSystemMap(teams: MapTeam[], bindingId: string, role: string, humanFacing = false): string[] {
  const rooms = teams.filter(team => team.room);
  const lines = [
    'SYSTEM MAP · live snapshot',
    'Binding: ' + bindingId + ' (' + role + ')' + (humanFacing ? ' · human-facing' : ''),
    '',
    'TEAMS (' + teams.length + ')',
  ];
  if (!teams.length) lines.push('  (no teams)');
  for (const team of teams) {
    lines.push(team.name + '  ' + team.state + ' · ' + mapTopology(team) + ' · by ' + team.createdBy +
      (team.room ? ' · ' + mapRoomStatus(team.room) : ' · no room'));
    lines.push(...mapMemberLines(team, bindingId));
  }
  lines.push('', 'ROOMS (' + rooms.length + ')');
  if (!rooms.length) lines.push('  (no team rooms)');
  for (const team of rooms) {
    const room = team.room!;
    lines.push(mapRoomStatus(room) + ' · ' + team.name + ' · room ' + shortId(room.id) +
      ' · ' + activeMapMembers(team).length + ' active members');
    lines.push('  ' + (activeMapMembers(team).map(member => mapMemberLabel(member, bindingId)).join(', ') || '(none)'));
  }
  lines.push('', '* = your binding', 'Room membership is active team membership; read-only observers are separate.');
  return lines;
}

type ThemeLike = Pick<Theme, 'fg'>;

/** Scrollable map overlay. Active teams are the default filter; retired teams never dominate the view. */
export class SystemMapOverlay implements Component, Focusable {
  focused = true;
  private teams: MapTeam[] = [];
  private filterIndex = 0;
  private selected = 0;
  private detailOffset = 0;
  private status = '';
  private cachedWidth: number | undefined;
  private cachedLines: string[] | undefined;
  private readonly timer: ReturnType<typeof setInterval>;
  private closed = false;
  private readonly tui: TUI;
  private readonly theme: ThemeLike;
  private readonly load: () => MapTeam[];
  private readonly bindingId: string;
  private readonly role: string;
  private readonly humanFacing: boolean;
  private readonly done: () => void;

  constructor(tui: TUI, theme: ThemeLike, load: () => MapTeam[], bindingId: string, role: string,
    humanFacing: boolean, done: () => void) {
    this.tui = tui; this.theme = theme; this.load = load;
    this.bindingId = bindingId; this.role = role; this.humanFacing = humanFacing; this.done = done;
    this.refresh(false);
    this.timer = setInterval(() => this.refresh(false), 2000);
    this.timer.unref?.();
  }

  private activeFilter(): MapFilter {
    const all = mapFilters(this.teams);
    this.filterIndex = Math.max(0, Math.min(this.filterIndex, all.length - 1));
    return all[this.filterIndex]!;
  }

  private items(): MapTeam[] { return filterMapTeams(this.teams, this.activeFilter().key); }

  private current(): MapTeam | undefined {
    const items = this.items();
    this.selected = Math.max(0, Math.min(this.selected, items.length - 1));
    return items[this.selected];
  }

  private refresh(user: boolean): void {
    if (this.closed) return;
    const selectedId = this.current()?.id;
    const filter = this.activeFilter().key;
    try {
      this.teams = this.load();
      const filters = mapFilters(this.teams);
      const index = filters.findIndex(entry => entry.key === filter);
      this.filterIndex = index < 0 ? 0 : index;
      const items = this.items();
      const next = selectedId ? items.findIndex(team => team.id === selectedId) : -1;
      this.selected = next < 0 ? Math.min(this.selected, Math.max(0, items.length - 1)) : next;
      this.detailOffset = Math.min(this.detailOffset, Math.max(0, this.detailLines(this.current()).length - 1));
      this.status = user ? 'Refreshed.' : '';
    } catch (error) { this.status = safeError(error).message; }
    this.invalidate();
    this.tui.requestRender();
  }

  private detailLines(team: MapTeam | undefined): string[] {
    if (!team) return ['No team in this filter.'];
    const lines = [
      team.name + ' · ' + team.state + ' · ' + mapTopology(team) + ' · ' + shortId(team.id),
      'by ' + team.createdBy + ' · ' + activeMapMembers(team).length + ' active members',
      'Members:',
      ...mapMemberLines(team, this.bindingId),
    ];
    if (team.room) {
      lines.push('Room: ' + mapRoomStatus(team.room) + ' · ' + shortId(team.room.id) +
        ' · ' + activeMapMembers(team).length + ' active members');
      lines.push('  ' + (activeMapMembers(team).map(member => mapMemberLabel(member, this.bindingId)).join(', ') || '(none)'));
    } else lines.push('Room: none');
    return lines;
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
    const filters = mapFilters(this.teams);
    const activeFilter = this.activeFilter();
    const bar = filters.map((filter, index) => (index === this.filterIndex
      ? this.theme.fg('accent', filter.label + ' (' + filter.count + ')')
      : this.theme.fg('dim', filter.label + ' (' + filter.count + ')'))).join(' │ ');
    const items = this.items();
    const selected = this.current();
    const rows = Math.max(8, (this.tui.terminal?.rows ?? 40) - 2);
    const listHeight = Math.max(3, Math.min(12, Math.floor(rows * 0.35)));
    const detailHeight = Math.max(2, rows - listHeight - 8);
    const start = Math.max(0, Math.min(this.selected - Math.floor(listHeight / 2), Math.max(0, items.length - listHeight)));
    const detail = this.detailLines(selected);
    const detailWindow = detail.slice(this.detailOffset, this.detailOffset + detailHeight);
    const lines: string[] = [
      border('╭' + '─'.repeat(inner) + '╮'),
      row(this.theme.fg('accent', 'System map · live · ' + activeFilter.label)),
      row(this.theme.fg('dim', 'Binding: ' + this.bindingId + ' (' + this.role + ')' +
        (this.humanFacing ? ' · human-facing' : ''))),
      row(bar), border('├' + '─'.repeat(inner) + '┤'),
    ];
    if (!items.length) lines.push(row(this.theme.fg('dim', 'No teams in this filter.')));
    for (const team of items.slice(start, start + listHeight)) {
      const index = items.indexOf(team);
      const marker = index === this.selected ? this.theme.fg('accent', '› ') : '  ';
      const dot = team.state === 'active' ? '●' : team.state === 'retired' || team.state === 'archived' ? '○' : '◌';
      lines.push(row(marker + dot + ' ' + team.name + ' · ' + team.state + ' · ' + mapTopology(team) +
        ' · ' + activeMapMembers(team).length + ' members' + (team.room ? ' · ' + mapRoomStatus(team.room) : ' · no room')));
    }
    lines.push(border('├' + '─'.repeat(inner) + '┤'));
    for (const line of detailWindow) lines.push(row(this.theme.fg('dim', line)));
    if (this.detailOffset > 0 || detail.length > this.detailOffset + detailHeight)
      lines.push(row(this.theme.fg('dim', 'detail ' + (this.detailOffset + 1) + '–' +
        Math.min(detail.length, this.detailOffset + detailHeight) + ' / ' + detail.length + ' · [/] scroll')));
    if (this.status) lines.push(row(this.theme.fg('dim', this.status)));
    lines.push(row(this.theme.fg('dim', '↑↓ team · ←→ filter · [ ] detail · r refresh · esc close')));
    lines.push(border('╰' + '─'.repeat(inner) + '╯'));
    this.cachedWidth = w; this.cachedLines = lines;
    return lines;
  }

  handleInput(data: string): void {
    if (this.closed) return;
    if (matchesKey(data, 'up') || data === 'k') {
      this.selected = Math.max(0, this.selected - 1); this.detailOffset = 0; this.invalidate(); this.tui.requestRender(); return;
    }
    if (matchesKey(data, 'down') || data === 'j') {
      this.selected = Math.min(Math.max(0, this.items().length - 1), this.selected + 1);
      this.detailOffset = 0; this.invalidate(); this.tui.requestRender(); return;
    }
    if (matchesKey(data, 'left') || data === 'h' || matchesKey(data, 'right') || data === 'l' || data === '\t') {
      const all = mapFilters(this.teams);
      const delta = matchesKey(data, 'right') || data === 'l' || data === '\t' ? 1 : -1;
      this.filterIndex = (this.filterIndex + delta + all.length) % all.length;
      this.selected = 0; this.detailOffset = 0; this.status = '';
      this.invalidate(); this.tui.requestRender(); return;
    }
    if (data === '[') {
      this.detailOffset = Math.max(0, this.detailOffset - 1); this.invalidate(); this.tui.requestRender(); return;
    }
    if (data === ']') {
      this.detailOffset = Math.min(Math.max(0, this.detailLines(this.current()).length - 1), this.detailOffset + 1);
      this.invalidate(); this.tui.requestRender(); return;
    }
    if (data === 'r') { this.refresh(true); return; }
    if (matchesKey(data, 'escape') || data === '\u001b' || data === 'q') this.finish();
  }

  invalidate(): void { this.cachedWidth = undefined; this.cachedLines = undefined; }
  dispose(): void { this.closed = true; clearInterval(this.timer); }
  private finish(): void { if (this.closed) return; this.dispose(); this.done(); }
}

export async function openSystemMap(ctx: ExtensionContext, store: Store, binding: Binding): Promise<void> {
  const who = store.execute(binding, { op: 'whoami' }) as { role?: string; humanFacing?: boolean };
  const role = String(who.role ?? 'unknown');
  const humanFacing = Boolean(who.humanFacing);
  const load = () => allTeams(store, binding);
  const custom = (ctx.ui as typeof ctx.ui & { custom?: unknown }).custom;
  if (typeof custom === 'function') {
    await ctx.ui.custom<void>((tui, theme, _keys, done) =>
      new SystemMapOverlay(tui, theme, load, binding.agentId, role, humanFacing, () => done(undefined)),
    { overlay: true, overlayOptions: { width: '92%', maxHeight: '85%', margin: 1 } });
    return;
  }
  const lines = renderSystemMap(filterMapTeams(load(), 'active'), binding.agentId, role, humanFacing);
  await ctx.ui.select(lines.join('\n'), ['Back']);
}
