import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { OrgMutationEnvelopeSchema } from '../src/types/protocol.ts';
import { fixture, pendingMembers } from './helpers.ts';

function teams(): any {
  return {
    version: 1,
    templates: {
      pipeline: {
        memberSlots: [{ role: 'lead', count: 1 }, { role: 'worker', count: 1 }],
        topology: { mode: 'sequential' },
        bounds: { minMembers: 2, maxMembers: 2, maxConcurrentAssignments: 2 },
        acceptedTaskKinds: ['implement'], retirePolicy: { mode: 'idle' },
      },
      crew: {
        memberSlots: [{ role: 'pm', count: 1 }, { role: 'worker', count: 1 }],
        topology: { mode: 'hub', convergerRole: 'pm' },
        bounds: { minMembers: 2, maxMembers: 2, maxConcurrentAssignments: 2 },
        acceptedTaskKinds: ['check'], retirePolicy: { mode: 'idle' },
      },
    },
    taskKinds: { implement: { template: 'pipeline' }, check: { template: 'crew' } },
    caps: { maxTeams: 4, maxMembersPerTeam: 2, maxActiveAssignments: 4, maxClaimsPerAssignment: 2, meshMaxRounds: 1 },
    permissions: {
      owner: { mayAssign: true, mayDispatch: true,
        compose: { templates: ['pipeline', 'crew'] },
        scale: { templates: ['pipeline'], scope: 'all' }, retireOwn: 'all' },
      lead: { mayAssign: true, mayDispatch: true, retireOwn: 'none' },
      worker: { mayAssign: false, mayDispatch: false, retireOwn: 'none' },
      pm: { mayAssign: true, mayDispatch: true, compose: { templates: ['pipeline'] },
        scale: { templates: ['pipeline'], scope: 'own' }, retireOwn: 'own' },
    },
  };
}
function orgFixture(t: Parameters<typeof fixture>[0]) {
  const f = fixture(t);
  f.manifest.roles.lead = { sendTo: [] };
  f.manifest.roles.pm = { sendTo: [] };
  f.manifest.agents = f.manifest.agents.filter(agent => agent.id !== 'worker')
  f.manifest.agents.push(
    { id: 'lead1', role: 'lead', team: 'main' },
    { id: 'worker1', role: 'worker', team: 'main' },
    { id: 'pm1', role: 'pm', team: 'main' },
    // a second free seat per role: the suite composes a team per actor
    { id: 'lead2', role: 'lead', team: 'main' },
    { id: 'worker2', role: 'worker', team: 'main' },
  );
  f.setTeams(teams());
  return f;
}
const members = [{ agent: 'lead1', role: 'lead' }, { agent: 'worker1', role: 'worker' }];
const create = (requestId: string) => ({ op: 'team.compose' as const, requestId, template: 'pipeline',
  size: members.length, reason: 'ownership probe', launch: false });

test('every created team records its server-derived creator', t => {
  const f = orgFixture(t), store = f.open(), owner = store.bind('human', 'owner');
  const team = OrgMutationEnvelopeSchema.parse(store.execute(owner, create('own-1'))).result.team!;
  assert.equal(team.createdBy, 'human');
  assert.equal(String(store.database.get('SELECT created_by FROM teams WHERE id=?', team.id)!.created_by), 'human');
});

test('a scoped scale or retire refuses a team the actor did not create', t => {
  const f = orgFixture(t), store = f.open(), owner = store.bind('human', 'owner');
  const team = OrgMutationEnvelopeSchema.parse(store.execute(owner, create('own-2'))).result.team!;
  const pm = store.bind('pm1', 'pm-session');
  assert.throws(() => store.execute(pm, { op: 'team.scale', requestId: 'own-3', team: team.id, remove: 'worker1', reason: 'stranger' }),
    { code: 'DENIED', message: /may only scale its own teams .*created by human/ });
  assert.throws(() => store.execute(pm, { op: 'team.drain', requestId: 'own-4', team: team.id }),
    { code: 'DENIED', message: /may only retire its own teams .*created by human/ });
  const own = OrgMutationEnvelopeSchema.parse(store.execute(pm, create('own-5'))).result.team!;
  assert.equal(own.createdBy, 'pm1');
});

test('the database refuses a team row without a creator', t => {
  const f = orgFixture(t), store = f.open(), owner = store.bind('human', 'owner');
  const team = OrgMutationEnvelopeSchema.parse(store.execute(owner, create('own-6'))).result.team!;
  store.close();
  const database = new DatabaseSync(join(f.root, '.pi/manifold/state/manifold.sqlite'));
  try {
    assert.throws(() => database.prepare("INSERT INTO teams(id,template,name,topology_json,state,blueprint_digest,created_by,created_at) VALUES(?,?,?,?,?,?,?,?)")
      .run('orphan', 'pipeline', 'orphan', '{}', 'active', 'digest', '', Date.now()), /team creator required/);
    assert.equal(String(database.prepare('SELECT created_by FROM teams WHERE id=?').get(team.id)!.created_by), 'human');
  } finally { database.close(); }
});

test('a composer that is not the converger cannot assign unclosable hub work', t => {
  const f = orgFixture(t), store = f.open(), owner = store.bind('human', 'owner');
  const team = OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'team.compose', requestId: 'crew-1', template: 'crew', size: 2,
    reason: 'converger probe', launch: false,
  })).result.team!;
  assert.deepEqual(team.members.map(member => member.role).sort(), ['pm', 'worker']);
  const pmAgent = team.members.find(member => member.role === 'pm')!.agent;
  const task = OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'task.create', requestId: 'crew-task', feature: 'crew', kind: 'check', body: 'work',
  })).result.task!;
  pendingMembers(store, team.id);
  assert.throws(() => store.execute(owner, {
    op: 'assign', requestId: 'crew-assign-owner', task: task.id, team: team.id,
    assignee: pmAgent, goal: 'converger probe', acceptance: 'evidence',
  }), { code: 'DENIED', message: /converger role pm/ });
  const pm = store.bind(pmAgent, 'pm-crew');
  const assignment = OrgMutationEnvelopeSchema.parse(store.execute(pm, {
    op: 'assign', requestId: 'crew-assign', task: task.id, team: team.id,
    assignee: pmAgent, goal: 'converger probe', acceptance: 'evidence',
  })).result.assignment!;
  store.execute(pm, { op: 'report', requestId: 'crew-report', assignment: assignment.id, evidence: 'done' });
  const finalized = OrgMutationEnvelopeSchema.parse(store.execute(pm, {
    op: 'finalize', requestId: 'crew-final', assignment: assignment.id, decision: 'accept',
  })).result.assignment!;
  assert.equal(finalized.state, 'finalized');
});
