import test from 'node:test';
import assert from 'node:assert/strict';
import { OrgMutationEnvelopeSchema, TaskPageSchema } from '../src/types/protocol.ts';
import { fixture, pendingMembers } from './helpers.ts';

function teamsBlueprint(): any {
  return {
    version: 1,
    templates: {
      pipeline: {
        memberSlots: [{ role: 'lead', count: 1 }, { role: 'worker', count: 2 }],
        topology: { mode: 'sequential' },
        bounds: { minMembers: 2, maxMembers: 3, maxConcurrentAssignments: 3 },
        acceptedTaskKinds: ['implement'], retirePolicy: { mode: 'owner' },
      },
    },
    taskKinds: { implement: { template: 'pipeline' } },
    caps: { maxTeams: 4, maxMembersPerTeam: 3, maxActiveAssignments: 8, maxClaimsPerAssignment: 2, meshMaxRounds: 2 },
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
  return OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'team.compose', requestId: 'team', template: 'pipeline', size: members.length,
    reason: 'claim probe', launch: false,
  })).result.team!;
}
function task(store: Store, owner: Binding, requestId: string) {
  return OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'task.create', requestId, feature: 'f-' + requestId, kind: 'implement', body: 'work',
  })).result.task!;
}
function assign(store: Store, binding: Binding, requestId: string, taskId: string, teamId: string,
  assignee: string, claims: Array<{ kind: 'path' | 'shared-resource'; scope: string }>) {
  pendingMembers(store, teamId);
  return OrgMutationEnvelopeSchema.parse(store.execute(binding, {
    op: 'assign', requestId, task: taskId, team: teamId, assignee, goal: 'probe', acceptance: 'evidence', claims,
  })).result.assignment!;
}
const count = (store: Store, table: string) => Number(store.database.get('SELECT COUNT(*) AS n FROM ' + table)!.n);

test('path claims are canonical, atomic and conflict across ancestor/descendant scopes', t => {
  const f = orgFixture(t), store = f.open(), owner = store.bind('human', 'owner');
  const team = setup(store, owner);
  const first = task(store, owner, 'first'), second = task(store, owner, 'second'), third = task(store, owner, 'third');
  const claimed = assign(store, owner, 'assign-first', first.id, team.id, 'lead1', [{ kind: 'path', scope: 'src/./' }]);
  assert.equal(claimed.claims[0].scope, 'src');
  assert.equal(count(store, 'assignments'), 1);
  assert.equal(count(store, 'claims'), 1);
  assert.throws(() => store.execute(owner, { op: 'assign', requestId: 'descendant', task: second.id,
    team: team.id, assignee: 'worker1', goal: 'x', acceptance: 'y',
    claims: [{ kind: 'path', scope: 'src/app.ts' }] }), { code: 'CONFLICT' });
  assert.equal(count(store, 'assignments'), 1);
  assert.equal(count(store, 'claims'), 1);
  const separate = assign(store, owner, 'assign-separate', second.id, team.id, 'worker1',
    [{ kind: 'path', scope: 'src-other/app.ts' }]);
  assert.equal(separate.claims[0].scope, 'src-other/app.ts');
  assert.throws(() => store.execute(owner, { op: 'assign', requestId: 'same-file', task: third.id,
    team: team.id, assignee: 'worker2', goal: 'x', acceptance: 'y',
    claims: [{ kind: 'path', scope: 'src-other/./app.ts' }] }), { code: 'CONFLICT' });
  assert.throws(() => store.execute(owner, { op: 'assign', requestId: 'escape', task: third.id,
    team: team.id, assignee: 'worker2', goal: 'x', acceptance: 'y',
    claims: [{ kind: 'path', scope: '../outside.ts' }] }),
  { code: 'INVALID_REQUEST', message: /project root.*src\// });
  assert.throws(() => store.execute(owner, { op: 'assign', requestId: 'absolute', task: third.id,
    team: team.id, assignee: 'worker2', goal: 'x', acceptance: 'y',
    claims: [{ kind: 'path', scope: '/tmp/outside.ts' }] }),
  { code: 'INVALID_REQUEST', message: /project-relative.*src\// });
  assert.throws(() => store.execute(owner, { op: 'assign', requestId: 'descendant-message', task: third.id,
    team: team.id, assignee: 'worker2', goal: 'x', acceptance: 'y',
    claims: [{ kind: 'path', scope: 'src-other/app.ts' }] }),
  { code: 'CONFLICT', message: /Claim path:src-other\/app\.ts conflicts with active assignment/ });
});

test('shared-resource claims conflict only on the same named key and honour count limits', t => {
  const f = orgFixture(t), store = f.open(), owner = store.bind('human', 'owner');
  const team = setup(store, owner);
  const first = task(store, owner, 'first'), second = task(store, owner, 'second'), third = task(store, owner, 'third');
  assign(store, owner, 'assign-schema', first.id, team.id, 'lead1', [{ kind: 'shared-resource', scope: 'db-schema' }]);
  const surface = assign(store, owner, 'assign-surface', second.id, team.id, 'worker1',
    [{ kind: 'shared-resource', scope: 'api-surface' }]);
  assert.equal(surface.claims[0].scope, 'api-surface');
  assert.throws(() => store.execute(owner, { op: 'assign', requestId: 'schema-conflict', task: third.id,
    team: team.id, assignee: 'worker2', goal: 'x', acceptance: 'y',
    claims: [{ kind: 'shared-resource', scope: 'db-schema' }] }), { code: 'CONFLICT' });
  assert.throws(() => store.execute(owner, { op: 'assign', requestId: 'duplicate', task: third.id,
    team: team.id, assignee: 'worker2', goal: 'x', acceptance: 'y',
    claims: [{ kind: 'shared-resource', scope: 'api-surface' }, { kind: 'shared-resource', scope: 'api-surface' }] }),
  { code: 'INVALID_REQUEST' });
  assert.throws(() => store.execute(owner, { op: 'assign', requestId: 'unknown-resource', task: third.id,
    team: team.id, assignee: 'worker2', goal: 'x', acceptance: 'y',
    claims: [{ kind: 'shared-resource', scope: 'secrets' }] }), { code: 'INVALID_REQUEST' });
  assert.throws(() => store.execute(owner, { op: 'assign', requestId: 'claim-limit', task: third.id,
    team: team.id, assignee: 'worker2', goal: 'x', acceptance: 'y',
    claims: [{ kind: 'shared-resource', scope: 'generated-output' },
      { kind: 'path', scope: 'dist' }, { kind: 'path', scope: 'docs' }] }), { code: 'LIMIT' });
});

test('claims remain active through the phase machine and release only at completion or failure', t => {
  const f = orgFixture(t), store = f.open(), owner = store.bind('human', 'owner');
  const lead = store.bind('lead1', 'lead');
  const team = setup(store, owner);
  const first = task(store, owner, 'first'), second = task(store, owner, 'second'), third = task(store, owner, 'third');
  const assignment = assign(store, owner, 'assign', first.id, team.id, 'lead1', [{ kind: 'path', scope: 'src/release.ts' }]);
  assert.throws(() => store.execute(owner, { op: 'assign', requestId: 'blocked', task: second.id,
    team: team.id, assignee: 'worker1', goal: 'x', acceptance: 'y',
    claims: [{ kind: 'path', scope: 'src/release.ts' }] }), { code: 'CONFLICT' });
  store.execute(lead, { op: 'report', requestId: 'report', assignment: assignment.id, evidence: 'done' });
  store.execute(owner, { op: 'finalize', requestId: 'finalize', assignment: assignment.id, decision: 'accept' });
  const sent = OrgMutationEnvelopeSchema.parse(store.execute(lead, {
    op: 'complete', requestId: 'complete', assignment: assignment.id, evidence: 'decision',
  })).result.assignment!;
  assert.equal(sent.state, 'completion_sent');
  assert.equal(sent.claims[0].releasedAt, null);
  assert.throws(() => store.execute(owner, { op: 'assign', requestId: 'still-blocked', task: second.id,
    team: team.id, assignee: 'worker1', goal: 'x', acceptance: 'y',
    claims: [{ kind: 'path', scope: 'src/release.ts' }] }), { code: 'CONFLICT' });
  const completed = OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'finalize', requestId: 'ack', assignment: assignment.id, decision: 'accept',
  })).result.assignment!;
  assert.ok(completed.claims.every(claim => claim.releasedAt !== null));
  const next = assign(store, owner, 'after-release', second.id, team.id, 'worker1',
    [{ kind: 'path', scope: 'src/release.ts' }]);
  assert.equal(next.state, 'assigned');
  store.execute(owner, { op: 'fail', requestId: 'fail', assignment: next.id, reason: 'stopped' });
  const failed = TaskPageSchema.parse(store.execute(owner, { op: 'org.tasks', limit: 50 }));
  assert.equal(failed.items.find(item => item.id === second.id)!.state, 'failed');
  assert.equal(store.database.get('SELECT released_at FROM claims WHERE assignment=?', next.id)!.released_at !== null, true);
  const final = assign(store, owner, 'after-fail', third.id, team.id, 'worker1',
    [{ kind: 'path', scope: 'src/release.ts' }]);
  assert.equal(final.state, 'assigned');
});
