import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { execFileSync } from 'node:child_process';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CACHE_PROFILES_DIR, CACHE_SOFT_LIMIT_BYTES, PROFILE_LIMIT_BYTES, cacheBytes,
  profileCachePath, readCachedProfile, sha256Hex,
} from '../src/loader/cache.ts';
import { ManifoldError } from '../src/errors.ts';
import {
  fetchGitProfile, validateGitSource, validateGitVersion,
} from '../src/loader/source-git.ts';

function assertStorageUpdate(action: () => unknown): void {
  assert.throws(action, (error: unknown) => {
    assert.ok(error instanceof ManifoldError);
    assert.equal(error.code, 'STORAGE_UNAVAILABLE');
    assert.match(error.message, /\/manifold-profile update/);
    return true;
  });
}

function tempRoot(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'manifold-git-source-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd, encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  }).trim();
}

function profileBytes(): Buffer {
  return Buffer.from(JSON.stringify({
    format: 1,
    humanFacingRole: 'lead',
    roles: { lead: { sendTo: [] }, worker: { sendTo: [] } },
    teamIds: ['main'],
    agents: [
      { id: 'lead', role: 'lead', team: 'main' },
      { id: 'worker', role: 'worker', team: 'main' },
    ],
    maxActiveAttempts: 8,
    connection: { serversEnv: 'MANIFOLD_NATS_SERVERS', auth: { mode: 'none' } },
  }));
}

function repoFixture(t: TestContext) {
  const root = tempRoot(t);
  const repo = join(root, 'repo');
  mkdirSync(join(repo, 'manifold/eng'), { recursive: true });
  git(repo, ['init', '-q', '-b', 'main']);
  git(repo, ['config', 'user.email', 'test@example.test']);
  git(repo, ['config', 'user.name', 'Test']);
  const file = join(repo, 'manifold/eng/profile.json');
  const write = (bytes: Buffer): void => { writeFileSync(file, bytes); };
  const commit = (message: string): string => {
    git(repo, ['add', '.']);
    git(repo, ['commit', '-qm', message]);
    return git(repo, ['rev-parse', 'HEAD']);
  };
  write(profileBytes());
  const first = commit('one');
  return { root, repo, file, write, commit, first, url: 'file://' + repo };
}

function installGitShim(t: TestContext, root: string,
  options: { failById?: boolean; failCatFileSize?: boolean; failCatFileBlob?: boolean; move?: { repo: string; ref: string; to: string } } = {}) {
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const marker = join(root, 'by-id-called');
  const shim = join(bin, 'git');
  writeFileSync(shim, `#!/usr/bin/env node
const { spawnSync } = require('node:child_process');
const { writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
const sha = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
if (process.env.SHIM_FAIL_BY_ID === '1' && args.includes('fetch') && args.some(value => sha.test(value))) {
  writeFileSync(process.env.SHIM_MARKER, '');
  process.exit(1);
}
if (process.env.SHIM_FAIL_CAT_SIZE === '1' && args.includes('cat-file') && args.includes('-s')) {
  writeFileSync(process.env.SHIM_MARKER, '');
  process.exit(1);
}
if (process.env.SHIM_FAIL_CAT_BLOB === '1' && args.includes('cat-file') && args.includes('blob')) {
  writeFileSync(process.env.SHIM_MARKER, '');
  process.exit(1);
}
const result = spawnSync(process.env.REAL_GIT, args, { stdio: 'inherit', env: process.env });
if (args.includes('ls-remote') && process.env.SHIM_MOVE_REPO) {
  spawnSync(process.env.REAL_GIT,
    ['-C', process.env.SHIM_MOVE_REPO, 'update-ref', process.env.SHIM_MOVE_REF, process.env.SHIM_MOVE_TO],
    { stdio: 'ignore' });
}
process.exit(result.status === null ? 1 : result.status);
`, { mode: 0o755 });
  chmodSync(shim, 0o755);
  const previous = process.env.PATH;
  process.env.PATH = bin + ':' + (previous ?? '');
  process.env.REAL_GIT = real;
  process.env.SHIM_MARKER = marker;
  process.env.SHIM_FAIL_BY_ID = options.failById === false ? '0' : '1';
  process.env.SHIM_FAIL_CAT_SIZE = options.failCatFileSize === true ? '1' : '0';
  process.env.SHIM_FAIL_CAT_BLOB = options.failCatFileBlob === true ? '1' : '0';
  if (options.move) {
    process.env.SHIM_MOVE_REPO = options.move.repo;
    process.env.SHIM_MOVE_REF = options.move.ref;
    process.env.SHIM_MOVE_TO = options.move.to;
  }
  t.after(() => {
    process.env.PATH = previous;
    delete process.env.REAL_GIT;
    delete process.env.SHIM_MARKER;
    delete process.env.SHIM_FAIL_BY_ID;
    delete process.env.SHIM_FAIL_CAT_SIZE;
    delete process.env.SHIM_FAIL_CAT_BLOB;
    delete process.env.SHIM_MOVE_REPO;
    delete process.env.SHIM_MOVE_REF;
    delete process.env.SHIM_MOVE_TO;
  });
  return { marker };
}

test('local tag pins the commit, checksum and content-addressed cache bytes', t => {
  const fixture = repoFixture(t);
  git(fixture.repo, ['tag', 'v1']);
  const result = fetchGitProfile(fixture.root, { kind: 'git', url: fixture.url }, 'eng', 'v1');
  const expected = profileBytes();
  assert.equal(result.commit, fixture.first);
  assert.equal(result.sha256, sha256Hex(expected));
  assert.equal(result.size, expected.length);
  assert.equal(result.cachePath, profileCachePath(fixture.root, result.sha256));
  assert.deepEqual(readCachedProfile(fixture.root, result.sha256), expected);
  assert.equal(result.profile.humanFacingRole, 'lead');
  assert.ok(cacheBytes(fixture.root) > 0);
});

test('branch and full commit versions fetch the pinned commit', t => {
  const fixture = repoFixture(t);
  const branch = fetchGitProfile(fixture.root, { kind: 'git', url: fixture.url }, 'eng', 'main');
  assert.equal(branch.commit, fixture.first);
  fixture.write(Buffer.from(JSON.stringify({ ...JSON.parse(profileBytes().toString()), maxActiveAttempts: 7 })));
  const second = fixture.commit('two');
  const exact = fetchGitProfile(fixture.root, { kind: 'git', url: fixture.url }, 'eng', second);
  assert.equal(exact.commit, second);
  assert.notEqual(exact.sha256, branch.sha256);
});

test('unsafe source, version and credential values are refused', t => {
  const fixture = repoFixture(t);
  for (const url of [
    'http://example.test/repo.git',
    'https://user:pass@example.test/repo.git',
    'https://token@example.test/repo.git',
    'file:///tmp/../etc',
    'ssh://user:pass@example.test/repo.git',
    'git@example.test:../repo.git',
  ]) {
    assert.throws(() => validateGitSource({ kind: 'git', url }), { code: 'INVALID_REQUEST' });
  }
  assert.doesNotThrow(() => validateGitSource({ kind: 'git', url: 'git@example.test:org/repo.git' }));
  assert.doesNotThrow(() => validateGitSource({ kind: 'git', url: fixture.url }));
  for (const version of ['..', '-bad', '/bad', 'bad/', 'bad//ref', 'bad.lock']) {
    assert.throws(() => validateGitVersion(version), { code: 'INVALID_REQUEST' });
  }
  assert.equal(validateGitVersion('feature/x'), 'feature/x');
  assert.equal(validateGitVersion('a'.repeat(40)), 'a'.repeat(40));
});

test('git arguments are never interpreted by a shell', t => {
  const fixture = repoFixture(t);
  const marker = join(fixture.root, 'pwned');
  const injected = 'file://' + fixture.repo + '$(touch${IFS}' + marker + ')';
  assert.throws(() => fetchGitProfile(fixture.root, { kind: 'git', url: injected }, 'eng', fixture.first));
  assert.equal(existsSync(marker), false);
});

test('oversized, missing and offline profile blobs fail without cache writes', t => {
  const fixture = repoFixture(t);
  fixture.write(Buffer.alloc(PROFILE_LIMIT_BYTES + 1, 0x20));
  fixture.commit('oversized');
  git(fixture.repo, ['tag', 'oversized']);
  assert.throws(() => fetchGitProfile(fixture.root, { kind: 'git', url: fixture.url }, 'eng', 'oversized'),
    { code: 'INVALID_REQUEST' });

  rmSync(fixture.file);
  fixture.commit('missing');
  git(fixture.repo, ['tag', 'missing']);
  assertStorageUpdate(() => fetchGitProfile(fixture.root, { kind: 'git', url: fixture.url }, 'eng', 'missing'));

  assert.throws(() => fetchGitProfile(fixture.root, { kind: 'git', url: fixture.url }, 'eng', 'unknown'),
    { code: 'TRANSPORT_DEGRADED' });
  assert.throws(() => fetchGitProfile(fixture.root, { kind: 'git', url: 'file://' + fixture.root + '/absent' }, 'eng', 'v1'),
    { code: 'TRANSPORT_DEGRADED' });
});

test('an unreadable pinned profile object is STORAGE_UNAVAILABLE with update guidance', t => {
  const fixture = repoFixture(t);
  git(fixture.repo, ['tag', 'v1']);
  installGitShim(t, fixture.root, { failById: false, failCatFileSize: true });
  assertStorageUpdate(() => fetchGitProfile(fixture.root, { kind: 'git', url: fixture.url }, 'eng', 'v1'));
});

test('an unreadable pinned profile blob is STORAGE_UNAVAILABLE with update guidance', t => {
  const fixture = repoFixture(t);
  git(fixture.repo, ['tag', 'v1']);
  installGitShim(t, fixture.root, { failById: false, failCatFileBlob: true });
  assertStorageUpdate(() => fetchGitProfile(fixture.root, { kind: 'git', url: fixture.url }, 'eng', 'v1'));
});

test('ref fallback fetches the pinned commit after fetch-by-id is rejected', t => {
  const fixture = repoFixture(t);
  git(fixture.repo, ['tag', 'v1']);
  const shim = installGitShim(t, fixture.root);
  const result = fetchGitProfile(fixture.root, { kind: 'git', url: fixture.url }, 'eng', 'v1');
  assert.equal(result.commit, fixture.first);
  assert.ok(existsSync(shim.marker));
});

test('full-commit fallback uses shallow heads and tags when fetch-by-id is rejected', t => {
  const fixture = repoFixture(t);
  installGitShim(t, fixture.root);
  const result = fetchGitProfile(fixture.root, { kind: 'git', url: fixture.url }, 'eng', fixture.first);
  assert.equal(result.commit, fixture.first);
});

test('unreachable full commit fails the heads/tags fallback', t => {
  const fixture = repoFixture(t);
  fixture.write(Buffer.from(JSON.stringify({ ...JSON.parse(profileBytes().toString()), maxActiveAttempts: 7 })));
  const unreachable = fixture.commit('two');
  git(fixture.repo, ['reset', '--hard', fixture.first]);
  installGitShim(t, fixture.root);
  assert.throws(() => fetchGitProfile(fixture.root, { kind: 'git', url: fixture.url }, 'eng', unreachable),
    { code: 'TRANSPORT_DEGRADED' });
});

test('a moved ref during fetch is refused instead of silently repinned', t => {
  const fixture = repoFixture(t);
  fixture.write(Buffer.from(JSON.stringify({ ...JSON.parse(profileBytes().toString()), maxActiveAttempts: 7 })));
  const movedTo = fixture.commit('two');
  git(fixture.repo, ['reset', '--hard', fixture.first]);
  installGitShim(t, fixture.root, { move: { repo: fixture.repo, ref: 'refs/heads/main', to: movedTo } });
  assert.throws(() => fetchGitProfile(fixture.root, { kind: 'git', url: fixture.url }, 'eng', 'main'),
    { code: 'TRANSPORT_DEGRADED' });
});

test('source fetching refuses to grow the cache past the approved soft cap', t => {
  const fixture = repoFixture(t);
  git(fixture.repo, ['tag', 'v1']);
  const profiles = join(fixture.root, CACHE_PROFILES_DIR);
  mkdirSync(profiles, { recursive: true });
  const sparse = join(profiles, 'f'.repeat(64) + '.json');
  writeFileSync(sparse, '');
  truncateSync(sparse, CACHE_SOFT_LIMIT_BYTES + 1);
  assert.throws(() => fetchGitProfile(fixture.root, { kind: 'git', url: fixture.url }, 'eng', 'v1'),
    { code: 'LIMIT' });
});
