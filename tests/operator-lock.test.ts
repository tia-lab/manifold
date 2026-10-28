import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync,
  symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ManifoldError } from '../src/errors.ts';
import {
  acquireOperatorLock, operatorLockPath, readOperatorLock, releaseOperatorLock,
  withOperatorLock,
} from '../src/loader/lock.ts';

function fixture(t: test.TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'manifold-lock-'));
  mkdirSync(join(root, '.pi/manifold'), { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

const token = () => randomBytes(16).toString('hex');
const isConflict = (error: unknown) => error instanceof ManifoldError && error.code === 'CONFLICT';
const isDenied = (error: unknown) => error instanceof ManifoldError && error.code === 'DENIED';

function writeRaw(root: string, value: Record<string, unknown>): void {
  writeFileSync(operatorLockPath(root), JSON.stringify(value), { mode: 0o600 });
}

function deadPid(): number {
  const child = spawnSync(process.execPath, ['-e', '']);
  assert.ok(child.pid, 'child pid is required');
  return child.pid!;
}

test('acquire writes a 0600 lock and release removes it', (t) => {
  const root = fixture(t);
  const lock = acquireOperatorLock(root, 'profile add');
  assert.deepEqual(JSON.parse(readFileSync(lock.path, 'utf8')), {
    pid: process.pid, token: lock.token, command: 'profile add', startedAt: lock.startedAt,
  });
  assert.match(lock.token, /^[0-9a-f]{32}$/);
  assert.equal(lstatSync(lock.path).mode & 0o777, 0o600);
  assert.deepEqual(readOperatorLock(root), { ...lock });
  releaseOperatorLock(lock);
  assert.equal(existsSync(lock.path), false);
  assert.equal(readOperatorLock(root), null);
});

test('contention refuses and preserves the holder', (t) => {
  const root = fixture(t);
  const first = acquireOperatorLock(root, 'profile use');
  assert.throws(() => acquireOperatorLock(root, 'recover'),
    (error: unknown) => isConflict(error) && (error as Error).message.includes(first.path));
  assert.equal(readOperatorLock(root)?.token, first.token);
  releaseOperatorLock(first);
  const second = acquireOperatorLock(root, 'recover');
  assert.notEqual(second.token, first.token);
  releaseOperatorLock(second);
});

test('withOperatorLock releases after a thrown error', async (t) => {
  const root = fixture(t);
  await assert.rejects(withOperatorLock(root, 'profile add', async () => {
    throw new Error('boom');
  }), /boom/);
  assert.equal(existsSync(operatorLockPath(root)), false);
  assert.equal(readOperatorLock(root), null);
});

test('withOperatorLock returns the action result and releases normally', async (t) => {
  const root = fixture(t);
  const value = await withOperatorLock(root, 'profile add', async (lock) => {
    assert.equal(readOperatorLock(root)?.token, lock.token);
    return 42;
  });
  assert.equal(value, 42);
  assert.equal(readOperatorLock(root), null);
});

test('action and cleanup failures are both diagnosable and a replacement lock survives', async (t) => {
  const root = fixture(t);
  const replacement = { pid: process.pid, token: token(), command: 'replacement', startedAt: Date.now() };
  const actionError = new Error('action boom');
  await assert.rejects(withOperatorLock(root, 'profile add', async () => {
    writeRaw(root, replacement);
    throw actionError;
  }), (error: unknown) => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.errors.length, 2);
    assert.equal(error.errors[0], actionError);
    assert.ok(error.errors[1] instanceof ManifoldError && error.errors[1].code === 'CONFLICT');
    assert.equal(error.cause, actionError);
    assert.match(error.message, /cleanup/);
    assert.ok(error.message.includes(operatorLockPath(root)));
    assert.match(error.message, /manually/);
    return true;
  });
  assert.deepEqual(JSON.parse(readFileSync(operatorLockPath(root), 'utf8')), replacement);
});

test('a dead holder is broken only by rename and a verified token', (t) => {
  const root = fixture(t);
  const old = { pid: deadPid(), token: token(), command: 'stale', startedAt: Date.now() - 60_000 };
  writeRaw(root, old);
  const lock = acquireOperatorLock(root, 'recover');
  assert.notEqual(lock.token, old.token);
  assert.equal(readOperatorLock(root)?.token, lock.token);
  assert.equal(readdirSync(join(root, '.pi/manifold')).some(name => name.startsWith('operator.lock.stale.')), false);
  releaseOperatorLock(lock);
});

test('a reused pid is stale, but a live holder is never broken', (t) => {
  const root = fixture(t);
  writeRaw(root, { pid: process.pid, token: token(), command: 'reused', startedAt: Date.now() - 3_600_000 });
  const lock = acquireOperatorLock(root, 'recover');
  releaseOperatorLock(lock);
  writeRaw(root, { pid: process.pid, token: token(), command: 'live', startedAt: Date.now() });
  assert.throws(() => acquireOperatorLock(root, 'recover'), isConflict);
  assert.equal(JSON.parse(readFileSync(operatorLockPath(root), 'utf8')).command, 'live');
});

test('release refuses to remove another process lock', (t) => {
  const root = fixture(t);
  const lock = acquireOperatorLock(root, 'profile add');
  const other = { pid: lock.pid, token: token(), command: lock.command, startedAt: lock.startedAt };
  writeRaw(root, other);
  assert.throws(() => releaseOperatorLock(lock), isConflict);
  assert.equal(readOperatorLock(root)?.token, other.token);
});

test('symlink and non-regular lock paths are refused', (t) => {
  const root = fixture(t);
  const target = join(root, 'target.json');
  writeFileSync(target, '{}');
  symlinkSync(target, operatorLockPath(root));
  assert.throws(() => acquireOperatorLock(root, 'profile add'), isDenied);
  rmSync(operatorLockPath(root));
  mkdirSync(operatorLockPath(root));
  assert.throws(() => acquireOperatorLock(root, 'profile add'), isDenied);
});

test('concurrent stale break leaves exactly one owner', async (t) => {
  const root = fixture(t);
  const old = { pid: deadPid(), token: token(), command: 'stale', startedAt: Date.now() - 60_000 };
  writeRaw(root, old);
  const go = join(root, 'go');
  const release = join(root, 'release');
  const moduleUrl = pathToFileURL(join(import.meta.dirname, '../src/loader/lock.ts')).href;
  const script = `
    import { existsSync, writeFileSync } from 'node:fs';
    const { acquireOperatorLock, releaseOperatorLock } = await import(process.env.LOCK_MODULE);
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    writeFileSync(process.env.READY, '');
    while (!existsSync(process.env.GO)) await wait(2);
    try {
      const lock = acquireOperatorLock(process.env.ROOT, 'race');
      console.log('ACQUIRED');
      while (!existsSync(process.env.RELEASE)) await wait(2);
      releaseOperatorLock(lock);
    } catch (error) {
      console.log('REFUSED ' + (error && error.code));
    }
  `;
  const children = [0, 1].map(index => {
    const ready = join(root, 'ready-' + index);
    const child = spawn(process.execPath, ['--input-type=module', '--eval', script], {
      env: { ...process.env, ROOT: root, GO: go, READY: ready, RELEASE: release, LOCK_MODULE: moduleUrl },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = ''; let stderr = '';
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    return { child, ready, result: new Promise<{ stdout: string; stderr: string; code: number | null }>(resolve =>
      child.on('close', code => resolve({ stdout, stderr, code }))) };
  });
  let results: { stdout: string; stderr: string; code: number | null }[];
  try {
    const deadline = Date.now() + 5000;
    while (!children.every(item => existsSync(item.ready))) {
      if (Date.now() > deadline) throw new Error('lock race children did not become ready');
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    writeFileSync(go, 'go');
    // The refused contender exits first; only then may the winner release, so a
    // descheduled contender cannot acquire after the winner and pass the test.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('lock race did not settle')), 10_000);
    });
    await Promise.race([...children.map(item => item.result), timeout]);
    clearTimeout(timer);
    writeFileSync(release, 'release');
    results = await Promise.all(children.map(item => item.result));
  } finally {
    writeFileSync(release, 'release');
    for (const item of children) if (item.child.exitCode === null) item.child.kill('SIGKILL');
  }
  for (const result of results) assert.equal(result.code, 0, result.stderr);
  assert.equal(results.filter(result => result.stdout.includes('ACQUIRED')).length, 1);
  assert.equal(results.filter(result => result.stdout.includes('REFUSED CONFLICT')).length, 1);
  assert.equal(existsSync(operatorLockPath(root)), false);
});
