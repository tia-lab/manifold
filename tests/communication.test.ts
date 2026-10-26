import test from 'node:test';
import assert from 'node:assert/strict';
import { MessagePageSchema, MutationEnvelopeSchema } from '../src/types/protocol.ts';
import { ManifoldError } from '../src/errors.ts';
import { INBOX_QUERY, OUTBOX_QUERY } from '../src/storage/schema.ts';
import { fixture, send } from './helpers.ts';

test('offline acceptance, stable/conflicting retry, observation, explicit ACK and retained history', t => {
  const f = fixture(t), sender = f.open(), a = sender.bind('human', 'sender');
  const original = MutationEnvelopeSchema.parse(sender.execute(a, send('one')));
  assert.deepEqual(original.delivery, { publishedAt: null, observedAt: null, processedAt: null });
  assert.deepEqual(MutationEnvelopeSchema.parse(sender.execute(a, send('one'))).result, original.result);
  assert.throws(() => sender.execute(a, send('one', 'worker', 'changed')), { code: 'CONFLICT' });
  const receiver = f.open(), b = receiver.bind('worker', 'receiver');
  const page = () => MessagePageSchema.parse(receiver.execute(b, { op: 'inbox' }));
  assert.equal(page().items.length, 1);
  assert.equal(page().items[0].processedAt, null);
  assert.equal(receiver.observe(b), original.result.sequence);
  assert.ok(page().items[0].observedAt);
  assert.equal(page().items[0].processedAt, null);
  assert.throws(() => sender.execute(a, { op: 'ack', requestId: 'bad', messageId: original.result.messageId }), { code: 'DENIED' });
  const ack = { op: 'ack', requestId: 'processed', messageId: original.result.messageId };
  const processed = MutationEnvelopeSchema.parse(receiver.execute(b, ack));
  assert.deepEqual(MutationEnvelopeSchema.parse(receiver.execute(b, ack)).result, processed.result);
  assert.equal(page().items.length, 0);
  assert.equal(MessagePageSchema.parse(receiver.execute(b, { op: 'history' })).items.length, 1);
  assert.deepEqual(MutationEnvelopeSchema.parse(sender.execute(a, send('one'))).result, original.result);
  assert.equal(sender.outbox(a).length, 0); // processed locally is not fabricated publication
});

test('strict schemas, serialized UTF-8 limit, directed and foreign-team denial before effects', t => {
  const f = fixture(t);
  f.manifest.roles.owner.sendTo[0].scope = 'same-team';
  f.manifest.teamIds.push('other');
  f.manifest.agents.push({ id: 'outsider', role: 'worker', team: 'other' }); f.save();
  const s = f.open(), a = s.bind('human', 'a');
  for (const input of [ { ...send('forged'), sender: 'worker' }, send('missing', 'foreign'),
    send('cross-team', 'outsider'), send('bytes', 'worker', '💥'.repeat(17000)), { op: 'create' } ]) {
    assert.throws(() => s.execute(a, input));
  }
  assert.equal(s.database.get('SELECT COUNT(*) AS n FROM messages')!.n, 0);
  assert.equal(s.database.get('SELECT COUNT(*) AS n FROM operations')!.n, 0);
});

test('full queue preserves exact retry and permits independent ACK drain', t => {
  const f = fixture(t), s = f.open(), a = s.bind('human', 'a'), b = s.bind('worker', 'b');
  let first = '';
  for (let i = 0; i < 64; i++) {
    const result = MutationEnvelopeSchema.parse(s.execute(a, send('fill-' + i)));
    if (!i) first = result.result.messageId;
  }
  assert.throws(() => s.execute(a, send('overflow')), { code: 'LIMIT' });
  assert.equal(MutationEnvelopeSchema.parse(s.execute(a, send('fill-0'))).result.messageId, first);
  s.execute(b, { op: 'ack', requestId: 'drain', messageId: first });
  assert.equal(MutationEnvelopeSchema.parse(s.execute(a, send('overflow'))).result.accepted, true);
  assert.equal(s.database.get('SELECT COUNT(*) AS n FROM messages WHERE processed_at IS NULL')!.n, 64);
});

test('message and operation receipt roll back atomically on storage rejection', t => {
  const f = fixture(t), s = f.open(), a = s.bind('human', 'a');
  s.database.db.exec("CREATE TRIGGER reject_receipt BEFORE INSERT ON operations BEGIN SELECT RAISE(ABORT,'test storage rejection'); END");
  assert.throws(() => s.execute(a, send('retry')), ManifoldError);
  assert.equal(s.database.get('SELECT COUNT(*) AS n FROM messages')!.n, 0);
  assert.equal(s.database.get('SELECT COUNT(*) AS n FROM operations')!.n, 0);
  s.database.db.exec('DROP TRIGGER reject_receipt');
  assert.equal(MutationEnvelopeSchema.parse(s.execute(a, send('retry'))).result.accepted, true);
});

test('reopen retains intent/receipt; exact old binding must be reconciled, never stolen', t => {
  const f = fixture(t), original = f.open(), a = original.bind('human', 'a');
  const sent = MutationEnvelopeSchema.parse(original.execute(a, send('recover'))).result;
  original.close();
  const s = f.open();
  assert.throws(() => s.bind('human', 'replacement'), { code: 'CONFLICT' });
  // Test operator knows the original connection/process is closed.
  s.release(a); s.release(a);
  const next = s.bind('human', 'replacement');
  assert.equal(s.outbox(next)[0].id, sent.messageId);
  assert.deepEqual(MutationEnvelopeSchema.parse(s.execute(next, send('recover'))).result, sent);
  assert.throws(() => s.execute(a, { op: 'status' }), { code: 'STALE_ATTEMPT' });
  f.manifest.maxActiveAttempts = 7; f.save();
  assert.throws(() => s.execute(next, send('stale')), { code: 'STALE_POLICY' });
});

test('malformed retained receipt cannot be treated as invalid input or reaccepted', t => {
  const f = fixture(t), s = f.open(), a = s.bind('human', 'a');
  s.execute(a, send('retained'));
  s.database.db.exec("DROP TRIGGER immutable_receipts; UPDATE operations SET result='corrupt-json'");
  assert.throws(() => s.execute(a, send('retained')), { code: 'STORAGE_UNAVAILABLE' });
  assert.equal(s.database.get('SELECT COUNT(*) AS n FROM messages')!.n, 1);
});

test('post-commit metadata failure returns the accepted reference, not a false rejection', t => {
  const f = fixture(t), s = f.open(), a = s.bind('human', 'a');
  const get = s.database.get.bind(s.database);
  s.database.get = (...args: Parameters<typeof get>) => {
    if (args[0].startsWith('SELECT published_at,observed_at')) throw new Error('injected post-commit read failure');
    return get(...args);
  };
  const accepted = MutationEnvelopeSchema.parse(s.execute(a, send('committed')));
  assert.equal(accepted.result.accepted, true); assert.deepEqual(accepted.delivery, { unavailable: true });
  s.database.get = get;
  assert.deepEqual(MutationEnvelopeSchema.parse(s.execute(a, send('committed'))).result, accepted.result);
  assert.equal(s.database.get('SELECT COUNT(*) AS n FROM messages')!.n, 1);
});

test('WAL/FULL/foreign keys and bounded pending/history query plans', t => {
  const f = fixture(t), s = f.open(), a = s.bind('human', 'a'), b = s.bind('worker', 'b');
  for (let i = 0; i < 100; i++) {
    const id = MutationEnvelopeSchema.parse(s.execute(a, send('history-' + i))).result.messageId;
    s.execute(b, { op: 'ack', requestId: 'ack-' + i, messageId: id });
  }
  assert.equal(s.database.get('PRAGMA journal_mode')!.journal_mode, 'wal');
  assert.equal(s.database.get('PRAGMA synchronous')!.synchronous, 2);
  assert.equal(s.database.get('PRAGMA foreign_keys')!.foreign_keys, 1);
  assert.match(JSON.stringify(s.database.all('EXPLAIN QUERY PLAN ' + INBOX_QUERY, 'worker', 0, 20)), /inbox_pending/);
  assert.match(JSON.stringify(s.database.all('EXPLAIN QUERY PLAN ' + OUTBOX_QUERY, 'human')), /outbox_pending/);
  const page = MessagePageSchema.parse(s.execute(b, { op: 'history', limit: 50 }));
  assert.equal(page.items.length, 50); assert.equal(page.next, 50);
  assert.equal(MessagePageSchema.parse(s.execute(b, { op: 'history', after: page.next })).items[0].sequence, 51);
});
