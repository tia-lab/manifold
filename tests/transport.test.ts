import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { connect } from '@nats-io/transport-node';
import { NotificationPump } from '../src/transport.ts';
import { HintSchema, MessagePageSchema, MutationEnvelopeSchema } from '../src/types/protocol.ts';
import { fixture, send } from './helpers.ts';
import type { TransportState } from '../src/types/storage.ts';

async function until(check: () => boolean) {
  const deadline = Date.now() + 6000;
  while (!check()) { assert.ok(Date.now() < deadline, 'bounded transport wait expired'); await sleep(25); }
}

test('real Core NATS hint/flush, SQLite observation, duplicate hints and owned cleanup',
  { skip: !process.env.MANIFOLD_TEST_NATS, timeout: 15000 }, async t => {
    const f = fixture(t), s = f.open(), a = s.bind('human', 'sender');
    const result = MutationEnvelopeSchema.parse(s.execute(a, send('live', 'worker', 'peer-body'))).result;
    const nc = await connect({ servers: process.env.MANIFOLD_TEST_NATS!, timeout: 2000, maxReconnectAttempts: 0 });
    const subject = `manifold.v1.${f.manifest.projectId}.worker.inbox`;
    const hints: unknown[] = [];
    nc.subscribe(subject, { callback: (error, message) => { if (!error) hints.push(JSON.parse(new TextDecoder().decode(message.data))); } });
    await nc.flush();
    const received = f.open(), b = received.bind('worker', 'receiver');
    const revisions: number[] = [];
    const states: TransportState[] = [];
    const sender = new NotificationPump(s, a, () => {}, undefined, () => states.push(sender.state));
    const receiver = new NotificationPump(received, b, n => revisions.push(n));
    try {
      sender.start(); receiver.start();
      await until(() => hints.length > 0 && s.outbox(a).length === 0 && revisions.includes(result.sequence));
      assert.deepEqual(HintSchema.parse(hints[0]), { messageId: result.messageId, sequence: result.sequence });
      assert.equal(JSON.stringify(hints).includes('peer-body'), false);
      const page = MessagePageSchema.parse(received.execute(b, { op: 'inbox' }));
      assert.equal(page.items[0].body, 'peer-body'); assert.ok(page.items[0].publishedAt);
      assert.ok(page.items[0].observedAt); assert.equal(page.items[0].processedAt, null);
      nc.publish(subject, new TextEncoder().encode(JSON.stringify(hints[0]))); await nc.flush();
      await sleep(100);
      assert.equal(s.database.get('SELECT COUNT(*) AS n FROM messages')!.n, 1);
      received.execute(b, { op: 'ack', requestId: 'processed', messageId: result.messageId });
      assert.equal(MessagePageSchema.parse(received.execute(b, { op: 'inbox' })).items.length, 0);
      assert.equal(sender.state, 'connected');
      assert.ok(states.includes('connected'));
    } finally { await sender.stop(); await receiver.stop(); await sender.stop(); await receiver.stop(); await nc.close(); }
    assert.equal(sender.state, 'stopped'); assert.throws(() => sender.start(), { code: 'CONFLICT' });
  });
