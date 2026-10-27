import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fixture } from './helpers.ts';

const STATE = '.pi/manifold/state/manifold.sqlite';

test('three concurrent first opens on a database missing the release column all succeed', async t => {
  const f = fixture(t);
  f.open().close();
  const database = new DatabaseSync(join(f.root, STATE));
  database.exec('ALTER TABLE provisioned_panes DROP COLUMN release_attempt');
  database.close();
  const script = join(f.root, 'open-store.mts');
  writeFileSync(script,
    'import { Store } from ' + JSON.stringify(join(process.cwd(), 'src/storage/store.ts')) + ';\n' +
    'const store = new Store(process.argv[2]);\nstore.close();\n');
  const codes = await Promise.all(Array.from({ length: 3 }, () => new Promise<number>(resolve => {
    const child = spawn(process.execPath, [script, f.root], { cwd: process.cwd(), stdio: 'ignore' });
    child.on('exit', code => resolve(code ?? 1));
    child.on('error', () => resolve(1));
  })));
  assert.deepEqual(codes, [0, 0, 0]);
  const check = new DatabaseSync(join(f.root, STATE));
  const columns = (check.prepare('PRAGMA table_info(provisioned_panes)').all() as Array<{ name: string }>).map(c => c.name);
  check.close();
  assert.equal(columns.includes('release_attempt'), true);
});
