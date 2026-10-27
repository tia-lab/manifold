import test from 'node:test';
import assert from 'node:assert/strict';
import { OrgMutationEnvelopeSchema } from '../src/types/protocol.ts';
import { fixture } from './helpers.ts';

function teamsBlueprint(): any {
  const slots = [{ role: 'lead', count: 1 }, { role: 'worker', count: 2 }];
  const bounds = { minMembers: 2, maxMembers: 3, maxConcurrentAssignments: 2 };
  return {
    version: 1,
    templates: {
      pipeline: { memberSlots: slots, topology: { mode: 'sequential' }, bounds,
        acceptedTaskKinds: ['implement'], retirePolicy: { mode: 'owner' } },
      mesh: { memberSlots: slots, topology: { mode: 'mesh', rounds: 1, convergerRole: 'lead' }, bounds,
        acceptedTaskKinds: ['discuss'], retirePolicy: { mode: 'owner' } },
      hub: { memberSlots: slots, topology: { mode: 'hub', convergerRole: 'lead' }, bounds,
        acceptedTaskKinds: ['aggregate'], retirePolicy: { mode: 'owner' } },
      relay: { memberSlots: slots, topology: { mode: 'relay' }, bounds,
        acceptedTaskKinds: ['relay-work'], retirePolicy: { mode: 'owner' } },
      mixed: { memberSlots: slots, topology: { mode: 'sequential', phases: {
        reported: { mode: 'hub', convergerRole: 'lead' },
      } }, bounds, acceptedTaskKinds: ['mixed'], retirePolicy: { mode: 'owner' } },
    },
    taskKinds: {
      implement: { template: 'pipeline' }, discuss: { template: 'mesh' },
      aggregate: { template: 'hub' }, 'relay-work': { template: 'relay' }, mixed: { template: 'mixed' },
    },
    caps: { maxTeams: 8, maxMembersPerTeam: 3, maxActiveAssignments: 8, maxClaimsPerAssignment: 4, meshMaxRounds: 2 },
    permissions: {
      owner: { mayAssign: true, mayDispatch: true, compose: { templates: ['pipeline', 'mesh', 'hub', 'relay', 'mixed'] }, scale: { templates: ['pipeline', 'mesh', 'hub', 'relay', 'mixed'], scope: 'all' }, retireOwn: 'all' },
      lead: { mayAssign: true, mayDispatch: true,
        compose: { templates: ['pipeline', 'mesh', 'hub', 'relay', 'mixed'] },
        scale: { templates: ['pipeline', 'mesh', 'hub', 'relay', 'mixed'], scope: 'all' }, retireOwn: 'all' },
    },
  };
}
function orgFixture(t: Parameters<typeof fixture>[0]) {
  const f = fixture(t);
  f.manifest.roles.lead = { sendTo: [{ role: 'owner', scope: 'project' }] };
  f.manifest.agents = f.manifest.agents.filter(agent => agent.id !== 'worker')
  f.manifest.agents.push(
    { id: 'lead1', role: 'lead', team: 'main' },
    { id: 'worker1', role: 'worker', team: 'main' },
    { id: 'worker2', role: 'worker', team: 'main' },
  );
  f.setTeams(teamsBlueprint());
  return f;
}
const members = [{ agent: 'lead1', role: 'lead' }, { agent: 'worker1', role: 'worker' }];
type Store = ReturnType<ReturnType<typeof orgFixture>['open']>;
type Binding = ReturnType<Store['bind']>;
function createTeam(store: Store, owner: Binding, template: string, requestId: string) {
  return OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'team.compose', requestId, template, size: members.length,
    reason: 'topology probe', launch: false,
  })).result.team!;
}
function createTask(store: Store, owner: Binding, kind: string, requestId: string) {
  return OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'task.create', requestId, feature: 'f', kind, body: 'probe',
  })).result.task!;
}
function assign(store: Store, binding: Binding, requestId: string, task: string, team: string, assignee?: string) {
  return OrgMutationEnvelopeSchema.parse(store.execute(binding, {
    op: 'assign', requestId, task, team, assignee, goal: 'probe', acceptance: 'evidence',
  })).result.assignment!;
}
function fail(store: Store, binding: Binding, requestId: string, assignment: string) {
  store.execute(binding, { op: 'fail', requestId, assignment, reason: 'probe cleanup' });
}

test('sequential permits only the current pipeline holder to report', t => {
  const f = orgFixture(t), store = f.open(), owner = store.bind('human', 'owner');
  const lead = store.bind('lead1', 'lead'), worker = store.bind('worker1', 'worker');
  const team = createTeam(store, lead, 'pipeline', 'team');
  const task = createTask(store, owner, 'implement', 'task');
  const wrongHolder = assign(store, owner, 'assign-wrong', task.id, team.id, 'worker1');
  assert.throws(() => store.execute(worker, {
    op: 'report', requestId: 'worker-report', assignment: wrongHolder.id, evidence: 'x',
  }), { code: 'DENIED' });
  assert.throws(() => store.execute(lead, {
    op: 'report', requestId: 'lead-report', assignment: wrongHolder.id, evidence: 'x',
  }), { code: 'DENIED' });
  fail(store, owner, 'fail-wrong', wrongHolder.id);
  const task2 = createTask(store, owner, 'implement', 'task2');
  const correct = assign(store, owner, 'assign-correct', task2.id, team.id);
  const reported = OrgMutationEnvelopeSchema.parse(store.execute(lead, {
    op: 'report', requestId: 'report-correct', assignment: correct.id, evidence: 'holder evidence',
  })).result.assignment!;
  assert.equal(reported.state, 'reported');
});

test('mesh round cap requires the converger closure and denies a non-converger assigner', t => {
  const f = orgFixture(t), store = f.open(), owner = store.bind('human', 'owner');
  const lead = store.bind('lead1', 'lead');
  const team = createTeam(store, lead, 'mesh', 'team');
  const task = createTask(store, owner, 'discuss', 'task');
  const nonConverger = assign(store, owner, 'assign-owner', task.id, team.id);
  store.execute(lead, { op: 'report', requestId: 'report-one', assignment: nonConverger.id, evidence: 'round' });
  assert.throws(() => store.execute(owner, {
    op: 'finalize', requestId: 'finalize-owner', assignment: nonConverger.id, decision: 'accept',
  }), { code: 'DENIED' });
  fail(store, owner, 'fail-owner', nonConverger.id);
  const task2 = createTask(store, owner, 'discuss', 'task2');
  const converged = assign(store, lead, 'assign-lead', task2.id, team.id);
  store.execute(lead, { op: 'report', requestId: 'report-two', assignment: converged.id, evidence: 'round' });
  const finalized = OrgMutationEnvelopeSchema.parse(store.execute(lead, {
    op: 'finalize', requestId: 'finalize-lead', assignment: converged.id, decision: 'accept',
  })).result.assignment!;
  assert.equal(finalized.state, 'finalized');
});

test('hub aggregation is exclusive to the hub role while workers may report', t => {
  const f = orgFixture(t), store = f.open(), owner = store.bind('human', 'owner');
  const lead = store.bind('lead1', 'lead');
  const team = createTeam(store, lead, 'hub', 'team');
  const task = createTask(store, owner, 'aggregate', 'task');
  const ownerAssign = assign(store, owner, 'assign-owner', task.id, team.id);
  store.execute(lead, { op: 'report', requestId: 'report-owner', assignment: ownerAssign.id, evidence: 'worker' });
  assert.throws(() => store.execute(owner, {
    op: 'finalize', requestId: 'finalize-owner', assignment: ownerAssign.id, decision: 'accept',
  }), { code: 'DENIED' });
  fail(store, owner, 'fail-owner', ownerAssign.id);
  const task2 = createTask(store, owner, 'aggregate', 'task2');
  const hubAssign = assign(store, lead, 'assign-hub', task2.id, team.id);
  store.execute(lead, { op: 'report', requestId: 'report-hub', assignment: hubAssign.id, evidence: 'worker' });
  const finalized = OrgMutationEnvelopeSchema.parse(store.execute(lead, {
    op: 'finalize', requestId: 'finalize-hub', assignment: hubAssign.id, decision: 'accept',
  })).result.assignment!;
  assert.equal(finalized.state, 'finalized');
});

test('relay rejects a successor that bypasses the predecessor chain', t => {
  const f = orgFixture(t), store = f.open(), owner = store.bind('human', 'owner');
  const lead = store.bind('lead1', 'lead'), worker = store.bind('worker1', 'worker');
  const team = createTeam(store, lead, 'relay', 'team');
  const task = createTask(store, owner, 'relay-work', 'task');
  const broken = assign(store, owner, 'assign-broken', task.id, team.id, 'worker1');
  assert.throws(() => store.execute(worker, {
    op: 'report', requestId: 'worker-report', assignment: broken.id, evidence: 'skip',
  }), { code: 'DENIED' });
  fail(store, owner, 'fail-broken', broken.id);
  const task2 = createTask(store, owner, 'relay-work', 'task2');
  const chained = assign(store, owner, 'assign-chain', task2.id, team.id);
  const reported = OrgMutationEnvelopeSchema.parse(store.execute(lead, {
    op: 'report', requestId: 'lead-report', assignment: chained.id, evidence: 'correlated',
  })).result.assignment!;
  assert.equal(reported.state, 'reported');
});

test('mixed topology applies the phase override instead of the base shape', t => {
  const f = orgFixture(t), store = f.open(), owner = store.bind('human', 'owner');
  const lead = store.bind('lead1', 'lead'), worker = store.bind('worker1', 'worker');
  const team = createTeam(store, lead, 'mixed', 'team');
  const task = createTask(store, owner, 'mixed', 'task');
  const assignment = assign(store, lead, 'assign', task.id, team.id, 'worker1');
  const reported = OrgMutationEnvelopeSchema.parse(store.execute(worker, {
    op: 'report', requestId: 'worker-report', assignment: assignment.id, evidence: 'phase hub allows member',
  })).result.assignment!;
  assert.equal(reported.state, 'reported');
  const finalized = OrgMutationEnvelopeSchema.parse(store.execute(lead, {
    op: 'finalize', requestId: 'finalize', assignment: assignment.id, decision: 'accept',
  })).result.assignment!;
  assert.equal(finalized.state, 'finalized');
});
