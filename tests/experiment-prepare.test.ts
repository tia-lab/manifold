import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { loadActiveConfiguration } from '../src/loader/index.ts';
import { Store } from '../src/storage/store.ts';

const repoRoot = resolve(import.meta.dirname, '..');
const experiments = join(repoRoot, '.pi/manifold/experiments');

test('experiment prepare emits a loadable inline project and initializes an isolated DB', t => {
  let cleanupRoot: string | undefined;
  t.after(() => {
    if (cleanupRoot) rmSync(cleanupRoot, { recursive: true, force: true });
  });
  const stdout = execFileSync(process.execPath, ['scripts/experiment.ts', 'prepare'], {
    cwd: repoRoot, encoding: 'utf8', timeout: 30000,
  });
  const result = JSON.parse(stdout.trim().split('\n').at(-1)!);
  assert.equal(typeof result.root, 'string');
  assert.equal(typeof result.projectId, 'string');

  // Resolve and validate the returned path before it becomes a cleanup target.
  const fixtureRoot = realpathSync(result.root);
  const experimentsRoot = realpathSync(experiments);
  assert.equal(dirname(fixtureRoot), experimentsRoot, 'fixture root must be a direct experiment child');
  assert.match(basename(fixtureRoot), /^communication-[A-Za-z0-9]+$/, 'fixture root must be communication-*');
  assert.notEqual(fixtureRoot, experimentsRoot);
  cleanupRoot = fixtureRoot;

  const projectPath = join(fixtureRoot, '.pi/manifold/project.json');
  assert.equal(existsSync(projectPath), true);
  const project = JSON.parse(readFileSync(projectPath, 'utf8'));
  assert.equal(project.projectId, result.projectId);
  assert.equal(Object.hasOwn(project, 'profile'), false);

  const loaded = loadActiveConfiguration(fixtureRoot);
  assert.equal(loaded.mode, 'inline');
  assert.equal(loaded.manifest.projectId, result.projectId);
  assert.equal(loaded.manifest.maxActiveAttempts, 3);
  assert.deepEqual(loaded.manifest.agents.map(agent => agent.id), ['human', 'alpha', 'beta']);
  assert.equal(loaded.teams, undefined);

  const store = new Store(fixtureRoot);
  try {
    assert.equal(store.policy.projectId, result.projectId);
    assert.equal(Number(store.database.get('SELECT version FROM metadata WHERE singleton=1')!.version), 2);
  } finally { store.close(); }
});
