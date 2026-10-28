import test from 'node:test';
import assert from 'node:assert/strict';
import { AssignmentPageSchema, OrgMutationEnvelopeSchema, TaskPageSchema } from '../src/types/protocol.ts';
import { fixture, pendingMembers } from './helpers.ts';

function teamsBlueprint(): any {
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
      owner: { mayAssign: true, mayDispatch: true, compose: { templates: ['pipeline'] }, scale: { templates: ['pipeline'], scope: 'all' }, retireOwn: 'all' },
      lead: { mayAssign: true, mayDispatch: false, retireOwn: 'none' },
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
const members = [{ agent: 'lead1', role: 'lead' }, { agent: 'worker1', role: 'worker' }, { agent: 'worker2', role: 'worker' }];
type Store = ReturnType<ReturnType<typeof orgFixture>['open']>;
type Binding = ReturnType<Store['bind']>;
function setup(store: Store, owner: Binding) {
  const team = OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'team.compose', requestId: 'team', template: 'pipeline', size: members.length,
    reason: 'assignment probe', launch: false,
  })).result.team!;
  return team;
}
function task(store: Store, owner: Binding, requestId: string, deps: string[] = []) {
  return OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'task.create', requestId, feature: 'f-' + requestId, kind: 'implement', body: 'work', deps,
  })).result.task!;
}
function assign(store: Store, binding: Binding, requestId: string, taskId: string, teamId: string, assignee?: string) {
  pendingMembers(store, teamId);
  return OrgMutationEnvelopeSchema.parse(store.execute(binding, {
    op: 'assign', requestId, task: taskId, team: teamId, assignee, goal: 'probe', acceptance: 'evidence',
    claims: [{ kind: 'path', scope: 'src/assignment-' + requestId + '.ts' }],
  })).result.assignment!;
}

test('a dependency-blocked task can be pre-assigned and reports only after promotion', t => {
  const f = orgFixture(t), store = f.open(), owner = store.bind('human', 'owner');
  const lead = store.bind('lead1', 'lead');
  const team = setup(store, owner);
  const design = task(store, owner, 'pre-design');
  const review = task(store, owner, 'pre-review', [design.id]);
  assert.deepEqual(review.waitingOn, [design.id]);
  assign(store, owner, 'pre-assign-design', design.id, team.id, 'worker1');
  const preassigned = assign(store, owner, 'pre-assign-review', review.id, team.id, 'lead1');
  assert.equal(preassigned.state, 'assigned');
  assert.equal(preassigned.waiting, true);
  assert.throws(() => store.execute(owner, { op: 'task.deps', requestId: 'frozen-deps',
    task: review.id, deps: [] }), { code: 'CONFLICT' });
  const view = (binding: Binding) => AssignmentPageSchema.parse(store.execute(binding, { op: 'org.assignments' }))
    .items.find(item => item.id === preassigned.id)!;
  assert.equal(view(lead).nextAction, 'wait');
  assert.equal(view(lead).waiting, true);
  assert.throws(() => store.execute(lead, { op: 'report', requestId: 'premature-report',
    assignment: preassigned.id, evidence: 'not ready' }), { code: 'CONFLICT' });
  store.database.run("UPDATE tasks SET state='done' WHERE id=?", design.id);
  store.org.promoteReadyTasks();
  const promoted = view(lead);
  assert.equal(promoted.waiting, false);
  assert.equal(promoted.nextAction, 'report');
  const latest = store.database.get("SELECT phase FROM assignment_phases WHERE assignment=? ORDER BY rowid DESC LIMIT 1", preassigned.id) as { phase?: string };
  assert.equal(latest.phase, 'assigned');
  const notice = store.database.get('SELECT body FROM messages WHERE correlation=?', preassigned.id) as { body?: string } | undefined;
  assert.match(String(notice?.body), new RegExp(preassigned.id));
  const reported = OrgMutationEnvelopeSchema.parse(store.execute(lead, { op: 'report', requestId: 'after-promotion',
    assignment: preassigned.id, evidence: 'reviewed' })).result.assignment!;
  assert.equal(reported.state, 'reported');
});
test('the full assigned -> reported -> finalized -> completion_sent -> completed machine is replay-safe', t => {
  const f = orgFixture(t), store = f.open(), owner = store.bind('human', 'owner');
  const lead = store.bind('lead1', 'lead');
  const team = setup(store, owner);
  const work = task(store, owner, 'task');
  const assignment = assign(store, owner, 'assign', work.id, team.id);
  const view = (binding: Binding) => AssignmentPageSchema.parse(store.execute(binding, { op: 'org.assignments' })).items[0];
  const other = store.bind('worker1', 'support');
  assert.equal(AssignmentPageSchema.parse(store.execute(other, { op: 'org.assignments' })).items.length, 0);
  assert.equal(view(lead).id, assignment.id);
  assert.equal(view(lead).nextAction, 'report');
  assert.equal(view(owner).nextAction, 'wait');
  assert.equal(assignment.state, 'assigned');
  assert.equal(assignment.assignee, 'lead1');
  assert.equal(TaskPageSchema.parse(store.execute(owner, { op: 'org.tasks', limit: 50 }))
    .items.find(item => item.id === work.id)!.assignee, 'lead1');
  assert.equal(assignment.claims.length, 1);
  const evidence = JSON.stringify({ result: 42 });
  const report = { op: 'report', requestId: 'report', assignment: assignment.id, evidence } as const;
  const reported = OrgMutationEnvelopeSchema.parse(store.execute(lead, report)).result.assignment!;
  assert.equal(reported.state, 'reported');
  assert.equal(view(lead).nextAction, 'wait');
  assert.equal(view(owner).nextAction, 'finalize');
  const storedEvidence = store.database.get("SELECT detail FROM assignment_phases WHERE assignment=? AND phase='reported'", assignment.id)!.detail;
  assert.equal(storedEvidence, evidence);
  assert.deepEqual(JSON.parse(String(storedEvidence)), { result: 42 });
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
  assert.equal(view(lead).nextAction, 'complete');
  const sent = OrgMutationEnvelopeSchema.parse(store.execute(lead, {
    op: 'complete', requestId: 'complete', assignment: assignment.id, evidence: 'decision acknowledged',
  })).result.assignment!;
  assert.equal(sent.state, 'completion_sent');
  assert.equal(view(lead).nextAction, 'wait');
  assert.equal(view(owner).nextAction, 'finalize');
  assert.throws(() => store.execute(owner, { op: 'finalize', requestId: 'rework-ack',
    assignment: assignment.id, decision: 'rework' }), { code: 'CONFLICT' });
  const completed = OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'finalize', requestId: 'ack', assignment: assignment.id, decision: 'accept',
  })).result.assignment!;
  assert.equal(completed.state, 'completed');
  const receipts = store.database.get('SELECT COUNT(*) n FROM org_operations')!.n;
  assert.equal(view(lead).nextAction, 'none');
  assert.equal(view(owner).nextAction, 'none');
  assert.equal(store.database.get('SELECT COUNT(*) n FROM org_operations')!.n, receipts);
  assert.ok(completed.claims.every(claim => claim.releasedAt !== null));
  assert.equal(TaskPageSchema.parse(store.execute(owner, { op: 'org.tasks' })).items[0].state, 'done');
  assert.throws(() => store.execute(lead, { op: 'report', requestId: 'late-report',
    assignment: assignment.id, evidence: 'late' }), { code: 'CONFLICT' });
});

test('assignment reads are bounded, pageable and scoped to accountable identities', t => {
  const f = orgFixture(t), store = f.open(), owner = store.bind('human', 'owner'), worker = store.bind('worker1', 'worker');
  const team = setup(store, owner);
  const first = assign(store, owner, 'one', task(store, owner, 'one-task').id, team.id);
  const second = assign(store, owner, 'two', task(store, owner, 'two-task').id, team.id, 'worker1');
  const page = AssignmentPageSchema.parse(store.execute(owner, { op: 'org.assignments', limit: 1 }));
  assert.equal(page.items.length, 1); assert.ok(page.next);
  const next = AssignmentPageSchema.parse(store.execute(owner, { op: 'org.assignments', limit: 1, after: page.next }));
  assert.equal(next.items.length, 1); assert.equal(next.next, null);
  assert.deepEqual([page.items[0].id, next.items[0].id].sort(), [first.id, second.id].sort());
  assert.deepEqual(AssignmentPageSchema.parse(store.execute(worker, { op: 'org.assignments' })).items.map(a => a.id), [second.id]);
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
    team: team.id, assignee: 'worker1', goal: 'x', acceptance: 'y' }),
  { code: 'CONFLICT', message: new RegExp(worker.id + '.*state assigned') });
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

test('team capacity is visible and a cap error names the blocking assignments', t => {
  const f = orgFixture(t), store = f.open(), owner = store.bind('human', 'owner');
  const team = setup(store, owner);
  const first = task(store, owner, 'cap-first');
  const second = task(store, owner, 'cap-second');
  const third = task(store, owner, 'cap-third');
  const one = assign(store, owner, 'cap-assign-1', first.id, team.id, 'lead1');
  const two = assign(store, owner, 'cap-assign-2', second.id, team.id, 'worker1');
  assert.throws(() => assign(store, owner, 'cap-assign-3', third.id, team.id, 'worker2'),
    { code: 'LIMIT', message: /2\/2/ });
  const page = TaskPageSchema.parse(store.execute(owner, { op: 'org.tasks', limit: 50 }));
  assert.equal(page.items.find(item => item.id === first.id)!.assignee, 'lead1');
  const teams = (store.execute(owner, { op: 'org.teams', limit: 50 }) as any).items;
  assert.deepEqual(teams.find((item: any) => item.id === team.id).assignmentCapacity, { active: 2, max: 2 });
  assert.equal((store.execute(owner, { op: 'org.phases', assignment: one.id }) as any).ok, true);
  assert.ok(two.id);
});
