import test from 'node:test';
import assert from 'node:assert/strict';
import { ensureColumn } from '../src/storage/org/schema.ts';

type Probe = Array<{ name: string }> | 'throw';
const DDL = 'ALTER TABLE provisioned_panes ADD COLUMN release_attempt TEXT';

function stubDatabase(options: { table?: boolean; probes: Probe[] }) {
  let index = 0;
  const execs: string[] = [];
  const db = {
    prepare(sql: string) {
      if (sql.includes('sqlite_master'))
        return { get: () => options.table === false ? undefined : { name: 'provisioned_panes' } };
      return {
        all: () => {
          const next = options.probes[Math.min(index++, options.probes.length - 1)];
          if (next === 'throw') throw new Error('database is locked');
          return next;
        },
      };
    },
    exec: (ddl: string) => {
      execs.push(ddl);
      throw new Error('duplicate column name: release_attempt');
    },
  };
  return { db: db as unknown as Parameters<typeof ensureColumn>[0], execs };
}

test('a losing concurrent ALTER is treated as success', () => {
  const { db, execs } = stubDatabase({ probes: [[], [{ name: 'release_attempt' }]] });
  assert.doesNotThrow(() => ensureColumn(db, 'provisioned_panes', 'release_attempt', DDL));
  assert.deepEqual(execs, [DDL]);
});

test('a failed ALTER that left the column missing is a storage error', () => {
  const { db } = stubDatabase({ probes: [[], []] });
  assert.throws(() => ensureColumn(db, 'provisioned_panes', 'release_attempt', DDL),
    { code: 'STORAGE_UNAVAILABLE', message: /Could not add column provisioned_panes.release_attempt/ });
});

test('an existing column is never altered', () => {
  const { db, execs } = stubDatabase({ probes: [[{ name: 'release_attempt' }]] });
  ensureColumn(db, 'provisioned_panes', 'release_attempt', DDL);
  assert.equal(execs.length, 0);
});

test('a missing table is never altered', () => {
  const { db, execs } = stubDatabase({ table: false, probes: [[]] });
  ensureColumn(db, 'provisioned_panes', 'release_attempt', DDL);
  assert.equal(execs.length, 0);
});

test('a busy re-check still returns a storage error, not a raw SQLite failure', () => {
  const { db } = stubDatabase({ probes: [[], 'throw'] });
  assert.throws(() => ensureColumn(db, 'provisioned_panes', 'release_attempt', DDL),
    { code: 'STORAGE_UNAVAILABLE' });
});
