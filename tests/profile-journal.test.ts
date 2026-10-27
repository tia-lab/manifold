import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { writeCachedProfile } from '../src/loader/cache.ts';
import { JournalSchema, writeJournalExclusive } from '../src/loader/commands/journal.ts';
import type { Journal } from '../src/loader/commands/journal.ts';
import { runProfileCommand } from '../src/loader/commands/runner.ts';

function tempRoot(t: { after(fn: () => void): void }): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'manifold-journal-')));
  mkdirSync(join(root, '.pi/manifold'), { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function writeBytes(root: string, relative: string, bytes: Buffer): void {
  const path = join(root, relative);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
}

function writeJson(root: string, relative: string, value: unknown): void {
  writeBytes(root, relative, Buffer.from(JSON.stringify(value), 'utf8'));
}

function readJson(root: string, relative: string): any {
  return JSON.parse(readFileSync(join(root, relative), 'utf8'));
}

function profile(): Record<string, unknown> {
  return {
    format: 1, humanFacingRole: 'lead',
    roles: { lead: { sendTo: [] }, worker: { sendTo: [] } }, teamIds: ['main'],
    agents: [{ id: 'lead', role: 'lead', team: 'main' }, { id: 'worker', role: 'worker', team: 'main' }],
    connection: { serversEnv: 'MANIFOLD_TEST_NATS', auth: { mode: 'none' } },
  };
}

const SOURCE = { kind: 'git' as const, url: 'file:///tmp/journal-source' };

function usePointer(active: string | null, name = 'main'): any {
  return { format: 1, projectId: 'journal_project', limits: { maxActiveAttempts: 8, reservedAttempts: 1 }, active,
    profiles: { [name]: { mode: 'use', source: SOURCE, version: 'v1' } } };
}

function useLock(sha: string, bytes: number, version = 'v1'): any {
  return { format: 1, profiles: { main: { source: SOURCE, version,
    resolved: { commit: 'b'.repeat(40), sha256: sha, bytes }, fetchedAt: 1 } } };
}

function writeState(root: string, pointer: any, lock: any): void {
  if (pointer === null) rmSync(join(root, '.pi/manifold/project.json'), { force: true });
  else writeJson(root, '.pi/manifold/project.json', pointer);
  if (lock === null) rmSync(join(root, '.pi/manifold/lock.json'), { force: true });
  else writeJson(root, '.pi/manifold/lock.json', lock);
}

function journal(overrides: Partial<Journal>): Journal {
  return JournalSchema.parse({
    format: 1, operation: 'use', phase: 'prepared', affectsActive: true, reason: 'test',
    token: 'a'.repeat(32),
    from: { pointer: null, lock: null }, to: { pointer: null, lock: null },
    cloneAction: 'none', clone: null,
    rebind: { needed: false, fromPolicy: '', fromBlueprint: '', toPolicy: '', toBlueprint: '' },
    startedAt: 1, ...overrides,
  });
}

async function recover(root: string): Promise<any> {
  return runProfileCommand(root, 'recover', { trusted: true });
}

test('prepared journal rolls back interrupted files', async t => {
  const root = tempRoot(t);
  const sha = writeCachedProfile(root, Buffer.from(JSON.stringify(profile())));
  const oldPointer = usePointer('main');
  const oldLock = useLock(sha, Buffer.byteLength(JSON.stringify(profile())));
  const newPointer = { ...oldPointer, active: null };
  writeState(root, oldPointer, oldLock);
  writeJson(root, '.pi/manifold/project.json', newPointer); // simulate crash after pointer write
  writeJournalExclusive(root, journal({ from: { pointer: oldPointer, lock: oldLock },
    to: { pointer: newPointer, lock: oldLock } }));
  const result = await recover(root);
  assert.equal(result.action, 'rollback');
  assert.equal(readJson(root, '.pi/manifold/project.json').active, 'main');
  assert.equal(readJson(root, '.pi/manifold/lock.json').profiles.main.resolved.sha256, sha);
  assert.equal(existsSync(join(root, '.pi/manifold/journal.json')), false);
});

test('committed journal converges forward and missing journal is a no-op', async t => {
  const root = tempRoot(t);
  const sha = writeCachedProfile(root, Buffer.from(JSON.stringify(profile())));
  const oldPointer = usePointer('main');
  const oldLock = useLock(sha, Buffer.byteLength(JSON.stringify(profile())));
  const newPointer = { ...oldPointer, active: null };
  writeState(root, oldPointer, oldLock);
  writeJournalExclusive(root, journal({ phase: 'committed', from: { pointer: oldPointer, lock: oldLock },
    to: { pointer: newPointer, lock: oldLock } }));
  const result = await recover(root);
  assert.equal(result.action, 'forward');
  assert.equal(readJson(root, '.pi/manifold/project.json').active, null);
  assert.equal(existsSync(join(root, '.pi/manifold/journal.json')), false);
  const none = await recover(root);
  assert.equal(none.action, 'none');
});

test('a pending journal blocks mutations until recover', async t => {
  const root = tempRoot(t);
  const sha = writeCachedProfile(root, Buffer.from(JSON.stringify(profile())));
  const pointer = usePointer('main');
  const lock = useLock(sha, Buffer.byteLength(JSON.stringify(profile())));
  writeState(root, pointer, lock);
  writeJournalExclusive(root, journal({ from: { pointer, lock }, to: { pointer, lock } }));
  await assert.rejects(() => runProfileCommand(root, 'switch main', { trusted: true }), { code: 'CONFLICT' });
  await recover(root);
  assert.equal(existsSync(join(root, '.pi/manifold/journal.json')), false);
});

test('migrate rollback archives an active-null pointer without restoring it', async t => {
  const root = tempRoot(t);
  const oldPointer = usePointer(null);
  const newPointer = { format: 1, projectId: 'journal_project', limits: { maxActiveAttempts: 8, reservedAttempts: 1 }, active: 'local',
    profiles: { local: { mode: 'clone' } } };
  writeState(root, oldPointer, null);
  writeJson(root, '.pi/manifold/project.json', newPointer);
  const entry = journal({ operation: 'migrate', phase: 'prepared',
    from: { pointer: oldPointer, lock: null }, to: { pointer: newPointer, lock: null } });
  writeJournalExclusive(root, entry);
  const result = await recover(root);
  assert.equal(result.action, 'rollback');
  assert.equal(existsSync(join(root, '.pi/manifold/project.json')), false);
  const archived = join(root, '.pi/manifold/cache/rollback/project.json.' + entry.token);
  assert.equal(existsSync(archived), true);
  assert.deepEqual(JSON.parse(readFileSync(archived, 'utf8')), oldPointer);
});

test('created clone rolls back; existing clone is never deleted', async t => {
  const root = tempRoot(t);
  const bytes = Buffer.from(JSON.stringify(profile()));
  const sha = writeCachedProfile(root, bytes);
  const oldPointer = usePointer('main');
  const oldLock = useLock(sha, bytes.length);
  const clonePointer = { format: 1, projectId: 'journal_project', active: 'main',
    profiles: { main: { mode: 'clone' } } };
  writeState(root, oldPointer, oldLock);
  writeBytes(root, '.pi/manifold/profiles/main.json', bytes);
  writeJournalExclusive(root, journal({ operation: 'clone', phase: 'prepared', cloneAction: 'created',
    clone: { path: '.pi/manifold/profiles/main.json', sha256: sha },
    from: { pointer: oldPointer, lock: oldLock }, to: { pointer: clonePointer, lock: null } }));
  const created = await recover(root);
  assert.equal(created.action, 'rollback');
  assert.equal(existsSync(join(root, '.pi/manifold/profiles/main.json')), false);

  const existingRoot = tempRoot(t);
  const existingBytes = Buffer.from(JSON.stringify({ ...profile(), teamIds: ['main', 'other'] }));
  const existingSha = writeCachedProfile(existingRoot, existingBytes);
  writeBytes(existingRoot, '.pi/manifold/profiles/main.json', existingBytes);
  writeState(existingRoot, oldPointer, oldLock);
  writeJournalExclusive(existingRoot, journal({ operation: 'remove', phase: 'prepared', cloneAction: 'existing',
    clone: { path: '.pi/manifold/profiles/main.json', sha256: existingSha },
    from: { pointer: oldPointer, lock: oldLock }, to: { pointer: oldPointer, lock: oldLock } }));
  await recover(existingRoot);
  assert.equal(existsSync(join(existingRoot, '.pi/manifold/profiles/main.json')), true);
});

test('journal size is capped at 512 KiB', t => {
  const root = tempRoot(t);
  const huge = { value: 'x'.repeat(520 * 1024) };
  assert.throws(() => writeJournalExclusive(root, journal({ from: { pointer: huge, lock: null } })),
    { code: 'INVALID_REQUEST' });
  assert.equal(existsSync(join(root, '.pi/manifold/journal.json')), false);
});
