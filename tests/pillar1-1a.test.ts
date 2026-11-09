import test from 'node:test';
import assert from 'node:assert/strict';
import { MessagePageSchema, MutationEnvelopeSchema } from '../src/types/protocol.ts';
import { pruneMessages } from '../src/storage/retention.ts';
import { fixture, send } from './helpers.ts';

type Fixture = ReturnType<typeof fixture>;
type Store = ReturnType<Fixture['open']>;

// A blueprint that grants canInterrupt to the owner only: the worker must earn it with a grant.
function blueprint(): any {
  return {
    version: 1,
    templates: {
      pipeline: {
        memberSlots: [{ role: 'worker', count: 1 }],
        topology: { mode: 'sequential' },
        bounds: { minMembers: 1, maxMembers: 2, maxConcurrentAssignments: 1 },
        acceptedTaskKinds: ['implement'], retirePolicy: { mode: 'idle' },
      },
    },
    taskKinds: { implement: { template: 'pipeline' } },
    caps: { maxTeams: 2, maxMembersPerTeam: 2, maxActiveAssignments: 4, maxTeamsPerOwner: 2,
      maxClaimsPerAssignment: 1, meshMaxRounds: 1 },
    permissions: { owner: { canInterrupt: true }, worker: {} },
  };
}

// The owner may interrupt; the worker may not until a grant says so. `worker2` gives the ration
// a second recipient, which is what makes "counted per recipient" observable.
function project(t: Parameters<typeof fixture>[0]): Fixture {
  const f = fixture(t);
  f.manifest.agents.push({ id: 'worker2', role: 'worker', team: 'main' });
  f.save();
  f.setTeams(blueprint());
  f.open().close();
  return f;
}

const prioritySend = (requestId: string, to = 'worker', reason: string | undefined = 'release blocker') => ({
  op: 'send', requestId, to, conversationId: 'test', body: 'stop and read', priority: true,
  ...(reason === undefined ? {} : { reason }),
});
const count = (s: Store, sql: string) => Number(s.database.get(sql)!.n);

// §3.3(1): the flag rides a normal immutable row, ordered by seq, accepted with its receipt.
test('a permitted priority send is one flagged row, receipted with it and audited with its reason', t => {
  const f = project(t), s = f.open(), a = s.bind('human', 'a');
  MutationEnvelopeSchema.parse(s.execute(a, send('plain')));
  const accepted = MutationEnvelopeSchema.parse(s.execute(a, prioritySend('p1')));
  assert.deepEqual(accepted.result, { accepted: true, op: 'send', messageId: accepted.result.messageId,
    sequence: accepted.result.sequence });
  const rows = s.database.all('SELECT id,recipient,priority,processed_at FROM messages ORDER BY seq');
  assert.deepEqual(rows.map(row => Number(row.priority)), [0, 1]);
  assert.equal(Number(rows[1].sequence ?? rows[1].priority), 1);
  assert.equal(rows[1].id, accepted.result.messageId);
  // The recipient sees ordinary inbox mail: a priority row is not a new message kind.
  const b = s.bind('worker', 'b');
  const page = MessagePageSchema.parse(s.execute(b, { op: 'inbox' }));
  assert.deepEqual(page.items.map(item => item.id), [String(rows[0].id), String(rows[1].id)]);
  assert.ok(page.items.every(item => item.processedAt === null));
  // Exactly one append-only audit row, naming the message and the mandatory reason.
  const audit = s.database.all('SELECT sender,recipient,message,reason FROM priority_sends');
  assert.deepEqual(audit.map(row => ({ ...row })), [{ sender: 'human', recipient: 'worker',
    message: accepted.result.messageId, reason: 'release blocker' }]);
});

test('an exact retry replays the receipt and writes no second priority row', t => {
  const f = project(t), s = f.open(), a = s.bind('human', 'a');
  const first = MutationEnvelopeSchema.parse(s.execute(a, prioritySend('p1'))).result;
  assert.deepEqual(MutationEnvelopeSchema.parse(s.execute(a, prioritySend('p1'))).result, first);
  assert.equal(count(s, 'SELECT COUNT(*) AS n FROM messages'), 1);
  assert.equal(count(s, 'SELECT COUNT(*) AS n FROM priority_sends'), 1);
  assert.throws(() => s.execute(a, prioritySend('p1', 'worker', 'a different reason')), { code: 'CONFLICT' });
});

// §3.3(2): a sender without canInterrupt is refused before any insert.
test('a sender without canInterrupt is DENIED before any insert', t => {
  const f = project(t), s = f.open(), b = s.bind('worker', 'b');
  assert.throws(() => s.execute(b, prioritySend('nope', 'human', 'now')), { code: 'DENIED', message: /canInterrupt/ });
  assert.equal(count(s, 'SELECT COUNT(*) AS n FROM messages'), 0);
  assert.equal(count(s, 'SELECT COUNT(*) AS n FROM priority_sends'), 0);
  assert.equal(count(s, 'SELECT COUNT(*) AS n FROM operations'), 0);
  // The refusal is recorded, never silent, and the unflagged path still works for that role.
  assert.equal(count(s, "SELECT COUNT(*) AS n FROM gate_decisions WHERE stage='permission' AND verdict='deny'"), 1);
  assert.equal(MutationEnvelopeSchema.parse(s.execute(b, send('plain', 'human'))).result.accepted, true);
});

// §3.3(2): the capability may come from a member grant, read through the effective permission.
test('canInterrupt granted by member.grant is honoured on the next send and revocable', t => {
  const f = project(t), s = f.open(), a = s.bind('human', 'a'), b = s.bind('worker', 'b');
  assert.throws(() => s.execute(b, prioritySend('before', 'human')), { code: 'DENIED' });
  s.execute(a, { op: 'member.grant', requestId: 'g1', agent: 'worker', capability: 'canInterrupt',
    reason: 'the worker must be able to interrupt the owner' });
  assert.equal(MutationEnvelopeSchema.parse(s.execute(b, prioritySend('after', 'human'))).result.accepted, true);
  s.execute(a, { op: 'member.revoke', requestId: 'r1', agent: 'worker', capability: 'canInterrupt',
    reason: 'no longer needed' });
  assert.throws(() => s.execute(b, prioritySend('later', 'human')), { code: 'DENIED' });
  assert.equal(count(s, 'SELECT COUNT(*) AS n FROM priority_sends'), 1);
});

// §3.3(4): the reason is mandatory.
test('priority without a usable reason is INVALID_REQUEST and writes nothing', t => {
  const f = project(t), s = f.open(), a = s.bind('human', 'a');
  // No reason at all: the field is simply absent, not defaulted.
  assert.throws(() => s.execute(a, { op: 'send', requestId: 'missing', to: 'worker', conversationId: 'test',
    body: 'stop', priority: true }), { code: 'INVALID_REQUEST' });
  assert.throws(() => s.execute(a, prioritySend('blank', 'worker', '   ')), { code: 'INVALID_REQUEST' });
  assert.throws(() => s.execute(a, { ...prioritySend('empty', 'worker'), reason: '' }));
  assert.equal(count(s, 'SELECT COUNT(*) AS n FROM messages'), 0);
  assert.equal(count(s, 'SELECT COUNT(*) AS n FROM priority_sends'), 0);
  assert.equal(count(s, 'SELECT COUNT(*) AS n FROM gate_decisions'), 2);
});

// §3.3(3): a separate ration, per recipient, independent of the 64-message peer budget.
test('the priority ration is per recipient, refuses LIMIT at 8, and is independent of the peer budget', t => {
  const f = project(t), s = f.open(), a = s.bind('human', 'a'), b = s.bind('worker', 'b');
  for (let i = 0; i < 8; i++) MutationEnvelopeSchema.parse(s.execute(a, prioritySend('pr' + i)));
  assert.throws(() => s.execute(a, prioritySend('pr8')), { code: 'LIMIT', message: /Priority ration/ });
  // Another recipient has its own ration.
  assert.equal(MutationEnvelopeSchema.parse(s.execute(a, prioritySend('other', 'worker2'))).result.accepted, true);
  // And the 8 priority rows spent no peer capacity: the full 64 peer sends still fit.
  for (let i = 0; i < 64; i++) MutationEnvelopeSchema.parse(s.execute(a, send('fill-' + i)));
  assert.throws(() => s.execute(a, send('overflow')), { code: 'LIMIT', message: /Peer inbox capacity/ });
  assert.equal(count(s, 'SELECT COUNT(*) AS n FROM messages WHERE processed_at IS NULL AND priority=0'), 64);
  // Normal mail never spends the priority ration: only an ACK of priority mail frees it.
  assert.throws(() => s.execute(a, prioritySend('pr9')), { code: 'LIMIT' });
  const oldest = s.database.get("SELECT id FROM messages WHERE priority=1 AND recipient='worker' ORDER BY seq LIMIT 1")!;
  s.execute(b, { op: 'ack', requestId: 'drain', messageId: String(oldest.id) });
  assert.equal(MutationEnvelopeSchema.parse(s.execute(a, prioritySend('pr9'))).result.accepted, true);
});

// §3.3(5): unread priority mail is never a prune candidate.
test('unread priority mail survives a prune that removes processed normal mail', t => {
  const f = project(t), s = f.open(), a = s.bind('human', 'a'), b = s.bind('worker', 'b');
  const priority = MutationEnvelopeSchema.parse(s.execute(a, prioritySend('p1'))).result;
  const normal = MutationEnvelopeSchema.parse(s.execute(a, send('n1'))).result;
  s.execute(b, { op: 'ack', requestId: 'ack-normal', messageId: normal.messageId });
  assert.equal(pruneMessages(s.database, 0), 1);
  const left = s.database.all('SELECT id,priority FROM messages');
  assert.deepEqual(left.map(row => [String(row.id), Number(row.priority)]), [[priority.messageId, 1]]);
  // The database refuses to delete unread mail at all, priority or not.
  assert.throws(() => s.database.run('DELETE FROM messages WHERE id=?', priority.messageId));
  // Once READ, a priority row is ordinary retained history and may be pruned.
  s.execute(b, { op: 'ack', requestId: 'ack-priority', messageId: priority.messageId });
  assert.equal(pruneMessages(s.database, 0), 1);
  assert.equal(count(s, 'SELECT COUNT(*) AS n FROM messages'), 0);
});

// §3.3(6): with no flag, behaviour is byte-identical to today.
test('default-off: an unflagged send is unchanged and writes no audit row', t => {
  const f = project(t), s = f.open(), a = s.bind('human', 'a');
  const plain = MutationEnvelopeSchema.parse(s.execute(a, send('plain'))).result;
  const stored = s.database.get('SELECT sender,recipient,body,priority FROM messages WHERE id=?', plain.messageId)!;
  assert.deepEqual({ ...stored }, { sender: 'human', recipient: 'worker', body: 'ping', priority: 0 });
  assert.equal(count(s, 'SELECT COUNT(*) AS n FROM priority_sends'), 0);
  // An explicit false is also unflagged: no permission needed, no audit row.
  assert.equal(MutationEnvelopeSchema.parse(s.execute(a, { ...send('explicit'), priority: false })).result.accepted, true);
  assert.equal(count(s, 'SELECT COUNT(*) AS n FROM priority_sends'), 0);
  assert.equal(count(s, 'SELECT COUNT(*) AS n FROM messages WHERE processed_at IS NULL AND priority=0'), 2);
  // The request shape still accepts exactly today's inputs and rejects anything unknown.
  assert.throws(() => s.execute(a, { ...send('unknown'), urgency: 'now' }), { code: 'INVALID_REQUEST' });
  assert.equal(count(s, 'SELECT COUNT(*) AS n FROM messages'), 2);
  // The offer is visible in the generated contract, so a caller can discover it.
  const help = s.execute(a, { op: 'help', for: 'send' });
  assert.ok(Object.hasOwn((help as any).fields, 'priority'));
  assert.ok(Object.hasOwn((help as any).fields, 'reason'));
});

test('a project with no blueprint has canInterrupt false: priority is DENIED, normal mail still works', t => {
  const f = fixture(t), s = f.open(), a = s.bind('human', 'a');
  assert.throws(() => s.execute(a, prioritySend('p1')), { code: 'DENIED' });
  assert.equal(count(s, 'SELECT COUNT(*) AS n FROM messages'), 0);
  assert.equal(MutationEnvelopeSchema.parse(s.execute(a, send('ok'))).result.accepted, true);
});

test('the priority audit is append-only', t => {
  const f = project(t), s = f.open(), a = s.bind('human', 'a');
  MutationEnvelopeSchema.parse(s.execute(a, prioritySend('p1')));
  assert.throws(() => s.database.run("UPDATE priority_sends SET reason='rewritten'"), { message: /immutable priority send/ });
  assert.throws(() => s.database.run('DELETE FROM priority_sends'), { message: /retained priority send audit/ });
  assert.equal(count(s, 'SELECT COUNT(*) AS n FROM priority_sends'), 1);
});
