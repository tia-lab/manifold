import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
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

function shortId(id: string): string {
  return id.length > 8 ? id.slice(0, 8) + '…' : id;
}

function active(team: MapTeam): MapMember[] {
  return team.members.filter(member => member.leftAt == null);
}

function label(member: MapMember, bindingId: string): string {
  return member.agent + (member.agent === bindingId ? '*' : '') + ' (' + member.role + ')';
}

function topology(team: MapTeam): string {
  const mode = team.topology.mode;
  return mode === 'hub' && team.topology.convergerRole
    ? 'hub:' + team.topology.convergerRole
    : mode;
}

function memberLines(team: MapTeam, bindingId: string): string[] {
  const members = active(team);
  if (!members.length) return ['  (no active members)'];
  if (team.topology.mode === 'hub') {
    const center = team.topology.convergerRole;
    const hub = members.find(member => member.role === center);
    if (hub) {
      const rest = members.filter(member => member !== hub);
      return ['  ⊙ ' + label(hub, bindingId), ...rest.map((member, index) =>
        '  ' + (index === rest.length - 1 ? '└─ ' : '├─ ') + label(member, bindingId))];
    }
  }
  if (team.topology.mode === 'mesh') {
    return ['  ' + members.map(member => label(member, bindingId)).join(' · ') + '  (all ↔ all)'];
  }
  const arrow = team.topology.mode === 'relay' ? '→' : '→';
  return ['  ' + members.map(member => label(member, bindingId)).join(' ' + arrow + ' ')];
}

function roomStatus(room: { closedAt: number | null }): string {
  return room.closedAt == null ? '● open' : '○ closed';
}

/** Pure, width-agnostic rendering; the TUI prompt and tests share this exact map. */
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
    lines.push(team.name + '  ' + team.state + ' · ' + topology(team) + ' · by ' + team.createdBy +
      (team.room ? ' · ' + roomStatus(team.room) : ' · no room'));
    lines.push(...memberLines(team, bindingId));
  }
  lines.push('', 'ROOMS (' + rooms.length + ')');
  if (!rooms.length) lines.push('  (no team rooms)');
  for (const team of rooms) {
    const room = team.room!;
    lines.push(roomStatus(room) + ' · ' + team.name + ' · room ' + shortId(room.id) +
      ' · ' + active(team).length + ' active members');
    lines.push('  ' + (active(team).map(member => label(member, bindingId)).join(', ') || '(none)'));
  }
  lines.push('', '* = your binding', 'Room membership is active team membership; read-only observers are separate.');
  return lines;
}

export async function openSystemMap(ctx: ExtensionContext, store: Store, binding: Binding): Promise<void> {
  const who = store.execute(binding, { op: 'whoami' }) as { role?: string; humanFacing?: boolean };
  const lines = renderSystemMap(allTeams(store, binding), binding.agentId,
    String(who.role ?? 'unknown'), Boolean(who.humanFacing));
  await ctx.ui.select(lines.join('\n'), ['Back']);
}
