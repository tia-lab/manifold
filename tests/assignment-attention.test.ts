import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Attention } from '../src/sessions.ts';
import { MessagePageSchema, OrgMutationEnvelopeSchema } from '../src/types/protocol.ts';
import type { Binding } from '../src/types/storage.ts';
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
      owner: { mayAssign: true, mayDispatch: true, mayCreateTeam: ['pipeline'],
        mayScaleTeam: true, mayRetireTeam: true, mayProposeTemplate: true },
      lead: { mayAssign: true, mayDispatch: false, mayCreateTeam: [], mayScaleTeam: false,
        mayRetireTeam: false, mayProposeTemplate: false },
      worker: { mayAssign: false, mayDispatch: false, mayCreateTeam: [], mayScaleTeam: false,
        mayRetireTeam: false, mayProposeTemplate: false },
    },
  };
}

function orgFixture(t: Parameters<typeof fixture>[0]) {
  const f = fixture(t);
  f.manifest.roles.lead = { sendTo: [] };
  f.manifest.roles.worker = { sendTo: [] };
  f.manifest.agents.push(
    { id: 'lead1', role: 'lead', team: 'main' },
    { id: 'worker1', role: 'worker', team: 'main' },
    { id: 'worker2', role: 'worker', team: 'main' },
  );
  f.manifest.teams = true; f.save();
  writeFileSync(join(f.root, '.pi/manifold/teams.json'), JSON.stringify(teamsBlueprint()));
  return f;
}

const members = [{ agent: 'lead1', role: 'lead' }, { agent: 'worker1', role: 'worker' },
  { agent: 'worker2', role: 'worker' }];

function team(store: ReturnType<ReturnType<typeof orgFixture>['open']>, owner: Binding, requestId = 'team') {
  return OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'team.create', requestId, template: 'pipeline', members, reason: 'attention probe',
  })).result.team!;
}

function task(store: ReturnType<ReturnType<typeof orgFixture>['open']>, owner: Binding, requestId = 'task') {
  return OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'task.create', requestId, feature: 'f-attention', kind: 'implement', body: 'work',
  })).result.task!;
}

test('assignment acceptance wakes only the assignee once and coalesces repeats', t => {
  const f = orgFixture(t), store = f.open();
  const owner = store.bind('human', 'owner');
  const worker1 = store.bind('worker1', 'w1');
  const worker2 = store.bind('worker2', 'w2');
  const teamValue = team(store, owner), work = task(store, owner);
  const request = { op: 'assign', requestId: 'assign', task: work.id, team: teamValue.id,
    assignee: 'worker1', goal: 'probe', acceptance: 'evidence' } as const;
  const assignment = OrgMutationEnvelopeSchema.parse(store.execute(owner, request)).result.assignment!;

  const inbox = (binding: Binding) => MessagePageSchema.parse(store.execute(binding, { op: 'inbox' })).items;
  const own = inbox(worker1);
  assert.equal(own.length, 1);
  assert.equal(own[0].sender, 'control');
  assert.equal(own[0].recipient, 'worker1');
  assert.equal(own[0].conversationId, 'control-assignment-' + assignment.id);
  assert.match(own[0].body, new RegExp(assignment.id));
  assert.equal(inbox(worker2).length, 0);
  assert.equal(store.observe(worker2), 0);

  const notices: number[] = [];
  const attention = new Attention({ isIdle: () => true, notice: n => notices.push(n), status: () => {} });
  const revision = store.observe(worker1);
  assert.ok(revision > 0);
  attention.observe(revision); attention.flush();
  assert.deepEqual(notices, [revision]);
  attention.observe(revision); attention.flush();
  assert.deepEqual(notices, [revision]);

  const replay = OrgMutationEnvelopeSchema.parse(store.execute(owner, request)).result.assignment!;
  assert.equal(replay.id, assignment.id);
  assert.equal(inbox(worker1).length, 1);
  const expectations = store.database.all('SELECT owner,awaited_phase,state FROM expectations WHERE assignment=?', assignment.id);
  assert.equal(expectations.length, 1);
  assert.equal(expectations[0].owner, 'human');
  assert.equal(expectations[0].awaited_phase, 'reported');
  assert.equal(expectations[0].state, 'waiting');
});

test('control notification reaches an assignee with no directed peer route', t => {
  const f = orgFixture(t), store = f.open();
  const owner = store.bind('human', 'owner');
  const lead = store.bind('lead1', 'lead');
  const worker1 = store.bind('worker1', 'w1');
  const teamValue = team(store, owner), work = task(store, owner, 'route-task');
  assert.throws(() => store.execute(lead, {
    op: 'send', requestId: 'peer-denied', to: 'worker1', conversationId: 'peer', body: 'data',
  }), { code: 'DENIED' });
  const assignment = OrgMutationEnvelopeSchema.parse(store.execute(lead, {
    op: 'assign', requestId: 'assign-route', task: work.id, team: teamValue.id,
    assignee: 'worker1', goal: 'probe', acceptance: 'evidence',
  })).result.assignment!;
  const inbox = MessagePageSchema.parse(store.execute(worker1, { op: 'inbox' })).items;
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].sender, 'control');
  assert.equal(inbox[0].conversationId, 'control-assignment-' + assignment.id);
  assert.match(inbox[0].body, new RegExp(assignment.id));
});

test('a full peer inbox does not block assignment or the control notice', t => {
  const f = orgFixture(t), store = f.open();
  const owner = store.bind('human', 'owner');
  const teamValue = team(store, owner), work = task(store, owner);
  for (let i = 0; i < 64; i++) store.execute(owner, {
    op: 'send', requestId: 'fill-' + i, to: 'worker1', conversationId: 'fill', body: 'pending',
  });
  assert.throws(() => store.execute(owner, {
    op: 'send', requestId: 'fill-overflow', to: 'worker1', conversationId: 'fill', body: 'overflow',
  }), { code: 'LIMIT' });
  const assignment = OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'assign', requestId: 'assign-full', task: work.id, team: teamValue.id,
    assignee: 'worker1', goal: 'probe', acceptance: 'evidence',
  })).result.assignment!;
  assert.equal(assignment.state, 'assigned');
  const control = store.database.get('SELECT sender,recipient,conversation FROM messages WHERE correlation=?', assignment.id)!;
  assert.equal(control.sender, 'control');
  assert.equal(control.recipient, 'worker1');
  assert.equal(control.conversation, 'control-assignment-' + assignment.id);
  assert.equal(store.database.get("SELECT COUNT(*) AS n FROM messages WHERE processed_at IS NULL AND sender<>'control'")!.n, 64);
});
