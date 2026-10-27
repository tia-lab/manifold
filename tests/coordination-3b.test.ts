import test from 'node:test';
import assert from 'node:assert/strict';
import { OrgMutationEnvelopeSchema, ReadyTaskPageSchema, TaskPageSchema, TeamPageSchema } from '../src/types/protocol.ts';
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
      lead: { mayAssign: true, mayDispatch: true, compose: { templates: ['pipeline'] }, scale: { templates: ['pipeline'], scope: 'all' }, retireOwn: 'all' },
      planner: { mayAssign: false, mayDispatch: true, retireOwn: 'none' },
      coordinator: { mayAssign: true, mayDispatch: true, compose: { templates: ['pipeline'] }, scale: { templates: ['pipeline'], scope: 'all' }, retireOwn: 'all' },
      worker: { mayAssign: false, mayDispatch: false, retireOwn: 'none' },
    },
  };
}
function orgFixture(t: Parameters<typeof fixture>[0]) {
  const f = fixture(t);
  f.limits.maxActiveAttempts = 12;
  for (const role of ['lead', 'planner', 'coordinator', 'worker']) {
    f.manifest.roles[role] = { sendTo: [{ role: 'owner', scope: 'project' }] };
  }
  f.manifest.agents = f.manifest.agents.filter(agent => agent.id !== 'worker')
  f.manifest.agents.push(
    { id: 'lead1', role: 'lead', team: 'main' },
    { id: 'lead2', role: 'lead', team: 'main' },
    { id: 'planner', role: 'planner', team: 'main' },
    { id: 'coordinator', role: 'coordinator', team: 'main' },
    { id: 'worker1', role: 'worker', team: 'main' },
    { id: 'worker2', role: 'worker', team: 'main' },
    { id: 'worker3', role: 'worker', team: 'main' },
  );
  f.setTeams(teamsBlueprint());
  return f;
}
const members = [{ agent: 'lead1', role: 'lead' }, { agent: 'worker1', role: 'worker' }, { agent: 'worker2', role: 'worker' }];
type Opened = ReturnType<ReturnType<typeof orgFixture>['open']>;
type Binding = ReturnType<Opened['bind']>;
function team(store: Opened, owner: Binding, roster = members) {
  const created = OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'team.compose', requestId: 'team', template: 'pipeline', size: roster.length, reason: '3b probe', launch: false,
  })).result.team!;
  pendingMembers(store, created.id);
  return created;
}
function plan(store: Opened, planner: Binding, requestId: string, feature: string,
  tasks: Array<{ ref: string; kind?: string; deps?: string[]; body?: string }>) {
  return OrgMutationEnvelopeSchema.parse(store.execute(planner, {
    op: 'feature.plan', requestId, feature,
    tasks: tasks.map(task => ({ kind: 'implement', body: task.ref, deps: [], ...task })),
  })).result.tasks!;
}
function dispatch(store: Opened, coordinator: Binding, requestId: string, task: string,
  claims: Array<{ kind: 'path' | 'shared-resource'; scope: string }> = []) {
  return OrgMutationEnvelopeSchema.parse(store.execute(coordinator, {
    op: 'dispatch', requestId, task, goal: 'dispatch ' + requestId, acceptance: 'evidence', claims,
  })).result;
}

test('planner writes a task graph; completion promotes dependent tasks', t => {
  const f = orgFixture(t), store = f.open(), owner = store.bind('human', 'owner');
  const lead = store.bind('lead1', 'lead'), planner = store.bind('planner', 'planner');
  const coordinator = store.bind('coordinator', 'coordinator');
  const teamValue = team(store, owner);
  const [root, child, sibling] = plan(store, planner, 'plan', 'feature-a', [
    { ref: 'root', body: 'root work' },
    { ref: 'child', deps: ['root'], body: 'child work' },
    { ref: 'sibling', body: 'sibling work' },
  ]);
  assert.equal(root.state, 'ready');
  assert.equal(child.state, 'pending');
  assert.equal(sibling.state, 'ready');
  assert.deepEqual(ReadyTaskPageSchema.parse(store.execute(owner, { op: 'org.ready' })).items.map(task => task.id).sort(),
    [root.id, sibling.id].sort());
  assert.deepEqual(OrgMutationEnvelopeSchema.parse(store.execute(planner, {
    op: 'feature.plan', requestId: 'plan', feature: 'feature-a',
    tasks: [{ ref: 'root', kind: 'implement', deps: [], body: 'root work' },
      { ref: 'child', kind: 'implement', deps: ['root'], body: 'child work' },
      { ref: 'sibling', kind: 'implement', deps: [], body: 'sibling work' }],
  })).result.tasks!.map(task => task.id), [root.id, child.id, sibling.id]);
  assert.throws(() => store.execute(planner, { op: 'feature.plan', requestId: 'plan', feature: 'changed',
    tasks: [{ ref: 'root', kind: 'implement', deps: [], body: 'root work' }] }), { code: 'CONFLICT' });

  const assigned = dispatch(store, coordinator, 'dispatch-root', root.id,
    [{ kind: 'path', scope: 'src/root.ts' }]).assignment!;
  assert.equal(assigned.assignee, 'lead1');
  assert.equal(assigned.team, teamValue.id);
  assert.equal(assigned.claims.length, 1);
  assert.throws(() => dispatch(store, coordinator, 'not-ready', child.id), { code: 'CONFLICT' });
  store.execute(lead, { op: 'report', requestId: 'root-report', assignment: assigned.id, evidence: 'root done' });
  store.execute(coordinator, { op: 'finalize', requestId: 'root-final', assignment: assigned.id, decision: 'accept' });
  store.execute(lead, { op: 'complete', requestId: 'root-complete', assignment: assigned.id, evidence: 'ack' });
  const completed = OrgMutationEnvelopeSchema.parse(store.execute(coordinator, {
    op: 'finalize', requestId: 'root-ack', assignment: assigned.id, decision: 'accept',
  })).result.assignment!;
  assert.equal(completed.state, 'completed');
  assert.ok(completed.claims.every(claim => claim.releasedAt !== null));
  assert.equal(TaskPageSchema.parse(store.execute(owner, { op: 'org.tasks' })).items
    .find(task => task.id === child.id)!.state, 'ready');
  assert.equal(ReadyTaskPageSchema.parse(store.execute(owner, { op: 'org.ready' })).items
    .some(task => task.id === child.id), true);
  assert.throws(() => store.execute(planner, { op: 'feature.plan', requestId: 'extra',
    feature: 'feature-a', tasks: [{ ref: 'x', kind: 'implement', deps: [], body: 'x', extra: true }] }),
  /Unrecognized key/);
});

test('dispatch reuses an active team and acquires claims atomically', t => {
  const f = orgFixture(t), store = f.open(), owner = store.bind('human', 'owner');
  const planner = store.bind('planner', 'planner'), coordinator = store.bind('coordinator', 'coordinator');
  team(store, owner);
  const [first, second] = plan(store, planner, 'plan', 'feature-b', [
    { ref: 'first', body: 'first' }, { ref: 'second', body: 'second' },
  ]);
  const one = dispatch(store, coordinator, 'dispatch-one', first.id, [{ kind: 'path', scope: 'src/shared' }]);
  assert.equal(one.assignment!.assignee, 'lead1');
  assert.throws(() => dispatch(store, coordinator, 'dispatch-conflict', second.id,
    [{ kind: 'path', scope: 'src/shared/file.ts' }]), { code: 'CONFLICT' });
  assert.equal(TaskPageSchema.parse(store.execute(owner, { op: 'org.tasks' })).items
    .find(task => task.id === second.id)!.state, 'ready');
  const two = dispatch(store, coordinator, 'dispatch-two', second.id, [{ kind: 'path', scope: 'src/other.ts' }]);
  assert.equal(two.assignment!.assignee, 'worker1');
  assert.equal(two.assignment!.team, one.assignment!.team);
  assert.equal(OrgMutationEnvelopeSchema.parse(store.execute(coordinator, {
    op: 'dispatch', requestId: 'dispatch-two', task: second.id, goal: 'dispatch dispatch-two',
    acceptance: 'evidence', claims: [{ kind: 'path', scope: 'src/other.ts' }],
  })).result.assignment!.id, two.assignment!.id);
  assert.throws(() => store.execute(coordinator, { op: 'dispatch', requestId: 'dispatch-two', task: second.id,
    goal: 'changed', acceptance: 'evidence' }), { code: 'CONFLICT' });
});

test('dispatch without a reusable team denies and creates nothing', t => {
  const f = orgFixture(t), store = f.open(), owner = store.bind('human', 'owner');
  const planner = store.bind('planner', 'planner'), coordinator = store.bind('coordinator', 'coordinator');
  const [first] = plan(store, planner, 'plan', 'feature-c', [{ ref: 'first', body: 'first' }]);
  assert.throws(() => dispatch(store, coordinator, 'dispatch-first', first.id), { code: 'CONFLICT' });
  assert.equal(TeamPageSchema.parse(store.execute(owner, { op: 'org.teams' })).items.length, 0);
  assert.equal(store.database.get('SELECT COUNT(*) AS n FROM creation_intents')!.n, 0);
  assert.throws(() => store.execute(planner, { op: 'dispatch', requestId: 'planner-dispatch',
    task: first.id, goal: 'x', acceptance: 'y' }), { code: 'DENIED' });
});
test('draining matches are retained but never receive new work', t => {
  const f = orgFixture(t), store = f.open(), owner = store.bind('human', 'owner');
  const planner = store.bind('planner', 'planner'), coordinator = store.bind('coordinator', 'coordinator');
  const teamValue = team(store, owner, members.slice(0, 2));
  store.execute(owner, { op: 'team.drain', requestId: 'drain', team: teamValue.id });
  const [task] = plan(store, planner, 'plan', 'feature-d', [{ ref: 'task', body: 'after drain' }]);
  assert.throws(() => dispatch(store, coordinator, 'dispatch', task.id), { code: 'CONFLICT' });
  assert.equal(TeamPageSchema.parse(store.execute(owner, { op: 'org.teams' })).items
    .find(team => team.id === teamValue.id)!.state, 'draining');
});

test('planner limits, dependency cycles and read-only ready pages fail closed', t => {
  const f = orgFixture(t), store = f.open(), owner = store.bind('human', 'owner');
  const planner = store.bind('planner', 'planner');
  assert.throws(() => store.execute(planner, { op: 'feature.plan', requestId: 'cycle', feature: 'f',
    tasks: [{ ref: 'a', kind: 'implement', deps: ['b'], body: 'a' },
      { ref: 'b', kind: 'implement', deps: ['a'], body: 'b' }] }), { code: 'CONFLICT' });
  assert.throws(() => store.execute(planner, { op: 'feature.plan', requestId: 'duplicate', feature: 'f',
    tasks: [{ ref: 'a', kind: 'implement', deps: [], body: 'a' },
      { ref: 'a', kind: 'implement', deps: [], body: 'a' }] }), { code: 'INVALID_REQUEST' });
  assert.throws(() => store.execute(planner, { op: 'feature.plan', requestId: 'sixtyfive', feature: 'f',
    tasks: Array.from({ length: 65 }, (_, index) => ({ ref: 't' + index, kind: 'implement', deps: [], body: 'x' })) }),
  /Too big/);
  const [task, task2] = plan(store, planner, 'plan', 'feature-e', [
    { ref: 'task', body: 'read-only' }, { ref: 'task2', body: 'second' }]);
  const before = JSON.stringify({ tasks: TaskPageSchema.parse(store.execute(owner, { op: 'org.tasks' })).items,
    teams: TeamPageSchema.parse(store.execute(owner, { op: 'org.teams' })).items });
  const first = ReadyTaskPageSchema.parse(store.execute(owner, { op: 'org.ready', limit: 1 }));
  assert.ok([task.id, task2.id].includes(first.items[0].id));
  assert.equal(first.items[0].template, 'pipeline');
  const second = ReadyTaskPageSchema.parse(store.execute(owner, { op: 'org.ready', after: first.next!, limit: 1 }));
  assert.ok(second.items.every(item => item.id > first.items[0].id));
  const after = JSON.stringify({ tasks: TaskPageSchema.parse(store.execute(owner, { op: 'org.tasks' })).items,
    teams: TeamPageSchema.parse(store.execute(owner, { op: 'org.teams' })).items });
  assert.equal(after, before);
  assert.throws(() => store.execute(owner, { op: 'org.ready', limit: 51 }), /Too big/);
});
