import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../src/storage/store.ts';
import { loadActiveConfiguration } from '../src/loader/index.ts';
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

function profile(maxActiveAttempts = 8): Record<string, unknown> {
  return {
    format: 1, humanFacingRole: 'lead',
    roles: { lead: { sendTo: [] }, worker: { sendTo: [] } }, teamIds: ['main'],
    agents: [{ id: 'lead', role: 'lead', team: 'main' }, { id: 'worker', role: 'worker', team: 'main' }],
    maxActiveAttempts,
    connection: { serversEnv: 'MANIFOLD_TEST_NATS', auth: { mode: 'none' } },
  };
}

const SOURCE = { kind: 'git' as const, url: 'file:///tmp/journal-source' };

function usePointer(active: string | null, name = 'main'): any {
  return { format: 1, projectId: 'journal_project', active,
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
    forkAction: 'none', fork: null,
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

test('migrate rollback archives an active-null pointer and restores legacy mode', async t => {
  const root = tempRoot(t);
  const oldPointer = usePointer(null);
  const newPointer = { format: 1, projectId: 'journal_project', active: 'local',
    profiles: { local: { mode: 'fork' } } };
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
  const forkPointer = { format: 1, projectId: 'journal_project', active: 'main',
    profiles: { main: { mode: 'fork' } } };
  writeState(root, oldPointer, oldLock);
  writeBytes(root, '.pi/manifold/fork/main.json', bytes);
  writeJournalExclusive(root, journal({ operation: 'clone', phase: 'prepared', forkAction: 'created',
    fork: { path: '.pi/manifold/fork/main.json', sha256: sha },
    from: { pointer: oldPointer, lock: oldLock }, to: { pointer: forkPointer, lock: null } }));
  const created = await recover(root);
  assert.equal(created.action, 'rollback');
  assert.equal(existsSync(join(root, '.pi/manifold/fork/main.json')), false);

  const existingRoot = tempRoot(t);
  const existingBytes = Buffer.from(JSON.stringify(profile(7)));
  const existingSha = writeCachedProfile(existingRoot, existingBytes);
  writeBytes(existingRoot, '.pi/manifold/fork/main.json', existingBytes);
  writeState(existingRoot, oldPointer, oldLock);
  writeJournalExclusive(existingRoot, journal({ operation: 'remove', phase: 'prepared', forkAction: 'existing',
    fork: { path: '.pi/manifold/fork/main.json', sha256: existingSha },
    from: { pointer: oldPointer, lock: oldLock }, to: { pointer: oldPointer, lock: oldLock } }));
  await recover(existingRoot);
  assert.equal(existsSync(join(existingRoot, '.pi/manifold/fork/main.json')), true);
});

test('journal size is capped at 512 KiB', t => {
  const root = tempRoot(t);
  const huge = { value: 'x'.repeat(520 * 1024) };
  assert.throws(() => writeJournalExclusive(root, journal({ from: { pointer: huge, lock: null } })),
    { code: 'INVALID_REQUEST' });
  assert.equal(existsSync(join(root, '.pi/manifold/journal.json')), false);
});

function legacyProfile(): Record<string, unknown> {
  return {
    version: 1, projectId: 'legacy_project', humanFacingRole: 'lead',
    roles: { lead: { sendTo: [] } }, teams: true, teamIds: ['main'],
    agents: [{ id: 'lead', role: 'lead', team: 'main' }], maxActiveAttempts: 8,
    connection: { serversEnv: 'MANIFOLD_TEST_NATS', auth: { mode: 'none' } },
  };
}

function legacyTeams(root: string): Record<string, unknown> {
  return { version: 1,
    templates: { main: { memberSlots: [{ role: 'lead', count: 1 }], topology: { mode: 'sequential' },
      bounds: { minMembers: 1, maxMembers: 1, maxConcurrentAssignments: 1 },
      acceptedTaskKinds: ['task'], retirePolicy: { mode: 'owner' } } },
    taskKinds: { task: { template: 'main' } },
    caps: { maxTeams: 4, maxMembersPerTeam: 2, maxActiveAssignments: 2, maxClaimsPerAssignment: 2, meshMaxRounds: 2 },
    permissions: { lead: { mayAssign: true, mayDispatch: true, mayCreateTeam: ['main'],
      mayScaleTeam: true, mayRetireTeam: true } },
    launchProfiles: { lead: { kind: 'pi', executable: '/usr/bin/pi', model: 'test-model',
      cwd: root, arguments: [], newTab: false, timeoutMs: 30000 } },
  };
}

function counts(root: string): Record<string, number> {
  const db = new DatabaseSync(join(root, '.pi/manifold/state/manifold.sqlite'), { readOnly: true });
  try {
    const result: Record<string, number> = {};
    for (const table of ['teams', 'team_members', 'tasks', 'assignments', 'claims', 'messages', 'operations', 'assignment_phases']) {
      try { result[table] = Number((db.prepare('SELECT COUNT(*) AS n FROM ' + table).get() as { n: number }).n); }
      catch { result[table] = -1; }
    }
    return result;
  } finally { db.close(); }
}

test('migration preserves history and writes one immutable audit row', async t => {
  const root = tempRoot(t);
  writeJson(root, '.pi/manifold/config.json', legacyProfile());
  writeJson(root, '.pi/manifold/teams.json', legacyTeams(root));
  const configBefore = readFileSync(join(root, '.pi/manifold/config.json'));
  const teamsBefore = readFileSync(join(root, '.pi/manifold/teams.json'));
  const store = new Store(root); store.close();
  const before = counts(root);
  const dbBefore = new DatabaseSync(join(root, '.pi/manifold/state/manifold.sqlite'), { readOnly: true });
  const metadataBefore = dbBefore.prepare('SELECT policy,blueprint FROM metadata WHERE singleton=1').get() as any;
  dbBefore.close();

  const result = await runProfileCommand(root, 'migrate local', { trusted: true, liveBinding: false });
  assert.equal(result.command, 'migrate');
  assert.equal(readJson(root, '.pi/manifold/project.json').active, 'local');
  assert.equal(readJson(root, '.pi/manifold/project.json').profiles.local.mode, 'fork');
  assert.equal(existsSync(join(root, '.pi/manifold/fork/local.json')), true);
  assert.equal(existsSync(join(root, '.pi/manifold/journal.json')), false);
  assert.deepEqual(readFileSync(join(root, '.pi/manifold/config.json')), configBefore);
  assert.deepEqual(readFileSync(join(root, '.pi/manifold/teams.json')), teamsBefore);
  assert.deepEqual(counts(root), before);

  const dbAfter = new DatabaseSync(join(root, '.pi/manifold/state/manifold.sqlite'), { readOnly: true });
  try {
    const metadataAfter = dbAfter.prepare('SELECT policy,blueprint FROM metadata WHERE singleton=1').get() as any;
    assert.notEqual(metadataAfter.policy, metadataBefore.policy);
    assert.equal(metadataAfter.blueprint, metadataBefore.blueprint);
    assert.equal((dbAfter.prepare('SELECT COUNT(*) AS n FROM policy_rebinds').get() as any).n, 1);
  } finally { dbAfter.close(); }

  const loaded = loadActiveConfiguration(root);
  assert.equal(loaded.mode, 'profile');
  assert.equal(loaded.active, 'local');
  assert.equal(loaded.manifest.projectId, 'legacy_project');
});
