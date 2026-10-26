import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { ManifoldError } from '../src/errors.ts';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync,
  statSync, symlinkSync, truncateSync, writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  atomicWriteFile, ensurePrivateDirectory, readOptionalRegularFile, readRegularFile,
  trackedModeWarning,
} from '../src/loader/paths.ts';
import {
  CACHE_GIT_DIR, CACHE_PROFILES_DIR, CACHE_SOFT_LIMIT_BYTES, CACHE_TMP_DIR, PROFILE_LIMIT_BYTES,
  cacheBytes, gitCacheDir, profileCachePath, readCachedProfile, requireCacheCapacity, sha256Hex,
  writeCachedProfile,
} from '../src/loader/cache.ts';

const repoRoot = realpathSync(resolve(import.meta.dirname, '..'));

function tempRoot(t: TestContext): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'manifold-cache-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('readRegularFile reads regular files and distinguishes optional from required missing', t => {
  const root = tempRoot(t);
  writeFileSync(join(root, 'file.json'), 'abc');
  assert.equal(readRegularFile(root, 'file.json', 3).toString(), 'abc');
  assert.equal(readOptionalRegularFile(root, 'missing.json', 3), null);
  assert.throws(() => readRegularFile(root, 'missing.json', 3), { code: 'STORAGE_UNAVAILABLE' });
  assert.throws(() => readRegularFile(root, 'file.json', 2), { code: 'INVALID_REQUEST' });
  assert.throws(() => readRegularFile(root, '/etc/passwd', 3), { code: 'DENIED' });
  assert.throws(() => readRegularFile(root, '../escape', 3), { code: 'DENIED' });
  writeFileSync(join(root, 'empty.json'), '');
  assert.throws(() => readRegularFile(root, 'empty.json', 3), { code: 'INVALID_REQUEST' });
  writeFileSync(join(root, 'four.json'), 'abcd');
  assert.throws(() => readRegularFile(root, 'four.json', 3), { code: 'INVALID_REQUEST' });
});

test('readRegularFile denies directories, symlinks, FIFOs and sockets', async t => {
  const root = tempRoot(t);
  mkdirSync(join(root, 'dir'));
  assert.throws(() => readRegularFile(root, 'dir', 16), { code: 'DENIED' });

  writeFileSync(join(root, 'real.json'), 'x');
  symlinkSync(join(root, 'real.json'), join(root, 'link.json'));
  assert.throws(() => readRegularFile(root, 'link.json', 16), { code: 'DENIED' });

  execFileSync('mkfifo', [join(root, 'fifo')]);
  assert.throws(() => readRegularFile(root, 'fifo', 16), { code: 'DENIED' });

  const socketPath = join(root, 'socket');
  const server = createServer();
  await new Promise<void>((done, fail) => {
    server.once('error', fail);
    server.listen(socketPath, () => done());
  });
  t.after(() => server.close());
  assert.throws(() => readRegularFile(root, 'socket', 16), { code: 'DENIED' });
});

test('atomicWriteFile commits exact private bytes and preserves the target on failure', t => {
  const root = tempRoot(t);
  const tmp = join(root, 'tmp');
  mkdirSync(tmp, { mode: 0o700 });
  const target = join(root, 'target.json');

  atomicWriteFile(target, Buffer.from('one'), { tempDir: tmp });
  assert.equal(readFileSync(target, 'utf8'), 'one');
  assert.equal(statSync(target).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(tmp), []);

  assert.throws(() => atomicWriteFile(target, Buffer.from('two'), {
    tempDir: tmp,
    validate: () => { throw new Error('reject'); },
  }));
  assert.equal(readFileSync(target, 'utf8'), 'one');
  assert.deepEqual(readdirSync(tmp), []);

  assert.throws(() => atomicWriteFile(target, Buffer.from('three'), {
    tempDir: join(root, 'missing'),
  }), { code: 'STORAGE_UNAVAILABLE' });
  assert.equal(readFileSync(target, 'utf8'), 'one');
});

test('ensurePrivateDirectory creates and tightens runtime directories and rejects files', t => {
  const root = tempRoot(t);
  const dir = join(root, 'cache');
  mkdirSync(dir, { mode: 0o755 });
  chmodSync(dir, 0o755);
  ensurePrivateDirectory(dir);
  assert.equal(statSync(dir).mode & 0o777, 0o700);

  const nested = join(root, 'a', 'b');
  ensurePrivateDirectory(nested);
  assert.equal(statSync(nested).mode & 0o777, 0o700);

  writeFileSync(join(root, 'file'), 'x');
  assert.throws(() => ensurePrivateDirectory(join(root, 'file')), { code: 'DENIED' });
  symlinkSync(dir, join(root, 'dir-link'));
  assert.throws(() => ensurePrivateDirectory(join(root, 'dir-link')), { code: 'DENIED' });
});

test('trackedModeWarning reports broad permissions but not 0600 or missing files', t => {
  const root = tempRoot(t);
  const file = join(root, 'tracked.json');
  writeFileSync(file, '{}', { mode: 0o600 });
  chmodSync(file, 0o600);
  assert.equal(trackedModeWarning(file), null);
  chmodSync(file, 0o644);
  assert.deepEqual(trackedModeWarning(file), { path: file, mode: 0o644 });
  assert.equal(trackedModeWarning(join(root, 'missing.json')), null);
  symlinkSync(file, join(root, 'link.json'));
  assert.equal(trackedModeWarning(join(root, 'link.json')), null);
});

test('writeCachedProfile is content-addressed, byte-exact and private', t => {
  const root = tempRoot(t);
  const bytes = Buffer.from('{"format":1}');
  const id = writeCachedProfile(root, bytes);
  assert.equal(id, sha256Hex(bytes));
  assert.match(id, /^[0-9a-f]{64}$/);
  assert.equal(readCachedProfile(root, id).toString(), bytes.toString());
  assert.equal(profileCachePath(root, id), join(root, CACHE_PROFILES_DIR, id + '.json'));
  assert.equal(statSync(join(root, CACHE_PROFILES_DIR)).mode & 0o777, 0o700);
  assert.equal(statSync(join(root, CACHE_TMP_DIR)).mode & 0o777, 0o700);
  assert.equal(statSync(join(root, CACHE_GIT_DIR)).mode & 0o777, 0o700);
  assert.equal(statSync(profileCachePath(root, id)).mode & 0o777, 0o600);
  assert.equal(writeCachedProfile(root, bytes), id);
  assert.throws(() => readCachedProfile(root, '../x'), { code: 'INVALID_REQUEST' });
  assert.throws(() => readCachedProfile(root, id.toUpperCase()), { code: 'INVALID_REQUEST' });
  assert.throws(() => profileCachePath(root, 'a'.repeat(63)), { code: 'INVALID_REQUEST' });
});

test('validation runs on new bytes and cache hits, and a hit rejection leaves the blob untouched', t => {
  const root = tempRoot(t);
  const bytes = Buffer.from('{"format":1}');
  let newCalls = 0;
  const id = writeCachedProfile(root, bytes, { validate: () => { newCalls += 1; } });
  assert.equal(newCalls, 1);

  let hitCalls = 0;
  assert.equal(writeCachedProfile(root, bytes, { validate: observed => {
    hitCalls += 1;
    assert.deepEqual(observed, bytes);
  } }), id);
  assert.equal(hitCalls, 1);

  const path = profileCachePath(root, id);
  const before = readFileSync(path);
  const beforeMtime = statSync(path).mtimeMs;
  let rejectCalls = 0;
  assert.throws(() => writeCachedProfile(root, bytes, { validate: observed => {
    rejectCalls += 1;
    assert.deepEqual(observed, bytes);
    throw new ManifoldError('INVALID_REQUEST', 'reject');
  } }), { code: 'INVALID_REQUEST' });
  assert.equal(rejectCalls, 1);
  assert.deepEqual(readFileSync(path), before);
  assert.equal(statSync(path).mtimeMs, beforeMtime);
  assert.deepEqual(readdirSync(join(root, CACHE_TMP_DIR)), []);
});

test('gitCacheDir derives a hex-only cache path from the source URL', t => {
  const root = tempRoot(t);
  const url = 'https://example.com/profiles.git';
  assert.equal(gitCacheDir(root, url),
    join(root, CACHE_GIT_DIR, sha256Hex(Buffer.from(url, 'utf8')) + '.git'));
  assert.equal(gitCacheDir(root, url).includes('example.com'), false);
  assert.throws(() => gitCacheDir(root, ''), { code: 'INVALID_REQUEST' });
});

test('cache rejects empty, oversized, malformed, mismatched and truncated bodies', t => {
  const root = tempRoot(t);
  assert.throws(() => writeCachedProfile(root, Buffer.alloc(0)), { code: 'INVALID_REQUEST' });
  assert.throws(() => writeCachedProfile(root, Buffer.alloc(PROFILE_LIMIT_BYTES + 1, 0x20)),
    { code: 'INVALID_REQUEST' });
  assert.throws(() => writeCachedProfile(root, Buffer.from('{not json')), { code: 'INVALID_REQUEST' });
  assert.throws(() => writeCachedProfile(root, Buffer.from('[]')), { code: 'INVALID_REQUEST' });
  assert.equal(cacheBytes(root), 0);

  const base = JSON.stringify({ format: 1, pad: '' });
  const pad = PROFILE_LIMIT_BYTES - Buffer.byteLength(base);
  const max = Buffer.from(JSON.stringify({ format: 1, pad: 'x'.repeat(pad) }));
  assert.equal(max.byteLength, PROFILE_LIMIT_BYTES);
  const maxId = writeCachedProfile(root, max);
  assert.equal(readCachedProfile(root, maxId).byteLength, PROFILE_LIMIT_BYTES);

  const bytes = Buffer.from('{"format":1}');
  const id = writeCachedProfile(root, bytes);
  const path = profileCachePath(root, id);
  writeFileSync(path, '{"format":2}');
  assert.throws(() => readCachedProfile(root, id), { code: 'STORAGE_UNAVAILABLE' });
  assert.throws(() => writeCachedProfile(root, bytes), { code: 'STORAGE_UNAVAILABLE' });
  assert.equal(readFileSync(path, 'utf8'), '{"format":2}');

  writeFileSync(path, '');
  assert.throws(() => readCachedProfile(root, id), { code: 'STORAGE_UNAVAILABLE' });
  assert.throws(() => readCachedProfile(root, 'f'.repeat(64)), { code: 'STORAGE_UNAVAILABLE' });
});

test('cacheBytes sums cache files and the 64 MiB soft cap refuses growth', t => {
  const root = tempRoot(t);
  assert.equal(cacheBytes(root), 0);
  const id = writeCachedProfile(root, Buffer.from('{"format":1}'));
  const size = readCachedProfile(root, id).byteLength;
  assert.equal(cacheBytes(root), size);
  assert.equal(CACHE_SOFT_LIMIT_BYTES, 64 * 1024 * 1024);
  requireCacheCapacity(root, CACHE_SOFT_LIMIT_BYTES - size);
  assert.throws(() => requireCacheCapacity(root, CACHE_SOFT_LIMIT_BYTES - size + 1),
    { code: 'LIMIT' });

  mkdirSync(join(root, CACHE_PROFILES_DIR), { recursive: true });
  const sparse = join(root, CACHE_PROFILES_DIR, 'f'.repeat(64) + '.json');
  writeFileSync(sparse, '');
  truncateSync(sparse, CACHE_SOFT_LIMIT_BYTES);
  assert.equal(cacheBytes(root), CACHE_SOFT_LIMIT_BYTES + size);
  assert.throws(() => requireCacheCapacity(root, 1), { code: 'LIMIT' });
  assert.throws(() => writeCachedProfile(root, Buffer.from('{"format":1,"x":1}')),
    { code: 'LIMIT' });
});

test('.gitignore ignores runtime cache, journal and operator lock but keeps tracked files', () => {
  const ignored = (path: string): boolean => {
    const result = spawnSync('git', ['check-ignore', '--no-index', '-q', path], { cwd: repoRoot });
    assert.equal(result.error, undefined);
    assert.ok(result.status === 0 || result.status === 1, String(result.stderr));
    return result.status === 0;
  };
  assert.equal(ignored('.pi/manifold/cache/profiles/' + 'a'.repeat(64) + '.json'), true);
  assert.equal(ignored('.pi/manifold/journal.json'), true);
  assert.equal(ignored('.pi/manifold/operator.lock'), true);
  assert.equal(ignored('.pi/manifold/operator.lock.stale.token.random'), true);
  assert.equal(ignored('.pi/manifold/project.json'), false);
  assert.equal(ignored('.pi/manifold/lock.json'), false);
  assert.equal(ignored('.pi/manifold/profiles/local.json'), false);
  assert.equal(ignored('.pi/manifold/config.json'), false);
  assert.equal(ignored('.pi/manifold/teams.json'), false);
});
