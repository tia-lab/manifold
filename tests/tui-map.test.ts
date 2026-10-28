import test from 'node:test';
import assert from 'node:assert/strict';
import { openSystemMap, renderSystemMap } from '../src/tui/map.ts';
import type { MapTeam } from '../src/tui/map.ts';

const teams: MapTeam[] = [
  {
    id: 'team-pm', name: 'pm', template: 'pm', state: 'active', createdBy: 'lead',
    topology: { mode: 'hub', convergerRole: 'lead' },
    members: [
      { agent: 'lead', role: 'lead', leftAt: null },
      { agent: 'pm-1', role: 'pm', leftAt: null },
      { agent: 'pm-2', role: 'pm', leftAt: null },
    ],
    room: null,
  },
  {
    id: 'team-a', name: 'eng-a', template: 'eng', state: 'active', createdBy: 'pm-1',
    topology: { mode: 'hub', convergerRole: 'pm' },
    members: [
      { agent: 'pm-1', role: 'pm', leftAt: null },
      { agent: 'arch-b', role: 'architect', leftAt: null },
      { agent: 'eng-2', role: 'engineer', leftAt: null },
    ],
    room: { id: '4b3d2c2a-611a-4a55-88cb-f0f122b785b7', closedAt: null },
  },
  {
    id: 'team-b', name: 'eng-b', template: 'eng', state: 'active', createdBy: 'pm-2',
    topology: { mode: 'sequential' },
    members: [
      { agent: 'pm-2', role: 'pm', leftAt: null },
      { agent: 'arch-a', role: 'architect', leftAt: null },
      { agent: 'eng-1', role: 'engineer', leftAt: 10 },
    ],
    room: { id: 'b196feb8-0eb3-46c5-b14a-967339d51141', closedAt: 20 },
  },
];

test('the system map shows all teams, topology, active members and rooms', () => {
  const lines = renderSystemMap(teams, 'lead', 'lead', true);
  const text = lines.join('\n');
  assert.match(text, /SYSTEM MAP/);
  assert.match(text, /Binding: lead \(lead\) · human-facing/);
  assert.match(text, /eng-a\s+active · hub:pm/);
  assert.match(text, /⊙ lead\*/);
  assert.match(text, /eng-a/);
  assert.match(text, /● open · eng-a · room 4b3d2c2a…/);
  assert.match(text, /○ closed · eng-b/);
  assert.match(text, /eng-2 \(engineer\)/);
  assert.doesNotMatch(text, /eng-1 \(engineer\)/, 'left members are not active room members');
  assert.match(text, /ROOMS \(2\)/);
});

test('an empty organization renders a useful map instead of throwing', () => {
  const lines = renderSystemMap([], 'worker', 'worker');
  assert.ok(lines.some(line => line.includes('TEAMS (0)')));
  assert.ok(lines.some(line => line.includes('(no teams)')));
  assert.ok(lines.some(line => line.includes('ROOMS (0)')));
  assert.ok(lines.some(line => line.includes('(no team rooms)')));
});

test('the TUI map walks every team page and uses the bound identity', async () => {
  let seen: string | undefined;
  const store = {
    execute: (_binding: unknown, request: any) => {
      if (request.op === 'whoami') return { role: 'lead', humanFacing: true };
      if (request.op === 'org.teams') {
        if (!request.after) return { items: [teams[0]], next: 'page-2' };
        return { items: [teams[1]], next: null };
      }
      throw new Error('unexpected ' + request.op);
    },
  } as any;
  const ctx = { ui: { select: async (title: string) => { seen = title; return 'Back'; } } } as any;
  await openSystemMap(ctx, store, { agentId: 'lead' } as any);
  assert.ok(seen);
  assert.match(seen, /pm/);
  assert.match(seen, /eng-a/);
  assert.match(seen, /eng-a · room 4b3d2c2a…/);
});
