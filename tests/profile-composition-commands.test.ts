import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runProfileCommand } from '../src/loader/commands/runner.ts';
import { writeCachedProfile } from '../src/loader/cache.ts';
import { loadActiveConfiguration } from '../src/loader/index.ts';
import { Store } from '../src/storage/store.ts';

const SOURCE = { kind: 'url' as const, url: 'https://profiles.example.test' };

function tempRoot(t: { after(fn: () => void): void }): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'manifold-composition-cmd-')));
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

function cachePath(root: string, sha: string): string {
  return join(root, '.pi/manifold/cache/profiles', sha + '.json');
}

function withProto(value: any): any {
  value.roles = Object.fromEntries([
    ...Object.entries(value.roles),
    ['__proto__', { sendTo: [] }],
  ]);
  value.teams.permissions = Object.fromEntries([
    ...Object.entries(value.teams.permissions),
    ['__proto__', {}],
  ]);
  return value;
}

function profile(team: string): any {
  return {
    format: 1,
    humanFacingRole: 'lead',
    roles: { lead: { sendTo: [] }, [team]: { sendTo: [] } },
    teamIds: [team],
    agents: team === 'alpha'
      ? [{ id: 'lead', role: 'lead', team }, { id: 'alpha-1', role: team, team }]
      : [{ id: team + '-1', role: team, team }],
    connection: { serversEnv: 'MANIFOLD_TEST_NATS', auth: { mode: 'none' } },
    teams: {
      templates: {
        [team]: {
          memberSlots: team === 'alpha'
            ? [{ role: 'lead', count: 1 }, { role: team, count: 1 }]
            : [{ role: team, count: 1 }],
          topology: { mode: 'sequential' },
          bounds: { minMembers: team === 'alpha' ? 2 : 1,
            maxMembers: team === 'alpha' ? 2 : 1, maxConcurrentAssignments: 1 },
          acceptedTaskKinds: [team + '-task'],
          retirePolicy: { mode: 'owner' },
        },
      },
      taskKinds: { [team + '-task']: { template: team } },
      permissions: team === 'alpha'
        ? { lead: { mayAssign: true, mayDispatch: true, compose: { templates: ['alpha'] }, scale: { templates: ['alpha'], scope: 'all' }, retireOwn: 'all' }, alpha: {} }
        : { [team]: {} },
    },
  };
}

function writeCatalog(root: string, options: {
  betaMode?: 'clone' | 'use';
  alpha?: any;
  beta?: any;
  allow?: boolean;
  selected?: string[];
} = {}): {
  betaSha?: string; pointerBytes: Buffer; lockBytes: Buffer | null;
} {
  const alpha = options.alpha ?? profile('alpha');
  const beta = options.beta ?? profile('beta');
  const alphaBytes = Buffer.from(JSON.stringify(alpha), 'utf8');
  const betaBytes = Buffer.from(JSON.stringify(beta), 'utf8');
  writeBytes(root, '.pi/manifold/profiles/alpha.json', alphaBytes);
  const betaMode = options.betaMode ?? 'use';
  let betaSha: string | undefined;
  if (betaMode === 'clone') {
    writeBytes(root, '.pi/manifold/profiles/beta.json', betaBytes);
  } else {
    betaSha = writeCachedProfile(root, betaBytes);
  }
  writeJson(root, '.pi/manifold/project.json', {
    format: 1,
    projectId: 'composition_project',
    limits: { maxActiveAttempts: 8, reservedAttempts: 1 },
    active: 'alpha',
    allow_multi_profile: true,
    active_profiles: ['alpha', 'beta'],
    profiles: {
      alpha: { mode: 'clone' },
      beta: betaMode === 'clone' ? { mode: 'clone' } : { mode: 'use', source: SOURCE, version: 'v1' },
    },
  });
  if (betaMode === 'use') {
    writeJson(root, '.pi/manifold/lock.json', {
      format: 1,
      profiles: {
        beta: { source: SOURCE, version: 'v1',
          resolved: { commit: null, sha256: betaSha, bytes: betaBytes.length }, fetchedAt: 1 },
      },
    });
  }
  return {
    betaSha,
    pointerBytes: readFileSync(join(root, '.pi/manifold/project.json')),
    lockBytes: existsSync(join(root, '.pi/manifold/lock.json'))
      ? readFileSync(join(root, '.pi/manifold/lock.json')) : null,
  };
}

type RunContext = {
  liveBinding?: boolean;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
};

async function run(root: string, line: string, context: RunContext = {}): Promise<any> {
  return runProfileCommand(root, line, { trusted: true, liveBinding: false, ...context });
}

function assertRejected(fn: () => Promise<unknown>, codes: string[], label: string): Promise<void> {
  return assert.rejects(fn, (error: any) => {
    assert.ok(error && typeof error.code === 'string', label + ': no error code');
    assert.ok(codes.includes(error.code), label + ': unexpected code ' + error.code);
    return true;
  });
}

test('status reads a composition without dropping it', async t => {
  const root = tempRoot(t);
  const before = writeCatalog(root);
  const status = await run(root, 'status');
  assert.equal(status.mode, 'profile');
  assert.equal(status.active, 'alpha');
  assert.equal(status.allowMultiProfile, true);
  assert.deepEqual(status.activeProfiles, ['alpha', 'beta']);
  assert.ok(status.policyDigest);
  assert.ok(status.profiles.alpha);
  assert.ok(status.profiles.beta);
  assert.deepEqual(readFileSync(join(root, '.pi/manifold/project.json')), before.pointerBytes);
  assert.deepEqual(readFileSync(join(root, '.pi/manifold/lock.json')), before.lockBytes);
});

test('removing a selected secondary profile refuses before effects', async t => {
  const root = tempRoot(t);
  const before = writeCatalog(root, { betaMode: 'clone' });
  await assertRejected(() => run(root, 'remove beta'), ['CONFLICT'], 'remove selected beta');
  assert.deepEqual(readFileSync(join(root, '.pi/manifold/project.json')), before.pointerBytes);
  assert.equal(existsSync(join(root, '.pi/manifold/profiles/beta.json')), true);
  assert.equal(existsSync(join(root, '.pi/manifold/journal.json')), false);
});

test('gc keeps every selected lock root and removes only unreferenced blobs', async t => {
  const root = tempRoot(t);
  const before = writeCatalog(root, { betaMode: 'use' });
  const orphan = writeCachedProfile(root,
    Buffer.from(JSON.stringify({ ...profile('beta'), teamIds: [...profile('beta').teamIds, 'extra'] }), 'utf8'));
  const result = await run(root, 'gc');
  assert.equal(result.ok, true);
  assert.equal(existsSync(join(root, '.pi/manifold/cache/profiles/' + before.betaSha + '.json')), true);
  assert.equal(existsSync(join(root, '.pi/manifold/cache/profiles/' + orphan + '.json')), false);
  assert.deepEqual(readFileSync(join(root, '.pi/manifold/project.json')), before.pointerBytes);
  assert.deepEqual(readFileSync(join(root, '.pi/manifold/lock.json')), before.lockBytes);
});

test('update and clone on a selected profile refuse before fetch or effects', async t => {
  const root = tempRoot(t);
  const before = writeCatalog(root, { betaMode: 'use' });
  let fetched = false;
  const fetch = async () => {
    fetched = true;
    throw new Error('selected update must not fetch');
  };
  await assertRejected(() => run(root, 'update beta v2', { fetch }), ['CONFLICT'], 'update selected');
  assert.equal(fetched, false);
  await assertRejected(() => run(root, 'clone beta'), ['CONFLICT'], 'clone selected');
  assert.deepEqual(readFileSync(join(root, '.pi/manifold/project.json')), before.pointerBytes);
  assert.deepEqual(readFileSync(join(root, '.pi/manifold/lock.json')), before.lockBytes);
  assert.equal(existsSync(join(root, '.pi/manifold/profiles/beta.json')), false);
  assert.equal(existsSync(join(root, '.pi/manifold/journal.json')), false);
});

test('use and switch refuse while composition is enabled', async t => {
  const root = tempRoot(t);
  const before = writeCatalog(root);
  for (const line of ['use beta', 'switch beta']) {
    await assertRejected(() => run(root, line), ['CONFLICT'], line);
    assert.deepEqual(readFileSync(join(root, '.pi/manifold/project.json')), before.pointerBytes);
    assert.deepEqual(readFileSync(join(root, '.pi/manifold/lock.json')), before.lockBytes);
  }
});

test('adding an unselected profile leaves the composition unchanged', async t => {
  const root = tempRoot(t);
  writeCatalog(root, { betaMode: 'clone' });
  const before = await run(root, 'status');
  const gamma = Buffer.from(JSON.stringify(profile('gamma')), 'utf8');
  const fetch = async () => new Response(new Uint8Array(gamma), { status: 200,
    headers: { 'content-length': String(gamma.length) } });
  const added = await run(root, 'add gamma url:https://profiles.example.test v1', { fetch });
  assert.equal(added.changed, true);
  const pointer = JSON.parse(readFileSync(join(root, '.pi/manifold/project.json'), 'utf8'));
  assert.deepEqual(pointer.active_profiles, ['alpha', 'beta']);
  assert.equal(pointer.profiles.gamma.mode, 'use');
  assert.equal(existsSync(join(root, '.pi/manifold/journal.json')), false);
  const after = await run(root, 'status');
  assert.deepEqual(after.activeProfiles, before.activeProfiles);
  assert.equal(after.policyDigest, before.policyDigest);
  assert.equal(after.blueprintDigest, before.blueprintDigest);
});

test('non-selected update, clone and remove do not change the composition', async t => {
  const root = tempRoot(t);
  writeCatalog(root, { betaMode: 'clone' });
  const gamma = Buffer.from(JSON.stringify(profile('gamma')), 'utf8');
  const addFetch = async () => new Response(new Uint8Array(gamma), { status: 200,
    headers: { 'content-length': String(gamma.length) } });
  await run(root, 'add gamma url:https://profiles.example.test v1', { fetch: addFetch });
  const before = await run(root, 'status');

  const updated = Buffer.from(JSON.stringify({ ...profile('gamma'), teamIds: [...profile('gamma').teamIds, 'extra'] }), 'utf8');
  const updateFetch = async () => new Response(new Uint8Array(updated), { status: 200,
    headers: { 'content-length': String(updated.length) } });
  await run(root, 'update gamma v2', { fetch: updateFetch });
  let status = await run(root, 'status');
  assert.deepEqual(status.activeProfiles, before.activeProfiles);
  assert.equal(status.policyDigest, before.policyDigest);
  assert.equal(status.blueprintDigest, before.blueprintDigest);

  await run(root, 'clone gamma');
  status = await run(root, 'status');
  assert.equal(status.profiles.gamma.mode, 'clone');
  assert.deepEqual(status.activeProfiles, before.activeProfiles);
  assert.equal(status.policyDigest, before.policyDigest);
  assert.equal(status.blueprintDigest, before.blueprintDigest);

  await run(root, 'remove gamma');
  const pointer = JSON.parse(readFileSync(join(root, '.pi/manifold/project.json'), 'utf8'));
  assert.equal(pointer.profiles.gamma, undefined);
  assert.deepEqual(pointer.active_profiles, ['alpha', 'beta']);
  assert.equal(existsSync(join(root, '.pi/manifold/journal.json')), false);
});

test('healthy selected add is an idempotent no-op without fetch', async t => {
  const root = tempRoot(t);
  const before = writeCatalog(root, { betaMode: 'use' });
  const pointerBefore = readFileSync(join(root, '.pi/manifold/project.json'));
  const lockBefore = readFileSync(join(root, '.pi/manifold/lock.json'));
  const cachedBefore = readFileSync(cachePath(root, before.betaSha!));
  let fetched = false;
  const betaBytes = Buffer.from(JSON.stringify(profile('beta')), 'utf8');
  const fetch = async () => {
    fetched = true;
    return new Response(new Uint8Array(betaBytes), { status: 200 });
  };
  const result = await run(root, 'add beta url:https://profiles.example.test v1', { fetch });
  assert.equal(result.changed, false);
  assert.equal(fetched, false);
  assert.deepEqual(readFileSync(join(root, '.pi/manifold/project.json')), pointerBefore);
  assert.deepEqual(readFileSync(join(root, '.pi/manifold/lock.json')), lockBefore);
  assert.deepEqual(readFileSync(cachePath(root, before.betaSha!)), cachedBefore);
  assert.equal(existsSync(join(root, '.pi/manifold/journal.json')), false);
});

test('selected add refuses missing or mismatched lock/cache metadata before fetch or writes', async t => {
  const betaBytes = Buffer.from(JSON.stringify(profile('beta')), 'utf8');
  const cases: Array<{ label: string; mutate: (root: string, betaSha: string) => void }> = [
    { label: 'missing lock entry', mutate: root => {
      const lock = readJson(root, '.pi/manifold/lock.json');
      delete lock.profiles.beta;
      writeJson(root, '.pi/manifold/lock.json', lock);
    } },
    { label: 'mismatched lock version', mutate: root => {
      const lock = readJson(root, '.pi/manifold/lock.json');
      lock.profiles.beta.version = 'v2';
      writeJson(root, '.pi/manifold/lock.json', lock);
    } },
    { label: 'missing cache blob', mutate: (root, betaSha) => rmSync(cachePath(root, betaSha)) },
    { label: 'corrupt cache blob', mutate: (root, betaSha) => {
      writeBytes(root, '.pi/manifold/cache/profiles/' + betaSha + '.json',
        Buffer.from('{"format":1}', 'utf8'));
    } },
    { label: 'mismatched lock byte count', mutate: root => {
      const lock = readJson(root, '.pi/manifold/lock.json');
      lock.profiles.beta.resolved.bytes += 1;
      writeJson(root, '.pi/manifold/lock.json', lock);
    } },
  ];
  for (const { label, mutate } of cases) {
    const root = tempRoot(t);
    const before = writeCatalog(root, { betaMode: 'use' });
    mutate(root, before.betaSha!);
    const pointerBefore = readFileSync(join(root, '.pi/manifold/project.json'));
    const lockBefore = readFileSync(join(root, '.pi/manifold/lock.json'));
    const cacheBefore = existsSync(cachePath(root, before.betaSha!))
      ? readFileSync(cachePath(root, before.betaSha!)) : null;
    let fetched = false;
    const fetch = async () => {
      fetched = true;
      return new Response(new Uint8Array(betaBytes), { status: 200 });
    };
    await assertRejected(() => run(root, 'add beta url:https://profiles.example.test v1', { fetch }),
      ['CONFLICT', 'STORAGE_UNAVAILABLE'], label);
    assert.equal(fetched, false, label + ': fetch must not run');
    assert.deepEqual(readFileSync(join(root, '.pi/manifold/project.json')), pointerBefore, label);
    assert.deepEqual(readFileSync(join(root, '.pi/manifold/lock.json')), lockBefore, label);
    if (cacheBefore === null) assert.equal(existsSync(cachePath(root, before.betaSha!)), false, label);
    else assert.deepEqual(readFileSync(cachePath(root, before.betaSha!)), cacheBefore, label);
    assert.equal(existsSync(join(root, '.pi/manifold/journal.json')), false, label);
  }
});

test('add on a selected clone refuses before fetch or writes', async t => {
  const root = tempRoot(t);
  writeCatalog(root, { betaMode: 'clone' });
  const pointerBefore = readFileSync(join(root, '.pi/manifold/project.json'));
  const alphaBefore = readFileSync(join(root, '.pi/manifold/profiles/alpha.json'));
  let fetched = false;
  const fetch = async () => {
    fetched = true;
    return new Response(new Uint8Array(Buffer.from('{}')), { status: 200 });
  };
  await assertRejected(() => run(root, 'add alpha url:https://profiles.example.test v1', { fetch }),
    ['CONFLICT'], 'add selected clone');
  assert.equal(fetched, false);
  assert.deepEqual(readFileSync(join(root, '.pi/manifold/project.json')), pointerBefore);
  assert.deepEqual(readFileSync(join(root, '.pi/manifold/profiles/alpha.json')), alphaBefore);
  assert.equal(existsSync(join(root, '.pi/manifold/journal.json')), false);
});

test('default-off and unselected add repair behavior still fetches and writes', async t => {
  const defaultRoot = tempRoot(t);
  const alphaBytes = Buffer.from(JSON.stringify(profile('alpha')), 'utf8');
  const alphaSha = writeCachedProfile(defaultRoot, alphaBytes);
  writeJson(defaultRoot, '.pi/manifold/project.json', {
    format: 1, projectId: 'composition_project', active: 'alpha',
    limits: { maxActiveAttempts: 8, reservedAttempts: 1 },
    profiles: { alpha: { mode: 'use', source: SOURCE, version: 'v1' } },
  });
  writeJson(defaultRoot, '.pi/manifold/lock.json', {
    format: 1, profiles: { alpha: { source: SOURCE, version: 'v1',
      resolved: { commit: null, sha256: alphaSha, bytes: alphaBytes.length }, fetchedAt: 1 } },
  });
  rmSync(cachePath(defaultRoot, alphaSha));
  let defaultFetched = false;
  const defaultFetch = async () => {
    defaultFetched = true;
    return new Response(new Uint8Array(alphaBytes), { status: 200 });
  };
  const repaired = await run(defaultRoot, 'add alpha url:https://profiles.example.test v1',
    { fetch: defaultFetch });
  assert.equal(repaired.changed, true);
  assert.equal(defaultFetched, true);
  assert.equal(existsSync(cachePath(defaultRoot, alphaSha)), true);
  assert.equal(existsSync(join(defaultRoot, '.pi/manifold/journal.json')), false);
  assert.doesNotThrow(() => loadActiveConfiguration(defaultRoot));

  const unselectedRoot = tempRoot(t);
  writeCatalog(unselectedRoot, { betaMode: 'use' });
  const gammaBytes = Buffer.from(JSON.stringify(profile('gamma')), 'utf8');
  const gammaSha = writeCachedProfile(unselectedRoot, gammaBytes);
  const pointer = readJson(unselectedRoot, '.pi/manifold/project.json');
  pointer.profiles.gamma = { mode: 'use', source: SOURCE, version: 'v1' };
  writeJson(unselectedRoot, '.pi/manifold/project.json', pointer);
  const lock = readJson(unselectedRoot, '.pi/manifold/lock.json');
  lock.profiles.gamma = { source: SOURCE, version: 'v1',
    resolved: { commit: null, sha256: gammaSha, bytes: gammaBytes.length }, fetchedAt: 1 };
  writeJson(unselectedRoot, '.pi/manifold/lock.json', lock);
  const beforeStatus = await run(unselectedRoot, 'status');
  rmSync(cachePath(unselectedRoot, gammaSha));
  let unselectedFetched = false;
  const unselectedFetch = async () => {
    unselectedFetched = true;
    return new Response(new Uint8Array(gammaBytes), { status: 200 });
  };
  const repairedUnselected = await run(unselectedRoot, 'add gamma url:https://profiles.example.test v1',
    { fetch: unselectedFetch });
  assert.equal(repairedUnselected.changed, true);
  assert.equal(unselectedFetched, true);
  assert.equal(existsSync(cachePath(unselectedRoot, gammaSha)), true);
  const pointerAfter = readJson(unselectedRoot, '.pi/manifold/project.json');
  assert.deepEqual(pointerAfter.active_profiles, ['alpha', 'beta']);
  const afterStatus = await run(unselectedRoot, 'status');
  assert.equal(afterStatus.policyDigest, beforeStatus.policyDigest);
  assert.equal(afterStatus.blueprintDigest, beforeStatus.blueprintDigest);
  assert.equal(existsSync(join(unselectedRoot, '.pi/manifold/journal.json')), false);
});

test('status does not report healthy effective digests for selected inputs load rejects', async t => {
  const cases: Array<{ label: string; code: string; setup: (root: string) => void }> = [
    { label: 'selected __proto__ key', code: 'INVALID_REQUEST', setup: root => {
      writeCatalog(root, {
        alpha: withProto(profile('alpha')), beta: profile('beta'),
        allow: true, selected: ['alpha'], betaMode: 'clone',
      });
    } },
    { label: 'selected clone lock entry', code: 'CONFLICT', setup: root => {
      writeCatalog(root, { betaMode: 'clone' });
      writeJson(root, '.pi/manifold/lock.json', {
        format: 1,
        profiles: { alpha: { source: SOURCE, version: 'v1',
          resolved: { commit: null, sha256: 'a'.repeat(64), bytes: 1 }, fetchedAt: 1 } },
      });
    } },
    { label: 'selected use byte-count mismatch', code: 'STORAGE_UNAVAILABLE', setup: root => {
      writeCatalog(root, { betaMode: 'use' });
      const lock = readJson(root, '.pi/manifold/lock.json');
      lock.profiles.beta.resolved.bytes += 1;
      writeJson(root, '.pi/manifold/lock.json', lock);
    } },
  ];
  for (const { label, code, setup } of cases) {
    const root = tempRoot(t);
    setup(root);
    assert.throws(() => loadActiveConfiguration(root), (error: any) => error?.code === code, label);
    const pointerBefore = readFileSync(join(root, '.pi/manifold/project.json'));
    const lockPath = join(root, '.pi/manifold/lock.json');
    const lockBefore = existsSync(lockPath) ? readFileSync(lockPath) : null;
    const status = await run(root, 'status');
    assert.equal(status.compositionError, code, label);
    assert.equal(status.policyDigest, undefined, label + ': no healthy policy digest');
    assert.equal(status.blueprintDigest, undefined, label + ': no healthy blueprint digest');
    assert.deepEqual(readFileSync(join(root, '.pi/manifold/project.json')), pointerBefore, label);
    if (lockBefore) assert.deepEqual(readFileSync(lockPath), lockBefore, label);
    assert.equal(existsSync(join(root, '.pi/manifold/journal.json')), false, label);
  }
});

test('a journal blocks composition mutations before effects and preserves recovery state', async t => {
  const root = tempRoot(t);
  const before = writeCatalog(root, { betaMode: 'clone' });
  writeJson(root, '.pi/manifold/journal.json', {
    format: 1, operation: 'switch', phase: 'prepared', affectsActive: false,
    reason: 'test', token: 'a'.repeat(32),
    from: { pointer: null, lock: null }, to: { pointer: null, lock: null },
    cloneAction: 'none', clone: null,
    rebind: { needed: false, fromPolicy: '', fromBlueprint: '', toPolicy: '', toBlueprint: '' },
    startedAt: 1,
  });
  const gamma = Buffer.from(JSON.stringify(profile('gamma')), 'utf8');
  let fetched = false;
  const fetch = async () => {
    fetched = true;
    return new Response(new Uint8Array(gamma), { status: 200 });
  };
  await assertRejected(() => run(root, 'add gamma url:https://profiles.example.test v1', { fetch }),
    ['CONFLICT', 'STORAGE_UNAVAILABLE'], 'add with journal');
  assert.equal(fetched, false);
  assert.deepEqual(readFileSync(join(root, '.pi/manifold/project.json')), before.pointerBytes);
  assert.equal(existsSync(join(root, '.pi/manifold/journal.json')), true);
  const status = await run(root, 'status');
  assert.equal(status.journal.present, true);
});

test('a live binding blocks profile changes before effects while gc remains available', async t => {
  const root = tempRoot(t);
  const before = writeCatalog(root, { betaMode: 'use' });
  const store = new Store(root);
  try {
    store.bind('lead', 'composition-session');
    for (const line of ['update beta v2', 'clone beta', 'remove beta', 'use beta', 'switch beta']) {
      await assertRejected(() => run(root, line, { liveBinding: true }), ['CONFLICT'], line);
    }
    const gamma = Buffer.from(JSON.stringify(profile('gamma')), 'utf8');
    let fetched = false;
    const fetch = async () => {
      fetched = true;
      return new Response(new Uint8Array(gamma), { status: 200 });
    };
    await assertRejected(() => run(root, 'add gamma url:https://profiles.example.test v1',
      { liveBinding: true, fetch }), ['CONFLICT'], 'add with live binding');
    assert.equal(fetched, false);
    assert.equal((await run(root, 'gc', { liveBinding: true })).ok, true);
  } finally {
    store.close();
  }
  assert.deepEqual(readFileSync(join(root, '.pi/manifold/project.json')), before.pointerBytes);
  assert.deepEqual(readFileSync(join(root, '.pi/manifold/lock.json')), before.lockBytes);
  assert.equal(existsSync(join(root, '.pi/manifold/journal.json')), false);
});
