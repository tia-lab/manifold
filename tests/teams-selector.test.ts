import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { validatePolicy } from '../src/policy.ts';
import { fixture } from './helpers.ts';

function teamsBlueprint(): any {
  return {
    version: 1,
    templates: {
      pipeline: {
        memberSlots: [{ role: 'lead', count: 1 }, { role: 'worker', count: 1 }],
        topology: { mode: 'sequential' },
        bounds: { minMembers: 2, maxMembers: 2, maxConcurrentAssignments: 2 },
        acceptedTaskKinds: ['implement'], retirePolicy: { mode: 'owner' },
      },
    },
    taskKinds: { implement: { template: 'pipeline' } },
    caps: { maxTeams: 4, maxMembersPerTeam: 3, maxActiveAssignments: 4, maxClaimsPerAssignment: 4, meshMaxRounds: 2 },
    permissions: {
      owner: { mayAssign: true, mayDispatch: true, mayCreateTeam: ['pipeline'],
        mayScaleTeam: true, mayRetireTeam: true, mayProposeTemplate: true },
      lead: { mayAssign: true, mayDispatch: false, mayCreateTeam: [], mayScaleTeam: false,
        mayRetireTeam: false, mayProposeTemplate: false },
    },
  };
}
function orgFixture(t: Parameters<typeof fixture>[0]) {
  const f = fixture(t);
  f.manifest.roles.lead = { sendTo: [{ role: 'owner', scope: 'project' }] };
  f.manifest.agents.push(
    { id: 'lead1', role: 'lead', team: 'main' },
    { id: 'worker1', role: 'worker', team: 'main' },
  );
  return f;
}
const create = (requestId: string) => ({
  op: 'team.create' as const, requestId, template: 'pipeline',
  members: [{ agent: 'lead1', role: 'lead' }, { agent: 'worker1', role: 'worker' }], reason: 'selector probe',
});

test('teams defaults to false and stays communication-only', () => {
  const example = JSON.parse(readFileSync(new URL('../examples/communication.config.json', import.meta.url), 'utf8'));
  delete example.teams;
  assert.equal(validatePolicy(example).teams, false);
});

test('teams:false never loads a teams file and denies organization mutations', (t) => {
  const f = orgFixture(t);
  f.manifest.teams = false;
  f.save();
  // A valid teams file is present but must not be loaded.
  writeFileSync(join(f.root, '.pi/manifold/teams.json'), JSON.stringify(teamsBlueprint()));
  const store = f.open(), owner = store.bind('human', 'owner-session');
  assert.equal(store.teamsBlueprint, undefined);
  assert.equal(store.execute(owner, { op: 'org.status' }).ok, true);
  assert.throws(() => store.execute(owner, create('disabled')),
    { code: 'DENIED', message: 'No owner blueprint is active for organization operations.' });
});

test('teams:true with a missing teams file fails closed', (t) => {
  const f = orgFixture(t);
  f.manifest.teams = true;
  f.save();
  assert.throws(f.open, { code: 'INVALID_REQUEST' });
});


test('the reserved control identity cannot be declared as an agent or role', (t) => {
  const example = JSON.parse(readFileSync(new URL('../examples/communication.config.json', import.meta.url), 'utf8'));
  const controlAgent = JSON.parse(JSON.stringify(example));
  controlAgent.agents[0].id = 'control';
  assert.throws(() => validatePolicy(controlAgent),
    { code: 'INVALID_REQUEST', message: /Reserved control identity cannot be declared as an agent/ });
  const controlRole = JSON.parse(JSON.stringify(example));
  controlRole.roles.control = { sendTo: [] };
  assert.throws(() => validatePolicy(controlRole),
    { code: 'INVALID_REQUEST', message: /Reserved control identity cannot be declared as a role/ });
  const normal = JSON.parse(JSON.stringify(example));
  normal.agents.push({ id: 'normal-agent', role: 'worker', team: 'main' });
  assert.doesNotThrow(() => validatePolicy(normal));
  const f = fixture(t);
  f.manifest.agents[0].id = 'control';
  f.save();
  assert.throws(f.open, { code: 'INVALID_REQUEST' });
});

test('an in-root teams path loads that file and enables organization work', (t) => {
  const f = orgFixture(t);
  f.manifest.teams = '.pi/manifold/custom-teams.json';
  f.save();
  writeFileSync(join(f.root, '.pi/manifold/custom-teams.json'), JSON.stringify(teamsBlueprint()));
  const store = f.open(), owner = store.bind('human', 'owner-session');
  assert.ok(store.teamsBlueprint);
  assert.equal(store.execute(owner, create('custom-path')).ok, true);
  f.manifest.teams = '../outside-teams.json';
  f.save();
  assert.throws(f.open, { code: 'DENIED' });
});
