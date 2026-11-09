import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { rebindPolicyTo } from '../src/storage/database.ts';
import { loadActiveConfiguration } from '../src/loader/index.ts';
import { classifyRebind, RevisionDocumentSchema } from '../src/storage/classify.ts';
import { fixture } from './helpers.ts';

type Fixture = ReturnType<typeof fixture>;
type Store = ReturnType<Fixture['open']>;
type Binding = ReturnType<Store['bind']>;

const statePath = (root: string) => join(root, '.pi/manifold/state/manifold.sqlite');
function rows(root: string, sql: string, ...args: Array<string | number>): Array<Record<string, unknown>> {
  const database = new DatabaseSync(statePath(root), { readOnly: true });
  try { return database.prepare(sql).all(...args) as Array<Record<string, unknown>>; } finally { database.close(); }
}
const rebind = (root: string, reason: string) => rebindPolicyTo(root, loadActiveConfiguration(root), reason);
const fencedAgents = (root: string, generation: number) =>
  rows(root, 'SELECT agent, scope, classification FROM policy_fences WHERE generation=? ORDER BY agent', generation);

function blueprint(): any {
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
    caps: { maxTeams: 4, maxMembersPerTeam: 2, maxActiveAssignments: 8, maxTeamsPerOwner: 4,
      maxClaimsPerAssignment: 2, meshMaxRounds: 2 },
    permissions: {
      owner: { mayAssign: true, mayDispatch: true, compose: { templates: ['pipeline'] },
        scale: { templates: ['pipeline'], scope: 'all' }, retireOwn: 'all' },
      lead: { mayAssign: true, mayDispatch: true },
      worker: {}, observer: {},
    },
  };
}

// One capability-holding owner, one lead, one plain worker and two plain observers on another
// team: the observers hold no structure authority and are members of no team, so they are the
// sessions that must SURVIVE a narrowed fence.
function org(t: Parameters<typeof fixture>[0]) {
  const f = fixture(t);
  f.limits.maxActiveAttempts = 12;
  f.manifest.roles = {
    owner: { sendTo: [{ role: 'worker', scope: 'project' as const }] },
    lead: { sendTo: [] },
    worker: { sendTo: [{ role: 'owner', scope: 'project' as const }] },
    observer: { sendTo: [] },
  };
  f.manifest.teamIds = ['main', 'other'];
  f.manifest.agents = [
    { id: 'human', role: 'owner', team: 'main' },
    { id: 'lead1', role: 'lead', team: 'main' },
    { id: 'worker1', role: 'worker', team: 'main' },
    { id: 'observer1', role: 'observer', team: 'other' },
    { id: 'observer2', role: 'observer', team: 'other' },
  ];
  f.setTeams(blueprint());
  return f;
}

// Two activations: the first adopts the blueprint digest, the second seeds generation 1 in
// policy_revisions, which is what the classifier compares against (§2.8).
function seeded(f: Fixture): Store {
  f.open().close();
  return f.open();
}
function bindAll(store: Store) {
  return {
    human: store.bind('human', 'human-live'),
    lead1: store.bind('lead1', 'lead1-live'),
    worker1: store.bind('worker1', 'worker1-live'),
    observer1: store.bind('observer1', 'observer1-live'),
    observer2: store.bind('observer2', 'observer2-live'),
  };
}
// The fence decision for one session, observed through the org guard (assertCurrent).
function view(store: Store, binding: Binding): 'fenced' | 'ok' {
  try { store.execute(binding, { op: 'org.status' }); return 'ok' }
  catch (error) {
    assert.equal((error as { code?: string }).code, 'STALE_POLICY', 'only a fence refusal is expected');
    return 'fenced';
  }
}
function composeTeam(store: Store, human: Binding): string {
  return String((store.execute(human, { op: 'team.compose', requestId: 'compose-team', template: 'pipeline',
    size: 2, reason: 'classifier probe', launch: false }) as { result: { team: { id: string } } }).result.team.id);
}

test('R2 additive: only the added id is fenced and existing sessions keep authority', t => {
  const f = org(t), store = seeded(f), live = bindAll(store);
  composeTeam(store, live.human);
  f.manifest.agents.push({ id: 'added', role: 'worker', team: 'main' });
  f.save();
  rebind(f.root, 'add one agent');
  assert.deepEqual(fencedAgents(f.root, 2).map(row => row.agent), ['added']);
  assert.equal(String(fencedAgents(f.root, 2)[0].classification), 'additive');
  for (const binding of [live.human, live.lead1, live.worker1, live.observer1, live.observer2])
    assert.equal(view(store, binding), 'ok', 'R2 fences the added id only');
  // The owner keeps real authority, not just read access: a dispatch move still succeeds.
  assert.equal((store.execute(live.human, { op: 'task.create', requestId: 'after-additive',
    feature: 'f', kind: 'implement', body: 'still authoritative' }) as { ok: boolean }).ok, true);
  store.close();
});

test('R3 member: the changed agent is fenced and its siblings survive', t => {
  const f = org(t), store = seeded(f), live = bindAll(store);
  const worker = f.manifest.agents.find(agent => agent.id === 'worker1')!;
  worker.team = 'other';
  f.save();
  rebind(f.root, 'move one worker');
  assert.deepEqual(fencedAgents(f.root, 2).map(row => row.agent), ['worker1']);
  assert.equal(String(fencedAgents(f.root, 2)[0].scope), 'policy:member');
  assert.equal(view(store, live.worker1), 'fenced');
  assert.equal(view(store, live.human), 'ok');
  assert.equal(view(store, live.lead1), 'ok');
  assert.equal(view(store, live.observer1), 'ok');
  store.close();
});

test('R1 limits: every live attempt is fenced', t => {
  const f = org(t), store = seeded(f), live = bindAll(store);
  f.limits.maxActiveAttempts = 9;
  f.save();
  rebind(f.root, 'limits move');
  assert.deepEqual(fencedAgents(f.root, 2).map(row => row.agent),
    ['human', 'lead1', 'observer1', 'observer2', 'worker1']);
  for (const row of fencedAgents(f.root, 2)) assert.equal(String(row.scope), 'limits');
  for (const binding of [live.human, live.lead1, live.worker1, live.observer1, live.observer2])
    assert.equal(view(store, binding), 'fenced', 'R1 fences everyone');
  store.close();
});

test('R4 routes are directional: the role and its senders are fenced, an unrelated role survives', t => {
  const f = org(t), store = seeded(f), live = bindAll(store);
  // worker no longer routes to owner. owner still routes TO worker, so both ends are stale.
  f.manifest.roles.worker = { sendTo: [] };
  f.save();
  rebind(f.root, 'worker route removed');
  assert.deepEqual(fencedAgents(f.root, 2).map(row => row.agent), ['human', 'worker1']);
  for (const row of fencedAgents(f.root, 2)) assert.equal(String(row.scope), 'policy:route');
  assert.equal(view(store, live.worker1), 'fenced', 'the role itself');
  assert.equal(view(store, live.human), 'fenced', 'the role that can send to it');
  assert.equal(view(store, live.lead1), 'ok', 'lead does not route to worker');
  assert.equal(view(store, live.observer1), 'ok');
  store.close();
});

test('R5 blueprint permission: only the changed role is fenced', t => {
  const f = org(t), store = seeded(f), live = bindAll(store);
  composeTeam(store, live.human);
  const changed = blueprint();
  changed.permissions.worker = { mayAssign: true };
  f.setTeams(changed);
  rebind(f.root, 'worker permission widened');
  assert.deepEqual(fencedAgents(f.root, 2).map(row => row.agent), ['worker1']);
  assert.equal(String(fencedAgents(f.root, 2)[0].scope), 'blueprint:permission');
  // A boolean capability flipped: the audit label is "mixed", the fence set is unaffected.
  assert.equal(String(fencedAgents(f.root, 2)[0].classification), 'mixed');
  assert.equal(view(store, live.worker1), 'fenced');
  assert.equal(view(store, live.human), 'ok');
  assert.equal(view(store, live.lead1), 'ok');
  assert.equal(view(store, live.observer1), 'ok');
  store.close();
});

test('R6 blueprint structure: authors, creators and members are fenced, a plain observer survives', t => {
  const f = org(t), store = seeded(f), live = bindAll(store);
  composeTeam(store, live.human);
  const changed = blueprint();
  changed.caps.maxTeams = 5;
  f.setTeams(changed);
  rebind(f.root, 'structure moved');
  assert.deepEqual(fencedAgents(f.root, 2).map(row => row.agent), ['human', 'lead1', 'worker1']);
  for (const row of fencedAgents(f.root, 2)) assert.equal(String(row.scope), 'blueprint:structure');
  assert.equal(view(store, live.human), 'fenced', 'owns compose/scale/retire/assign/dispatch and created the team');
  assert.equal(view(store, live.lead1), 'fenced', 'may assign/dispatch and is an active member');
  assert.equal(view(store, live.worker1), 'fenced', 'active member of a non-retired team');
  assert.equal(view(store, live.observer1), 'ok', 'holds no structure authority and is in no team');
  assert.equal(view(store, live.observer2), 'ok');
  store.close();
});

test('R0 fallback: an absent previous revision fences every live attempt', t => {
  const f = org(t);
  // One activation only: the blueprint digest is adopted here but no revision is seeded,
  // which is exactly the upgrade path from a runtime that recorded nothing.
  const store = f.open(), live = bindAll(store);
  assert.deepEqual(rows(f.root, 'SELECT * FROM policy_revisions'), []);
  f.manifest.agents.push({ id: 'added', role: 'worker', team: 'main' });
  f.save();
  rebind(f.root, 'unknown previous revision');
  assert.deepEqual(fencedAgents(f.root, 2).map(row => row.agent),
    ['human', 'lead1', 'observer1', 'observer2', 'worker1']);
  for (const row of fencedAgents(f.root, 2)) {
    assert.equal(String(row.scope), 'all');
    assert.equal(String(row.classification), 'fallback');
  }
  assert.equal(view(store, live.observer1), 'fenced', 'R0 is not narrowed by any rule');
  store.close();
});

test('under-fence probe: a session whose own authority inputs changed is always fenced', t => {
  const f = org(t), store = seeded(f), live = bindAll(store);
  composeTeam(store, live.human);
  const changed = blueprint();
  changed.templates.pipeline.bounds.maxConcurrentAssignments = 3;   // R6 structure
  f.setTeams(changed);
  const observer = f.manifest.agents.find(agent => agent.id === 'observer1')!;
  observer.team = 'main';                                            // R3 own entry
  f.save();
  rebind(f.root, 'structure plus one member move');
  const fenced = fencedAgents(f.root, 2).map(row => String(row.agent));
  // R6 does not cover a plain observer, but its own declaration moved: R3 must fence it.
  assert.ok(fenced.includes('observer1'), 'a changed agent is never left unfenced');
  assert.ok(fenced.includes('human') && fenced.includes('lead1') && fenced.includes('worker1'));
  assert.equal(view(store, live.observer1), 'fenced');
  // observer2 changed nothing of its own, so the narrowing still spares it.
  assert.equal(fenced.includes('observer2'), false);
  assert.equal(view(store, live.observer2), 'ok');
  store.close();
});

test('the classifier is pure: identical documents fence nobody, a workspace change is R0', () => {
  const document = RevisionDocumentSchema.parse({
    policy: { version: 1, projectId: 'p', humanFacingRole: 'owner',
      roles: { owner: { sendTo: [] }, worker: { sendTo: [] } },
      teamIds: ['main'], agents: [{ id: 'a', role: 'owner', team: 'main' }],
      connection: { serversEnv: 'E', auth: { mode: 'none' } } },
    teams: null,
    limits: { maxActiveAttempts: 8, reservedAttempts: 1 },
    workspace: null,
  });
  assert.equal(classifyRebind({ previous: document, target: document, liveAgents: ['a'], teams: [] }).size, 0);
  const moved = { ...document, workspace: { roots: [{ name: 'extra', path: '../elsewhere' }] } };
  const workspaceFence = classifyRebind({ previous: document, target: moved, liveAgents: ['a'], teams: [] });
  assert.deepEqual([...workspaceFence.keys()], ['a']);
  assert.equal(String(workspaceFence.get('a')!.classification), 'fallback');
  // Anything the classifier cannot attribute — here a teamIds change — is R0, never silence.
  const declared = { ...document, policy: { ...document.policy, teamIds: ['main', 'other'] } };
  assert.equal(String(classifyRebind({ previous: document, target: declared, liveAgents: ['a'], teams: [] })
    .get('a')!.classification), 'fallback');
});
