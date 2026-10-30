import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { rebindPolicyTo } from '../src/storage/database.ts';
import { loadActiveConfiguration } from '../src/loader/index.ts';
import { OrgMutationEnvelopeSchema } from '../src/types/protocol.ts';
import { endAttempt, fixture } from './helpers.ts';

const statePath = (root: string) => join(root, '.pi/manifold/state/manifold.sqlite');
function rows(root: string, sql: string, ...args: Array<string | number>): Array<Record<string, unknown>> {
  const database = new DatabaseSync(statePath(root), { readOnly: true });
  try { return database.prepare(sql).all(...args) as Array<Record<string, unknown>>; } finally { database.close(); }
}
function mutate(root: string, sql: string, ...args: Array<string | number>): void {
  const database = new DatabaseSync(statePath(root));
  try { database.prepare(sql).run(...args); } finally { database.close(); }
}
const rebind = (root: string, reason: string) => rebindPolicyTo(root, loadActiveConfiguration(root), reason);
const fences = (root: string) => rows(root, 'SELECT * FROM policy_fences ORDER BY generation, agent');
const revisions = (root: string) => rows(root, 'SELECT * FROM policy_revisions ORDER BY generation');
const addAgent = (f: ReturnType<typeof fixture>): void => {
  f.manifest.agents.push({ id: 'added', role: 'worker', team: 'main' });
  f.save();
};

function teamsBlueprint() {
  return {
    version: 1,
    templates: {
      pipeline: {
        memberSlots: [{ role: 'lead', count: 1 }, { role: 'worker', count: 1 }],
        topology: { mode: 'sequential' },
        bounds: { minMembers: 2, maxMembers: 2, maxConcurrentAssignments: 2 },
        acceptedTaskKinds: ['implement'], retirePolicy: { mode: 'owner' },
      },
    },
    taskKinds: { implement: { template: 'pipeline' } },
    caps: { maxTeams: 4, maxMembersPerTeam: 2, maxActiveAssignments: 4, maxClaimsPerAssignment: 4, meshMaxRounds: 2 },
    permissions: {
      owner: { mayAssign: true, mayDispatch: true, compose: { templates: ['pipeline'] },
        scale: { templates: ['pipeline'], scope: 'all' }, retireOwn: 'all' },
      lead: { mayAssign: false, mayDispatch: false, retireOwn: 'none' },
    },
  };
}
function orgFixture(t: Parameters<typeof fixture>[0]) {
  const f = fixture(t);
  f.manifest.roles.lead = { sendTo: [{ role: 'owner', scope: 'project' }] };
  f.manifest.agents.push({ id: 'lead1', role: 'lead', team: 'main' },
    { id: 'worker1', role: 'worker', team: 'main' });
  f.setTeams(teamsBlueprint());
  return f;
}

// Re-derived for Pillar 2 slice 2b: with the R0-only classifier replaced, an additive policy
// change is R2, so this rebind fences the added id alone instead of every live attempt.
test('a rebind retains the revision and fences only what the classifier names (R2)', t => {
  const f = fixture(t), store = f.open();
  store.bind('human', 'live');
  addAgent(f);
  const result = rebind(f.root, 'add one agent');
  assert.equal(result.changed, true);
  const recorded = fences(f.root);
  assert.equal(recorded.length, 1, 'R2 fences the added id only');
  assert.equal(String(recorded[0].agent), 'added');
  assert.equal(Number(recorded[0].generation), 2);
  assert.equal(String(recorded[0].classification), 'additive');
  assert.equal(String(recorded[0].scope), 'policy:member');
  assert.match(String(recorded[0].reason), /Generation 1 -> 2 \(Agent added was declared by an additive policy change \(R2\)/);
  assert.equal(String(recorded[0].request_id), result.requestId);
  const revision = revisions(f.root);
  assert.equal(revision.length, 2, 'the activation seed plus the revision this rebind wrote');
  const rebound = revision.find(row => Number(row.generation) === 2)!;
  assert.equal(String(rebound.policy), result.toPolicy);
  assert.equal(JSON.parse(String(rebound.document)).policy.projectId, f.manifest.projectId);
  // Retained and immutable, like every other audit table.
  assert.throws(() => mutate(f.root, "UPDATE policy_revisions SET reason='rewritten'"), /immutable policy revision/);
  assert.throws(() => mutate(f.root, 'DELETE FROM policy_fences'), /retained policy fence/);
  store.close();
});

test('a rebind with no live attempt writes the revision and fences no session', t => {
  const f = fixture(t), store = f.open(), binding = store.bind('human', 'idle');
  store.release(binding); store.close();
  addAgent(f);
  rebind(f.root, 'idle rebind');
  assert.equal(revisions(f.root).length, 2, 'the activation seed plus the revision this rebind wrote');
  // R2 names the added id; with no live attempt in the project, no session is fenced.
  assert.deepEqual(fences(f.root).map(row => String(row.agent)), ['added'],
    'the only fence row belongs to the id this revision added');
});

test('a fenced session loses authority on both guards but keeps messaging', t => {
  const f = fixture(t), store = f.open(), live = store.bind('human', 'live');
  // Re-derived for Pillar 2 slice 2b: an additive change is R2 and no longer fences this
  // session, so the fencing trigger here is R1 (a limits change fences every live attempt).
  f.limits.maxActiveAttempts = 9;
  f.save();
  rebind(f.root, 'limits change fences everyone');
  // Messaging and plain reads on the old basis stay alive (F5).
  assert.equal((store.execute(live, { op: 'send', requestId: 'after-rebind', to: 'worker',
    conversationId: 'c', body: 'alive' }) as { ok: boolean }).ok, true);
  assert.equal((store.execute(live, { op: 'status' }) as { ok: boolean }).ok, true);
  // Fence 1: authorityGuard (room grant/revoke are authority moves), message names the fence.
  assert.throws(() => store.execute(live, { op: 'room.grant', requestId: 'grant', room: 'r1',
    agent: 'worker', reason: 'probe' }),
    { code: 'STALE_POLICY', message: /generation 2 \(limits\): Generation 1 -> 2 \(Project limits changed \(R1\)\.\)/ });
  // Fence 1 on an org authority move.
  assert.throws(() => store.execute(live, { op: 'task.create', requestId: 'stale-authority',
    feature: 'f', kind: 'implement', body: 'work' }), { code: 'STALE_POLICY', message: /Restart the session/ });
  // Fence 2: assertCurrent, consulted through the carried band-A view on an org read.
  assert.throws(() => store.execute(live, { op: 'org.status' }), { code: 'STALE_POLICY', message: /fences it/ });
  // No mutation reached the database: nothing was fenced away and nothing was created.
  assert.equal(Number((store.database.get('SELECT COUNT(*) AS n FROM tasks') as { n: number }).n), 0);
  store.close();
});

test('a session bound after the rebind is authoritative', t => {
  const f = orgFixture(t), store = f.open(), owner = store.bind('human', 'owner');
  addAgent(f);
  rebind(f.root, 'add agent');
  store.release(owner); store.close();
  const reopened = f.open(), fresh = reopened.bind('human', 'fresh');
  assert.equal(Number(rows(f.root, 'SELECT policy_generation FROM attempts WHERE id=?', fresh.attemptId)[0].policy_generation), 2);
  assert.equal(Number(rows(f.root, 'SELECT COUNT(*) AS n FROM policy_fences WHERE agent=? AND generation>2', 'human')[0].n), 0);
  // Both guards consult an empty fence set, so an authority mutation proceeds.
  const created = OrgMutationEnvelopeSchema.parse(reopened.execute(fresh, { op: 'task.create',
    requestId: 'fresh-task', feature: 'f', kind: 'implement', body: 'ok' }));
  assert.equal(created.result.op, 'task.create');
  assert.equal((reopened.execute(fresh, { op: 'org.status' }) as { ok: boolean }).ok, true);
  // An allowed mutation still records no gate decision.
  assert.equal(Number((reopened.database.get('SELECT COUNT(*) AS n FROM gate_decisions') as { n: number }).n), 0);
  reopened.close();
});

test('a database advanced without a recorded revision is treated as R0 at guard time', t => {
  const f = fixture(t), store = f.open(), live = store.bind('human', 'live');
  // An older runtime advanced the generation and wrote no revision and no fence rows.
  mutate(f.root, 'UPDATE metadata SET policy_generation=2 WHERE singleton=1');
  assert.deepEqual(fences(f.root), []);
  assert.equal(revisions(f.root).every(row => Number(row.generation) !== 2), true,
    'no revision was recorded for the generation in force');
  assert.throws(() => store.execute(live, { op: 'task.create', requestId: 'r0-authority',
    feature: 'f', kind: 'implement', body: 'x' }),
    { code: 'STALE_POLICY', message: /No policy revision was recorded for generation 2/ });
  // The second fence agrees, because both read the same view.
  assert.throws(() => store.execute(live, { op: 'org.status' }),
    { code: 'STALE_POLICY', message: /No policy revision was recorded for generation 2/ });
  store.close();
});

test('the rebind boundaries still refuse work in flight and fence nothing', t => {
  const f = orgFixture(t), store = f.open(), owner = store.bind('human', 'owner');
  const team = OrgMutationEnvelopeSchema.parse(store.execute(owner, { op: 'team.compose',
    requestId: 'team', template: 'pipeline', size: 2, reason: 'probe', launch: false })).result.team!;
  const task = OrgMutationEnvelopeSchema.parse(store.execute(owner, { op: 'task.create',
    requestId: 'task', feature: 'f', kind: 'implement', body: 'work' })).result.task!;
  store.bind('lead1', 'lead-live');
  store.execute(owner, { op: 'assign', requestId: 'assign', task: task.id, team: team.id,
    goal: 'work', acceptance: 'evidence' });
  // The worker stops while its assignment stays open: the boundary must refuse for the work.
  endAttempt(store, 'lead1');
  store.release(owner); store.close();
  addAgent(f);
  assert.throws(() => rebind(f.root, 'must refuse'), { code: 'CONFLICT', message: /zero active assignments/ });
  assert.deepEqual(fences(f.root), [], 'a refused rebind writes no fence');
  assert.deepEqual(revisions(f.root), [], 'a refused rebind writes no revision');
});
