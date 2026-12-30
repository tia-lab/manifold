import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fixture } from './helpers.ts';

const STATE = '.pi/manifold/state/manifold.sqlite';

test('opening a store writes nothing once the owner role is adopted', t => {
  const f = fixture(t);
  const first = f.open();
  first.close();
  const guard = new DatabaseSync(join(f.root, STATE), { timeout: 5000 });
  guard.exec("CREATE TRIGGER no_metadata_write BEFORE UPDATE ON metadata " +
    "BEGIN SELECT RAISE(ABORT,'metadata is written on every store open'); END");
  guard.close();
  // A no-op adoption used to open a write transaction on every activation, blocking
  // behind (and losing to) any concurrent writer.
  const again = f.open();
  again.close();
  const check = new DatabaseSync(join(f.root, STATE), { timeout: 5000 });
  assert.equal(String((check.prepare('SELECT human_role FROM metadata WHERE singleton=1').get() as any).human_role),
    f.manifest.humanFacingRole);
  check.close();
});

test('a store adopts the running role only while it is unrecorded', t => {
  const f = fixture(t);
  const first = f.open();
  first.database.run("UPDATE metadata SET human_role='' WHERE singleton=1");
  first.close();
  const second = f.open();
  assert.equal(String((second.database.get('SELECT human_role FROM metadata WHERE singleton=1') as any).human_role),
    f.manifest.humanFacingRole);
  second.close();
});

test('opening an existing store does not wait behind a concurrent writer', t => {
  const f = fixture(t);
  f.open().close();
  const writer = new DatabaseSync(join(f.root, STATE), { timeout: 5000 });
  writer.exec('BEGIN IMMEDIATE');
  try {
    const started = performance.now();
    f.open().close();
    // The busy timeout is 5 seconds; any write on open would spend all of it here.
    assert.ok(performance.now() - started < 4000, 'open waited for the write lock');
  } finally { writer.exec('ROLLBACK'); writer.close(); }
});
