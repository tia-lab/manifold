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
