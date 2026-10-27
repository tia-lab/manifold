import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expandProfile } from '../src/loader/expand.ts';
import { validateProfile } from '../src/loader/schema.ts';
import { fixture } from './helpers.ts';

const repoRoot = resolve(import.meta.dirname, '..');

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
  f.setTeams(teamsBlueprint());
  return f;
}

const create = (requestId: string) => ({
  op: 'team.create' as const, requestId, template: 'pipeline',
  members: [{ agent: 'lead1', role: 'lead' }, { agent: 'worker1', role: 'worker' }], reason: 'inline probe',
});

test('inline communication-only ignores a legacy teams.json and denies organization mutations', (t) => {
  const f = fixture(t);
  writeFileSync(join(f.root, '.pi/manifold/teams.json'), JSON.stringify(teamsBlueprint()));
  const store = f.open(), owner = store.bind('human', 'owner-session');
  assert.equal(store.teamsBlueprint, undefined);
  assert.equal(store.execute(owner, { op: 'org.status' }).ok, true);
  assert.throws(() => store.execute(owner, create('disabled')),
    { code: 'DENIED', message: 'No owner blueprint is active for organization operations.' });
});

test('inline teams object enables organization work', (t) => {
  const f = orgFixture(t);
  const store = f.open(), owner = store.bind('human', 'owner-session');
  assert.ok(store.teamsBlueprint);
  assert.equal(store.execute(owner, create('inline-teams')).ok, true);
});

test('malformed or mixed inline shapes are refused', (t) => {
  const f = orgFixture(t);
  const path = join(f.root, '.pi/manifold/project.json');
  const project = JSON.parse(readFileSync(path, 'utf8'));

  writeFileSync(path, JSON.stringify({ ...project, teams: true }));
  assert.throws(f.open, { code: 'INVALID_REQUEST' });

  writeFileSync(path, JSON.stringify({ ...project, teams: { ...project.teams, extra: true } }));
  assert.throws(f.open, { code: 'INVALID_REQUEST' });

  writeFileSync(path, JSON.stringify({ ...project, active: 'main', profiles: { main: { mode: 'clone' } } }));
  assert.throws(f.open, { code: 'INVALID_REQUEST' });
});

test('the reserved control identity cannot be declared as an agent or role', () => {
  const example = JSON.parse(readFileSync(join(repoRoot, 'examples/communication.project.json'), 'utf8'));
  const { projectId, limits: _limits, ...compact } = example;
  const controlAgent = structuredClone(compact);
  controlAgent.agents[0].id = 'control';
  assert.throws(() => expandProfile(validateProfile(controlAgent), projectId, repoRoot),
    { code: 'INVALID_REQUEST', message: /Reserved control identity cannot be declared as an agent/ });
  const controlRole = structuredClone(compact);
  controlRole.roles.control = { sendTo: [] };
  assert.throws(() => expandProfile(validateProfile(controlRole), projectId, repoRoot),
    { code: 'INVALID_REQUEST', message: /Reserved control identity cannot be declared as a role/ });
  const normal = structuredClone(compact);
  normal.agents.push({ id: 'normal-agent', role: 'worker', team: 'main' });
  assert.doesNotThrow(() => expandProfile(validateProfile(normal), projectId, repoRoot));
});
