import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initProject, projectGuidance } from '../src/init.ts';
import { loadActiveConfiguration } from '../src/loader/index.ts';

test('project guidance is self-contained and names the project', () => {
  const text = projectGuidance('proj-123');
  assert.match(text, /proj-123/);
  assert.match(text, /## Tool contract \(essentials\)/);
  assert.match(text, /"op":"whoami"/);
  assert.match(text, /INVALID_REQUEST/);
  assert.match(text, /compose only from declared templates/);
});

const root = (t: test.TestContext) => {
  const value = mkdtempSync(join(tmpdir(), 'manifold-init-'));
  mkdirSync(join(value, '.pi/manifold'), { recursive: true });
  t.after(() => rmSync(value, { recursive: true, force: true }));
  return value;
};

test('init writes a minimal valid project for the given agent and role', t => {
  const value = root(t);
  const created = initProject(value, { agentId: 'owner', role: 'owner' });
  assert.equal(created.path, join(value, '.pi/manifold/project.json'));
  assert.ok(existsSync(created.path));
  const loaded = loadActiveConfiguration(value);
  assert.equal(loaded.mode, 'inline');
  assert.equal(loaded.manifest.humanFacingRole, 'owner');
  assert.deepEqual(loaded.manifest.agents.map(a => [a.id, a.role]), [['owner', 'owner']]);
  assert.equal(loaded.limits.maxActiveAttempts, 8);
  assert.equal(loaded.limits.reservedAttempts, 1);
  assert.match(created.projectId, /^[A-Za-z0-9_-]{1,64}$/);
  assert.equal(existsSync(created.readme), true);
  const readme = readFileSync(created.readme, 'utf8');
  for (const needle of ['/manifold-activate', 'manifold-organizer', 'project.teams.example.json', 'USAGE.md',
    'INVALID_REQUEST', 'whoami', 'requestId', 'Unread mail is never pruned'])
    assert.match(readme, new RegExp(needle.replace('.', '\\.')));
  const onDisk = JSON.parse(readFileSync(created.path, 'utf8'));
  assert.equal(onDisk.projectId, created.projectId);
});

test('init refuses an existing configuration', t => {
  const value = root(t);
  initProject(value, { agentId: 'owner', role: 'owner' });
  assert.throws(() => initProject(value, { agentId: 'other', role: 'other' }),
    { code: 'CONFLICT', message: /already exists/ });
});

test('init validates the identifiers through the project schema', t => {
  const value = root(t);
  assert.throws(() => initProject(value, { agentId: 'bad id', role: 'owner' }), { code: 'INVALID_REQUEST' });
  assert.equal(existsSync(join(value, '.pi/manifold/project.json')), false);
});
