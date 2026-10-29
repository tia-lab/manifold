import test from 'node:test';
import assert from 'node:assert/strict';
import { SystemMapOverlay, mapFilters, filterMapTeams } from '../src/tui/map.ts';
import type { MapTeam } from '../src/tui/map.ts';

const theme = { fg: (_color: string, text: string) => text } as never;
const teams: MapTeam[] = [
  { id: 'active-team', name: 'eng-a', template: 'eng', state: 'active', createdBy: 'pm-1',
    topology: { mode: 'hub', convergerRole: 'pm' },
    members: [{ agent: 'pm-1', role: 'pm', leftAt: null }, { agent: 'eng', role: 'engineer', leftAt: null }],
    room: { id: 'room-active', closedAt: null } },
  { id: 'retired-team', name: 'eng-old', template: 'eng', state: 'retired', createdBy: 'lead',
    topology: { mode: 'hub', convergerRole: 'lead' },
    members: [{ agent: 'lead', role: 'lead', leftAt: null }], room: null },
  { id: 'archived-team', name: 'eng-archive', template: 'eng', state: 'archived', createdBy: 'lead',
    topology: { mode: 'sequential' },
    members: [{ agent: 'lead', role: 'lead', leftAt: null }], room: null },
];

test('map filters default to active and hide retired teams', () => {
  assert.deepEqual(filterMapTeams(teams, 'active').map(team => team.id), ['active-team']);
  assert.deepEqual(filterMapTeams(teams, 'retired').map(team => team.id).sort(), ['archived-team', 'retired-team']);
  assert.deepEqual(mapFilters(teams).map(filter => [filter.key, filter.count]), [['active', 1], ['all', 3], ['retired', 2]]);
});

test('the system map overlay filters and scrolls selected teams', () => {
  const tui = { terminal: { rows: 40 }, requestRender: () => {} } as never;
  let closed = false;
  const overlay = new SystemMapOverlay(tui, theme, () => teams, 'lead', 'lead', true, () => { closed = true; });
  const active = overlay.render(100).join('\n');
  assert.match(active, /Active \(1\)/);
  assert.match(active, /eng-a/);
  assert.doesNotMatch(active, /eng-old/);
  overlay.handleInput('l');
  const all = overlay.render(100).join('\n');
  assert.match(all, /All \(3\)/);
  assert.match(all, /eng-old/);
  overlay.handleInput('l');
  const retired = overlay.render(100).join('\n');
  assert.match(retired, /Retired \(2\)/);
  assert.match(retired, /eng-archive/);
  overlay.handleInput('j');
  assert.ok(overlay.render(100).join('\n').includes('eng-archive'));
  overlay.handleInput(']');
  overlay.handleInput('q');
  assert.equal(closed, true);
  overlay.dispose();
});
