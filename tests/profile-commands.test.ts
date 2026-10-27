import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../src/storage/store.ts';
import { PROFILE_COMMANDS, PROFILE_HELP, registerProfileCommand } from '../src/loader/commands/index.ts';
import { runProfileCommand } from '../src/loader/commands/runner.ts';
import { writeCachedProfile } from '../src/loader/cache.ts';

function tempRoot(t: { after(fn: () => void): void }): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'manifold-commands-')));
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

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }).trim();
}

function profile(overrides: Record<string, unknown> = {}): Record<string, unknown> {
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
    ...overrides,
  };
}

const SOURCE = { kind: 'git' as const, url: 'file:///tmp/initial-profile-source' };

function writeInitial(root: string, name = 'base', value = profile(), active: string | null = null): void {
  const bytes = Buffer.from(JSON.stringify(value), 'utf8');
  const sha = writeCachedProfile(root, bytes);
  writeJson(root, '.pi/manifold/project.json', { format: 1, projectId: 'profile_project', active,
    limits: { maxActiveAttempts: 8, reservedAttempts: 1 },
    profiles: { [name]: { mode: 'use', source: SOURCE, version: 'v1' } } });
  writeJson(root, '.pi/manifold/lock.json', { format: 1, profiles: { [name]: {
    source: SOURCE, version: 'v1',
    resolved: { commit: 'a'.repeat(40), sha256: sha, bytes: bytes.length }, fetchedAt: 1,
  } } });
}

function makeRepo(root: string) {
  const repo = join(root, 'source');
  mkdirSync(join(repo, 'manifold/eng'), { recursive: true });
  git(repo, ['init', '-q', '-b', 'main']);
  git(repo, ['config', 'user.email', 'test@example.test']);
  git(repo, ['config', 'user.name', 'Test']);
  const commit = (value: Record<string, unknown>, tag: string): string => {
    writeFileSync(join(repo, 'manifold/eng/profile.json'), JSON.stringify(value));
    git(repo, ['add', '.']); git(repo, ['commit', '-qm', tag]); git(repo, ['tag', tag]);
    return git(repo, ['rev-parse', 'HEAD']);
  };
  commit(profile({ connection: { serversEnv: 'MANIFOLD_TEST_NATS_ALT1', auth: { mode: 'none' } } }), 'v1');
  return { repo, url: 'file://' + repo, commit };
}

async function run(root: string, line: string, trusted = true): Promise<any> {
  return runProfileCommand(root, line, { trusted, liveBinding: false });
}

function statePath(root: string): string {
  return join(root, '.pi/manifold/state/manifold.sqlite');
}

function dbRow(root: string, sql: string): any {
  const db = new DatabaseSync(statePath(root), { readOnly: true });
  try { return db.prepare(sql).get(); } finally { db.close(); }
}

test('public command registration lists clone and excludes fork/unfork', async t => {
  assert.ok(PROFILE_COMMANDS.includes('clone'));
  assert.equal((PROFILE_COMMANDS as readonly string[]).includes('fork'), false);
  assert.equal((PROFILE_COMMANDS as readonly string[]).includes('unfork'), false);
  assert.match(PROFILE_HELP, /clone/);
  assert.doesNotMatch(PROFILE_HELP, /fork|unfork/);
  assert.equal((PROFILE_COMMANDS as readonly string[]).includes('migrate'), false);
  const registered: any[] = [];
  let liveChecks = 0;
  const pi = {
    registerCommand: (name: string, options: unknown) => registered.push({ name, ...(options as object) }),
    getFlag: () => undefined,
  };
  registerProfileCommand(pi as any, () => { liveChecks += 1; return true; });
  assert.equal(registered.length, 1);
  assert.equal(registered[0].name, 'manifold-profile');
  assert.match(registered[0].description, /clone/);
  assert.doesNotMatch(registered[0].description, /fork|unfork/);
  const root = tempRoot(t);
  writeJson(root, '.pi/manifold/project.json', { ...profile(), projectId: 'inline_project', limits: { maxActiveAttempts: 8, reservedAttempts: 1 }, });
  const notices: string[] = [];
  const ctx = {
    isProjectTrusted: () => true, cwd: root,
    sessionManager: { getSessionId: () => 'test-session' },
    ui: { notify: (text: string) => notices.push(text) },
  };
  await registered[0].handler('status', ctx);
  assert.equal(liveChecks, 1);
  assert.match(notices[0], /"command":"status"/);
  const before = readFileSync(join(root, '.pi/manifold/project.json'));
  await assert.rejects(() => registered[0].handler('migrate local', ctx), { code: 'INVALID_REQUEST' });
  assert.equal(liveChecks, 2);
  assert.deepEqual(readFileSync(join(root, '.pi/manifold/project.json')), before);
  assert.equal(existsSync(join(root, '.pi/manifold/profiles/local.json')), false);
  assert.equal(existsSync(join(root, '.pi/manifold/cache')), false);
});

test('add stages cache/pointer/lock without activating and is idempotent', async t => {
  const root = tempRoot(t);
  writeInitial(root, 'base');
  const repo = makeRepo(root);
  const result = await run(root, 'add eng git:' + repo.url + ' v1');
  assert.equal(result.changed, true);
  const pointer = readJson(root, '.pi/manifold/project.json');
  const lock = readJson(root, '.pi/manifold/lock.json');
  assert.equal(pointer.active, null);
  assert.equal(pointer.profiles.eng.mode, 'use');
  assert.equal(lock.profiles.eng.version, 'v1');
  assert.ok(existsSync(join(root, '.pi/manifold/cache/profiles', lock.profiles.eng.resolved.sha256 + '.json')));
  assert.equal(existsSync(join(root, '.pi/manifold/journal.json')), false);
  assert.equal(existsSync(join(root, '.pi/manifold/operator.lock')), false);
  const again = await run(root, 'add eng git:' + repo.url + ' v1');
  assert.equal(again.changed, false);
  await assert.rejects(() => run(root, 'add eng git:' + repo.url + ' v2'), { code: 'CONFLICT' });
});

test('mutating commands hold the operator lock before fetch and cache staging', async t => {
  const root = tempRoot(t);
  writeInitial(root, 'base');
  const bytes = Buffer.from(JSON.stringify(profile({ connection: { serversEnv: 'MANIFOLD_TEST_NATS_ALT2', auth: { mode: 'none' } } })));
  const lockDuringFetch: boolean[] = [];
  const fetchImpl = async () => {
    lockDuringFetch.push(existsSync(join(root, '.pi/manifold/operator.lock')));
    await new Promise(resolve => setTimeout(resolve, 40));
    return new Response(new Uint8Array(bytes), { status: 200,
      headers: { 'content-length': String(bytes.length) } });
  };
  const contended = await Promise.allSettled([
    runProfileCommand(root, 'add a url:https://profiles.example.test v1', { trusted: true, fetch: fetchImpl }),
    runProfileCommand(root, 'add b url:https://profiles.example.test v1', { trusted: true, fetch: fetchImpl }),
  ]);
  assert.equal(contended.filter(result => result.status === 'fulfilled').length, 1);
  const refused = contended.filter(result => result.status === 'rejected') as PromiseRejectedResult[];
  assert.equal(refused.length, 1);
  assert.equal((refused[0].reason as { code?: string }).code, 'CONFLICT');
  assert.ok(lockDuringFetch.length >= 1);
  assert.ok(lockDuringFetch.every(Boolean));
  let pointer = readJson(root, '.pi/manifold/project.json');
  if (!pointer.profiles.a) await runProfileCommand(root, 'add a url:https://profiles.example.test v1',
    { trusted: true, fetch: fetchImpl });
  if (!pointer.profiles.b) await runProfileCommand(root, 'add b url:https://profiles.example.test v1',
    { trusted: true, fetch: fetchImpl });
  pointer = readJson(root, '.pi/manifold/project.json');
  assert.deepEqual(Object.keys(pointer.profiles).sort(), ['a', 'b', 'base']);

  const addC = runProfileCommand(root, 'add c url:https://profiles.example.test v1',
    { trusted: true, fetch: fetchImpl });
  const gc = runProfileCommand(root, 'gc', { trusted: true });
  const contendedGc = await Promise.allSettled([addC, gc]);
  if (contendedGc[0].status === 'rejected') {
    assert.equal((contendedGc[0].reason as { code?: string }).code, 'CONFLICT');
    await runProfileCommand(root, 'add c url:https://profiles.example.test v1',
      { trusted: true, fetch: fetchImpl });
  }
  await runProfileCommand(root, 'gc', { trusted: true });
  pointer = readJson(root, '.pi/manifold/project.json');
  const lock = readJson(root, '.pi/manifold/lock.json');
  assert.equal(pointer.profiles.c.mode, 'use');
  assert.ok(existsSync(join(root, '.pi/manifold/cache/profiles', lock.profiles.c.resolved.sha256 + '.json')));
});

test('failed mutating commands release the operator lock', async t => {
  const root = tempRoot(t);
  writeInitial(root, 'base');
  const lockPath = join(root, '.pi/manifold/operator.lock');
  await assert.rejects(() => run(root, 'add bad not-a-source v1'), { code: 'INVALID_REQUEST' });
  assert.equal(existsSync(lockPath), false);
  const failingFetch = async () => { throw new Error('network down'); };
  await assert.rejects(() => runProfileCommand(root, 'add bad url:https://profiles.example.test v1',
    { trusted: true, fetch: failingFetch }), { code: 'TRANSPORT_DEGRADED' });
  assert.equal(existsSync(lockPath), false);
  writeFileSync(join(root, '.pi/manifold/journal.json'), '{}');
  await assert.rejects(() => run(root, 'add bad url:https://profiles.example.test v1'),
    { code: 'STORAGE_UNAVAILABLE' });
  assert.equal(existsSync(lockPath), false);
});

test('a rebind failure rolls back and releases the operator lock', async t => {
  const root = tempRoot(t);
  writeInitial(root, 'base', profile(), 'base');
  const otherBytes = Buffer.from(JSON.stringify(profile({ connection: { serversEnv: 'MANIFOLD_TEST_NATS_ALT3', auth: { mode: 'none' } } })));
  const otherSha = writeCachedProfile(root, otherBytes);
  const pointer = readJson(root, '.pi/manifold/project.json');
  pointer.profiles.other = { mode: 'use', source: SOURCE, version: 'v1' };
  writeJson(root, '.pi/manifold/project.json', pointer);
  const lock = readJson(root, '.pi/manifold/lock.json');
  lock.profiles.other = { source: SOURCE, version: 'v1',
    resolved: { commit: 'a'.repeat(40), sha256: otherSha, bytes: otherBytes.length }, fetchedAt: 1 };
  writeJson(root, '.pi/manifold/lock.json', lock);
  const beforePointer = readFileSync(join(root, '.pi/manifold/project.json'));
  const beforeLock = readFileSync(join(root, '.pi/manifold/lock.json'));
  const store = new Store(root);
  const binding = store.bind('lead', 'other-session');
  try {
    await assert.rejects(() => run(root, 'switch other'), { code: 'STALE_ATTEMPT' });
    assert.equal(existsSync(join(root, '.pi/manifold/operator.lock')), false);
    assert.deepEqual(readFileSync(join(root, '.pi/manifold/project.json')), beforePointer);
    assert.deepEqual(readFileSync(join(root, '.pi/manifold/lock.json')), beforeLock);
    assert.equal(existsSync(join(root, '.pi/manifold/journal.json')), false);
  } finally {
    store.release(binding);
    store.close();
  }
});

test('use, switch, clone, remove and status preserve catalog semantics', async t => {
  const root = tempRoot(t);
  writeInitial(root, 'base');
  const repo = makeRepo(root);
  await run(root, 'add eng git:' + repo.url + ' v1');
  await run(root, 'use eng');
  assert.equal(readJson(root, '.pi/manifold/project.json').active, 'eng');
  await assert.rejects(() => run(root, 'use base'), { code: 'INVALID_REQUEST' });
  await run(root, 'switch base');
  assert.equal(readJson(root, '.pi/manifold/project.json').active, 'base');
  const pointerBefore = readFileSync(join(root, '.pi/manifold/project.json'));
  const lockBefore = readFileSync(join(root, '.pi/manifold/lock.json'));
  await assert.rejects(() => run(root, 'fork base'), { code: 'INVALID_REQUEST' });
  await assert.rejects(() => run(root, 'unfork base'), { code: 'INVALID_REQUEST' });
  assert.deepEqual(readFileSync(join(root, '.pi/manifold/project.json')), pointerBefore);
  assert.deepEqual(readFileSync(join(root, '.pi/manifold/lock.json')), lockBefore);
  const baseSha = JSON.parse(lockBefore.toString()).profiles.base.resolved.sha256;
  const baseBytes = readFileSync(join(root, '.pi/manifold/cache/profiles', baseSha + '.json'));
  const cloned = await run(root, 'clone base');
  assert.equal(cloned.command, 'clone');
  assert.equal(cloned.mode, 'clone');
  let pointer = readJson(root, '.pi/manifold/project.json');
  assert.equal(pointer.profiles.base.mode, 'clone');
  assert.equal(pointer.active, 'base');
  assert.equal(existsSync(join(root, '.pi/manifold/profiles/base.json')), true);
  assert.deepEqual(readFileSync(join(root, '.pi/manifold/profiles/base.json')), baseBytes);
  assert.equal(readJson(root, '.pi/manifold/lock.json').profiles.base, undefined);
  const cloneStatus = await run(root, 'status');
  assert.equal(cloneStatus.profiles.base.mode, 'clone');
  assert.equal(cloneStatus.profiles.base.clonePath, join(root, '.pi/manifold/profiles/base.json'));
  assert.equal(cloneStatus.profiles.base.cloneMatch, true);
  await run(root, 'switch eng');
  writeFileSync(join(root, '.pi/manifold/profiles/base.json'), Buffer.concat([baseBytes, Buffer.from(' ')]));
  assert.deepEqual(readFileSync(join(root, '.pi/manifold/cache/profiles', baseSha + '.json')), baseBytes);
  const removed = await run(root, 'remove base');
  assert.equal(removed.cloneArchived, true);
  const archived = readdirSync(join(root, '.pi/manifold/cache/rollback/profiles'));
  assert.equal(archived.filter(name => name.startsWith('base.json.')).length, 1);
  pointer = readJson(root, '.pi/manifold/project.json');
  assert.equal(pointer.profiles.base, undefined);
  assert.equal(pointer.profiles.eng.mode, 'use');
  await assert.rejects(() => run(root, 'remove eng'), { code: 'CONFLICT' });
  const status = await run(root, 'status');
  assert.equal(status.mode, 'profile');
  assert.equal(status.active, 'eng');
  assert.equal(status.profiles.eng.cacheMatch, true);
  assert.equal(status.journal.present, false);
  assert.equal(status.lock, null);
});

test('active update rebinds policy once and a repeated update is a no-op', async t => {
  const root = tempRoot(t);
  writeInitial(root, 'base');
  const repo = makeRepo(root);
  await run(root, 'add eng git:' + repo.url + ' v1');
  await run(root, 'use eng');
  const store = new Store(root);
  store.close();
  const before = dbRow(root, 'SELECT policy,blueprint FROM metadata WHERE singleton=1');
  repo.commit(profile({ connection: { serversEnv: 'MANIFOLD_TEST_NATS_ALT4', auth: { mode: 'none' } } }), 'v2');
  const updated = await run(root, 'update eng v2');
  assert.equal(updated.changed, true);
  const after = dbRow(root, 'SELECT policy,blueprint FROM metadata WHERE singleton=1');
  assert.notEqual(after.policy, before.policy);
  assert.equal(after.blueprint, before.blueprint);
  assert.equal(dbRow(root, 'SELECT COUNT(*) AS n FROM policy_rebinds').n, 1);
  const repeated = await run(root, 'update eng v2');
  assert.equal(repeated.changed, false);
  assert.equal(dbRow(root, 'SELECT COUNT(*) AS n FROM policy_rebinds').n, 1);
  const status = await run(root, 'status');
  assert.equal(status.db.present, true);
  assert.equal(status.db.policyMatch, true);
  assert.equal(status.profiles.eng.policyDigest, after.policy);
});

test('gc keeps lock and journal roots and removes unreferenced cache blobs', async t => {
  const root = tempRoot(t);
  writeInitial(root, 'base');
  const repo = makeRepo(root);
  await run(root, 'add eng git:' + repo.url + ' v1');
  const orphan = writeCachedProfile(root, Buffer.from(JSON.stringify(profile({ connection: { serversEnv: 'MANIFOLD_TEST_NATS_ALT5', auth: { mode: 'none' } } }))));
  const referenced = readJson(root, '.pi/manifold/lock.json').profiles.eng.resolved.sha256;
  const result = await run(root, 'gc');
  assert.equal(result.ok, true);
  assert.ok(result.removed >= 1);
  assert.equal(existsSync(join(root, '.pi/manifold/cache/profiles', orphan + '.json')), false);
  assert.equal(existsSync(join(root, '.pi/manifold/cache/profiles', referenced + '.json')), true);
});

test('inline status works while catalog mutations refuse before side effects', async t => {
  const root = tempRoot(t);
  writeJson(root, '.pi/manifold/project.json', { ...profile(), projectId: 'inline_project', limits: { maxActiveAttempts: 8, reservedAttempts: 1 }, });
  await assert.rejects(() => run(root, 'status', false), { code: 'DENIED' });
  const status = await run(root, 'status');
  assert.equal(status.mode, 'inline');
  assert.equal(status.projectId, 'inline_project');
  assert.equal(status.active, null);
  assert.deepEqual(status.profiles, {});
  assert.ok(status.policyDigest);
  const before = readFileSync(join(root, '.pi/manifold/project.json'));
  for (const line of [
    'add eng git:file:///tmp/x v1', 'update base', 'use base', 'switch base',
    'clone base', 'remove base', 'recover', 'migrate local',
  ]) {
    await assert.rejects(() => run(root, line), { code: 'INVALID_REQUEST' });
    assert.deepEqual(readFileSync(join(root, '.pi/manifold/project.json')), before);
    assert.equal(existsSync(join(root, '.pi/manifold/journal.json')), false);
    assert.equal(existsSync(join(root, '.pi/manifold/lock.json')), false);
  }
  const gc = await run(root, 'gc');
  assert.equal(gc.command, 'gc');
});
