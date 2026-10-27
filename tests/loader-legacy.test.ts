import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { loadActiveConfiguration } from '../src/loader/index.ts';
import { fixture } from './helpers.ts';

test('legacy files are reported and do not block activation', t => {
  const f = fixture(t);
  writeFileSync(join(f.root, '.pi/manifold/config.json'), '{"legacy":true}');
  writeFileSync(join(f.root, '.pi/manifold/teams.json'), '{"legacy":true}');
  assert.deepEqual(loadActiveConfiguration(f.root).legacyFiles,
    ['.pi/manifold/config.json', '.pi/manifold/teams.json']);
  const store = f.open();
  assert.deepEqual(store.legacyFiles, ['.pi/manifold/config.json', '.pi/manifold/teams.json']);
  store.close();
});

test('a missing project.json names the legacy files it will not read', t => {
  const f = fixture(t);
  writeFileSync(join(f.root, '.pi/manifold/config.json'), '{"legacy":true}');
  rmSync(join(f.root, '.pi/manifold/project.json'));
  assert.throws(() => loadActiveConfiguration(f.root),
    { code: 'STORAGE_UNAVAILABLE', message: /Legacy files present but not read: \.pi\/manifold\/config\.json/ });
});
