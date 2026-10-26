import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { OrgMutationEnvelopeSchema, PHASE_EVIDENCE_LIMIT, PhaseContentSchema, PhasePageSchema } from '../src/types/protocol.ts';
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
    { id: 'worker3', role: 'worker', team: 'main' },
  );
  f.manifest.teams = true; f.save();
  writeFileSync(join(f.root, '.pi/manifold/teams.json'), JSON.stringify(teamsBlueprint()));
  return f;
}

const members = [{ agent: 'lead1', role: 'lead' }, { agent: 'worker1', role: 'worker' },
  { agent: 'worker2', role: 'worker' }];
type Store = ReturnType<ReturnType<typeof orgFixture>['open']>;
type Binding = ReturnType<Store['bind']>;

function team(store: Store, owner: Binding) {
  return OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'team.create', requestId: 'team', template: 'pipeline', members, reason: 'phase read probe',
  })).result.team!;
}
function task(store: Store, owner: Binding, requestId: string) {
  return OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'task.create', requestId, feature: 'f-phases', kind: 'implement', body: 'work',
  })).result.task!;
}
function assign(store: Store, owner: Binding, requestId: string, taskId: string, teamId: string,
  assignee: string, parent?: string) {
  return OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'assign', requestId, task: taskId, team: teamId, assignee, goal: 'probe', acceptance: 'evidence',
    ...(parent ? { parent } : {}),
  })).result.assignment!;
}
function phases(store: Store, binding: Binding, assignment: string, after = 0, limit = 50) {
  return PhasePageSchema.parse(store.execute(binding, { op: 'org.phases', assignment, after, limit }));
}

test('phase history is party-authorized, paged, bounded and read-only', t => {
  const f = orgFixture(t), store = f.open();
  const owner = store.bind('human', 'owner');
  const lead = store.bind('lead1', 'lead');
  const worker1 = store.bind('worker1', 'w1');
  const worker2 = store.bind('worker2', 'w2');
  const teamValue = team(store, owner);
  const parentTask = task(store, owner, 'parent-task');
  const parent = assign(store, owner, 'assign-parent', parentTask.id, teamValue.id, 'lead1');
  const bigEvidence = 'x'.repeat(5000);
  store.execute(lead, { op: 'report', requestId: 'parent-report-1', assignment: parent.id, evidence: bigEvidence });
  store.execute(owner, { op: 'finalize', requestId: 'parent-rework', assignment: parent.id, decision: 'rework',
    rationale: 'phase read fixture' });
  store.execute(lead, { op: 'report', requestId: 'parent-report-2', assignment: parent.id, evidence: 'second report' });
  store.execute(owner, { op: 'finalize', requestId: 'parent-accept', assignment: parent.id, decision: 'accept' });
  store.execute(lead, { op: 'complete', requestId: 'parent-complete', assignment: parent.id, evidence: 'done' });
  store.execute(owner, { op: 'finalize', requestId: 'parent-close', assignment: parent.id, decision: 'accept' });
  const childTask = task(store, owner, 'child-task');
  const child = assign(store, owner, 'assign-child', childTask.id, teamValue.id, 'worker1', parent.id);

  const expected = ['assigned', 'reported', 'rework', 'reported', 'finalized', 'completion_sent', 'completed'];
  assert.deepEqual(phases(store, owner, parent.id).items.map(item => item.phase), expected);
  assert.deepEqual(phases(store, lead, parent.id).items.map(item => item.phase), expected);
  assert.equal(phases(store, worker1, child.id).items.length, 1);
  assert.equal(phases(store, lead, child.id).items.length, 1, 'parent-chain party may read');
  assert.throws(() => store.execute(worker2, { op: 'org.phases', assignment: parent.id }), { code: 'DENIED' });
  assert.throws(() => store.execute(worker2, { op: 'org.phases', assignment: child.id }), { code: 'DENIED' });

  const truncating = phases(store, lead, parent.id).items[1];
  assert.equal(truncating.truncated, true);
  assert.equal(truncating.detail.length, PHASE_EVIDENCE_LIMIT);
  assert.equal(truncating.detail, 'x'.repeat(PHASE_EVIDENCE_LIMIT));
  assert.equal(truncating.detailLength, bigEvidence.length);
  assert.ok(truncating.cursor > 0);
  assert.equal(phases(store, lead, parent.id).items[3].truncated, false);

  const snapshot = () => ({
    phases: Number(store.database.get('SELECT COUNT(*) AS n FROM assignment_phases WHERE assignment=?', parent.id)!.n),
    assignments: Number(store.database.get('SELECT COUNT(*) AS n FROM assignments')!.n),
    operations: Number(store.database.get('SELECT COUNT(*) AS n FROM org_operations')!.n),
    messages: Number(store.database.get('SELECT COUNT(*) AS n FROM messages')!.n),
    state: String(store.database.get('SELECT state FROM assignments WHERE id=?', parent.id)!.state),
    updatedAt: Number(store.database.get('SELECT updated_at FROM assignments WHERE id=?', parent.id)!.updated_at),
  });
  const before = snapshot();
  const paged: string[] = [];
  let after = 0;
  for (;;) {
    const page = phases(store, lead, parent.id, after, 2);
    assert.ok(page.items.length <= 2);
    paged.push(...page.items.map(item => item.phase));
    if (page.next === null) break;
    assert.ok(page.next > after);
    after = page.next;
  }
  assert.deepEqual(paged, expected);

  const content: string[] = [];
  let contentAfter = 0;
  for (;;) {
    const chunk = PhaseContentSchema.parse(store.execute(lead, {
      op: 'org.phases', assignment: parent.id, phase: truncating.cursor, contentAfter, chunk: 1000,
    }));
    assert.ok(chunk.text.length <= 1000);
    assert.equal(chunk.total, bigEvidence.length);
    content.push(chunk.text);
    if (chunk.next === null) break;
    assert.equal(chunk.next, contentAfter + chunk.text.length);
    contentAfter = chunk.next;
  }
  assert.equal(content.join(''), bigEvidence);
  assert.throws(() => store.execute(worker2, {
    op: 'org.phases', assignment: parent.id, phase: truncating.cursor,
  }), { code: 'DENIED' });
  assert.deepEqual(snapshot(), before);
});
