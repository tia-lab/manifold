import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/storage/store.ts';
import { fixture, send } from './helpers.ts';

const SOURCE = { kind: 'url', url: 'https://profiles.example.test' };

function tempRoot(t: { after(fn: () => void): void }): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'manifold-guard-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function writeBytes(root: string, relative: string, bytes: Buffer): void {
  const path = join(root, relative);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, bytes);
}

function writeJson(root: string, relative: string, value: unknown): void {
  writeBytes(root, relative, Buffer.from(JSON.stringify(value), 'utf8'));
}

function readJson(root: string, relative: string): any {
  return JSON.parse(readFileSync(join(root, relative), 'utf8'));
}

function statusOf(store: Store, binding: ReturnType<Store['bind']>): { projectId: string } {
  const result = store.execute(binding, { op: 'status' });
  if (!('projectId' in result) || typeof result.projectId !== 'string') {
    assert.fail('Expected a status result.');
  }
  return { projectId: result.projectId };
}

function accepted(store: Store, binding: ReturnType<Store['bind']>, request: unknown): boolean {
  const result = store.execute(binding, request);
  if (!('result' in result) || !result.result || !('accepted' in result.result)) {
    assert.fail('Expected a mutation result.');
  }
  return result.result.accepted;
}

function baseProfile(): any {
  return {
    format: 1,
    humanFacingRole: 'lead',
    roles: { lead: { sendTo: [] }, worker: { sendTo: [] } },
    teamIds: ['main'],
    agents: [
      { id: 'lead', role: 'lead', team: 'main' },
      { id: 'worker', role: 'worker', team: 'main' },
    ],
    connection: { serversEnv: 'MANIFOLD_TEST_NATS', auth: { mode: 'none' } },
    teams: {
      templates: {
        main: {
          memberSlots: [{ role: 'lead', count: 1 }],
          topology: { mode: 'sequential' },
          bounds: { minMembers: 1, maxMembers: 1, maxConcurrentAssignments: 1 },
          acceptedTaskKinds: ['task'],
          retirePolicy: { mode: 'owner' },
        },
      },
      taskKinds: { task: { template: 'main' } },
      permissions: {
        lead: { mayAssign: true, mayDispatch: true, compose: { templates: ['main'] }, scale: { templates: ['main'], scope: 'all' }, retireOwn: 'all' },
        worker: {},
      },
    },
  };
}

function profile(change?: (value: any) => void): any {
  const value = structuredClone(baseProfile());
  change?.(value);
  return value;
}

function writeProfile(root: string, value: any): void {
  const bytes = Buffer.from(JSON.stringify(value), 'utf8');
  const digest = sha256(bytes);
  writeBytes(root, '.pi/manifold/cache/profiles/' + digest + '.json', bytes);
  writeJson(root, '.pi/manifold/project.json', {
    format: 1, projectId: 'profile_project', active: 'main',
    limits: { maxActiveAttempts: 8, reservedAttempts: 1 },
    profiles: { main: { mode: 'use', source: SOURCE, version: 'v1' } },
  });
  writeJson(root, '.pi/manifold/lock.json', {
    format: 1,
    profiles: { main: {
      source: SOURCE, version: 'v1',
      resolved: { commit: null, sha256: digest, bytes: bytes.length },
      fetchedAt: 1,
    } },
  });
}

function addInactiveDrift(root: string): void {
  const pointer = readJson(root, '.pi/manifold/project.json');
  pointer.profiles.solo = { mode: 'use', source: SOURCE, version: 'v2' };
  writeJson(root, '.pi/manifold/project.json', pointer);
  const lock = readJson(root, '.pi/manifold/lock.json');
  lock.profiles.solo = { ...lock.profiles.main, version: 'v3' };
  writeJson(root, '.pi/manifold/lock.json', lock);
  writeJson(root, '.pi/manifold/journal.json', { format: 1, affectsActive: false });
}

function writeClone(root: string, value: any): void {
  const bytes = Buffer.from(JSON.stringify(value), 'utf8');
  writeBytes(root, '.pi/manifold/profiles/local.json', bytes);
  writeJson(root, '.pi/manifold/project.json', {
    format: 1, projectId: 'profile_project', active: 'local',
    limits: { maxActiveAttempts: 8, reservedAttempts: 1 },
    profiles: { local: { mode: 'clone' } },
  });
  try { rmSync(join(root, '.pi/manifold/lock.json')); } catch { /* absent is valid for clone */ }
}

test('legacy Store still binds and routes after loader integration', t => {
  const f = fixture(t);
  const store = f.open();
  const binding = store.bind('human', 'session-legacy');
  assert.equal(statusOf(store, binding).projectId, f.manifest.projectId);
  assert.equal(accepted(store, binding, send('guard-legacy-send', 'worker', 'hello')), true);
});

test('profile Store activates from loader and detects active policy changes', t => {
  const root = tempRoot(t);
  writeProfile(root, profile());
  const store = new Store(root);
  t.after(() => store.close());
  const binding = store.bind('lead', 'session-policy');
  assert.equal(statusOf(store, binding).projectId, 'profile_project');
  assert.doesNotThrow(() => store.org.assertCurrent());

  writeProfile(root, profile(value => { value.teamIds = [...value.teamIds, 'extra']; }));
  assert.throws(() => store.execute(binding, { op: 'status' }), { code: 'STALE_POLICY' });
  assert.throws(() => store.org.assertCurrent(), { code: 'STALE_POLICY' });
});

test('profile Store detects blueprint-only changes', t => {
  const root = tempRoot(t);
  writeProfile(root, profile());
  const store = new Store(root);
  t.after(() => store.close());
  const binding = store.bind('lead', 'session-blueprint');
  assert.doesNotThrow(() => store.org.assertCurrent());

  writeProfile(root, profile(value => { value.teams.permissions.worker = { mayAssign: true }; }));
  assert.throws(() => store.execute(binding, { op: 'status' }), { code: 'STALE_POLICY' });
  assert.throws(() => store.org.assertCurrent(), { code: 'STALE_POLICY' });
});

test('profile Store detects clone edits', t => {
  const root = tempRoot(t);
  writeClone(root, profile());
  const store = new Store(root);
  t.after(() => store.close());
  const binding = store.bind('lead', 'session-clone');
  assert.doesNotThrow(() => store.org.assertCurrent());

  writeClone(root, profile(value => { value.teamIds = [...value.teamIds, 'extra']; }));
  assert.throws(() => store.execute(binding, { op: 'status' }), { code: 'STALE_POLICY' });
  assert.throws(() => store.org.assertCurrent(), { code: 'STALE_POLICY' });
});

test('inactive-write journal tolerates inactive drift but active changes still fail', t => {
  const root = tempRoot(t);
  writeProfile(root, profile());
  const store = new Store(root);
  t.after(() => store.close());
  const binding = store.bind('lead', 'session-inactive');

  addInactiveDrift(root);
  assert.equal(statusOf(store, binding).projectId, 'profile_project');
  assert.doesNotThrow(() => store.org.assertCurrent());

  writeProfile(root, profile(value => { value.teamIds = [...value.teamIds, 'extra']; }));
  assert.throws(() => store.execute(binding, { op: 'status' }), { code: 'STALE_POLICY' });
});

test('without a journal the full catalog stays strict', t => {
  const root = tempRoot(t);
  writeProfile(root, profile());
  const store = new Store(root);
  t.after(() => store.close());
  const binding = store.bind('lead', 'session-strict');

  addInactiveDrift(root);
  rmSync(join(root, '.pi/manifold/journal.json'));
  assert.throws(() => store.execute(binding, { op: 'status' }), { code: 'STORAGE_UNAVAILABLE' });
  assert.throws(() => store.org.assertCurrent(), { code: 'STORAGE_UNAVAILABLE' });
});
