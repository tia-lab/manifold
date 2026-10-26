import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { digest, validatePolicy } from '../src/policy.ts';
import { teamsBlueprintDigest, validateTeamsBlueprint, validateTeamsBlueprintPolicy } from '../src/teams-blueprint.ts';
import { validateLaunchProfiles } from '../src/herdr.ts';
import { validateProfile } from '../src/loader/schema.ts';
import { expandProfile } from '../src/loader/expand.ts';
import type { Profile } from '../src/types/profile.ts';

const repoRoot = realpathSync(resolve(import.meta.dirname, '..'));

function rawProfile(): any {
  return {
    format: 1,
    humanFacingRole: 'lead',
    roles: { lead: {}, worker: {} },
    teamIds: ['main'],
    agents: [
      { id: 'lead', role: 'lead', team: 'main' },
      { id: 'worker', role: 'worker', team: 'main' },
    ],
    connection: { serversEnv: 'MANIFOLD_TEST_NATS', auth: { mode: 'none' } },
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
      launchProfiles: { lead: { kind: 'pi', executable: '/usr/bin/pi', model: 'test-model', cwd: '.' } },
    },
  };
}

function minimalProfile(): Profile {
  return validateProfile(rawProfile());
}

test('the repository config and teams file round-trip through a compact profile', () => {
  const legacy = JSON.parse(readFileSync(join(repoRoot, '.pi/manifold/config.json'), 'utf8'));
  const blueprint = JSON.parse(readFileSync(join(repoRoot, '.pi/manifold/teams.json'), 'utf8'));
  const compact = {
    format: 1,
    humanFacingRole: legacy.humanFacingRole,
    roles: legacy.roles,
    teamIds: legacy.teamIds,
    agents: legacy.agents,
    maxActiveAttempts: legacy.maxActiveAttempts,
    connection: legacy.connection,
    teams: {
      templates: blueprint.templates,
      taskKinds: blueprint.taskKinds,
      caps: blueprint.caps,
      permissions: blueprint.permissions,
      launchProfiles: Object.fromEntries(Object.entries(blueprint.launchProfiles).map(([id, value]: [string, any]) => [
        id, { ...value, cwd: relative(repoRoot, value.cwd) || '.' },
      ])),
      ...(blueprint.deadlines ? { deadlines: blueprint.deadlines } : {}),
    },
  };
  const expanded = expandProfile(validateProfile(compact), legacy.projectId, repoRoot);
  assert.equal(digest(expanded.manifest), digest(validatePolicy({ ...legacy, teams: false })));
  assert.equal(teamsBlueprintDigest(expanded.teams), teamsBlueprintDigest(validateTeamsBlueprint(blueprint)));
  assert.equal(expanded.manifest.teams, false);
  assert.equal(expanded.manifest.projectId, legacy.projectId);
});

test('format 1 is strict and rejects projectId, version, blueprint and unknown fields', () => {
  assert.throws(() => validateProfile({ ...rawProfile(), projectId: 'other' }), { code: 'INVALID_REQUEST' });
  assert.throws(() => validateProfile({ ...rawProfile(), version: 1 }), { code: 'INVALID_REQUEST' });
  assert.throws(() => validateProfile({ ...rawProfile(), blueprint: {} }), { code: 'INVALID_REQUEST' });
  assert.throws(() => validateProfile({ ...rawProfile(), unknown: true }), { code: 'INVALID_REQUEST' });
  assert.throws(() => validateProfile({ ...rawProfile(), teams: false }), { code: 'INVALID_REQUEST' });
  assert.throws(() => validateProfile({ ...rawProfile(), format: 2 }), { code: 'INVALID_REQUEST' });
  const missingFormat = rawProfile();
  delete missingFormat.format;
  assert.throws(() => validateProfile(missingFormat), { code: 'INVALID_REQUEST' });
  const badTeams = rawProfile();
  badTeams.teams.extra = true;
  assert.throws(() => validateProfile(badTeams), { code: 'INVALID_REQUEST' });
});

test('omitting teams is communication only and supplied teams use blueprint defaults', () => {
  const absent = rawProfile();
  delete absent.teams;
  const expanded = expandProfile(validateProfile(absent), 'test_project', repoRoot);
  assert.equal(expanded.manifest.teams, false);
  assert.equal(expanded.teams, undefined);

  const defaults = rawProfile();
  delete defaults.teams.taskKinds;
  delete defaults.teams.launchProfiles;
  const withDefaults = expandProfile(validateProfile(defaults), 'test_project', repoRoot);
  assert.deepEqual(withDefaults.teams!.taskKinds, {});
  assert.deepEqual(withDefaults.teams!.caps, {
    maxTeams: 64, maxMembersPerTeam: 16, maxActiveAssignments: 64,
    maxClaimsPerAssignment: 8, meshMaxRounds: 3,
  });
  assert.deepEqual(withDefaults.teams!.permissions, {});
  assert.equal(withDefaults.teams!.launchProfiles, undefined);
  assert.equal(withDefaults.teams!.deadlines, undefined);
});

test('roles without sendTo default to an empty route list', () => {
  const parsed = validateProfile(rawProfile());
  assert.deepEqual(parsed.roles.lead, { sendTo: [] });
  const expanded = expandProfile(parsed, 'test_project', repoRoot);
  assert.deepEqual(expanded.manifest.roles.lead, { sendTo: [] });
});

test('launch cwd is relative and expands inside the root; escape, symlink and missing cwd refuse', t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'manifold-profile-')));
  const outside = realpathSync(mkdtempSync(join(tmpdir(), 'manifold-profile-outside-')));
  t.after(() => { rmSync(root, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); });
  const nested = join(root, 'nested');
  mkdirSync(nested);
  symlinkSync(outside, join(root, 'link'));

  const relativeCwd = rawProfile();
  relativeCwd.teams.launchProfiles.lead.cwd = 'nested';
  assert.equal(expandProfile(validateProfile(relativeCwd), 'test_project', root).teams!.launchProfiles!.lead.cwd, nested);

  const defaultCwd = rawProfile();
  delete defaultCwd.teams.launchProfiles.lead.cwd;
  const parsedDefault = validateProfile(defaultCwd);
  assert.equal(parsedDefault.teams!.launchProfiles!.lead.cwd, '.');
  assert.equal(expandProfile(parsedDefault, 'test_project', root).teams!.launchProfiles!.lead.cwd, root);

  for (const cwd of ['/tmp', '..', '../outside', 'nested/../../outside']) {
    const bad = rawProfile();
    bad.teams.launchProfiles.lead.cwd = cwd;
    assert.throws(() => validateProfile(bad), { code: 'INVALID_REQUEST' });
  }
  for (const cwd of ['link', 'missing']) {
    const bad = rawProfile();
    bad.teams.launchProfiles.lead.cwd = cwd;
    const parsed = validateProfile(bad);
    assert.throws(() => expandProfile(parsed, 'test_project', root));
  }
});

test('expansion digests are stable for identical input', () => {
  const first = expandProfile(minimalProfile(), 'test_project', repoRoot);
  const second = expandProfile(minimalProfile(), 'test_project', repoRoot);
  assert.equal(digest(first.manifest), digest(second.manifest));
  assert.equal(teamsBlueprintDigest(first.teams), teamsBlueprintDigest(second.teams));
});

test('existing policy, blueprint and launch validators still gate expansion', () => {
  const duplicate = rawProfile();
  duplicate.agents.push({ ...duplicate.agents[0] });
  assert.throws(() => expandProfile(validateProfile(duplicate), 'test_project', repoRoot), { code: 'INVALID_REQUEST' });

  const unresolved = rawProfile();
  unresolved.agents[0].role = 'missing';
  assert.throws(() => expandProfile(validateProfile(unresolved), 'test_project', repoRoot), { code: 'INVALID_REQUEST' });

  const reserved = rawProfile();
  reserved.agents[0].id = 'control';
  assert.throws(() => expandProfile(validateProfile(reserved), 'test_project', repoRoot), { code: 'INVALID_REQUEST' });

  const undeclared = rawProfile();
  undeclared.teams.permissions = { ghost: {} };
  assert.throws(() => expandProfile(validateProfile(undeclared), 'test_project', repoRoot), { code: 'INVALID_REQUEST' });

  const identityArgument = rawProfile();
  identityArgument.teams.launchProfiles.lead.arguments = ['--manifold-agent', 'lead'];
  assert.throws(() => validateProfile(identityArgument), { code: 'INVALID_REQUEST' });

  const secretModel = rawProfile();
  secretModel.teams.launchProfiles.lead.model = 'token=abc';
  assert.throws(() => validateProfile(secretModel), { code: 'INVALID_REQUEST' });

  const expanded = expandProfile(minimalProfile(), 'test_project', repoRoot);
  assert.doesNotThrow(() => validatePolicy(expanded.manifest));
  assert.doesNotThrow(() => validateTeamsBlueprint(expanded.teams));
  assert.doesNotThrow(() => validateTeamsBlueprintPolicy(expanded.teams!, expanded.manifest));
  assert.doesNotThrow(() => validateLaunchProfiles(repoRoot, expanded.teams!));
});
