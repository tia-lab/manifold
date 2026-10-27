import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { loadActiveConfiguration } from '../src/loader/index.ts';

const SOURCE = { kind: 'url' as const, url: 'https://profiles.example.test' };

function tempRoot(t: { after(fn: () => void): void }): string {
  const root = mkdtempSync(join(tmpdir(), 'manifold-composition-'));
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

function compactProfile(team: string, overrides: Record<string, unknown> = {}): any {
  const role = team;
  const value: any = {
    format: 1,
    humanFacingRole: 'lead',
    roles: { lead: { sendTo: [] }, [role]: { sendTo: [] } },
    teamIds: [team],
    agents: team === 'alpha'
      ? [{ id: 'lead', role: 'lead', team }, { id: 'alpha-1', role, team }]
      : [{ id: 'beta-1', role, team }],
    connection: { serversEnv: 'MANIFOLD_TEST_NATS', auth: { mode: 'none' } },
    teams: {
      templates: {
        [team]: {
          memberSlots: team === 'alpha'
            ? [{ role: 'lead', count: 1 }, { role, count: 1 }]
            : [{ role, count: 1 }],
          topology: { mode: 'sequential' },
          bounds: { minMembers: team === 'alpha' ? 2 : 1,
            maxMembers: team === 'alpha' ? 2 : 1, maxConcurrentAssignments: 1 },
          acceptedTaskKinds: [team + '-task'],
          retirePolicy: { mode: 'owner' },
        },
      },
      taskKinds: { [team + '-task']: { template: team } },
      caps: { maxTeams: 2, maxMembersPerTeam: 2, maxActiveAssignments: 2, maxTeamsPerOwner: 4,
        maxClaimsPerAssignment: 2, meshMaxRounds: 1 },
      permissions: team === 'alpha'
        ? { lead: { mayAssign: true, mayDispatch: true, compose: { templates: ['alpha'] }, scale: { templates: ['alpha'], scope: 'all' }, retireOwn: 'all' }, alpha: {} }
        : { beta: {} },
      launchProfiles: {
        shared: { kind: 'pi', executable: '/usr/local/bin/pi', model: 'shared-model', cwd: '.' },
        [team + '-launch']: { kind: 'pi', executable: '/usr/local/bin/pi', model: team + '-model', cwd: '.' },
      },
      deadlines: { reportedMs: 5000, finalizedMs: 5000, completionSentMs: 5000, maxDeadlineMs: 10000 },
    },
  };
  return { ...value, ...overrides };
}

function writeClone(root: string, name: string, profile: unknown): string {
  const bytes = Buffer.from(JSON.stringify(profile), 'utf8');
  writeBytes(root, '.pi/manifold/profiles/' + name + '.json', bytes);
  return sha256(bytes);
}

function writeUse(root: string, profile: unknown): { sha: string; bytes: Buffer } {
  const bytes = Buffer.from(JSON.stringify(profile), 'utf8');
  const sha = sha256(bytes);
  writeBytes(root, '.pi/manifold/cache/profiles/' + sha + '.json', bytes);
  return { sha, bytes };
}

interface CatalogOptions {
  active?: string;
  selected?: string[];
  allow?: boolean;
  alphaMode?: 'clone' | 'use';
  betaMode?: 'clone' | 'use';
  extra?: Record<string, unknown>;
}

function writeCatalog(
  root: string,
  alpha: any,
  beta: any,
  options: CatalogOptions = {},
): { alphaSha: string; betaSha: string } {
  const alphaMode = options.alphaMode ?? 'clone';
  const betaMode = options.betaMode ?? 'use';
  const alphaSha = alphaMode === 'clone'
    ? writeClone(root, 'alpha', alpha)
    : writeUse(root, alpha).sha;
  const betaSha = betaMode === 'clone'
    ? writeClone(root, 'beta', beta)
    : writeUse(root, beta).sha;
  const pointer: any = {
    format: 1,
    projectId: 'composition_project',
    limits: { maxActiveAttempts: 6, reservedAttempts: 1 },
    active: options.active ?? 'alpha',
    profiles: {
      alpha: alphaMode === 'clone'
        ? { mode: 'clone' }
        : { mode: 'use', source: SOURCE, version: 'v1' },
      beta: betaMode === 'clone'
        ? { mode: 'clone' }
        : { mode: 'use', source: SOURCE, version: 'v1' },
      ...(options.extra ?? {}),
    },
  };
  if (options.allow !== undefined) pointer.allow_multi_profile = options.allow;
  if (options.selected !== undefined) pointer.active_profiles = options.selected;
  writeJson(root, '.pi/manifold/project.json', pointer);
  if (alphaMode === 'use' || betaMode === 'use') {
    const lock: any = { format: 1, profiles: {} };
    if (alphaMode === 'use') {
      lock.profiles.alpha = { source: SOURCE, version: 'v1',
        resolved: { commit: null, sha256: alphaSha, bytes: readFileSync(join(root,
          '.pi/manifold/cache/profiles/' + alphaSha + '.json')).length }, fetchedAt: 1 };
    }
    if (betaMode === 'use') {
      lock.profiles.beta = { source: SOURCE, version: 'v1',
        resolved: { commit: null, sha256: betaSha, bytes: readFileSync(join(root,
          '.pi/manifold/cache/profiles/' + betaSha + '.json')).length }, fetchedAt: 1 };
    }
    writeJson(root, '.pi/manifold/lock.json', lock);
  }
  return { alphaSha, betaSha };
}

function assertRejectedCode(fn: () => unknown, codes: string[], label: string): void {
  assert.throws(fn, (error: any) => {
    assert.ok(error && typeof error.code === 'string', label + ': no error code');
    assert.ok(codes.includes(error.code), label + ': unexpected code ' + error.code);
    return true;
  });
}

test('default-off keeps the existing single-profile load unchanged', t => {
  const root = tempRoot(t);
  const alpha = compactProfile('alpha');
  const { alphaSha } = writeCatalog(root, alpha, compactProfile('beta'), {
    betaMode: 'clone', selected: undefined, allow: undefined,
  });
  const loaded = loadActiveConfiguration(root);
  assert.equal(loaded.mode, 'profile');
  assert.equal(loaded.active, 'alpha');
  assert.equal(loaded.allowMultiProfile, false);
  assert.equal(loaded.sourceDigest, alphaSha);
  assert.deepEqual(loaded.manifest.teamIds, ['alpha']);
  assert.deepEqual(loaded.manifest.agents.map(agent => agent.id), ['lead', 'alpha-1']);
});

test('allow_multi_profile false or absent rejects active_profiles instead of ignoring it', t => {
  const cases: Array<{ allow?: boolean }> = [{}, { allow: false }];
  for (const { allow } of cases) {
    const root = tempRoot(t);
    writeCatalog(root, compactProfile('alpha'), compactProfile('beta'), {
      allow, selected: ['alpha', 'beta'], betaMode: 'clone',
    });
    assertRejectedCode(() => loadActiveConfiguration(root), ['INVALID_REQUEST'],
      'allow=' + String(allow));
  }
});

test('allow_multi_profile true requires an explicit nonempty unique selection', t => {
  const cases: Array<string[] | undefined> = [undefined, [], ['alpha', 'alpha'],
    ['alpha', 'missing'], ['beta'], ['beta', 'alpha']];
  for (const selected of cases) {
    const root = tempRoot(t);
    writeCatalog(root, compactProfile('alpha'), compactProfile('beta'), {
      allow: true, selected, betaMode: 'clone',
    });
    assertRejectedCode(() => loadActiveConfiguration(root), ['INVALID_REQUEST'],
      'selected=' + JSON.stringify(selected));
  }
});

test('explicit selection composes two teams through real clone/use/recovery paths', t => {
  const root = tempRoot(t);
  const alpha = compactProfile('alpha');
  const beta = compactProfile('beta');
  const { alphaSha, betaSha } = writeCatalog(root, alpha, beta, {
    allow: true, selected: ['alpha', 'beta'], betaMode: 'use',
  });
  const loaded = loadActiveConfiguration(root);
  assert.equal(loaded.mode, 'profile');
  assert.equal(loaded.active, 'alpha');
  assert.equal(loaded.allowMultiProfile, true);
  assert.deepEqual(loaded.activeProfiles, ['alpha', 'beta']);
  assert.deepEqual([...loaded.manifest.teamIds].sort(), ['alpha', 'beta']);
  assert.deepEqual(loaded.manifest.agents.map(agent => agent.id).sort(),
    ['alpha-1', 'beta-1', 'lead']);
  assert.deepEqual(Object.keys(loaded.manifest.roles).sort(), ['alpha', 'beta', 'lead']);
  assert.equal(loaded.manifest.humanFacingRole, 'lead');
  assert.deepEqual(loaded.manifest.connection, alpha.connection);
  assert.equal(loaded.limits.maxActiveAttempts, 6);
  assert.ok(loaded.teams);
  assert.deepEqual(Object.keys(loaded.teams!.templates).sort(), ['alpha', 'beta']);
  assert.deepEqual(Object.keys(loaded.teams!.taskKinds).sort(),
    ['alpha-task', 'beta-task']);
  assert.deepEqual(Object.keys(loaded.teams!.launchProfiles ?? {}).sort(),
    ['alpha-launch', 'beta-launch', 'shared']);
  assert.equal(loaded.teams!.launchProfiles!.shared.model, 'shared-model');
  assert.deepEqual(loaded.teams!.caps, alpha.teams.caps);
  assert.deepEqual(loaded.teams!.deadlines, alpha.teams.deadlines);
  assert.equal(loaded.teams!.permissions.lead.mayAssign, true);
  assert.equal(loaded.teams!.permissions.beta.mayAssign, false);
  assert.match(loaded.sourceDigest, /^[0-9a-f]{64}$/);
  assert.notEqual(loaded.sourceDigest, alphaSha);
  assert.notEqual(loaded.sourceDigest, betaSha);
  assert.equal(loadActiveConfiguration(root).sourceDigest, loaded.sourceDigest);
});

test('an unselected catalog entry is not loaded, even when it is broken', t => {
  const root = tempRoot(t);
  writeCatalog(root, compactProfile('alpha'), compactProfile('beta'), {
    allow: true, selected: ['alpha', 'beta'], betaMode: 'clone',
    extra: { gamma: { mode: 'clone' } },
  });
  const loaded = loadActiveConfiguration(root);
  assert.deepEqual([...loaded.manifest.teamIds].sort(), ['alpha', 'beta']);
  assert.throws(() => readJson(root, '.pi/manifold/profiles/gamma.json'));
});

test('unequal duplicate definitions are rejected, not last-wins or unioned', t => {
  const cases: Array<{ label: string; change: (beta: any) => void }> = [
    { label: 'role', change: beta => { beta.roles.lead.sendTo = [{ role: 'beta', scope: 'same-team' }]; } },
    { label: 'agent', change: beta => {
      beta.roles.alpha = { sendTo: [] };
      beta.teamIds.push('alpha');
      beta.agents.push({ id: 'alpha-1', role: 'beta', team: 'beta' });
    } },
    { label: 'template', change: beta => {
      beta.teams.templates.alpha = { ...beta.teams.templates.beta, acceptedTaskKinds: ['alpha-task'] };
      beta.teams.taskKinds['alpha-task'] = { template: 'alpha' };
    } },
    { label: 'taskKind', change: beta => {
      beta.teams.templates.beta.acceptedTaskKinds.push('alpha-task');
      beta.teams.taskKinds['alpha-task'] = { template: 'beta' };
    } },
    { label: 'launchProfile', change: beta => { beta.teams.launchProfiles.shared.model = 'other-model'; } },
    { label: 'permission', change: beta => {
      beta.teams.templates.beta.acceptedTaskKinds.push('alpha-task');
      beta.teams.taskKinds['alpha-task'] = { template: 'beta' };
      beta.teams.permissions.lead = { mayAssign: false };
    } },
    { label: 'humanFacingRole', change: beta => { beta.humanFacingRole = 'beta'; } },
    { label: 'connection', change: beta => {
      beta.connection = { serversEnv: 'OTHER_TEST_NATS', auth: { mode: 'none' } };
    } },
  ];
  for (const { label, change } of cases) {
    const root = tempRoot(t);
    const beta = compactProfile('beta');
    change(beta);
    writeCatalog(root, compactProfile('alpha'), beta, {
      allow: true, selected: ['alpha', 'beta'], betaMode: 'clone',
    });
    assertRejectedCode(() => loadActiveConfiguration(root), ['CONFLICT'], label);
  }
});

test('composition rejects a second distinct human-facing agent', t => {
  const beta = compactProfile('beta');
  beta.agents.push({ id: 'second-lead', role: 'lead', team: 'beta' });
  const twoRoot = tempRoot(t);
  writeCatalog(twoRoot, compactProfile('alpha'), beta, {
    allow: true, selected: ['alpha', 'beta'], betaMode: 'clone',
  });
  assertRejectedCode(() => loadActiveConfiguration(twoRoot), ['CONFLICT'],
    'second human-facing agent across profiles');

  const alpha = compactProfile('alpha');
  alpha.agents.push({ id: 'second-lead', role: 'lead', team: 'alpha' });
  const oneRoot = tempRoot(t);
  writeCatalog(oneRoot, alpha, compactProfile('beta'), {
    allow: true, selected: ['alpha'], betaMode: 'clone',
  });
  assertRejectedCode(() => loadActiveConfiguration(oneRoot), ['CONFLICT'],
    'second human-facing agent in one composition');
});

test('an identical shared human-facing agent deduplicates', t => {
  const beta = compactProfile('beta');
  beta.teamIds.push('alpha');
  beta.agents.push({ id: 'lead', role: 'lead', team: 'alpha' });
  const root = tempRoot(t);
  writeCatalog(root, compactProfile('alpha'), beta, {
    allow: true, selected: ['alpha', 'beta'], betaMode: 'clone',
  });
  const loaded = loadActiveConfiguration(root);
  assert.equal(loaded.manifest.agents.filter(agent => agent.role === 'lead').length, 1);
  assert.equal(loaded.manifest.agents.filter(agent => agent.id === 'lead').length, 1);
});

test('composition permits zero human-facing agents', t => {
  const alpha = compactProfile('alpha');
  alpha.agents = alpha.agents.filter((agent: { role: string }) => agent.role !== 'lead');
  const root = tempRoot(t);
  writeCatalog(root, alpha, compactProfile('beta'), {
    allow: true, selected: ['alpha', 'beta'], betaMode: 'clone',
  });
  const loaded = loadActiveConfiguration(root);
  assert.equal(loaded.manifest.agents.some(agent => agent.role === 'lead'), false);
});

test('default-off single-profile human-facing policy is unchanged', t => {
  const alpha = compactProfile('alpha');
  alpha.agents.push({ id: 'second-lead', role: 'lead', team: 'alpha' });
  const root = tempRoot(t);
  writeCatalog(root, alpha, compactProfile('beta'), { betaMode: 'clone' });
  const loaded = loadActiveConfiguration(root);
  assert.equal(loaded.allowMultiProfile, false);
  assert.equal(loaded.manifest.agents.filter(agent => agent.role === 'lead').length, 2);
});

test('composition keeps constructor and toString as own ids', t => {
  const alpha = compactProfile('alpha');
  const beta = compactProfile('beta');
  const special = ['constructor', 'toString'];
  for (const value of [alpha, beta]) {
    value.roles = Object.fromEntries([
      ...Object.entries(value.roles),
      ...special.map(id => [id, { sendTo: [] }]),
    ]);
    value.teams.permissions = Object.fromEntries([
      ...Object.entries(value.teams.permissions),
      ...special.map(id => [id, {}]),
    ]);
  }
  const root = tempRoot(t);
  writeCatalog(root, alpha, beta, {
    allow: true, selected: ['alpha', 'beta'], betaMode: 'clone',
  });
  const loaded = loadActiveConfiguration(root);
  for (const id of special) {
    assert.equal(Object.hasOwn(loaded.manifest.roles, id), true);
    assert.equal(Object.hasOwn(loaded.teams!.permissions, id), true);
  }
  assert.equal(Object.getPrototypeOf(loaded.manifest.roles), Object.prototype);
  assert.equal(Object.getPrototypeOf(loaded.teams!.permissions), Object.prototype);
});

test('composition rejects __proto__ definition keys with INVALID_REQUEST', t => {
  const alpha = compactProfile('alpha');
  const beta = compactProfile('beta');
  for (const value of [alpha, beta]) {
    value.roles = Object.fromEntries([
      ...Object.entries(value.roles),
      ['__proto__', { sendTo: [] }],
    ]);
    value.teams.permissions = Object.fromEntries([
      ...Object.entries(value.teams.permissions),
      ['__proto__', {}],
    ]);
  }
  const twoRoot = tempRoot(t);
  writeCatalog(twoRoot, alpha, beta, {
    allow: true, selected: ['alpha', 'beta'], betaMode: 'clone',
  });
  assertRejectedCode(() => loadActiveConfiguration(twoRoot), ['INVALID_REQUEST'],
    '__proto__ in two selected profiles');

  const oneRoot = tempRoot(t);
  writeCatalog(oneRoot, alpha, compactProfile('beta'), {
    allow: true, selected: ['alpha'], betaMode: 'clone',
  });
  assertRejectedCode(() => loadActiveConfiguration(oneRoot), ['CONFLICT', 'INVALID_REQUEST'],
    '__proto__ in one selected profile');
});

test('composition rejects a __proto__ role with an unresolved route', t => {
  const alpha = compactProfile('alpha');
  alpha.roles = Object.fromEntries([
    ...Object.entries(alpha.roles),
    ['__proto__', { sendTo: [{ role: 'missing-role', scope: 'same-team' }] }],
  ]);
  const root = tempRoot(t);
  writeCatalog(root, alpha, compactProfile('beta'), {
    allow: true, selected: ['alpha', 'beta'], betaMode: 'clone',
  });
  assertRejectedCode(() => loadActiveConfiguration(root), ['INVALID_REQUEST'],
    '__proto__ role with unresolved route');
});

test('composition rejects a __proto__ template without base bounds or retire policy', t => {
  const alpha = compactProfile('alpha');
  alpha.teams.templates = Object.fromEntries([
    ...Object.entries(alpha.teams.templates),
    ['__proto__', {
      memberSlots: [{ role: 'lead', count: 1 }],
      topology: { mode: 'sequential' },
    }],
  ]);
  const root = tempRoot(t);
  writeCatalog(root, alpha, compactProfile('beta'), {
    allow: true, selected: ['alpha', 'beta'], betaMode: 'clone',
  });
  assertRejectedCode(() => loadActiveConfiguration(root), ['INVALID_REQUEST'],
    '__proto__ template missing bounds/retire');
});

test('default-off does not newly reject a __proto__ id', t => {
  const alpha = compactProfile('alpha');
  alpha.roles = Object.fromEntries([
    ...Object.entries(alpha.roles),
    ['__proto__', { sendTo: [] }],
  ]);
  alpha.teams.permissions = Object.fromEntries([
    ...Object.entries(alpha.teams.permissions),
    ['__proto__', {}],
  ]);
  const root = tempRoot(t);
  writeCatalog(root, alpha, compactProfile('beta'), { betaMode: 'clone' });
  const loaded = loadActiveConfiguration(root);
  assert.equal(loaded.allowMultiProfile, false);
  assert.equal(loaded.active, 'alpha');
});

test('primary budget is used once, never summed or taken from a secondary profile', t => {
  const root = tempRoot(t);
  writeCatalog(root, compactProfile('alpha'), compactProfile('beta'), {
    allow: true, selected: ['alpha', 'beta'], betaMode: 'clone',
  });
  const loaded = loadActiveConfiguration(root);
  assert.equal(loaded.limits.maxActiveAttempts, 6);
  assert.equal(loaded.teams!.caps.maxActiveAssignments, 2);
  assert.equal(loaded.teams!.caps.maxTeams, 2);
  assert.equal(loaded.teams!.caps.meshMaxRounds, 1);
  assert.equal(loaded.teams!.deadlines!.reportedMs, 5000);
});

test('primary-global budgets ignore non-primary values and never sum them', t => {
  const root = tempRoot(t);
  writeCatalog(root, compactProfile('alpha'), compactProfile('beta'), {
    allow: true, selected: ['alpha', 'beta'], betaMode: 'clone',
  });
  const same = loadActiveConfiguration(root);

  const beta = compactProfile('beta');
  beta.teams.caps = { ...beta.teams.caps, maxTeams: 4, maxActiveAssignments: 9 };
  beta.teams.deadlines = { ...beta.teams.deadlines, reportedMs: 9000 };
  writeClone(root, 'beta', beta);
  const different = loadActiveConfiguration(root);
  assert.equal(different.limits.maxActiveAttempts, 6);
  assert.deepEqual(different.teams!.caps, same.teams!.caps);
  assert.deepEqual(different.teams!.deadlines, same.teams!.deadlines);
  assert.equal(different.policyDigest, same.policyDigest);
  assert.equal(different.blueprintDigest, same.blueprintDigest);
  assert.notEqual(different.sourceDigest, same.sourceDigest);
});

test('selection order contributes to the composition source digest', t => {
  const abRoot = tempRoot(t);
  writeCatalog(abRoot, compactProfile('alpha'), compactProfile('beta'), {
    allow: true, selected: ['alpha', 'beta'], betaMode: 'clone',
  });
  const ab = loadActiveConfiguration(abRoot);

  const baRoot = tempRoot(t);
  writeCatalog(baRoot, compactProfile('alpha'), compactProfile('beta'), {
    active: 'beta', allow: true, selected: ['beta', 'alpha'], betaMode: 'clone',
  });
  const ba = loadActiveConfiguration(baRoot);
  assert.equal(ab.active, 'alpha');
  assert.equal(ba.active, 'beta');
  assert.deepEqual([...ab.manifest.teamIds].sort(), [...ba.manifest.teamIds].sort());
  assert.notEqual(ab.sourceDigest, ba.sourceDigest);
});

test('inline project.json rejects composition-only fields', t => {
  const root = tempRoot(t);
  writeJson(root, '.pi/manifold/project.json', {
    ...compactProfile('alpha'), projectId: 'inline_project', limits: { maxActiveAttempts: 6, reservedAttempts: 1 },
    allow_multi_profile: true, active_profiles: ['alpha'],
  });
  assertRejectedCode(() => loadActiveConfiguration(root), ['INVALID_REQUEST'], 'inline composition');
});

test('source digest covers every selected input, including a secondary-only change', t => {
  const root = tempRoot(t);
  const { betaSha } = writeCatalog(root, compactProfile('alpha'), compactProfile('beta'), {
    allow: true, selected: ['alpha', 'beta'], betaMode: 'clone',
  });
  const first = loadActiveConfiguration(root);
  const beta = compactProfile('beta');
  beta.teams.launchProfiles['beta-launch'].model = 'changed-model';
  const secondSha = writeClone(root, 'beta', beta);
  const second = loadActiveConfiguration(root);
  assert.notEqual(secondSha, betaSha);
  assert.notEqual(second.sourceDigest, first.sourceDigest);
  assert.equal(second.policyDigest, first.policyDigest);
  assert.notEqual(second.blueprintDigest, first.blueprintDigest);
  assert.equal(second.teams!.launchProfiles!['beta-launch'].model, 'changed-model');
});

test('corruption in a selected non-primary use or clone profile fails closed', t => {
  const useRoot = tempRoot(t);
  const beta = compactProfile('beta');
  const { betaSha } = writeCatalog(useRoot, compactProfile('alpha'), beta, {
    allow: true, selected: ['alpha', 'beta'], betaMode: 'use',
  });
  writeBytes(useRoot, '.pi/manifold/cache/profiles/' + betaSha + '.json',
    Buffer.from(JSON.stringify({ ...beta, teamIds: [...beta.teamIds, 'extra'] }), 'utf8'));
  assertRejectedCode(() => loadActiveConfiguration(useRoot), ['STORAGE_UNAVAILABLE'],
    'corrupt selected cache');

  const cloneRoot = tempRoot(t);
  writeCatalog(cloneRoot, compactProfile('alpha'), compactProfile('beta'), {
    allow: true, selected: ['alpha', 'beta'], betaMode: 'clone',
  });
  rmSync(join(cloneRoot, '.pi/manifold/profiles/beta.json'));
  assertRejectedCode(() => loadActiveConfiguration(cloneRoot), ['STORAGE_UNAVAILABLE'],
    'missing selected clone');
});

test('any journal while composition is enabled blocks load and names recovery', t => {
  for (const affectsActive of [true, false]) {
    const root = tempRoot(t);
    writeCatalog(root, compactProfile('alpha'), compactProfile('beta'), {
      allow: true, selected: ['alpha', 'beta'], betaMode: 'clone',
    });
    writeJson(root, '.pi/manifold/journal.json', { format: 1, affectsActive });
    assertRejectedCode(() => loadActiveConfiguration(root), ['STORAGE_UNAVAILABLE'],
      'journal affectsActive=' + String(affectsActive));
    assert.throws(() => loadActiveConfiguration(root), /manifold-profile recover/);
  }
});
