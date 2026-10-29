import test from 'node:test';
import assert from 'node:assert/strict';
import { Attention } from '../src/sessions.ts';

test('idle attention coalesces revisions, never loops on old unread mail', () => {
  const notices: number[] = [];
  const a = new Attention({ isIdle: () => true, notice: n => notices.push(n), status: () => {} });
  a.observe(1); for (let i = 0; i < 100; i++) a.observe(1);
  a.flush(); assert.deepEqual(notices, [1]);
  a.observe(2); a.observe(0); a.observe(2);
  assert.deepEqual(notices, [1, 2]);
});
test('busy notices defer until settled, cancellation wins and explicit resume drains once', () => {
  let idle = false;
  const notices: number[] = [];
  const a = new Attention({ isIdle: () => idle, notice: n => notices.push(n), status: () => {} });
  a.observe(1); a.observe(2); assert.deepEqual(notices, []);
  a.pause(); idle = true; a.flush(); a.observe(3);
  assert.deepEqual(notices, []);
  a.resume(); a.flush(); assert.deepEqual(notices, [3]);
  a.stop(); a.observe(4); a.resume(); a.flush();
  assert.deepEqual(notices, [3]);
});
test('failed attention keeps the pending revision and redelivers after the failure clears', () => {
  let fail = true, attempts = 0;
  const a = new Attention({ isIdle: () => true, notice: () => { attempts++; if (fail) throw new Error('test UI failure'); }, status: () => {} });
  a.observe(1); for (let i = 0; i < 20; i++) a.observe(1);
  assert.equal(attempts, 1); assert.equal(a.state.paused, true);
  assert.equal(a.state.pendingRevision, 1); assert.equal(a.state.announcedRevision, 0);
  fail = false; a.resume(); assert.equal(attempts, 2); assert.equal(a.state.announcedRevision, 1);
});

test('an idle notice retries without waiting for an agent settle', () => {
  let now = 0;
  const notices: number[] = [];
  const a = new Attention({ isIdle: () => true, notice: n => notices.push(n), status: () => {} },
    { clock: () => now });
  a.observe(1);
  assert.deepEqual(notices, [1]);
  now = 1500; a.observe(1);
  assert.deepEqual(notices, [1, 1], 'the pump retries a notice that did not start a turn');
  now = 2000; a.observe(1);
  assert.deepEqual(notices, [1, 1], 'backoff prevents a tight retry loop');
  now = 3500; a.observe(1);
  assert.deepEqual(notices, [1, 1, 1], 'the next retry fires after backoff');
});

test('an idle settle with unread mail re-notifies with backoff', () => {
  let now = 0;
  const notices: number[] = [];
  const a = new Attention({ isIdle: () => true, notice: n => notices.push(n), status: () => {} },
    { clock: () => now });
  a.observe(4);
  assert.deepEqual(notices, [4]);
  now = 1500; a.settle();
  assert.deepEqual(notices, [4, 4], 'settled unread mail is reminded');
  now = 2000; a.settle();
  assert.deepEqual(notices, [4, 4], 'backoff prevents an immediate second reminder');
  now = 3500; a.settle();
  assert.deepEqual(notices, [4, 4, 4], 'the next reminder fires after backoff');
  a.observe(0);
  now = 5000; a.settle();
  assert.deepEqual(notices, [4, 4, 4], 'drained mail stops reminders');
});

test('an idle reminder is suppressed when the live inbox is already drained', () => {
  let now = 0;
  const notices: number[] = [];
  const a = new Attention({
    isIdle: () => true, notice: n => notices.push(n), status: () => {}, hasUnread: () => false,
  }, { clock: () => now });
  a.observe(9);
  now = 1500; a.settle();
  assert.deepEqual(notices, [9]);
});
