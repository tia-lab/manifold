import test from 'node:test';
import assert from 'node:assert/strict';
import { ensureColumn } from '../src/storage/org/schema.ts';

function stubDatabase(results: Array<Array<{ name: string }>>) {
  let index = 0;
  const execs: string[] = [];
  const db = {
    prepare(sql: string) {
      if (sql.includes('sqlite_master')) return { get: () => ({ name: 'provisioned_panes' }) };
      return { all: () => results[Math.min(index++, results.length - 1)] };
    },
    exec: (ddl: string) => {
      execs.push(ddl);
      throw new Error('duplicate column name: release_attempt');
    },
  };
  return { db: db as unknown as Parameters<typeof ensureColumn>[0], execs };
}

test('a losing concurrent ALTER is treated as success', () => {
  const { db, execs } = stubDatabase([[], [{ name: 'release_attempt' }]]);
  assert.doesNotThrow(() => ensureColumn(db, 'provisioned_panes', 'release_attempt', 'ALTER TABLE x ADD COLUMN y TEXT'));
  assert.equal(execs.length, 1);
});

test('a failed ALTER that left the column missing is a storage error', () => {
  const { db } = stubDatabase([[], []]);
  assert.throws(() => ensureColumn(db, 'provisioned_panes', 'release_attempt', 'ALTER TABLE x ADD COLUMN y TEXT'),
    { code: 'STORAGE_UNAVAILABLE', message: /Could not add column provisioned_panes.release_attempt/ });
});

test('an existing column is never altered', () => {
  const { db, execs } = stubDatabase([[{ name: 'release_attempt' }]]);
  ensureColumn(db, 'provisioned_panes', 'release_attempt', 'ALTER TABLE x ADD COLUMN y TEXT');
  assert.equal(execs.length, 0);
});
