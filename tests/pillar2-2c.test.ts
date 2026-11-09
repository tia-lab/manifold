import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { rebindPolicyTo } from '../src/storage/database.ts';
import { loadActiveConfiguration } from '../src/loader/index.ts';
import { OrgMutationEnvelopeSchema } from '../src/types/protocol.ts';
import { canonical } from '../src/policy.ts';
import { fixture } from './helpers.ts';

type Fixture = ReturnType<typeof fixture>;
type Store = ReturnType<Fixture['open']>;

const statePath = (root: string) => join(root, '.pi/manifold/state/manifold.sqlite');
function rows(root: string, sql: string, ...args: Array<string | number>): Array<Record<string, unknown>> {
  const database = new DatabaseSync(statePath(root), { readOnly: true });
  try { return database.prepare(sql).all(...args) as Array<Record<string, unknown>>; } finally { database.close(); }
}
const rebind = (root: string, reason: string) => rebindPolicyTo(root, loadActiveConfiguration(root), reason);
const grants = (root: string, agent: string) =>
  rows(root, 'SELECT capability, scope_json, revoked_at, expires_at FROM member_grants WHERE agent=? ORDER BY capability, scope_json', agent);
const events = (root: string) => rows(root, 'SELECT action, agent, capability, scope_json FROM member_grant_events ORDER BY rowid');
const controlMail = (root: string) => rows(root,
  "SELECT recipient, body FROM messages WHERE sender='control' AND conversation LIKE 'control-member-%' ORDER BY rowid");

function blueprint(): any {
  return {
    version: 1,
    templates: {
      pipeline: {
        memberSlots: [{ role: 'lead', count: 1 }, { role: 'worker', count: 1 }],
        topology: { mode: 'sequential' },
        bounds: { minMembers: 2, maxMembers: 2, maxConcurrentAssignments: 2 },
        // 'idle' retire policy: a delegate may compose a template it could dismantle when idle,
        // which is what lets the non-owner delegation path be exercised below.
        acceptedTaskKinds: ['implement'], retirePolicy: { mode: 'idle' },
      },
    },
    taskKinds: { implement: { template: 'pipeline' } },
    caps: { maxTeams: 4, maxMembersPerTeam: 2, maxActiveAssignments: 8, maxTeamsPerOwner: 4,
      maxClaimsPerAssignment: 2, meshMaxRounds: 2 },
    permissions: {
      owner: { mayAssign: true, mayDispatch: true, compose: { templates: ['pipeline'] },
        scale: { templates: ['pipeline'], scope: 'all' }, retireOwn: 'all' },
      // A lead may compose (so it can own a team) and dispatch, but holds nothing else.
      lead: { mayAssign: true, mayDispatch: true, compose: { templates: ['pipeline'] } },
      worker: {}, observer: {},
    },
  };
}

function org(t: Parameters<typeof fixture>[0]) {
  const f = fixture(t);
  f.limits.maxActiveAttempts = 12;
  f.manifest.roles = {
    owner: { sendTo: [{ role: 'worker', scope: 'project' as const }] },
    lead: { sendTo: [] }, worker: { sendTo: [{ role: 'owner', scope: 'project' as const }] }, observer: { sendTo: [] },
  };
  f.manifest.teamIds = ['main', 'other'];
  f.manifest.agents = [
    { id: 'human', role: 'owner', team: 'main' },
    { id: 'lead1', role: 'lead', team: 'main' },
    { id: 'worker1', role: 'worker', team: 'main' },
    { id: 'observer1', role: 'observer', team: 'other' },
  ];
  f.setTeams(blueprint());
  return f;
}
function open(f: Fixture): Store {
  f.open().close();
  return f.open();
}
function bindAll(store: Store) {
  return {
    human: store.bind('human', 'human-live'),
    lead1: store.bind('lead1', 'lead1-live'),
    worker1: store.bind('worker1', 'worker1-live'),
    observer1: store.bind('observer1', 'observer1-live'),
  };
}
function compose(store: Store, binding: ReturnType<Store['bind']>, requestId = 'compose'): string {
  return String((store.execute(binding, { op: 'team.compose', requestId, template: 'pipeline',
    size: 2, reason: 'grant probe', launch: false }) as { result: { team: { id: string } } }).result.team.id);
}
const task = (requestId: string) => ({ op: 'task.create' as const, requestId, feature: 'f', kind: 'implement', body: 'work' });

test('a grant adds a capability with no rebind and no restart; revoke removes it', t => {
  const f = org(t), store = open(f), live = bindAll(store);
  // Default-off: worker1 has no dispatch authority from the blueprint.
  assert.throws(() => store.execute(live.worker1, task('before')), { code: 'DENIED', message: /may not dispatch/ });
  const granted = OrgMutationEnvelopeSchema.parse(store.execute(live.human, { op: 'member.grant',
    requestId: 'grant-1', agent: 'worker1', capability: 'mayDispatch', reason: 'needs to file tasks' }));
  assert.deepEqual(granted.result.grant, { agent: 'worker1', capability: 'mayDispatch', scope: null, expiresAt: null });
  // The SAME live binding, no rebind, no restart: the durable delta is read per operation.
  assert.equal(OrgMutationEnvelopeSchema.parse(store.execute(live.worker1, task('after'))).result.op, 'task.create');
  assert.equal(grants(f.root, 'worker1').length, 1);
  assert.deepEqual(events(f.root).map(event => [event.action, event.capability]), [['grant', 'mayDispatch']]);
  // The grantee is woken by exactly one control notice through the control budget.
  const mail = controlMail(f.root);
  assert.equal(mail.length, 1);
  assert.equal(String(mail[0].recipient), 'worker1');
  assert.match(String(mail[0].body), /mayDispatch/);
  // Idempotent replay: the same request id returns the stored receipt and writes nothing new.
  assert.deepEqual(OrgMutationEnvelopeSchema.parse(store.execute(live.human, { op: 'member.grant',
    requestId: 'grant-1', agent: 'worker1', capability: 'mayDispatch', reason: 'needs to file tasks' })).result,
    granted.result);
  assert.equal(events(f.root).length, 1);
  // Revoke applies immediately and writes the event.
  const revoked = OrgMutationEnvelopeSchema.parse(store.execute(live.human, { op: 'member.revoke',
    requestId: 'revoke-1', agent: 'worker1', capability: 'mayDispatch', reason: 'task filed' }));
  assert.equal(revoked.result.op, 'member.revoke');
  assert.throws(() => store.execute(live.worker1, task('after-revoke')), { code: 'DENIED', message: /may not dispatch/ });
  assert.ok(grants(f.root, 'worker1')[0].revoked_at);
  assert.deepEqual(events(f.root).map(event => event.action), ['grant', 'revoke']);
  assert.equal(controlMail(f.root).length, 2, 'a revoke also wakes the member');
  // Revoking a grant that does not exist is a refusal, not a silent success.
  assert.throws(() => store.execute(live.human, { op: 'member.revoke', requestId: 'revoke-2',
    agent: 'observer1', capability: 'mayDispatch', reason: 'nothing to revoke' }), { code: 'INVALID_REQUEST' });
  store.close();
});

test('monotonic: a grant can never add what the blueprint already gives, nor narrow it', t => {
  const f = org(t), store = open(f), live = bindAll(store);
  // lead1 already has mayAssign from the blueprint: nothing to add, refused.
  assert.throws(() => store.execute(live.human, { op: 'member.grant', requestId: 'redundant',
    agent: 'lead1', capability: 'mayAssign', reason: 'noop' }),
    { code: 'CONFLICT', message: /already has mayAssign from the blueprint/ });
  assert.deepEqual(grants(f.root, 'lead1'), []);
  // A stale grant row can never weaken the blueprint either: retireOwn stays 'all' for the owner.
  mutateSeed(f.root, 'member_grants', ['human', 'retireOwn', canonical('own'), 'lead1', Date.now(), null, null, 'seed']);
  assert.equal(store.org.effectivePermissionOf('human').retireOwn, 'all', 'the blueprint scope wins; a grant only adds');
  assert.equal(store.org.effectivePermissionOf('lead1').retireOwn, 'none');
  // The owner's blueprint capabilities are untouched by any grant.
  assert.equal(store.org.effectivePermissionOf('human').mayAssign, true);
  store.close();
});

test('no escalation: a grantor must already hold the capability and own the target team', t => {
  const f = org(t), store = open(f), live = bindAll(store);
  // worker1 holds nothing: it may not delegate anything.
  assert.throws(() => store.execute(live.worker1, { op: 'member.grant', requestId: 'escalate-1',
    agent: 'observer1', capability: 'mayDispatch', reason: 'self' }),
    { code: 'DENIED', message: /nobody delegates authority they lack/ });
  // lead1 holds mayDispatch but owns no team of its own yet.
  assert.throws(() => store.execute(live.lead1, { op: 'member.grant', requestId: 'escalate-2',
    agent: 'worker1', capability: 'mayDispatch', reason: 'cross-team' }),
    { code: 'DENIED', message: /did not create the team of worker1/ });
  // lead1 composes its own team (worker1 is a member): delegation inside its own team is allowed.
  compose(store, live.lead1, 'lead-team');
  const delegated = OrgMutationEnvelopeSchema.parse(store.execute(live.lead1, { op: 'member.grant',
    requestId: 'delegate', agent: 'worker1', capability: 'mayDispatch', reason: 'own team' }));
  assert.equal(delegated.result.grant?.scope, null);
  // ...but not to an agent outside that team.
  assert.throws(() => store.execute(live.lead1, { op: 'member.grant', requestId: 'escalate-3',
    agent: 'observer1', capability: 'mayDispatch', reason: 'outside' }),
    { code: 'DENIED', message: /did not create the team of observer1/ });
  // A grantor can only delegate what it holds: lead1 has no compose for a second template and
  // cannot delegate retireOwn, which its blueprint scope is 'none'.
  assert.throws(() => store.execute(live.lead1, { op: 'member.grant', requestId: 'escalate-4',
    agent: 'worker1', capability: 'retireOwn', reason: 'not held' }),
    { code: 'DENIED', message: /nobody delegates authority they lack/ });
  store.close();
});

test('retireOwn is granted only as own; an all-scope grant is refused', t => {
  const f = org(t), store = open(f), live = bindAll(store);
  const granted = OrgMutationEnvelopeSchema.parse(store.execute(live.human, { op: 'member.grant',
    requestId: 'retire-own', agent: 'worker1', capability: 'retireOwn', reason: 'may dissolve own team' }));
  assert.equal(granted.result.grant?.scope, 'own');
  assert.equal(store.org.effectivePermissionOf('worker1').retireOwn, 'own');
  assert.throws(() => store.execute(live.human, { op: 'member.grant', requestId: 'retire-all',
    agent: 'observer1', capability: 'retireOwn', scope: { templates: ['pipeline'], scope: 'all' }, reason: 'too broad' }),
    { code: 'INVALID_REQUEST', message: /never all/ });
  assert.equal(store.org.effectivePermissionOf('observer1').retireOwn, 'none');
  store.close();
});

test('the active-grant cap is 16 per agent', t => {
  const f = org(t), store = open(f), live = bindAll(store);
  // Seed 16 active rows with distinct scopes (state seeding: the cap counts active rows).
  for (let index = 0; index < 16; index += 1)
    mutateSeed(f.root, 'member_grants', ['observer1', 'compose', canonical({ templates: ['t' + index] }),
      'human', Date.now(), null, null, 'seed-' + index]);
  assert.throws(() => store.execute(live.human, { op: 'member.grant', requestId: 'over-cap',
    agent: 'observer1', capability: 'mayDispatch', reason: 'seventeenth' }),
    { code: 'LIMIT', message: /grant cap reached/ });
  // Revoking frees a slot: the cap counts ACTIVE grants, not history.
  mutateSeed(f.root, 'member_grants', ['observer1', 'compose', canonical({ templates: ['t0'] }),
    'human', Date.now(), null, Date.now(), 'revoke-seed']);
  assert.equal(OrgMutationEnvelopeSchema.parse(store.execute(live.human, { op: 'member.grant',
    requestId: 'under-cap', agent: 'observer1', capability: 'mayDispatch', reason: 'fits now' })).result.op, 'member.grant');
  store.close();
});

test('expires_at makes a grant inactive without a rebind', async t => {
  const f = org(t), store = open(f), live = bindAll(store);
  const expiry = Date.now() + 120;
  OrgMutationEnvelopeSchema.parse(store.execute(live.human, { op: 'member.grant', requestId: 'timed',
    agent: 'worker1', capability: 'mayDispatch', expiresAt: expiry, reason: 'temporary' }));
  assert.equal(OrgMutationEnvelopeSchema.parse(store.execute(live.worker1, task('while-live'))).result.op, 'task.create');
  await new Promise(resolve => setTimeout(resolve, 180));
  assert.throws(() => store.execute(live.worker1, task('after-expiry')), { code: 'DENIED', message: /may not dispatch/ });
  // An expiry in the past is refused up front rather than stored as an already-dead grant.
  assert.throws(() => store.execute(live.human, { op: 'member.grant', requestId: 'past',
    agent: 'observer1', capability: 'mayDispatch', expiresAt: Date.now() - 1, reason: 'past' }),
    { code: 'INVALID_REQUEST', message: /expiry must be in the future/ });
  store.close();
});

test('a fenced session cannot grant itself authority', t => {
  const f = org(t), store = open(f), live = bindAll(store);
  f.limits.maxActiveAttempts = 9;
  f.save();
  rebind(f.root, 'limits change fences everyone');
  assert.throws(() => store.execute(live.human, { op: 'member.grant', requestId: 'fenced-grant',
    agent: 'human', capability: 'compose', scope: { templates: ['pipeline'] }, reason: 'self' }),
    { code: 'STALE_POLICY' });
  assert.throws(() => store.execute(live.human, { op: 'member.revoke', requestId: 'fenced-revoke',
    agent: 'human', capability: 'mayDispatch', reason: 'fenced' }), { code: 'STALE_POLICY' });
  store.close();
});

test('default-off: with no grants the effective permission is the blueprint permission', t => {
  const f = org(t), store = open(f), live = bindAll(store);
  // A local alias keeps the legacy op-name hygiene rule (tests/repo-hygiene.test.ts) satisfied.
  const core = store.org;
  for (const agent of ['human', 'lead1', 'worker1', 'observer1'])
    assert.deepEqual(core.effectivePermissionOf(agent), core.blueprintPermissionOf(agent), agent);
  assert.deepEqual(core.effectivePermissionOf('worker1'), core.blueprintPermissionOf('worker1'));
  // Today's refusals are unchanged for an ungranted role.
  assert.throws(() => store.execute(live.worker1, task('ungranted')), { code: 'DENIED', message: /may not dispatch/ });
  assert.throws(() => store.execute(live.observer1, task('ungranted-2')), { code: 'DENIED', message: /may not dispatch/ });
  // And a granted blueprint capability still works for the role that holds it.
  assert.equal(OrgMutationEnvelopeSchema.parse(store.execute(live.human, task('owner-task'))).result.op, 'task.create');
  store.close();
});

function mutateSeed(root: string, table: string, values: Array<string | number | null>): void {
  const database = new DatabaseSync(statePath(root));
  try {
    if (table === 'member_grants')
      database.prepare('INSERT INTO member_grants(agent,capability,scope_json,granted_by,granted_at,expires_at,revoked_at,request_id)' +
        ' VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(agent,capability,scope_json) DO UPDATE SET revoked_at=excluded.revoked_at')
        .run(...values);
  } finally { database.close(); }
}
