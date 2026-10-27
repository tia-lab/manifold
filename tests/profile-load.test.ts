import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { digest } from '../src/policy.ts';
import { teamsBlueprintDigest } from '../src/teams-blueprint.ts';
import { loadActiveConfiguration } from '../src/loader/index.ts';

const repoRoot = resolve(import.meta.dirname, '..');
const SOURCE = { kind: 'url', url: 'https://profiles.example.test' };

function tempRoot(t: { after(fn: () => void): void }): string {
  const root = mkdtempSync(join(tmpdir(), 'manifold-loader-'));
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

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function compactProfile(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    format: 1,
    humanFacingRole: 'lead',
    roles: { lead: { sendTo: [] } },
    teamIds: ['main'],
    agents: [{ id: 'lead', role: 'lead', team: 'main' }],
    connection: { serversEnv: 'MANIFOLD_TEST_NATS', auth: { mode: 'none' } },
    ...overrides,
  };
}

function withTeams(): Record<string, unknown> {
  return compactProfile({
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
    },
  });
}

function writeInline(root: string, profile: Record<string, unknown>,
  projectId = 'inline_project'): void {
  writeJson(root, '.pi/manifold/project.json', { ...profile, projectId, limits: { maxActiveAttempts: 8, reservedAttempts: 1 } });
}

function writeUse(root: string, name: string, profile: Record<string, unknown>,
  projectId = 'profile_project', version = 'v1',
  source: { kind: string; url: string } = SOURCE,
  commit: string | null = null): { sha: string; bytes: Buffer } {
  const bytes = Buffer.from(JSON.stringify(profile), 'utf8');
  const sha = sha256(bytes);
  writeBytes(root, '.pi/manifold/cache/profiles/' + sha + '.json', bytes);
  writeJson(root, '.pi/manifold/project.json', {
    format: 1, projectId, active: name, limits: { maxActiveAttempts: 8, reservedAttempts: 1 },
    profiles: { [name]: { mode: 'use', source, version } },
  });
  writeJson(root, '.pi/manifold/lock.json', {
    format: 1,
    profiles: { [name]: {
      source, version,
      resolved: { commit, sha256: sha, bytes: bytes.length },
      fetchedAt: 1,
    } },
  });
  return { sha, bytes };
}

function writeClone(root: string, name: string, profile: Record<string, unknown>,
  projectId = 'profile_project'): { sha: string; bytes: Buffer } {
  const bytes = Buffer.from(JSON.stringify(profile), 'utf8');
  writeBytes(root, '.pi/manifold/profiles/' + name + '.json', bytes);
  writeJson(root, '.pi/manifold/project.json', {
    format: 1, projectId, active: name, limits: { maxActiveAttempts: 8, reservedAttempts: 1 },
    profiles: { [name]: { mode: 'clone' } },
  });
  return { sha: sha256(bytes), bytes };
}

test('inline project.json loads communication-only without a catalog', t => {
  const root = tempRoot(t);
  writeInline(root, compactProfile());
  const loaded = loadActiveConfiguration(root);
  assert.equal(loaded.mode, 'inline');
  assert.equal(loaded.active, null);
  assert.equal(loaded.pointer, null);
  assert.equal(loaded.lockEntry, null);
  assert.equal(loaded.manifest.projectId, 'inline_project');
  assert.equal('teams' in loaded.manifest, false);
  assert.equal(loaded.teams, undefined);
  assert.equal(loaded.policyDigest, digest(loaded.manifest));
  assert.equal(loaded.blueprintDigest, '');
});

test('inline project.json expands an optional teams object', t => {
  const root = tempRoot(t);
  writeInline(root, withTeams());
  const loaded = loadActiveConfiguration(root);
  assert.equal(loaded.mode, 'inline');
  assert.ok(loaded.teams);
  assert.equal(loaded.teams!.taskKinds.task!.template, 'main');
  assert.equal(loaded.blueprintDigest, teamsBlueprintDigest(loaded.teams));
});

test('missing project.json refuses even when legacy config and teams exist', t => {
  const root = tempRoot(t);
  writeJson(root, '.pi/manifold/config.json', { version: 1, projectId: 'legacy_project' });
  writeJson(root, '.pi/manifold/teams.json', { version: 1 });
  assert.throws(() => loadActiveConfiguration(root), { code: 'STORAGE_UNAVAILABLE' });
  assert.throws(() => loadActiveConfiguration(root), /project\.json/);
});

test('inline project.json never reads legacy files for identity or teams', t => {
  const root = tempRoot(t);
  writeJson(root, '.pi/manifold/config.json', { projectId: 'legacy_project', teams: true });
  writeJson(root, '.pi/manifold/teams.json', { templates: {} });
  writeInline(root, compactProfile(), 'inline_project');
  const loaded = loadActiveConfiguration(root);
  assert.equal(loaded.manifest.projectId, 'inline_project');
  assert.equal(loaded.limits.maxActiveAttempts, 8);
  assert.equal(loaded.teams, undefined);
});

test('reference form still loads while legacy files are present but ignored', t => {
  const root = tempRoot(t);
  writeJson(root, '.pi/manifold/config.json', { projectId: 'legacy_project' });
  writeJson(root, '.pi/manifold/teams.json', { templates: {} });
  writeUse(root, 'eng', compactProfile(), 'pointer_project');
  const loaded = loadActiveConfiguration(root);
  assert.equal(loaded.mode, 'profile');
  assert.equal(loaded.active, 'eng');
  assert.equal(loaded.manifest.projectId, 'pointer_project');
  assert.equal(loaded.teams, undefined);
  assert.equal(loaded.pointer!.projectId, 'pointer_project');
  assert.equal(loaded.lockEntry!.resolved.sha256, loaded.sourceDigest);
});

test('mixed or malformed project.json shapes are refused', t => {
  const mixedInline = tempRoot(t);
  writeJson(mixedInline, '.pi/manifold/project.json', {
    ...compactProfile(), projectId: 'mixed_project',
    active: 'eng', profiles: { eng: { mode: 'clone' } },
  });
  assert.throws(() => loadActiveConfiguration(mixedInline), { code: 'INVALID_REQUEST' });

  const mixedReference = tempRoot(t);
  writeJson(mixedReference, '.pi/manifold/project.json', {
    format: 1, projectId: 'mixed_project', active: 'eng',
    profiles: { eng: { mode: 'clone' } }, agents: [],
  });
  assert.throws(() => loadActiveConfiguration(mixedReference), { code: 'INVALID_REQUEST' });

  const badTeams = tempRoot(t);
  writeInline(badTeams, compactProfile({ teams: true }));
  assert.throws(() => loadActiveConfiguration(badTeams), { code: 'INVALID_REQUEST' });
});

test('use profile loads verified cache bytes and returns expanded digests', t => {
  const root = tempRoot(t);
  const written = writeUse(root, 'eng', compactProfile());
  const loaded = loadActiveConfiguration(root);
  assert.equal(loaded.mode, 'profile');
  assert.equal(loaded.active, 'eng');
  assert.equal(loaded.limits.maxActiveAttempts, 8);
  assert.equal(loaded.sourceDigest, written.sha);
  assert.equal(loaded.policyDigest, digest(loaded.manifest));
  assert.equal(loaded.blueprintDigest, '');
  assert.equal(loaded.lockEntry!.resolved.bytes, written.bytes.length);
});

test('supplied teams expands to TeamsBlueprint while Manifest.teams stays false', t => {
  const root = tempRoot(t);
  writeUse(root, 'eng', withTeams());
  const loaded = loadActiveConfiguration(root);
  assert.equal('teams' in loaded.manifest, false);
  assert.ok(loaded.teams);
  assert.deepEqual(Object.keys(loaded.teams!.templates), ['main']);
  assert.equal(loaded.teams!.taskKinds.task!.template, 'main');
  assert.equal(loaded.blueprintDigest, teamsBlueprintDigest(loaded.teams));
  assert.notEqual(loaded.blueprintDigest, '');
});

test('clone profile loads and detects local edits through digest changes', t => {
  const root = tempRoot(t);
  const first = writeClone(root, 'local', compactProfile());
  const loadedFirst = loadActiveConfiguration(root);
  assert.equal(loadedFirst.mode, 'profile');
  assert.equal(loadedFirst.active, 'local');
  assert.equal(loadedFirst.lockEntry, null);
  assert.equal(loadedFirst.sourceDigest, first.sha);
  assert.equal(loadedFirst.limits.maxActiveAttempts, 8);

  const second = writeClone(root, 'local', compactProfile({ roles: { lead: { sendTo: [{ role: 'lead', scope: 'same-team' }] } } }));
  const loadedSecond = loadActiveConfiguration(root);
  assert.equal(loadedSecond.limits.maxActiveAttempts, 8);
  assert.equal(loadedSecond.sourceDigest, second.sha);
  assert.notEqual(loadedSecond.policyDigest, loadedFirst.policyDigest);
});

test('legacy fork pointer mode is refused rather than aliased', t => {
  const root = tempRoot(t);
  writeJson(root, '.pi/manifold/project.json', {
    format: 1, projectId: 'profile_project', active: 'local',
    profiles: { local: { mode: 'fork' } },
  });
  assert.throws(() => loadActiveConfiguration(root), { code: 'INVALID_REQUEST' });
});

test('all-clone catalog accepts an empty lock while a missing use entry refuses', t => {
  const allClone = tempRoot(t);
  writeClone(allClone, 'local', compactProfile());
  writeJson(allClone, '.pi/manifold/lock.json', { format: 1, profiles: {} });
  assert.equal(loadActiveConfiguration(allClone).active, 'local');

  const missingUse = tempRoot(t);
  writeUse(missingUse, 'eng', compactProfile());
  writeJson(missingUse, '.pi/manifold/lock.json', { format: 1, profiles: {} });
  assert.throws(() => loadActiveConfiguration(missingUse), { code: 'STORAGE_UNAVAILABLE' });
});

test('inactive-write journal permits active read across inactive drift only', t => {
  const root = tempRoot(t);
  writeUse(root, 'eng', compactProfile());
  const pointer = readJson(root, '.pi/manifold/project.json');
  pointer.profiles.solo = { mode: 'use', source: SOURCE, version: 'v2' };
  writeJson(root, '.pi/manifold/project.json', pointer);
  const lock = readJson(root, '.pi/manifold/lock.json');
  lock.profiles.solo = { ...lock.profiles.eng, version: 'v3' };
  writeJson(root, '.pi/manifold/lock.json', lock);
  writeJson(root, '.pi/manifold/journal.json', { format: 1, affectsActive: false });

  const active = loadActiveConfiguration(root);
  assert.equal(active.active, 'eng');
  assert.equal(active.limits.maxActiveAttempts, 8);

  lock.profiles.eng.version = 'v9';
  writeJson(root, '.pi/manifold/lock.json', lock);
  assert.throws(() => loadActiveConfiguration(root), { code: 'STORAGE_UNAVAILABLE' });

  lock.profiles.eng.version = 'v1';
  writeJson(root, '.pi/manifold/lock.json', lock);
  rmSync(join(root, '.pi/manifold/journal.json'));
  assert.throws(() => loadActiveConfiguration(root), { code: 'STORAGE_UNAVAILABLE' });
});

test('prototype-named active profiles fail closed without inherited lookup', t => {
  for (const name of ['toString', 'constructor', '__proto__']) {
    const root = tempRoot(t);
    writeUse(root, 'eng', compactProfile());
    const pointer = readJson(root, '.pi/manifold/project.json');
    pointer.active = name;
    writeJson(root, '.pi/manifold/project.json', pointer);
    assert.throws(() => loadActiveConfiguration(root), { code: 'STORAGE_UNAVAILABLE' });
  }

  const own = tempRoot(t);
  writeUse(own, 'eng', compactProfile());
  const pointer = readJson(own, '.pi/manifold/project.json');
  const entry = pointer.profiles.eng;
  pointer.profiles = { toString: entry };
  pointer.active = 'toString';
  writeJson(own, '.pi/manifold/project.json', pointer);
  writeJson(own, '.pi/manifold/lock.json', { format: 1, profiles: {} });
  assert.throws(() => loadActiveConfiguration(own), { code: 'STORAGE_UNAVAILABLE' });
});

test('empty or oversized lock/journal maps to STORAGE with guidance', t => {
  const lockRoot = tempRoot(t);
  writeUse(lockRoot, 'eng', compactProfile());
  writeBytes(lockRoot, '.pi/manifold/lock.json', Buffer.alloc(0));
  assert.throws(() => loadActiveConfiguration(lockRoot), { code: 'STORAGE_UNAVAILABLE' });
  assert.throws(() => loadActiveConfiguration(lockRoot), /manifold-profile update/);
  writeBytes(lockRoot, '.pi/manifold/lock.json', Buffer.alloc(128 * 1024 + 1, 0x20));
  assert.throws(() => loadActiveConfiguration(lockRoot), { code: 'STORAGE_UNAVAILABLE' });

  const journalRoot = tempRoot(t);
  writeUse(journalRoot, 'eng', compactProfile());
  writeBytes(journalRoot, '.pi/manifold/journal.json', Buffer.alloc(0));
  assert.throws(() => loadActiveConfiguration(journalRoot), { code: 'STORAGE_UNAVAILABLE' });
  assert.throws(() => loadActiveConfiguration(journalRoot), /manifold-profile recover/);
  writeBytes(journalRoot, '.pi/manifold/journal.json', Buffer.alloc(512 * 1024 + 1, 0x20));
  assert.throws(() => loadActiveConfiguration(journalRoot), { code: 'STORAGE_UNAVAILABLE' });

  const pointerRoot = tempRoot(t);
  writeBytes(pointerRoot, '.pi/manifold/project.json', Buffer.alloc(0));
  assert.throws(() => loadActiveConfiguration(pointerRoot), { code: 'INVALID_REQUEST' });

  const deniedLock = tempRoot(t);
  writeUse(deniedLock, 'eng', compactProfile());
  rmSync(join(deniedLock, '.pi/manifold/lock.json'));
  mkdirSync(join(deniedLock, '.pi/manifold/lock.json'), { recursive: true });
  assert.throws(() => loadActiveConfiguration(deniedLock), { code: 'DENIED' });

  const deniedJournal = tempRoot(t);
  writeUse(deniedJournal, 'eng', compactProfile());
  mkdirSync(join(deniedJournal, '.pi/manifold/journal.json'), { recursive: true });
  assert.throws(() => loadActiveConfiguration(deniedJournal), { code: 'DENIED' });
});

test('kind-specific source and version schemas match source validators', t => {
  const gitOk = tempRoot(t);
  writeUse(gitOk, 'eng', compactProfile(), 'profile_project', 'release/1.2',
    { kind: 'git', url: 'ssh://git@host/repo' }, 'a'.repeat(40));
  assert.equal(loadActiveConfiguration(gitOk).active, 'eng');

  const refOk = tempRoot(t);
  writeUse(refOk, 'eng', compactProfile(), 'profile_project', 'feature/x',
    { kind: 'git', url: 'https://host/repo.git' }, 'a'.repeat(40));
  assert.equal(loadActiveConfiguration(refOk).active, 'eng');

  const gitPrefix = 'https://host/';
  const gitBoundary = gitPrefix + 'a'.repeat(2048 - gitPrefix.length);
  const urlHost = [...Array(15).fill('a'.repeat(63)), 'a'.repeat(56)].join('.');
  const urlBoundary = 'https://' + urlHost + '/' + 'b'.repeat(1023);
  assert.equal(gitBoundary.length, 2048);
  assert.equal(urlBoundary.length, 2048);
  const accepted: Array<[{ kind: string; url: string }, string]> = [
    [{ kind: 'git', url: gitBoundary }, 'v1'],
    [{ kind: 'url', url: urlBoundary }, 'v1'],
  ];
  for (const [source, version] of accepted) {
    const root = tempRoot(t);
    writeUse(root, 'eng', compactProfile(), 'profile_project', version, source,
      source.kind === 'git' ? 'a'.repeat(40) : null);
    assert.equal(loadActiveConfiguration(root).active, 'eng');
  }

  const cases: Array<[{ kind: string; url: string }, string]> = [
    [{ kind: 'git', url: 'http://host/repo' }, 'v1'],
    [{ kind: 'git', url: 'ftp://host/repo' }, 'v1'],
    [{ kind: 'git', url: 'ssh://git@host/re po' }, 'v1'],
    [{ kind: 'git', url: 'https://user@host/repo' }, 'v1'],
    [{ kind: 'git', url: 'ssh://git:pass@host/repo' }, 'v1'],
    [{ kind: 'url', url: 'https://user@host/repo' }, 'v1'],
    [{ kind: 'git', url: gitBoundary + 'a' }, 'v1'],
    [{ kind: 'url', url: urlBoundary + 'b' }, 'v1'],
    [{ kind: 'git', url: 'ssh://git@host/repo' }, 'bad..ref'],
    [{ kind: 'url', url: 'https://host/repo' }, 'a/b'],
  ];
  for (const [source, version] of cases) {
    const root = tempRoot(t);
    writeUse(root, 'eng', compactProfile(), 'profile_project', version, source,
      source.kind === 'git' ? 'a'.repeat(40) : null);
    assert.throws(() => loadActiveConfiguration(root), { code: 'INVALID_REQUEST' });
  }
  for (const version of ['-bad', 'bad.', 'bad//ref', 'bad.lock', '..bad']) {
    const root = tempRoot(t);
    writeUse(root, 'eng', compactProfile(), 'profile_project', version,
      { kind: 'git', url: 'ssh://git@host/repo' }, 'a'.repeat(40));
    assert.throws(() => loadActiveConfiguration(root), { code: 'INVALID_REQUEST' });
  }
});

test('active null refuses activation with an actionable command', t => {
  const root = tempRoot(t);
  writeJson(root, '.pi/manifold/project.json', {
    format: 1, projectId: 'profile_project', active: null,
    limits: { maxActiveAttempts: 8, reservedAttempts: 1 },
    profiles: { eng: { mode: 'use', source: SOURCE, version: 'v1' } },
  });
  assert.throws(() => loadActiveConfiguration(root), { code: 'INVALID_REQUEST' });
  assert.throws(() => loadActiveConfiguration(root), /manifold-profile use|switch/i);
});

test('missing lock, missing cache and checksum mismatch fail closed', t => {
  const missingLock = tempRoot(t);
  const written = writeUse(missingLock, 'eng', compactProfile());
  rmSync(join(missingLock, '.pi/manifold/lock.json'));
  assert.throws(() => loadActiveConfiguration(missingLock), { code: 'STORAGE_UNAVAILABLE' });

  const missingCache = tempRoot(t);
  writeUse(missingCache, 'eng', compactProfile());
  rmSync(join(missingCache, '.pi/manifold/cache/profiles/' + written.sha + '.json'));
  assert.throws(() => loadActiveConfiguration(missingCache), { code: 'STORAGE_UNAVAILABLE' });

  const corruptCache = tempRoot(t);
  const corrupt = writeUse(corruptCache, 'eng', compactProfile());
  writeBytes(corruptCache, '.pi/manifold/cache/profiles/' + corrupt.sha + '.json',
    Buffer.from(JSON.stringify(compactProfile({ teamIds: ['main', 'extra'] })), 'utf8'));
  assert.throws(() => loadActiveConfiguration(corruptCache), { code: 'STORAGE_UNAVAILABLE' });
});

test('pointer/lock disagreement and stray lock entries are refused', t => {
  const mismatch = tempRoot(t);
  writeUse(mismatch, 'eng', compactProfile());
  const lock = readJson(mismatch, '.pi/manifold/lock.json');
  lock.profiles.eng.version = 'v2';
  writeJson(mismatch, '.pi/manifold/lock.json', lock);
  assert.throws(() => loadActiveConfiguration(mismatch), { code: 'STORAGE_UNAVAILABLE' });

  const stray = tempRoot(t);
  writeUse(stray, 'eng', compactProfile());
  const strayLock = readJson(stray, '.pi/manifold/lock.json');
  strayLock.profiles.other = { ...strayLock.profiles.eng };
  writeJson(stray, '.pi/manifold/lock.json', strayLock);
  assert.throws(() => loadActiveConfiguration(stray), { code: 'STORAGE_UNAVAILABLE' });

  const cloneLock = tempRoot(t);
  writeClone(cloneLock, 'local', compactProfile());
  writeJson(cloneLock, '.pi/manifold/lock.json', {
    format: 1,
    profiles: { local: {
      source: SOURCE, version: 'v1',
      resolved: { commit: null, sha256: 'a'.repeat(64), bytes: 1 },
      fetchedAt: 1,
    } },
  });
  assert.throws(() => loadActiveConfiguration(cloneLock), { code: 'CONFLICT' });
});

test('journal affectsActive true blocks with recover guidance; false is ignored', t => {
  const root = tempRoot(t);
  writeUse(root, 'eng', compactProfile());
  writeJson(root, '.pi/manifold/journal.json', { format: 1, affectsActive: true });
  assert.throws(() => loadActiveConfiguration(root), { code: 'STORAGE_UNAVAILABLE' });
  assert.throws(() => loadActiveConfiguration(root), /manifold-profile recover/);

  writeJson(root, '.pi/manifold/journal.json', { format: 1, affectsActive: false });
  assert.equal(loadActiveConfiguration(root).active, 'eng');

  writeBytes(root, '.pi/manifold/journal.json', Buffer.from('{not json', 'utf8'));
  assert.throws(() => loadActiveConfiguration(root), { code: 'STORAGE_UNAVAILABLE' });
});

test('malformed pointer and non-regular pointer path fail closed', t => {
  const malformed = tempRoot(t);
  writeBytes(malformed, '.pi/manifold/project.json', Buffer.from('{nope', 'utf8'));
  assert.throws(() => loadActiveConfiguration(malformed), { code: 'INVALID_REQUEST' });

  const directory = tempRoot(t);
  mkdirSync(join(directory, '.pi/manifold/project.json'), { recursive: true });
  assert.throws(() => loadActiveConfiguration(directory), { code: 'DENIED' });
});

test('offline loader uses no network or source fetch modules', t => {
  const root = tempRoot(t);
  writeUse(root, 'eng', compactProfile());
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (() => { throw new Error('network disabled'); }) as typeof fetch;
  try {
    assert.equal(loadActiveConfiguration(root).active, 'eng');
  } finally {
    globalThis.fetch = originalFetch;
  }
  const source = readFileSync(join(repoRoot, 'src/loader/load.ts'), 'utf8');
  assert.equal(source.includes("source-git"), false);
  assert.equal(source.includes("source-url"), false);
  assert.equal(source.includes("child_process"), false);
});
