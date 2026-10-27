import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { doctorReport } from '../src/doctor.ts';
import { fixture } from './helpers.ts';

const state = (root: string) => join(root, '.pi/manifold/state/manifold.sqlite');

test('doctor phase 1 reports the config in use, digests and a healthy database', t => {
  const f = fixture(t);
  f.open().close();
  const previous = process.env.MANIFOLD_TEST_NATS;
  delete process.env.MANIFOLD_TEST_NATS;
  try {
    const report = doctorReport(f.root);
    assert.ok('mode' in report.config);
    assert.equal(report.config.mode, 'inline');
    assert.equal(JSON.stringify(report.database.matches),
      JSON.stringify({ policy: true, blueprint: true, limits: true }));
    assert.equal(report.database.present, true);
    assert.equal(report.database.version, 3);
    assert.equal(report.broker, 'missing');
    assert.deepEqual(report.legacyFiles, []);
    assert.equal(report.session, null);
  } finally { if (previous !== undefined) process.env.MANIFOLD_TEST_NATS = previous; }
});

test('doctor reports a stale digest instead of claiming a match', t => {
  const f = fixture(t);
  f.open().close();
  f.manifest.agents.push({ id: 'added', role: 'worker', team: 'main' });
  f.save();
  const report = doctorReport(f.root);
  assert.equal((report.database.matches as any).policy, false);
  assert.match(JSON.stringify(report.config), /policyDigest/);
});

test('doctor lists legacy files and never writes to the database', t => {
  const f = fixture(t);
  f.open().close();
  writeFileSync(join(f.root, '.pi/manifold/config.json'), '{"legacy":true}');
  const before = readFileSync(state(f.root));
  const report = doctorReport(f.root);
  assert.deepEqual(report.legacyFiles, ['.pi/manifold/config.json']);
  assert.equal(readFileSync(state(f.root)).equals(before), true);
});

test('doctor still explains a root that cannot load', t => {
  const f = fixture(t);
  f.open().close();
  writeFileSync(join(f.root, '.pi/manifold/teams.json'), '{"legacy":true}');
  rmSync(join(f.root, '.pi/manifold/project.json'));
  const report = doctorReport(f.root);
  assert.match(JSON.stringify(report.config), /project\.json is required/);
  assert.match(JSON.stringify(report.config), /teams\.json/);
  assert.equal(report.database.present, true);
});
