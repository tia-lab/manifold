import test from 'node:test';
import assert from 'node:assert/strict';
import { OrgMutationEnvelopeSchema } from '../src/types/protocol.ts';
import { endAttempt, fixture } from './helpers.ts';

type Fixture = ReturnType<typeof fixture>;
type Store = ReturnType<Fixture['open']>;

function teams(): any {
  return {
    version: 1,
    templates: {
      crew: {
        memberSlots: [{ role: 'lead', count: 1 }, { role: 'engineer', count: 1 }],
        topology: { mode: 'sequential' },
        bounds: { minMembers: 2, maxMembers: 2, maxConcurrentAssignments: 2 },
        acceptedTaskKinds: ['task'], retirePolicy: { mode: 'idle' },
      },
    },
    taskKinds: { task: { template: 'crew' } },
    caps: { maxTeams: 2, maxMembersPerTeam: 2, maxActiveAssignments: 4, maxTeamsPerOwner: 2,
      maxClaimsPerAssignment: 2, meshMaxRounds: 2 },
    permissions: {
      owner: { mayAssign: true, mayDispatch: true, compose: { templates: ['crew'] },
        scale: { templates: ['crew'], scope: 'all' }, retireOwn: 'all' },
      lead: {}, engineer: {}, outsider: {},
    },
  };
}

function org(t: Parameters<typeof fixture>[0]) {
  const f = fixture(t);
  f.manifest.roles = { owner: { sendTo: [] }, lead: { sendTo: [] }, engineer: { sendTo: [] }, outsider: { sendTo: [] } };
  f.manifest.humanFacingRole = 'owner';
  f.manifest.agents = [
    { id: 'owner', role: 'owner', team: 'main' },
    { id: 'lead', role: 'lead', team: 'main' },
    { id: 'eng', role: 'engineer', team: 'main' },
    { id: 'outsider', role: 'outsider', team: 'main' },
  ];
  f.setTeams(teams());
  return f;
}

function compose(store: Store, owner: ReturnType<Store['bind']>, requestId = 'compose-one') {
  return store.execute(owner, { op: 'team.compose', requestId, template: 'crew', size: 2,
    reason: 'gate 5b', launch: false }) as any;
}

function roomFixture(t: Parameters<typeof fixture>[0]) {
  const f = org(t);
  const store = f.open(), owner = store.bind('owner', 'owner-session');
  const lead = store.bind('lead', 'lead-session');
  const outsider = store.bind('outsider', 'outsider-session');
  store.bind('eng', 'eng-session');
  const composed = compose(store, owner);
  const room = store.rooms.open(composed.result.team.id);
  return { f, store, owner, lead, outsider, team: composed.result.team, room };
}

const gateRows = (store: Store) =>
  store.database.all('SELECT * FROM gate_decisions ORDER BY seq') as Array<Record<string, unknown>>;
const count = (store: Store, table: string) =>
  Number((store.database.get('SELECT COUNT(*) AS n FROM ' + table) as { n: number }).n);

// Counts the transactions a call actually opens, so "identity outside the mutation
// transaction" is a measurement rather than a claim.
function countTransactions(store: Store): string[] {
  const log: string[] = [];
  const target = store.database as unknown as { transaction: (work: () => unknown) => unknown };
  const original = target.transaction.bind(store.database);
  target.transaction = (work: () => unknown) => { log.push('begin'); return original(work); };
  return log;
}

test('an org mutation allow path writes no decision row and replays its receipt', t => {
  const f = org(t), store = f.open(), owner = store.bind('owner', 'owner-session');
  const first = OrgMutationEnvelopeSchema.parse(compose(store, owner));
  const again = OrgMutationEnvelopeSchema.parse(compose(store, owner));
  assert.deepEqual(again, first, 'the replay returns the stored envelope unchanged');
  assert.equal(count(store, 'teams'), 1);
  assert.equal(count(store, 'org_operations'), 1);
  assert.deepEqual(gateRows(store), [], 'allowed org mutations record nothing');
  // Reads never reach a gate decision either.
  store.execute(owner, { op: 'org.teams' });
  store.execute(owner, { op: 'org.status' });
  assert.deepEqual(gateRows(store), []);
});

test('a denied org guard records exactly one decision and rolls the effect back', t => {
  const f = org(t), store = f.open(), owner = store.bind('owner', 'owner-session');
  const lead = store.bind('lead', 'lead-session');
  compose(store, owner);
  // The lead role has no mayDispatch: today's guard refusal, now a phase-20 verdict.
  assert.throws(() => store.execute(lead, { op: 'task.create', requestId: 'denied-task',
    feature: 'f', kind: 'task', body: 'blocked' }), { code: 'DENIED', message: /may not dispatch/ });
  assert.equal(count(store, 'tasks'), 0, 'no effect committed');
  const recorded = gateRows(store);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].stage, 'permission');
  assert.equal(recorded[0].verdict, 'deny');
  assert.equal(recorded[0].code, 'DENIED');
  assert.equal(recorded[0].op, 'task.create');
  assert.equal(recorded[0].request_id, 'denied-task');
  assert.equal(recorded[0].actor, 'lead');
});

test('identity resolves outside the mutation transaction: a dead binding opens none', t => {
  const f = org(t), store = f.open(), owner = store.bind('owner', 'owner-session');
  endAttempt(store, 'owner');
  const opened = countTransactions(store);
  assert.throws(() => compose(store, owner, 'after-death'), { code: 'STALE_ATTEMPT' });
  assert.deepEqual(opened, [], 'the binding refusal precedes every mutation transaction');
  assert.equal(count(store, 'teams'), 0);
  const recorded = gateRows(store);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].stage, 'identity.binding');
  assert.equal(recorded[0].code, 'STALE_ATTEMPT');
  assert.equal(recorded[0].op, 'team.compose');
  // The same placement holds for a room post.
  const f2 = roomFixture(t), dead = countTransactions(f2.store);
  endAttempt(f2.store, 'lead');
  assert.throws(() => f2.store.execute(f2.lead, { op: 'room.post', requestId: 'dead-room',
    room: f2.room, conversationId: 'design', body: 'never sent' }), { code: 'STALE_ATTEMPT' });
  assert.deepEqual(dead, []);
});

test('a denied room post records one decision and writes no message', t => {
  const { store, outsider, room } = roomFixture(t);
  assert.throws(() => store.execute(outsider, { op: 'room.post', requestId: 'outside-post',
    room, conversationId: 'design', body: 'not a member' }),
    { code: 'DENIED', message: /Only an active team member/ });
  assert.equal(count(store, 'room_messages'), 0);
  assert.equal(count(store, 'room_operations'), 0);
  const recorded = gateRows(store);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].stage, 'permission');
  assert.equal(recorded[0].op, 'room.post');
  assert.equal(recorded[0].request_id, 'outside-post');
});

test('room capacity is a live count: the budget stage refuses and records LIMIT', t => {
  const { store, lead, room } = roomFixture(t);
  for (let index = 0; index < 64; index++)
    store.database.run('INSERT INTO messages(id,sender,recipient,conversation,body,created_at)' +
      ' VALUES(?,?,?,?,?,?)', 'fill-' + index, 'lead', 'eng', 'queue', 'pending mail', Date.now());
  assert.throws(() => store.execute(lead, { op: 'room.post', requestId: 'over-capacity',
    room, conversationId: 'design', body: 'blocked' }),
    { code: 'LIMIT', message: /Room delivery capacity reached for eng; recipients can ACK to drain it\./ });
  assert.equal(count(store, 'room_messages'), 0);
  const recorded = gateRows(store);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].stage, 'budget');
  assert.equal(recorded[0].code, 'LIMIT');
  // Below capacity the same post succeeds and still records nothing.
  store.database.run("UPDATE messages SET processed_at=? WHERE recipient='eng'", Date.now());
  const posted = store.execute(lead, { op: 'room.post', requestId: 'under-capacity',
    room, conversationId: 'design', body: 'accepted' }) as any;
  assert.equal(posted.result.accepted, true);
  assert.equal(gateRows(store).length, 1);
});

test('an org retry replays and a mutated retry still conflicts, recording nothing', t => {
  const f = org(t), store = f.open(), owner = store.bind('owner', 'owner-session');
  const created = OrgMutationEnvelopeSchema.parse(store.execute(owner, { op: 'task.create',
    requestId: 'stable-task', feature: 'f', kind: 'task', body: 'one' }));
  const again = OrgMutationEnvelopeSchema.parse(store.execute(owner, { op: 'task.create',
    requestId: 'stable-task', feature: 'f', kind: 'task', body: 'one' }));
  assert.deepEqual(again, created);
  assert.equal(count(store, 'tasks'), 1);
  assert.equal(count(store, 'org_operations'), 1);
  assert.throws(() => store.execute(owner, { op: 'task.create', requestId: 'stable-task',
    feature: 'f', kind: 'task', body: 'two' }), { code: 'CONFLICT' });
  assert.equal(count(store, 'tasks'), 1);
  assert.deepEqual(gateRows(store), [], 'neither a replay nor a conflict records a decision');
});

test('the room replay probe runs before capacity and records nothing', t => {
  const { store, lead } = roomFixture(t);
  const request = { op: 'room.post' as const, requestId: 'stable-room', room: '', conversationId: 'design', body: 'hello' };
  const team = (store.database.get('SELECT id FROM rooms LIMIT 1') as { id: string }).id;
  const posted = store.execute(lead, { ...request, room: team }) as any;
  const again = store.execute(lead, { ...request, room: team }) as any;
  assert.deepEqual(again.result, posted.result);
  assert.equal(count(store, 'room_operations'), 1);
  assert.deepEqual(gateRows(store), []);
});
