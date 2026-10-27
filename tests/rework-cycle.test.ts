import test from 'node:test';
import assert from 'node:assert/strict';
import { AssignmentPageSchema, OrgMutationEnvelopeSchema } from '../src/types/protocol.ts';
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
      relay: {
        memberSlots: [{ role: 'lead', count: 1 }, { role: 'worker', count: 2 }],
        topology: { mode: 'relay' },
        bounds: { minMembers: 2, maxMembers: 3, maxConcurrentAssignments: 2 },
        acceptedTaskKinds: ['relay-work'], retirePolicy: { mode: 'owner' },
      },
    },
    taskKinds: { implement: { template: 'pipeline' }, 'relay-work': { template: 'relay' } },
    caps: { maxTeams: 4, maxMembersPerTeam: 3, maxActiveAssignments: 4, maxClaimsPerAssignment: 4, meshMaxRounds: 2 },
    permissions: {
      owner: { mayAssign: true, mayDispatch: true, compose: { templates: ['pipeline', 'relay'] }, scale: { templates: ['pipeline', 'relay'], scope: 'all' }, retireOwn: 'all' },
      lead: { mayAssign: true, mayDispatch: false, retireOwn: 'none' },
      worker: { mayAssign: false, mayDispatch: false, retireOwn: 'none' },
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
    // a second free seat per role: this suite composes two teams
    { id: 'lead2', role: 'lead', team: 'main' },
    { id: 'worker3', role: 'worker', team: 'main' },
    { id: 'worker4', role: 'worker', team: 'main' },
  );
  f.setTeams(teamsBlueprint());
  return f;
}

const members = [{ agent: 'lead1', role: 'lead' }, { agent: 'worker1', role: 'worker' },
  { agent: 'worker2', role: 'worker' }];
type Store = ReturnType<ReturnType<typeof orgFixture>['open']>;
type Binding = ReturnType<Store['bind']>;

function team(store: Store, owner: Binding, template = 'pipeline', requestId = 'team') {
  return OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'team.compose', requestId, template, size: members.length,
    reason: 'rework probe', launch: false,
  })).result.team!;
}
function task(store: Store, owner: Binding, requestId = 'task', kind = 'implement') {
  return OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'task.create', requestId, feature: 'f-' + requestId, kind, body: 'work',
  })).result.task!;
}
function view(store: Store, binding: Binding) {
  return AssignmentPageSchema.parse(store.execute(binding, { op: 'org.assignments' })).items[0];
}
function messages(store: Store, assignment: string) {
  return store.database.all('SELECT sender,recipient,conversation,correlation,body FROM messages WHERE correlation=? ORDER BY seq', assignment);
}
function phases(store: Store, assignment: string, phase: string) {
  return store.database.all('SELECT detail,actor FROM assignment_phases WHERE assignment=? AND phase=? ORDER BY rowid', assignment, phase);
}

test('rework reopens the same assignment, retains the report and completes a second cycle', t => {
  const f = orgFixture(t), store = f.open();
  const human = store.bind('human', 'owner');
  const lead = store.bind('lead1', 'lead');
  const work = task(store, human);
  const request = { op: 'assign', requestId: 'assign', task: work.id, team: team(store, human).id,
    assignee: 'lead1', goal: 'probe', acceptance: 'evidence',
    claims: [{ kind: 'path', scope: 'src/rework-cycle.ts' }] } as const;
  const assignment = OrgMutationEnvelopeSchema.parse(store.execute(human, request)).result.assignment!;
  assert.equal(view(store, lead).nextAction, 'report');
  const firstReport = JSON.stringify({ round: 1 });
  store.execute(lead, { op: 'report', requestId: 'report-1', assignment: assignment.id, evidence: firstReport });
  assert.equal(view(store, human).nextAction, 'finalize');

  const rework = { op: 'finalize', requestId: 'rework-1', assignment: assignment.id, decision: 'rework',
    rationale: 'tighten the result' } as const;
  const reopened = OrgMutationEnvelopeSchema.parse(store.execute(human, rework)).result.assignment!;
  assert.equal(reopened.state, 'assigned');
  assert.equal(view(store, lead).nextAction, 'report');
  assert.equal(view(store, human).nextAction, 'wait');
  assert.deepEqual(messages(store, assignment.id).map(m => [m.sender, m.recipient, m.conversation]), [
    ['control', 'lead1', 'control-assignment-' + assignment.id],
    ['control', 'lead1', 'control-assignment-' + assignment.id]]);
  assert.deepEqual(phases(store, assignment.id, 'reported').map(p => p.detail), [firstReport]);
  assert.equal(phases(store, assignment.id, 'rework').length, 1);

  const expectations = store.database.all("SELECT owner,awaited_phase,state FROM expectations WHERE assignment=? AND awaited_phase='reported' ORDER BY rowid", assignment.id);
  assert.equal(expectations.length, 2);
  assert.equal(expectations[0].state, 'fulfilled');
  assert.equal(expectations[1].owner, 'human');
  assert.equal(expectations[1].state, 'waiting');
  assert.equal(store.database.get("SELECT state FROM expectations WHERE assignment=? AND awaited_phase='finalized'", assignment.id)!.state, 'fulfilled');
  assert.deepEqual(store.watchdog(human, Date.now()), []);
  assert.deepEqual(store.watchdog(lead, Date.now()), []);

  const replay = OrgMutationEnvelopeSchema.parse(store.execute(human, rework)).result.assignment!;
  assert.equal(replay.state, 'assigned');
  assert.equal(messages(store, assignment.id).length, 2);
  assert.equal(phases(store, assignment.id, 'rework').length, 1);
  assert.throws(() => store.execute(human, { op: 'finalize', requestId: 'rework-2',
    assignment: assignment.id, decision: 'rework', rationale: 'stale cycle' }), { code: 'CONFLICT' });
  assert.throws(() => store.execute(lead, { op: 'complete', requestId: 'complete-early',
    assignment: assignment.id, evidence: 'too soon' }), { code: 'CONFLICT' });

  const secondReport = JSON.stringify({ round: 2 });
  store.execute(lead, { op: 'report', requestId: 'report-2', assignment: assignment.id, evidence: secondReport });
  assert.deepEqual(phases(store, assignment.id, 'reported').map(p => p.detail), [firstReport, secondReport]);
  assert.equal(store.watchdog(human, Date.now()).filter(e => e.awaitedPhase === 'reported').length, 1);
  assert.equal(phases(store, assignment.id, 'finalized').length, 0);
  assert.equal(OrgMutationEnvelopeSchema.parse(store.execute(human, {
    op: 'finalize', requestId: 'accept-1', assignment: assignment.id, decision: 'accept',
  })).result.assignment!.state, 'finalized');
  assert.equal(phases(store, assignment.id, 'finalized').length, 1);
  assert.equal(OrgMutationEnvelopeSchema.parse(store.execute(lead, {
    op: 'complete', requestId: 'complete-1', assignment: assignment.id, evidence: 'done',
  })).result.assignment!.state, 'completion_sent');
  const closing = { op: 'finalize', requestId: 'accept-2', assignment: assignment.id, decision: 'accept' } as const;
  assert.equal(OrgMutationEnvelopeSchema.parse(store.execute(human, closing)).result.assignment!.state, 'completed');
  assert.equal(store.database.get('SELECT state FROM tasks WHERE id=?', work.id)!.state, 'done');
  assert.equal(store.database.get('SELECT COUNT(*) AS n FROM claims WHERE assignment=? AND released_at IS NULL', assignment.id)!.n, 0);
  assert.equal(OrgMutationEnvelopeSchema.parse(store.execute(human, closing)).result.assignment!.state, 'completed');
  assert.equal(phases(store, assignment.id, 'completed').length, 1);
  assert.equal(messages(store, assignment.id).length, 2);
});

test('a full peer inbox does not block rework or closure', t => {
  const f = orgFixture(t), store = f.open();
  const human = store.bind('human', 'owner');
  const lead = store.bind('lead1', 'lead');
  for (let i = 0; i < 64; i++) store.execute(human, {
    op: 'send', requestId: 'peer-' + i, to: 'worker1', conversationId: 'peer', body: 'pending',
  });
  assert.throws(() => store.execute(human, {
    op: 'send', requestId: 'peer-overflow', to: 'worker1', conversationId: 'peer', body: 'overflow',
  }), { code: 'LIMIT' });
  const work = task(store, human);
  const assignment = OrgMutationEnvelopeSchema.parse(store.execute(human, {
    op: 'assign', requestId: 'assign-full', task: work.id, team: team(store, human).id,
    assignee: 'lead1', goal: 'probe', acceptance: 'evidence',
  })).result.assignment!;
  store.execute(lead, { op: 'report', requestId: 'report-full-1', assignment: assignment.id, evidence: 'one' });
  assert.equal(OrgMutationEnvelopeSchema.parse(store.execute(human, {
    op: 'finalize', requestId: 'rework-full', assignment: assignment.id, decision: 'rework',
    rationale: 'full peer rework',
  })).result.assignment!.state, 'assigned');
  store.execute(lead, { op: 'report', requestId: 'report-full-2', assignment: assignment.id, evidence: 'two' });
  store.execute(human, { op: 'finalize', requestId: 'accept-full-1', assignment: assignment.id, decision: 'accept' });
  store.execute(lead, { op: 'complete', requestId: 'complete-full', assignment: assignment.id, evidence: 'done' });
  assert.equal(OrgMutationEnvelopeSchema.parse(store.execute(human, {
    op: 'finalize', requestId: 'accept-full-2', assignment: assignment.id, decision: 'accept',
  })).result.assignment!.state, 'completed');
  assert.equal(store.database.get('SELECT state FROM tasks WHERE id=?', work.id)!.state, 'done');
  assert.equal(messages(store, assignment.id).length, 2);
  assert.deepEqual(messages(store, assignment.id).map(m => [m.sender, m.recipient, m.conversation]), [
    ['control', 'lead1', 'control-assignment-' + assignment.id],
    ['control', 'lead1', 'control-assignment-' + assignment.id]]);
  assert.equal(store.database.get("SELECT COUNT(*) AS n FROM messages WHERE processed_at IS NULL AND sender<>'control'")!.n, 64);
});

test('a reworked non-first sequential or relay assignee can report with rationale', t => {
  const f = orgFixture(t), store = f.open();
  const human = store.bind('human', 'owner');
  const cases = [
    { template: 'pipeline', kind: 'implement', label: 'seq' },
    { template: 'relay', kind: 'relay-work', label: 'relay' },
  ] as const;
  // Both composed teams share the same pool, so bind each agent once and reuse it.
  const bound = new Map<string, Binding>();
  const bindingFor = (agent: string, session: string): Binding => {
    const existing = bound.get(agent);
    if (existing) return existing;
    const binding = store.bind(agent, session);
    bound.set(agent, binding);
    return binding;
  };
  for (const item of cases) {
    // Allocation decides the members; assertions follow the team, never a fixed id.
    const teamValue = team(store, human, item.template, 'team-' + item.label);
    const leadAgent = teamValue.members.find(member => member.role === 'lead')!.agent;
    const workers = teamValue.members.filter(member => member.role === 'worker').map(member => member.agent);
    const lead = bindingFor(leadAgent, 'lead-' + item.label);
    const otherAgent = workers[0]!;
    const otherBinding = bindingFor(otherAgent, 'w-' + item.label);
    const work = task(store, human, 'task-' + item.label, item.kind);
    const assignment = OrgMutationEnvelopeSchema.parse(store.execute(human, {
      op: 'assign', requestId: 'assign-' + item.label, task: work.id, team: teamValue.id,
      assignee: leadAgent, goal: 'probe', acceptance: 'evidence',
    })).result.assignment!;
    store.execute(lead, { op: 'report', requestId: 'report-1-' + item.label, assignment: assignment.id, evidence: 'first' });
    const rationale = 'fix the ' + item.label + ' output';
    const rework = { op: 'finalize', requestId: 'rework-' + item.label, assignment: assignment.id,
      decision: 'rework', rationale } as const;
    assert.equal(OrgMutationEnvelopeSchema.parse(store.execute(human, rework)).result.assignment!.state, 'assigned');
    assert.equal(phases(store, assignment.id, 'rework')[0].detail, rationale);
    const reworkNotice = messages(store, assignment.id)[1] as { body?: unknown } | undefined;
    assert.ok(String(reworkNotice?.body ?? '').includes(rationale));
    assert.equal(OrgMutationEnvelopeSchema.parse(store.execute(human, rework)).result.assignment!.state, 'assigned');
    assert.equal(phases(store, assignment.id, 'rework').length, 1);
    assert.equal(messages(store, assignment.id).length, 2);

    const otherTask = task(store, human, 'other-task-' + item.label, item.kind);
    const other = OrgMutationEnvelopeSchema.parse(store.execute(human, {
      op: 'assign', requestId: 'assign-other-' + item.label, task: otherTask.id, team: teamValue.id,
      assignee: otherAgent, goal: 'probe', acceptance: 'evidence',
    })).result.assignment!;
    assert.throws(() => store.execute(otherBinding, {
      op: 'report', requestId: 'report-other-' + item.label, assignment: other.id, evidence: 'too early',
    }), { code: 'DENIED' }, 'first report ordering remains enforced');
    store.execute(human, { op: 'fail', requestId: 'fail-other-' + item.label, assignment: other.id,
      reason: 'probe closes the parallel assignment', outcome: 'cancelled' });

    // Simulate a roster order change that leaves the same assignee non-first.
    const maxRow = Number(store.database.get('SELECT MAX(rowid) AS row FROM team_members')!.row);
    store.database.run('UPDATE team_members SET rowid=? WHERE team=? AND agent=?', maxRow + 1, teamValue.id, leadAgent);
    store.execute(lead, { op: 'report', requestId: 'report-2-' + item.label, assignment: assignment.id, evidence: 'second' });
    assert.throws(() => store.execute(human, {
      op: 'finalize', requestId: 'accept-rationale-' + item.label, assignment: assignment.id,
      decision: 'accept', rationale: 'not allowed',
    }), { code: 'INVALID_REQUEST' });
    store.execute(human, { op: 'finalize', requestId: 'accept-' + item.label, assignment: assignment.id, decision: 'accept' });
    store.execute(lead, { op: 'complete', requestId: 'complete-' + item.label, assignment: assignment.id, evidence: 'done' });
    assert.equal(OrgMutationEnvelopeSchema.parse(store.execute(human, {
      op: 'finalize', requestId: 'close-' + item.label, assignment: assignment.id, decision: 'accept',
    })).result.assignment!.state, 'completed');
    assert.equal(store.database.get('SELECT state FROM tasks WHERE id=?', work.id)!.state, 'done');
  }
});
