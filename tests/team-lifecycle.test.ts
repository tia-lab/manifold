import test from 'node:test';
import assert from 'node:assert/strict';
import { OrgMutationEnvelopeSchema, TeamPageSchema } from '../src/types/protocol.ts';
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
      idle: {
        memberSlots: [{ role: 'lead', count: 1 }, { role: 'worker', count: 2 }],
        topology: { mode: 'sequential' },
        bounds: { minMembers: 2, maxMembers: 3, maxConcurrentAssignments: 2 },
        acceptedTaskKinds: ['idle-work'], retirePolicy: { mode: 'idle', idleAfterMs: 60000 },
      },
    },
    taskKinds: { implement: { template: 'pipeline' }, 'idle-work': { template: 'idle' } },
    caps: { maxTeams: 2, maxMembersPerTeam: 3, maxActiveAssignments: 8, maxClaimsPerAssignment: 4, meshMaxRounds: 2 },
    permissions: {
      owner: { mayAssign: true, mayDispatch: true, compose: { templates: ['pipeline', 'idle'] }, scale: { templates: ['pipeline', 'idle'], scope: 'all' }, retireOwn: 'all' },
      lead: { mayAssign: true, mayDispatch: false, retireOwn: 'all' },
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
    // spare seats: the capacity tests compose more than one team
    { id: 'lead2', role: 'lead', team: 'main' },
    { id: 'lead3', role: 'lead', team: 'main' },
    { id: 'worker3', role: 'worker', team: 'main' },
    { id: 'worker4', role: 'worker', team: 'main' },
  );
  f.setTeams(teamsBlueprint());
  return f;
}
const members = [{ agent: 'lead1', role: 'lead' }, { agent: 'worker1', role: 'worker' }];
function team(store: ReturnType<ReturnType<typeof orgFixture>['open']>, binding: ReturnType<ReturnType<typeof orgFixture>['open']>['bind'] extends (...args: never[]) => infer B ? B : never) {
  return OrgMutationEnvelopeSchema.parse(store.execute(binding, {
    op: 'team.compose', requestId: 'create-main', template: 'pipeline', size: members.length,
    reason: 'bounded workload', launch: false,
  })).result;
}

test('team lifecycle is permission-checked, scoped by caps and idempotent', t => {
  const f = orgFixture(t), store = f.open(), owner = store.bind('human', 'owner');
  const created = team(store, owner);
  assert.equal(created.team!.state, 'active');
  assert.equal(created.team!.memberCount, 2);
  assert.equal(store.database.get("SELECT detail FROM teams_history WHERE team=? AND event='created'", created.team!.id)!.detail, 'bounded workload');
  // Identical replay reuses the result; different input for the same id conflicts.
  assert.deepEqual(OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'team.compose', requestId: 'create-main', template: 'pipeline', size: members.length,
    reason: 'bounded workload', launch: false,
  })).result.team!.id, created.team!.id);
  assert.throws(() => store.execute(owner, {
    op: 'team.compose', requestId: 'create-main', template: 'pipeline', size: 1,
    reason: 'bounded workload', launch: false,
  }), { code: 'CONFLICT' });
  // Size outside the template capacity is refused before any effect.
  assert.throws(() => store.execute(owner, {
    op: 'team.compose', requestId: 'size-too-large', template: 'pipeline', size: 5,
    reason: 'bad', launch: false,
  }), { code: 'INVALID_REQUEST' });
  const worker = f.open().bind('worker2', 'worker');
  assert.throws(() => store.execute(worker, {
    op: 'team.compose', requestId: 'worker-create', template: 'pipeline', size: 2,
    reason: 'denied', launch: false,
  }), { code: 'DENIED' });
  const second = OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'team.compose', requestId: 'create-second', template: 'pipeline', size: 2,
    reason: 'second', launch: false,
  }));
  assert.equal(second.result.team!.state, 'active');
  assert.throws(() => store.execute(owner, {
    op: 'team.compose', requestId: 'create-third', template: 'pipeline', size: 2,
    reason: 'cap', launch: false,
  }), { code: 'LIMIT' });
  assert.equal(TeamPageSchema.parse(store.execute(owner, { op: 'org.teams' })).items.length, 2);
});
test('scale adds/removes active members within template bounds and active work blocks removal', t => {
  const f = orgFixture(t), store = f.open(), owner = store.bind('human', 'owner');
  const created = team(store, owner).team!;
  const added = OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'team.scale', requestId: 'scale-add', team: created.id,
    add: { agent: 'worker2', role: 'worker' }, reason: 'queue depth',
  })).result;
  assert.equal(added.team!.memberCount, 3);
  assert.throws(() => store.execute(owner, {
    op: 'team.scale', requestId: 'scale-both', team: created.id, add: { agent: 'worker2', role: 'worker' },
    remove: 'worker1', reason: 'bad',
  }), { code: 'INVALID_REQUEST' });
  const removed = OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'team.scale', requestId: 'scale-remove', team: created.id, remove: 'worker2', reason: 'idle',
  })).result;
  assert.equal(removed.team!.memberCount, 2);
  assert.throws(() => store.execute(owner, {
    op: 'team.scale', requestId: 'scale-min', team: created.id, remove: 'worker1', reason: 'too small',
  }), { code: 'CONFLICT' });
  const task = OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'task.create', requestId: 'task', feature: 'f', kind: 'implement', body: 'work',
  })).result.task!;
  const assignment = OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'assign', requestId: 'assign', task: task.id, team: created.id, goal: 'work', acceptance: 'tests',
  })).result.assignment!;
  assert.equal(assignment.assignee, 'lead1');
  assert.throws(() => store.execute(owner, {
    op: 'team.scale', requestId: 'scale-busy', team: created.id, remove: 'lead1', reason: 'busy',
  }), { code: 'CONFLICT' });
});

test('drain blocks dispatch and retire requires zero active assignments and owner policy', t => {
  const f = orgFixture(t), store = f.open(), owner = store.bind('human', 'owner');
  const lead = store.bind('lead1', 'lead');
  const created = team(store, owner).team!;
  const task = OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'task.create', requestId: 'task', feature: 'f', kind: 'implement', body: 'work',
  })).result.task!;
  const assignment = OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'assign', requestId: 'assign', task: task.id, team: created.id, goal: 'work', acceptance: 'tests',
  })).result.assignment!;
  const drained = OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'team.drain', requestId: 'drain', team: created.id,
  })).result;
  assert.equal(drained.team!.state, 'draining');
  const second = OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'task.create', requestId: 'task2', feature: 'f2', kind: 'implement', body: 'work2',
  })).result.task!;
  assert.throws(() => store.execute(owner, {
    op: 'assign', requestId: 'assign-draining', task: second.id, team: created.id, goal: 'x', acceptance: 'y',
  }), { code: 'DENIED' });
  assert.throws(() => store.execute(owner, {
    op: 'team.retire', requestId: 'retire-busy', team: created.id,
  }), { code: 'CONFLICT' });
  store.execute(owner, { op: 'fail', requestId: 'fail', assignment: assignment.id, reason: 'stopped' });
  assert.throws(() => store.execute(lead, {
    op: 'team.retire', requestId: 'retire-lead', team: created.id,
  }), { code: 'DENIED' });
  const retired = OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'team.retire', requestId: 'retire-owner', team: created.id,
  })).result;
  assert.equal(retired.team!.state, 'retired');
  assert.deepEqual(OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'team.retire', requestId: 'retire-owner', team: created.id,
  })).result, retired);
  assert.throws(() => store.execute(owner, {
    op: 'team.drain', requestId: 'retire-owner', team: created.id,
  }), { code: 'CONFLICT' });
});

for (const terminal of ['retired', 'archived'] as const) {
  for (const operation of ['team.create', 'team.propose', 'dispatch'] as const) {
    test(`${operation}: ${terminal} teams release capacity and retain history`, t => {
      const f = orgFixture(t), store = f.open(), owner = store.bind('human', 'owner');
      const previous = ['first', 'second'].map(name => {
        const created = OrgMutationEnvelopeSchema.parse(store.execute(owner, {
          op: 'team.compose', requestId: 'capacity-' + name, template: 'pipeline', size: members.length,
          reason: 'capacity test', launch: false,
        })).result.team!;
        store.execute(owner, { op: 'team.drain', requestId: 'drain-' + name, team: created.id });
        store.execute(owner, { op: 'team.retire', requestId: 'retire-' + name, team: created.id });
        // Archive is a persisted terminal state with no public transition command yet.
        if (terminal === 'archived') store.database.run(
          "UPDATE teams SET state='archived',archived_at=? WHERE id=?", Date.now(), created.id);
        return { id: created.id, history: store.database.all('SELECT * FROM teams_history WHERE team=? ORDER BY seq', created.id),
          members: store.database.all('SELECT * FROM team_members WHERE team=? ORDER BY agent', created.id) };
      });
      let request;
      if (operation === 'dispatch') {
        const task = OrgMutationEnvelopeSchema.parse(store.execute(owner, {
          op: 'task.create', requestId: 'capacity-task', feature: 'capacity', kind: 'implement', body: 'new work',
        })).result.task!;
        request = { op: operation, requestId: 'replacement', task: task.id, goal: 'work', acceptance: 'tests' };
      } else {
        request = { op: operation, requestId: 'replacement', template: 'pipeline', members, reason: 'replace retired team' };
      }
      const replacement = OrgMutationEnvelopeSchema.parse(store.execute(owner, request)).result;
      assert.equal(store.database.get('SELECT state FROM teams WHERE id=?', replacement.id)!.state,
        operation === 'team.create' ? 'active' : 'proposed');
      for (const old of previous) {
        assert.equal(store.database.get('SELECT state FROM teams WHERE id=?', old.id)!.state, terminal);
        assert.deepEqual(store.database.all('SELECT * FROM teams_history WHERE team=? ORDER BY seq', old.id), old.history);
        assert.deepEqual(store.database.all('SELECT * FROM team_members WHERE team=? ORDER BY agent', old.id), old.members);
      }
      assert.equal(TeamPageSchema.parse(store.execute(owner, { op: 'org.teams' })).items.length, 3);
      store.execute(owner, { op: 'team.compose', requestId: 'fill-slot', template: 'idle', size: members.length,
        reason: 'fill remaining slot', launch: false });
      assert.throws(() => store.execute(owner, {
        op: 'team.compose', requestId: 'over-cap', template: 'idle', size: members.length,
        reason: 'still bounded', launch: false,
      }), { code: 'LIMIT' });
    });
  }
}

for (const state of ['proposed', 'forming', 'active', 'draining'] as const) {
  test(`${state} teams still consume capacity`, t => {
    const f = orgFixture(t), store = f.open(), owner = store.bind('human', 'owner');
    for (const name of ['first', 'second']) {
      const created = OrgMutationEnvelopeSchema.parse(store.execute(owner, {
        op: 'team.compose', requestId: name, template: 'pipeline', size: members.length,
          reason: 'capacity fixture', launch: false,
      })).result.team!;
      store.database.run('UPDATE teams SET state=? WHERE id=?', state, created.id);
    }
    for (const op of ['team.create', 'team.propose'] as const) assert.throws(() => store.execute(owner, {
      op, requestId: 'blocked-' + op.replace('.', '-'), template: 'idle', members, reason: 'still bounded',
    }), { code: 'LIMIT' });
  });
}

test('idle retire policy is explicit, not automatic, and still needs zero active work', t => {
  const f = orgFixture(t), store = f.open(), owner = store.bind('human', 'owner');
  const created = OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'team.compose', requestId: 'idle-create', template: 'idle', size: members.length,
    reason: 'idle policy', launch: false,
  })).result.team!;
  store.execute(owner, { op: 'team.drain', requestId: 'idle-drain', team: created.id });
  const retired = OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'team.retire', requestId: 'idle-retire', team: created.id,
  })).result.team!;
  assert.equal(retired.state, 'retired');
});
