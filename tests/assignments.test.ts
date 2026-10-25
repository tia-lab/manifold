import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { OrgMutationEnvelopeSchema, TaskPageSchema } from '../src/types/protocol.ts';
import { fixture } from './helpers.ts';

function blueprint(): any {
  return {
    version: 1,
    templates: {
      pipeline: {
        memberSlots: [{ role: 'lead', count: 1 }, { role: 'worker', count: 2 }],
        topology: { mode: 'sequential' },
        bounds: { minMembers: 2, maxMembers: 3, maxConcurrentAssignments: 2 },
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
    { id: 'worker2', role: 'worker', team: 'main' },
  );
  f.save();
  writeFileSync(join(f.root, '.pi/manifold/blueprint.json'), JSON.stringify(blueprint()));
  return f;
}
const members = [{ agent: 'lead1', role: 'lead' }, { agent: 'worker1', role: 'worker' }, { agent: 'worker2', role: 'worker' }];
type Store = ReturnType<ReturnType<typeof orgFixture>['open']>;
type Binding = ReturnType<Store['bind']>;
function setup(store: Store, owner: Binding) {
  const team = OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'team.create', requestId: 'team', template: 'pipeline', members, reason: 'assignment probe',
  })).result.team!;
  return team;
}
function task(store: Store, owner: Binding, requestId: string, deps: string[] = []) {
  return OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'task.create', requestId, feature: 'f-' + requestId, kind: 'implement', body: 'work', deps,
  })).result.task!;
}
function assign(store: Store, binding: Binding, requestId: string, taskId: string, teamId: string, assignee?: string) {
  return OrgMutationEnvelopeSchema.parse(store.execute(binding, {
    op: 'assign', requestId, task: taskId, team: teamId, assignee, goal: 'probe', acceptance: 'evidence',
    claims: [{ kind: 'path', scope: 'src/assignment-' + requestId + '.ts' }],
  })).result.assignment!;
}

test('the full assigned -> reported -> finalized -> completion_sent -> completed machine is replay-safe', t => {
  const f = orgFixture(t), store = f.open(), owner = store.bind('human', 'owner');
  const lead = store.bind('lead1', 'lead');
  const team = setup(store, owner);
  const work = task(store, owner, 'task');
  const assignment = assign(store, owner, 'assign', work.id, team.id);
  assert.equal(assignment.state, 'assigned');
  assert.equal(assignment.assignee, 'lead1');
  assert.equal(assignment.claims.length, 1);
  const report = { op: 'report', requestId: 'report', assignment: assignment.id, evidence: 'done' } as const;
  const reported = OrgMutationEnvelopeSchema.parse(store.execute(lead, report)).result.assignment!;
  assert.equal(reported.state, 'reported');
  assert.equal(store.database.get("SELECT detail FROM assignment_phases WHERE assignment=? AND phase='reported'", assignment.id)!.detail, 'done');
  assert.equal(OrgMutationEnvelopeSchema.parse(store.execute(lead, report)).result.assignment!.state, 'reported');
  assert.throws(() => store.execute(lead, { ...report, requestId: 'report-again' }), { code: 'CONFLICT' });
  assert.throws(() => store.execute(lead, { op: 'finalize', requestId: 'not-assigner',
    assignment: assignment.id, decision: 'accept' }), { code: 'DENIED' });
  assert.throws(() => store.execute(lead, { op: 'complete', requestId: 'not-finalized',
    assignment: assignment.id, evidence: 'x' }), { code: 'CONFLICT' });
  const finalized = OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'finalize', requestId: 'finalize', assignment: assignment.id, decision: 'accept',
  })).result.assignment!;
  assert.equal(finalized.state, 'finalized');
  const sent = OrgMutationEnvelopeSchema.parse(store.execute(lead, {
    op: 'complete', requestId: 'complete', assignment: assignment.id, evidence: 'decision acknowledged',
  })).result.assignment!;
  assert.equal(sent.state, 'completion_sent');
  assert.throws(() => store.execute(owner, { op: 'finalize', requestId: 'rework-ack',
    assignment: assignment.id, decision: 'rework' }), { code: 'CONFLICT' });
  const completed = OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'finalize', requestId: 'ack', assignment: assignment.id, decision: 'accept',
  })).result.assignment!;
  assert.equal(completed.state, 'completed');
  assert.ok(completed.claims.every(claim => claim.releasedAt !== null));
  assert.equal(TaskPageSchema.parse(store.execute(owner, { op: 'org.tasks' })).items[0].state, 'done');
  assert.throws(() => store.execute(lead, { op: 'report', requestId: 'late-report',
    assignment: assignment.id, evidence: 'late' }), { code: 'CONFLICT' });
});

test('one unfinished incoming assignment per worker and lead auto-claim are enforced', t => {
  const f = orgFixture(t), store = f.open(), owner = store.bind('human', 'owner');
  const team = setup(store, owner);
  const first = task(store, owner, 'first');
  const second = task(store, owner, 'second');
  const third = task(store, owner, 'third');
  const auto = assign(store, owner, 'assign-auto', first.id, team.id);
  assert.equal(auto.assignee, 'lead1');
  assert.throws(() => store.execute(owner, { op: 'assign', requestId: 'busy-worker', task: second.id,
    team: team.id, goal: 'x', acceptance: 'y' }), { code: 'CONFLICT' });
  const worker = assign(store, owner, 'assign-worker', second.id, team.id, 'worker1');
  assert.equal(worker.assignee, 'worker1');
  assert.throws(() => store.execute(owner, { op: 'assign', requestId: 'busy-worker-2', task: third.id,
    team: team.id, assignee: 'worker1', goal: 'x', acceptance: 'y' }), { code: 'CONFLICT' });
  assert.throws(() => store.execute(owner, { op: 'assign', requestId: 'not-member', task: third.id,
    team: team.id, assignee: 'human', goal: 'x', acceptance: 'y' }), { code: 'DENIED' });
  assert.throws(() => store.execute(owner, { op: 'assign', requestId: 'team-cap', task: third.id,
    team: team.id, assignee: 'worker2', goal: 'x', acceptance: 'y' }), { code: 'LIMIT' });
  assert.equal(OrgMutationEnvelopeSchema.parse(store.execute(owner, { op: 'assign', requestId: 'assign-auto',
    task: first.id, team: team.id, goal: 'probe', acceptance: 'evidence',
    claims: [{ kind: 'path', scope: 'src/assignment-assign-auto.ts' }] })).result.assignment!.id, auto.id);
  assert.throws(() => store.execute(owner, { op: 'assign', requestId: 'assign-auto', task: first.id,
    team: team.id, goal: 'changed', acceptance: 'evidence' }), { code: 'CONFLICT' });
});

test('task dependencies gate readiness and stay free of cycles', t => {
  const f = orgFixture(t), store = f.open(), owner = store.bind('human', 'owner');
  const team = setup(store, owner);
  const first = task(store, owner, 'first');
  const dependent = task(store, owner, 'dependent', [first.id]);
  assert.equal(dependent.state, 'pending');
  assert.throws(() => store.execute(owner, { op: 'assign', requestId: 'not-ready', task: dependent.id,
    team: team.id, goal: 'x', acceptance: 'y' }), { code: 'CONFLICT' });
  const ready = OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'task.deps', requestId: 'clear-deps', task: dependent.id, deps: [],
  })).result.task!;
  assert.equal(ready.state, 'ready');
  const assignment = assign(store, owner, 'assign-ready', dependent.id, team.id);
  assert.throws(() => store.execute(owner, { op: 'task.deps', requestId: 'frozen',
    task: dependent.id, deps: [first.id] }), { code: 'CONFLICT' });
  const cycle = task(store, owner, 'cycle');
  store.execute(owner, { op: 'task.deps', requestId: 'first-to-cycle', task: first.id, deps: [cycle.id] });
  assert.throws(() => store.execute(owner, { op: 'task.deps', requestId: 'cycle-deps',
    task: cycle.id, deps: [first.id] }), { code: 'CONFLICT' });
  assert.throws(() => store.execute(owner, { op: 'task.deps', requestId: 'unknown-dep',
    task: cycle.id, deps: ['missing'] }), { code: 'INVALID_REQUEST' });
  assert.throws(() => store.execute(owner, { op: 'assign', requestId: 'parent-unknown', task: cycle.id,
    team: team.id, assignee: 'worker1', parent: 'missing', goal: 'x', acceptance: 'y' }), { code: 'INVALID_REQUEST' });
  store.execute(owner, { op: 'fail', requestId: 'fail', assignment: assignment.id, reason: 'cleanup' });
});

test('non-owners cannot assign and task kinds must match the team template', t => {
  const f = orgFixture(t), store = f.open(), owner = store.bind('human', 'owner');
  const worker = store.bind('worker1', 'worker');
  const team = setup(store, owner);
  const work = task(store, owner, 'task');
  assert.throws(() => store.execute(worker, { op: 'assign', requestId: 'worker-assign', task: work.id,
    team: team.id, goal: 'x', acceptance: 'y' }), { code: 'DENIED' });
  assert.throws(() => store.execute(owner, { op: 'task.create', requestId: 'unknown-kind',
    feature: 'f', kind: 'missing', body: 'x' }), { code: 'INVALID_REQUEST' });
  assert.throws(() => store.execute(worker, { op: 'task.create', requestId: 'worker-dispatch',
    feature: 'f', kind: 'implement', body: 'x' }), { code: 'DENIED' });
});
