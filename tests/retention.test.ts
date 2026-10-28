import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './helpers.ts';
import { pruneMessages } from '../src/storage/retention.ts';

const seed = (store: any, count: number, processed: boolean, tag: string) => {
  const now = Date.now();
  for (let index = 0; index < count; index += 1)
    store.database.run('INSERT INTO messages(id,sender,recipient,conversation,body,created_at,processed_at) ' +
      'VALUES(?,?,?,?,?,?,?)', tag + '-' + index, 'lead1', 'worker1', 'retention', 'body',
      now + index, processed ? now + index : null);
};
const counts = (store: any) => ({
  processed: Number((store.database.get("SELECT COUNT(*) AS n FROM messages WHERE processed_at IS NOT NULL") as any).n),
  unread: Number((store.database.get("SELECT COUNT(*) AS n FROM messages WHERE processed_at IS NULL") as any).n),
});

test('pruning keeps the newest cap of processed messages and every unread one', t => {
  const f = fixture(t), store = f.open();
  seed(store, 1200, true, 'p');
  seed(store, 5, false, 'u');
  const pruned = pruneMessages(store.database, 1000);
  assert.equal(pruned, 200);
  const after = counts(store);
  assert.deepEqual(after, { processed: 1000, unread: 5 });
  // oldest first: the first 200 processed ids are gone, the newest remain
  assert.equal(store.database.get("SELECT id FROM messages WHERE id='p-199'"), undefined);
  assert.equal(store.database.get("SELECT id FROM messages WHERE id='p-200'")!.id, 'p-200');
  store.close();
});

test('unread mail is never pruned, even far above the cap', t => {
  const f = fixture(t), store = f.open();
  seed(store, 1200, false, 'u');
  assert.equal(pruneMessages(store.database, 1000), 0);
  assert.deepEqual(counts(store), { processed: 0, unread: 1200 });
  store.close();
});

test('opening a store prunes the table back to the configured cap', t => {
  const f = fixture(t);
  f.limits.maxStoredMessages = 1000;
  f.save();
  const first = f.open();
  seed(first, 1100, true, 'p');
  first.close();
  const second = f.open();
  assert.equal(counts(second).processed, 1000);
  second.close();
});

test('a processed message is pruned with its receipt; unread receipts are retained', t => {
  const f = fixture(t), store = f.open();
  seed(store, 1, true, 'p');
  seed(store, 1, false, 'u');
  for (const [request, message] of [['op-p', 'p-0'], ['op-u', 'u-0']])
    store.database.run("INSERT INTO operations(actor,request_id,digest,message_id,result) VALUES('lead1',?,?,?,?)",
      request, 'digest', message, '{}');
  pruneMessages(store.database, 0);
  assert.equal(store.database.get("SELECT id FROM messages WHERE id='p-0'"), undefined);
  assert.equal(store.database.get("SELECT request_id FROM operations WHERE request_id='op-p'"), undefined);
  assert.equal(store.database.get("SELECT id FROM messages WHERE id='u-0'")!.id, 'u-0');
  assert.equal(store.database.get("SELECT request_id FROM operations WHERE request_id='op-u'")!.request_id, 'op-u');
  // The triggers still forbid deleting unread mail or its receipt.
  assert.throws(() => store.database.run("DELETE FROM operations WHERE request_id='op-u'"), /retained operation receipt/);
  assert.throws(() => store.database.run("DELETE FROM messages WHERE id='u-0'"), /retained unread message/);
  store.close();
});

test('pruning is idempotent', t => {
  const f = fixture(t), store = f.open();
  seed(store, 1050, true, 'p');
  assert.equal(pruneMessages(store.database, 1000), 50);
  assert.equal(pruneMessages(store.database, 1000), 0);
  store.close();
});
