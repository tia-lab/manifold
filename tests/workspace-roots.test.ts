import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import type { TestContext } from 'node:test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PRIMARY_ROOT_NAME, resolveWorkspaceRoots, safeWorkspacePath } from '../src/policy.ts';
import { WorkspaceSchema } from '../src/types/policy.ts';
import { loadActiveConfiguration } from '../src/loader/index.ts';

const LIMITS = { maxActiveAttempts: 8, reservedAttempts: 1 };

function tempBase(t: TestContext): string {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'manifold-workspace-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return base;
}

function projectAt(base: string): string {
  const root = join(base, 'project');
  mkdirSync(join(root, '.pi/manifold/state'), { recursive: true });
  writeFileSync(join(root, 'README.md'), '# project\n');
  return realpathSync(root);
}

function repoAt(base: string, name: string): string {
  const path = join(base, name);
  mkdirSync(join(path, 'src'), { recursive: true });
  writeFileSync(join(path, 'src/index.ts'), 'export const id = 1;\n');
  return realpathSync(path);
}

// A complete inline project; the workspace block is supplied per case.
function writeInline(root: string, extra: Record<string, unknown> = {}): void {
  writeFileSync(join(root, '.pi/manifold/config.json'), JSON.stringify({
    format: 1,
    projectId: 'workspace_project',
    humanFacingRole: 'lead',
    roles: { lead: { sendTo: [] } },
    teamIds: ['main'],
    agents: [{ id: 'lead', role: 'lead', team: 'main' }],
    connection: { serversEnv: 'MANIFOLD_TEST_NATS', auth: { mode: 'none' } },
    limits: LIMITS,
    ...extra,
  }));
}

test('an absent workspace resolves the primary root alone', t => {
  const base = tempBase(t);
  const root = projectAt(base);
  const roots = resolveWorkspaceRoots({ root });
  assert.equal(roots.primary, root);
  assert.deepEqual([...roots.roots.entries()], [[PRIMARY_ROOT_NAME, root]]);
  assert.equal(safeWorkspacePath(roots, PRIMARY_ROOT_NAME, 'docs/readme.md'), join(root, 'docs/readme.md'));
  assert.equal(safeWorkspacePath(roots, PRIMARY_ROOT_NAME, 'src'), join(root, 'src'));
});

test('the primary root is canonical when addressed through a symlink', t => {
  const base = tempBase(t);
  const root = projectAt(base);
  const link = join(base, 'project-link');
  symlinkSync(root, link);
  const roots = resolveWorkspaceRoots({ root: link });
  assert.equal(roots.primary, root);
  assert.deepEqual([...roots.roots.keys()], [PRIMARY_ROOT_NAME]);
});

test('valid relative and absolute secondary roots resolve to contained paths', t => {
  const base = tempBase(t);
  const root = projectAt(base);
  const docs = join(root, 'packages/docs');
  mkdirSync(docs, { recursive: true });
  const api = repoAt(base, 'api');
  const roots = resolveWorkspaceRoots({
    root,
    workspace: { roots: [{ name: 'docs', path: 'packages/docs' }, { name: 'api', path: api }] },
  });
  assert.equal(roots.primary, root);
  assert.equal(roots.roots.get(PRIMARY_ROOT_NAME), root);
  assert.equal(roots.roots.get('docs'), realpathSync(docs));
  assert.equal(roots.roots.get('api'), api);
  assert.equal(safeWorkspacePath(roots, 'api', 'src/index.ts'), join(api, 'src/index.ts'));
  assert.equal(safeWorkspacePath(roots, 'docs', 'guide.md'), join(realpathSync(docs), 'guide.md'));

  // A symlinked declaration is resolved once, so paths land in the real directory.
  const link = join(base, 'api-link');
  symlinkSync(api, link);
  const linked = resolveWorkspaceRoots({ root, workspace: { roots: [{ name: 'api', path: link }] } });
  assert.equal(linked.roots.get('api'), api);
});

test('traversal, absolute escapes and symlink escapes are refused', t => {
  const base = tempBase(t);
  const root = projectAt(base);
  const api = repoAt(base, 'api');
  const roots = resolveWorkspaceRoots({ root, workspace: { roots: [{ name: 'api', path: api }] } });
  assert.throws(() => safeWorkspacePath(roots, 'api', '../outside.txt'), { code: 'DENIED' });
  assert.throws(() => safeWorkspacePath(roots, 'api', join(base, 'outside.txt')), { code: 'DENIED' });
  assert.throws(() => safeWorkspacePath(roots, 'api', '/etc/passwd'), { code: 'DENIED' });
  symlinkSync(base, join(api, 'escape'));
  assert.throws(() => safeWorkspacePath(roots, 'api', 'escape/outside.txt'), { code: 'DENIED' });
  assert.throws(() => safeWorkspacePath(roots, 'missing', 'a.txt'), { code: 'INVALID_REQUEST' });
  assert.throws(() => safeWorkspacePath(roots, 'api', ''), { code: 'INVALID_REQUEST' });
});

test('invalid declared roots fail closed with INVALID_REQUEST', t => {
  const base = tempBase(t);
  const root = projectAt(base);
  const api = repoAt(base, 'api');
  const web = repoAt(base, 'web');
  const cases: Array<[{ name: string; path: string }, RegExp]> = [
    [{ name: 'ghost', path: 'missing-dir' }, /does not exist/],
    [{ name: 'state', path: '.pi/manifold/state' }, /state directory/],
    [{ name: 'everything', path: '.' }, /state directory/],
    [{ name: 'file', path: 'README.md' }, /not a directory/],
    [{ name: 'esc', path: '../outside' }, /traversal/],
    [{ name: PRIMARY_ROOT_NAME, path: api }, /reserved/],
  ];
  for (const [declared, message] of cases) {
    assert.throws(() => resolveWorkspaceRoots({ root, workspace: { roots: [declared] } }),
      { code: 'INVALID_REQUEST', message }, declared.name);
  }
  assert.throws(() => resolveWorkspaceRoots({ root, workspace: { roots: [
    { name: 'api', path: api }, { name: 'api', path: web },
  ] } }), { code: 'INVALID_REQUEST', message: /Duplicate/ });
});

test('the workspace block is Zod-validated', () => {
  assert.equal(WorkspaceSchema.safeParse({ roots: [{ name: 'api', path: '/srv/api' }] }).success, true);
  const refused: unknown[] = [
    {},
    { roots: [] },
    { roots: [{ name: 'bad name', path: '/srv/api' }] },
    { roots: [{ name: 'api', path: '' }] },
    { roots: [{ name: 'api', path: '/srv/api', extra: true }] },
    { roots: [{ name: 'api', path: 'bad\u0000path' }] },
    { roots: [{ name: 'api', path: '/srv/api' }], extra: true },
  ];
  for (const value of refused) {
    assert.equal(WorkspaceSchema.safeParse(value).success, false, JSON.stringify(value));
  }
});

test('a valid inline workspace loads and an invalid root fails at load time', t => {
  const base = tempBase(t);
  const root = projectAt(base);
  const api = repoAt(base, 'api');

  writeInline(root);
  assert.equal(loadActiveConfiguration(root).mode, 'inline');

  writeInline(root, { workspace: { roots: [{ name: 'api', path: api }] } });
  assert.equal(loadActiveConfiguration(root).mode, 'inline');
  assert.equal(loadActiveConfiguration(root).manifest.projectId, 'workspace_project');

  writeInline(root, { workspace: { roots: [{ name: 'ghost', path: 'missing-dir' }] } });
  assert.throws(() => loadActiveConfiguration(root), { code: 'INVALID_REQUEST', message: /does not exist/ });

  writeInline(root, { workspace: { roots: [{ name: 'bad name', path: api }] } });
  assert.throws(() => loadActiveConfiguration(root), { code: 'INVALID_REQUEST' });

  writeInline(root, { workspace: { roots: [{ name: 'api', path: api }] }, unknownBlock: true });
  assert.throws(() => loadActiveConfiguration(root), { code: 'INVALID_REQUEST' });
});

test('the profile pointer accepts and keeps the same workspace block', t => {
  const base = tempBase(t);
  const root = projectAt(base);
  const api = repoAt(base, 'api');
  mkdirSync(join(root, '.pi/manifold/profiles'), { recursive: true });
  writeFileSync(join(root, '.pi/manifold/profiles/eng.json'), JSON.stringify({
    format: 1,
    humanFacingRole: 'lead',
    roles: { lead: { sendTo: [] } },
    teamIds: ['main'],
    agents: [{ id: 'lead', role: 'lead', team: 'main' }],
    connection: { serversEnv: 'MANIFOLD_TEST_NATS', auth: { mode: 'none' } },
  }));
  const pointer = {
    format: 1,
    projectId: 'workspace_project',
    active: 'eng',
    limits: LIMITS,
    workspace: { roots: [{ name: 'api', path: api }] },
    profiles: { eng: { mode: 'clone' } },
  };
  writeFileSync(join(root, '.pi/manifold/config.json'), JSON.stringify(pointer));
  const loaded = loadActiveConfiguration(root);
  assert.equal(loaded.mode, 'profile');
  assert.equal(loaded.active, 'eng');
  assert.deepEqual(loaded.pointer!.workspace, { roots: [{ name: 'api', path: api }] });

  writeFileSync(join(root, '.pi/manifold/config.json'), JSON.stringify({
    ...pointer, workspace: { roots: [{ name: 'state', path: '.pi/manifold' }] },
  }));
  assert.throws(() => loadActiveConfiguration(root), { code: 'INVALID_REQUEST', message: /state directory/ });
});
