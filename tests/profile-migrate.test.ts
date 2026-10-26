import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { digest, validatePolicy } from '../src/policy.ts';
import { teamsBlueprintDigest } from '../src/teams-blueprint.ts';
import { exportLegacyProfile, prepareLegacyMigration } from '../src/loader/migrate.ts';

function tempRoot(t: { after(fn: () => void): void }): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'manifold-migrate-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function writeBytes(root: string, relative: string, bytes: Buffer): void {
  const path = join(root, relative);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, bytes);
}

function writeJson(root: string, relative: string, value: unknown): void {
  writeBytes(root, relative, Buffer.from(JSON.stringify(value), 'utf8'));
}

function legacyConfig(projectId: string, teams: boolean): any {
  return {
    version: 1,
    projectId,
    humanFacingRole: 'lead',
    roles: { lead: { sendTo: [] }, worker: { sendTo: [] } },
    teams,
    teamIds: ['main'],
    agents: [
      { id: 'lead', role: 'lead', team: 'main' },
      { id: 'worker', role: 'worker', team: 'main' },
    ],
    maxActiveAttempts: 8,
    connection: { serversEnv: 'MANIFOLD_TEST_NATS', auth: { mode: 'none' } },
  };
}

function legacyTeams(cwd: string): any {
  return {
    version: 1,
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
    caps: { maxTeams: 4, maxMembersPerTeam: 2, maxActiveAssignments: 2, maxClaimsPerAssignment: 2, meshMaxRounds: 2 },
    permissions: {
      lead: { mayAssign: true, mayDispatch: true, mayCreateTeam: ['main'], mayScaleTeam: true, mayRetireTeam: true },
      worker: {},
    },
    launchProfiles: {
      lead: { kind: 'pi', executable: '/usr/bin/pi', model: 'test-model', cwd, arguments: [], newTab: false, timeoutMs: 30000 },
    },
  };
}

function writeLegacy(root: string, projectId = 'migrate_project', teams = true, cwd = root): void {
  writeJson(root, '.pi/manifold/config.json', legacyConfig(projectId, teams));
  if (teams) writeJson(root, '.pi/manifold/teams.json', legacyTeams(cwd));
}

function writePointer(root: string, projectId: string, active: string | null): void {
  writeJson(root, '.pi/manifold/project.json', {
    format: 1,
    projectId,
    active,
    profiles: {
      main: { mode: 'use', source: { kind: 'git', url: 'https://host/repo' }, version: 'v1' },
    },
  });
}

test('legacy export with teams and launch cwd round-trips losslessly', t => {
  const root = tempRoot(t);
  const work = join(root, 'work');
  mkdirSync(work);
  writeLegacy(root, 'migrate_project', true, work);
  const exported = exportLegacyProfile(root);
  assert.equal(exported.projectId, 'migrate_project');
  assert.equal(exported.pointerProjectId, null);
  assert.equal(exported.profile.teams!.launchProfiles!.lead.cwd, 'work');
  assert.equal(exported.expandedTeams!.launchProfiles!.lead.cwd, work);
  assert.equal(digest(exported.expandedManifest),
    digest(validatePolicy({ ...exported.legacyManifest, teams: false })));
  assert.equal(teamsBlueprintDigest(exported.expandedTeams),
    teamsBlueprintDigest(exported.legacyTeams));
  assert.equal(exported.target.policyDigest, digest(exported.expandedManifest));
  assert.equal(exported.target.blueprintDigest, teamsBlueprintDigest(exported.expandedTeams));
  assert.equal(existsSync(join(root, '.pi/manifold/cache')), false);
});

test('legacy export without teams is communication-only', t => {
  const root = tempRoot(t);
  writeLegacy(root, 'plain_project', false);
  const exported = exportLegacyProfile(root);
  assert.equal(exported.projectId, 'plain_project');
  assert.equal(exported.profile.teams, undefined);
  assert.equal(exported.expandedTeams, undefined);
  assert.equal(exported.legacyBlueprintDigest, '');
  assert.equal(exported.target.blueprintDigest, '');
  assert.equal(existsSync(join(root, '.pi/manifold/cache')), false);
});

test('prepare stages only the content-addressed cache and is idempotent', t => {
  const root = tempRoot(t);
  writeLegacy(root);
  const configBefore = readFileSync(join(root, '.pi/manifold/config.json'));
  const teamsBefore = readFileSync(join(root, '.pi/manifold/teams.json'));
  const prepared = prepareLegacyMigration(root);
  assert.equal(prepared.profileSha256, sha256(prepared.profileBytes));
  assert.equal(prepared.cachePath,
    join(root, '.pi/manifold/cache/profiles', prepared.profileSha256 + '.json'));
  assert.equal(existsSync(prepared.cachePath), true);
  for (const file of ['project.json', 'lock.json', 'journal.json', 'operator.lock']) {
    assert.equal(existsSync(join(root, '.pi/manifold', file)), false, file);
  }
  assert.equal(existsSync(join(root, '.pi/manifold/state')), false);
  assert.deepEqual(readFileSync(join(root, '.pi/manifold/config.json')), configBefore);
  assert.deepEqual(readFileSync(join(root, '.pi/manifold/teams.json')), teamsBefore);

  const again = prepareLegacyMigration(root);
  assert.equal(again.profileSha256, prepared.profileSha256);
  assert.equal(again.cachePath, prepared.cachePath);
});

test('migration refuses an active profile or a different pointer project id', t => {
  const active = tempRoot(t);
  writeLegacy(active);
  writePointer(active, 'migrate_project', 'main');
  assert.throws(() => prepareLegacyMigration(active), { code: 'CONFLICT' });

  const mismatch = tempRoot(t);
  writeLegacy(mismatch);
  writePointer(mismatch, 'other_project', null);
  assert.throws(() => prepareLegacyMigration(mismatch), { code: 'CONFLICT' });
});

test('an active-null pointer with the same project id is preserved', t => {
  const root = tempRoot(t);
  writeLegacy(root);
  writePointer(root, 'migrate_project', null);
  const pointerBefore = readFileSync(join(root, '.pi/manifold/project.json'));
  const prepared = prepareLegacyMigration(root);
  assert.equal(prepared.projectId, 'migrate_project');
  assert.equal(prepared.pointerProjectId, 'migrate_project');
  assert.deepEqual(readFileSync(join(root, '.pi/manifold/project.json')), pointerBefore);
  assert.equal(existsSync(prepared.cachePath), true);
  assert.equal(existsSync(join(root, '.pi/manifold/lock.json')), false);
  assert.equal(existsSync(join(root, '.pi/manifold/journal.json')), false);
});

test('launch cwd outside the canonical root is refused', t => {
  const root = tempRoot(t);
  const outside = tempRoot(t);
  writeLegacy(root, 'migrate_project', true, outside);
  assert.throws(() => exportLegacyProfile(root), { code: 'INVALID_REQUEST' });
  assert.equal(existsSync(join(root, '.pi/manifold/cache')), false);
});
