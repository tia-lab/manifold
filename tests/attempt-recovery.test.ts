import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fixture } from './helpers.ts';
import { releaseAttemptAtRoot } from '../src/storage/releases.ts';

test('same-session adoption refreshes a dead process identity', t => {
  const f = fixture(t), store = f.open();
  t.after(() => store.close());
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  assert.equal(typeof dead, 'number');
  store.database.run(
    'INSERT INTO attempts(id,agent,session,started_at,ended_at,policy_generation,pid,pid_started_at) VALUES(?,?,?,?,NULL,1,?,?)',
    'adopted-attempt', 'human', 'same-session', Date.now() - 1000, dead, null);
  const adopted = store.bind('human', 'same-session');
  const row = store.database.get('SELECT pid FROM attempts WHERE id=?', adopted.attemptId) as { pid?: number };
  assert.equal(Number(row.pid), process.pid);
  assert.equal((store.execute(adopted, { op: 'status' }) as { ok: boolean }).ok, true);
  assert.throws(() => store.bind('human', 'other-session'), { code: 'CONFLICT' });
  store.release(adopted);
});

test('a reloaded session reclaims its own live attempt', t => {
  const f = fixture(t), store = f.open();
  t.after(() => store.close());
  const first = store.bind('human', 'same-session');
  const second = store.bind('human', 'same-session');
  assert.equal(second.attemptId, first.attemptId);
  assert.equal(Number((store.database.get('SELECT COUNT(*) AS n FROM attempts WHERE agent=?', 'human') as { n: number }).n), 1);
  store.release(second);
});

test('a new session reaps only an attempt whose recorded process is dead', t => {
  const f = fixture(t), store = f.open();
  t.after(() => store.close());
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  assert.equal(typeof dead, 'number');
  store.database.run(
    'INSERT INTO attempts(id,agent,session,started_at,ended_at,policy_generation,pid,pid_started_at) VALUES(?,?,?,?,NULL,1,?,?)',
    'old-attempt', 'human', 'old-session', Date.now() - 1000, dead, null);
  const binding = store.bind('human', 'new-session');
  assert.notEqual(binding.attemptId, 'old-attempt');
  const old = store.database.get('SELECT ended_at FROM attempts WHERE id=?', 'old-attempt') as { ended_at?: number };
  assert.equal(typeof old.ended_at, 'number');
  const audit = store.database.get('SELECT released_by,reason FROM releases WHERE agent=? AND attempt=?',
    'human', 'old-attempt') as { released_by?: string; reason?: string };
  assert.equal(audit.released_by, 'startup-reaper');
  assert.match(String(audit.reason), /not alive/);
  store.release(binding);
});

test('raw release recovers a v5 stranded attempt before migration', t => {
  const f = fixture(t), store = f.open();
  const binding = store.bind('human', 'stranded-session');
  store.close();
  const path = join(f.root, '.pi/manifold/state/manifold.sqlite');
  const database = new DatabaseSync(path);
  try {
    database.exec('UPDATE metadata SET version=5');
    database.exec('ALTER TABLE attempts DROP COLUMN pid');
    database.exec('ALTER TABLE attempts DROP COLUMN pid_started_at');
  } finally { database.close(); }
  const released = releaseAttemptAtRoot(f.root, { agentId: 'human', reason: 'pre-migration recovery' });
  assert.equal(released.attempt, binding.attemptId);
  assert.equal(released.replay, false);
  const reopened = f.open();
  const next = reopened.bind('human', 'recovered-session');
  assert.equal(String((reopened.database.get('SELECT version FROM metadata WHERE singleton=1') as any).version), '6');
  reopened.release(next);
  reopened.close();
});

test('an attempt from another live process stays a conflict', t => {
  const f = fixture(t), store = f.open();
  t.after(() => store.close());
  store.bind('human', 'first-session');
  assert.throws(() => store.bind('human', 'second-session'), { code: 'CONFLICT' });
});
