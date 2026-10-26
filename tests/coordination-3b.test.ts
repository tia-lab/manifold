import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { OrgMutationEnvelopeSchema, ReadyTaskPageSchema, TaskPageSchema, TeamPageSchema } from '../src/types/protocol.ts';
import { fixture } from './helpers.ts';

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
      owner: { mayAssign: true, mayDispatch: true, mayCreateTeam: ['pipeline'], mayScaleTeam: true, mayRetireTeam: true, mayProposeTemplate: true },
      lead: { mayAssign: true, mayDispatch: true, mayCreateTeam: ['pipeline'], mayScaleTeam: true, mayRetireTeam: true, mayProposeTemplate: false },
      planner: { mayAssign: false, mayDispatch: true, mayCreateTeam: [], mayScaleTeam: false, mayRetireTeam: false, mayProposeTemplate: false },
      coordinator: { mayAssign: true, mayDispatch: true, mayCreateTeam: ['pipeline'], mayScaleTeam: true, mayRetireTeam: true, mayProposeTemplate: false },
      worker: { mayAssign: false, mayDispatch: false, mayCreateTeam: [], mayScaleTeam: false, mayRetireTeam: false, mayProposeTemplate: false },
    },
  };
}
function orgFixture(t: Parameters<typeof fixture>[0]) {
  const f = fixture(t);
  f.manifest.maxActiveAttempts = 12;
  for (const role of ['lead', 'planner', 'coordinator', 'worker']) {
    f.manifest.roles[role] = { sendTo: [{ role: 'owner', scope: 'project' }] };
  }
  f.manifest.agents.push(
    { id: 'lead1', role: 'lead', team: 'main' },
    { id: 'lead2', role: 'lead', team: 'main' },
    { id: 'planner', role: 'planner', team: 'main' },
    { id: 'coordinator', role: 'coordinator', team: 'main' },
    { id: 'worker1', role: 'worker', team: 'main' },
    { id: 'worker2', role: 'worker', team: 'main' },
  );
  f.manifest.teams = true; f.save();
writeFileSync(join(f.root, '.pi/manifold/teams.json'), JSON.stringify(teamsBlueprint()));
  return f;
}
const members = [{ agent: 'lead1', role: 'lead' }, { agent: 'worker1', role: 'worker' }, { agent: 'worker2', role: 'worker' }];
type Opened = ReturnType<ReturnType<typeof orgFixture>['open']>;
type Binding = ReturnType<Opened['bind']>;
function team(store: Opened, owner: Binding, roster = members) {
  return OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'team.create', requestId: 'team', template: 'pipeline', members: roster, reason: '3b probe',
  })).result.team!;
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

test('no reusable team yields one deterministic creation intent', t => {
  const f = orgFixture(t), store = f.open(), owner = store.bind('human', 'owner');
  const planner = store.bind('planner', 'planner'), coordinator = store.bind('coordinator', 'coordinator');
  const [first, second] = plan(store, planner, 'plan', 'feature-c', [
    { ref: 'first', body: 'first' }, { ref: 'second', body: 'second' },
  ]);
  const proposed = dispatch(store, coordinator, 'dispatch-first', first.id);
  assert.equal(proposed.assignment, undefined);
  assert.equal(proposed.proposal!.kind, 'creation');
  assert.equal(proposed.proposal!.template, 'pipeline');
  assert.deepEqual(proposed.proposal!.members.map(member => member.agent), ['lead1', 'worker', 'worker1']);
  const again = dispatch(store, coordinator, 'dispatch-second', second.id);
  assert.equal(again.proposal!.team, proposed.proposal!.team);
  assert.equal(TeamPageSchema.parse(store.execute(owner, { op: 'org.teams' })).items.length, 1);
  assert.equal(TeamPageSchema.parse(store.execute(owner, { op: 'org.teams' })).items[0].state, 'proposed');
  assert.equal(store.database.get('SELECT COUNT(*) AS n FROM creation_intents')!.n, 1);
  assert.throws(() => store.execute(coordinator, { op: 'team.propose', requestId: 'duplicate-proposal',
    template: 'pipeline', members, reason: 'duplicate' }), { code: 'LIMIT' });
  assert.throws(() => store.execute(planner, { op: 'dispatch', requestId: 'planner-dispatch',
    task: first.id, goal: 'x', acceptance: 'y' }), { code: 'DENIED' });
});

test('explicit creation intent is logical, replay-safe and unique per template', t => {
  const f = orgFixture(t), store = f.open(), owner = store.bind('human', 'owner');
  const coordinator = store.bind('coordinator', 'coordinator'), worker = store.bind('worker1', 'worker');
  const request = { op: 'team.propose', requestId: 'propose', template: 'pipeline', members, reason: 'queue depth 3' } as const;
  const first = OrgMutationEnvelopeSchema.parse(store.execute(coordinator, request)).result;
  assert.equal(first.team!.state, 'proposed');
  assert.equal(first.team!.memberCount, 0);
  assert.equal(first.proposal!.kind, 'creation');
  assert.equal(first.proposal!.evidence, 'queue depth 3');
  assert.equal(store.database.get('SELECT COUNT(*) AS n FROM team_members')!.n, 0);
  assert.equal(store.database.get("SELECT state FROM creation_intents WHERE team=?", first.id)!.state, 'proposed');
  assert.equal(OrgMutationEnvelopeSchema.parse(store.execute(coordinator, request)).result.id, first.id);
  assert.throws(() => store.execute(owner, { op: 'team.propose', requestId: 'propose-2',
    template: 'pipeline', members, reason: 'duplicate' }), { code: 'LIMIT' });
  assert.throws(() => store.execute(worker, { op: 'team.propose', requestId: 'worker-propose',
    template: 'pipeline', members, reason: 'not permitted' }), { code: 'DENIED' });
});

test('draining matches are retained but never receive new work', t => {
  const f = orgFixture(t), store = f.open(), owner = store.bind('human', 'owner');
  const planner = store.bind('planner', 'planner'), coordinator = store.bind('coordinator', 'coordinator');
  const teamValue = team(store, owner, members.slice(0, 2));
  store.execute(owner, { op: 'team.drain', requestId: 'drain', team: teamValue.id });
  const [task] = plan(store, planner, 'plan', 'feature-d', [{ ref: 'task', body: 'after drain' }]);
  const result = dispatch(store, coordinator, 'dispatch', task.id);
  assert.equal(result.assignment, undefined);
  assert.equal(result.proposal!.kind, 'creation');
  assert.equal(TeamPageSchema.parse(store.execute(owner, { op: 'org.teams' })).items
    .find(team => team.id === teamValue.id)!.state, 'draining');
});

test('scale and retire proposals record evidence without changing lifecycle', t => {
  const f = orgFixture(t), store = f.open(), owner = store.bind('human', 'owner');
  const worker = store.bind('worker1', 'worker'), coordinator = store.bind('coordinator', 'coordinator');
  const teamValue = team(store, owner, members.slice(0, 2));
  const scale = OrgMutationEnvelopeSchema.parse(store.execute(coordinator, {
    op: 'team.propose-change', requestId: 'scale-proposal', team: teamValue.id,
    action: 'scale', evidence: 'ready queue is 3 with two busy members',
  })).result;
  assert.equal(scale.proposal!.kind, 'scale');
  assert.equal(scale.proposal!.signal.teamMembers, 2);
  assert.equal(TeamPageSchema.parse(store.execute(owner, { op: 'org.teams' })).items[0].memberCount, 2);
  assert.throws(() => store.execute(worker, { op: 'team.propose-change', requestId: 'worker-scale',
    team: teamValue.id, action: 'scale', evidence: 'peer says so' }), { code: 'DENIED' });
  assert.throws(() => store.execute(coordinator, { op: 'team.propose-change', requestId: 'retire-active',
    team: teamValue.id, action: 'retire', evidence: 'not draining' }), { code: 'CONFLICT' });
  store.execute(owner, { op: 'team.drain', requestId: 'drain', team: teamValue.id });
  const retire = OrgMutationEnvelopeSchema.parse(store.execute(coordinator, {
    op: 'team.propose-change', requestId: 'retire-proposal', team: teamValue.id,
    action: 'retire', evidence: 'zero active assignments after drain',
  })).result;
  assert.equal(retire.proposal!.kind, 'retire');
  assert.equal(TeamPageSchema.parse(store.execute(owner, { op: 'org.teams' })).items[0].state, 'draining');
  assert.equal(store.database.get("SELECT COUNT(*) AS n FROM teams_history WHERE event='scale_proposed'")!.n, 1);
  assert.equal(store.database.get("SELECT COUNT(*) AS n FROM teams_history WHERE event='retire_proposed'")!.n, 1);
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
