import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import type { TestContext } from 'node:test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { OrgMutationEnvelopeSchema } from '../src/types/protocol.ts';
import { PortableLaunchProfileSchema } from '../src/types/profile.ts';
import { validateLaunchProfiles } from '../src/herdr.ts';
import { resolveWorkspaceRoots } from '../src/policy.ts';
import type { LaunchInput, Launcher, PaneProvider } from '../src/types/org.ts';
import { fixture, pendingMembers } from './helpers.ts';

function teamsBlueprint(root: string, profiles = false): any {
  const slots = profiles
    ? [{ role: 'lead', count: 1, profile: 'scoped' }, { role: 'worker', count: 2, profile: 'scoped' }]
    : [{ role: 'lead', count: 1 }, { role: 'worker', count: 2 }];
  const blueprint: any = {
    version: 1,
    templates: {
      pipeline: {
        memberSlots: slots,
        topology: { mode: 'sequential' },
        bounds: { minMembers: 2, maxMembers: 3, maxConcurrentAssignments: 3 },
        acceptedTaskKinds: ['implement'], retirePolicy: { mode: 'owner' },
      },
    },
    taskKinds: { implement: { template: 'pipeline' } },
    caps: { maxTeams: 4, maxMembersPerTeam: 3, maxActiveAssignments: 8, maxClaimsPerAssignment: 2, meshMaxRounds: 2 },
    permissions: {
      owner: { mayAssign: true, mayDispatch: true, compose: { templates: ['pipeline'] },
        scale: { templates: ['pipeline'], scope: 'all' }, retireOwn: 'all' },
      lead: { mayAssign: true, mayDispatch: false, retireOwn: 'none' },
    },
  };
  // The compact profile keeps cwd relative; the root selector re-bases it at launch.
  if (profiles) blueprint.launchProfiles = {
    scoped: { kind: 'pi', executable: 'pi', model: 'test/model', cwd: root, root: 'praxis', timeoutMs: 30000 },
  };
  return blueprint;
}

function orgFixture(t: TestContext, options: { profiles?: boolean } = {}) {
  const f = fixture(t);
  f.limits.maxActiveAttempts = 12;
  for (const role of ['lead', 'worker']) f.manifest.roles[role] = { sendTo: [] };
  f.manifest.agents = f.manifest.agents.filter(agent => agent.id !== 'worker');
  f.manifest.agents.push(
    { id: 'lead1', role: 'lead', team: 'main' },
    { id: 'worker1', role: 'worker', team: 'main' },
    { id: 'worker2', role: 'worker', team: 'main' },
  );
  f.setTeams(teamsBlueprint(realpathSync(f.root), options.profiles));
  return f;
}

// The workspace block lives in the config.json the loader validates, so declared
// roots are exercised through the real load path.
function declareWorkspace(f: { root: string }, roots: Array<{ name: string; path: string }>): void {
  const path = join(f.root, '.pi/manifold/config.json');
  const value = JSON.parse(readFileSync(path, 'utf8'));
  value.workspace = { roots };
  writeFileSync(path, JSON.stringify(value));
}

function secondaryRoot(t: TestContext, name: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'manifold-ws-root-' + name + '-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function inProject(f: { root: string }, name: string): string {
  const dir = join(f.root, name);
  mkdirSync(dir, { recursive: true });
  return realpathSync(dir);
}

type Store = ReturnType<ReturnType<typeof orgFixture>['open']>;
type Binding = ReturnType<Store['bind']>;
type Claim = { kind: 'path' | 'shared-resource'; scope: string; root?: string };

function setup(store: Store, owner: Binding) {
  return OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'team.compose', requestId: 'team', template: 'pipeline', size: 3,
    reason: 'workspace probe', launch: false,
  })).result.team!;
}
function task(store: Store, owner: Binding, requestId: string) {
  return OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'task.create', requestId, feature: 'f-' + requestId, kind: 'implement', body: 'work',
  })).result.task!;
}
function assign(store: Store, binding: Binding, requestId: string, taskId: string, teamId: string,
  assignee: string, claims: Claim[]) {
  pendingMembers(store, teamId);
  return OrgMutationEnvelopeSchema.parse(store.execute(binding, {
    op: 'assign', requestId, task: taskId, team: teamId, assignee, goal: 'probe',
    acceptance: 'evidence', claims,
  })).result.assignment!;
}
const rootOf = (store: Store, assignment: string) =>
  String(store.database.get('SELECT root_name FROM claims WHERE assignment=?', assignment)!.root_name);

test('path claims are scoped per root: cross-root claims never collide, same-root prefixes still do', t => {
  const f = orgFixture(t);
  inProject(f, 'praxis');
  declareWorkspace(f, [{ name: 'praxis', path: 'praxis' }]);
  const store = f.open(), owner = store.bind('human', 'owner');
  const team = setup(store, owner);
  const first = task(store, owner, 'first'), second = task(store, owner, 'second');
  const third = task(store, owner, 'third'), fourth = task(store, owner, 'fourth');

  // The same path text in two roots is independent work.
  assign(store, owner, 'primary-src', first.id, team.id, 'lead1', [{ kind: 'path', scope: 'src' }]);
  const scoped = assign(store, owner, 'praxis-src', second.id, team.id, 'worker1',
    [{ kind: 'path', scope: 'src', root: 'praxis' }]);
  assert.equal(scoped.claims[0].scope, 'src');
  assert.equal(rootOf(store, scoped.id), 'praxis');

  // Prefix containment is unchanged inside a root, in both directions.
  assert.throws(() => store.execute(owner, { op: 'assign', requestId: 'primary-descendant',
    task: third.id, team: team.id, assignee: 'worker2', goal: 'x', acceptance: 'y',
    claims: [{ kind: 'path', scope: 'src/app.ts' }] }), { code: 'CONFLICT' });
  assert.throws(() => store.execute(owner, { op: 'assign', requestId: 'praxis-descendant',
    task: third.id, team: team.id, assignee: 'worker2', goal: 'x', acceptance: 'y',
    claims: [{ kind: 'path', scope: 'src/app.ts', root: 'praxis' }] }), { code: 'CONFLICT' });
  assert.throws(() => store.execute(owner, { op: 'assign', requestId: 'praxis-exact',
    task: third.id, team: team.id, assignee: 'worker2', goal: 'x', acceptance: 'y',
    claims: [{ kind: 'path', scope: 'src', root: 'praxis' }] }), { code: 'CONFLICT' });
  assert.equal(Number(store.database.get('SELECT COUNT(*) AS n FROM claims')!.n), 2);

  // An unrelated path stays claimable, and it lands on the primary root by default.
  const independent = assign(store, owner, 'primary-other', fourth.id, team.id, 'worker2',
    [{ kind: 'path', scope: 'src-other/app.ts' }]);
  assert.equal(rootOf(store, independent.id), 'primary');
});

test('a claim on a declared secondary root resolves and persists its root_name', t => {
  const f = orgFixture(t);
  const api = secondaryRoot(t, 'api');
  writeFileSync(join(api, 'README.md'), '# api\n');
  mkdirSync(join(api, 'lib'));
  declareWorkspace(f, [{ name: 'api', path: api }]);
  const store = f.open(), owner = store.bind('human', 'owner');
  const team = setup(store, owner);
  const first = task(store, owner, 'first'), second = task(store, owner, 'second');

  const claim = assign(store, owner, 'api-claim', first.id, team.id, 'lead1',
    [{ kind: 'path', scope: 'lib/./queue.ts', root: 'api' }]);
  assert.equal(claim.claims[0].scope, 'lib/queue.ts');
  assert.equal(claim.claims[0].root, undefined, 'the assignment reader stays additive');
  const row = store.database.get('SELECT scope,root_name FROM claims WHERE assignment=?', claim.id)!;
  assert.equal(String(row.scope), 'lib/queue.ts');
  assert.equal(String(row.root_name), 'api');

  // The named root is a real containment boundary, not a label.
  assert.throws(() => store.execute(owner, { op: 'assign', requestId: 'unknown-root',
    task: second.id, team: team.id, assignee: 'worker1', goal: 'x', acceptance: 'y',
    claims: [{ kind: 'path', scope: 'lib/queue.ts', root: 'ghost' }] }),
  { code: 'INVALID_REQUEST', message: /declared workspace root/ });
  assert.throws(() => store.execute(owner, { op: 'assign', requestId: 'api-escape',
    task: second.id, team: team.id, assignee: 'worker1', goal: 'x', acceptance: 'y',
    claims: [{ kind: 'path', scope: '../outside.ts', root: 'api' }] }), { code: 'INVALID_REQUEST' });
  symlinkSync(f.root, join(api, 'escape'));
  assert.throws(() => store.execute(owner, { op: 'assign', requestId: 'api-symlink',
    task: second.id, team: team.id, assignee: 'worker1', goal: 'x', acceptance: 'y',
    claims: [{ kind: 'path', scope: 'escape/inside.ts', root: 'api' }] }), { code: 'DENIED' });
});

test('an absent root means the primary root and single-root conflicts are unchanged', t => {
  const f = orgFixture(t);
  inProject(f, 'praxis');
  declareWorkspace(f, [{ name: 'praxis', path: 'praxis' }]);
  const store = f.open(), owner = store.bind('human', 'owner');
  const team = setup(store, owner);
  const first = task(store, owner, 'first'), second = task(store, owner, 'second');
  const third = task(store, owner, 'third');

  const claim = assign(store, owner, 'primary-claim', first.id, team.id, 'lead1',
    [{ kind: 'path', scope: 'src/app.ts' }]);
  assert.equal(rootOf(store, claim.id), 'primary');
  // Implicit and explicit primary are the same root.
  assert.throws(() => store.execute(owner, { op: 'assign', requestId: 'explicit-primary',
    task: second.id, team: team.id, assignee: 'worker1', goal: 'x', acceptance: 'y',
    claims: [{ kind: 'path', scope: 'src/app.ts', root: 'primary' }] }),
  { code: 'CONFLICT', message: /Claim path:src\/app\.ts conflicts with active assignment/ });
  assert.throws(() => store.execute(owner, { op: 'assign', requestId: 'implicit',
    task: third.id, team: team.id, assignee: 'worker2', goal: 'x', acceptance: 'y',
    claims: [{ kind: 'path', scope: 'src' }] }),
  { code: 'CONFLICT', message: /Claim path:src conflicts with active assignment/ });
  // Duplicate detection is unchanged inside one root.
  assert.throws(() => store.execute(owner, { op: 'assign', requestId: 'dup-same-root',
    task: third.id, team: team.id, assignee: 'worker2', goal: 'x', acceptance: 'y',
    claims: [{ kind: 'path', scope: 'docs' }, { kind: 'path', scope: './docs' }] }),
  { code: 'INVALID_REQUEST', message: /Duplicate claim scope/ });
});

test('a pre-existing claim row without root_name reads back as primary and still conflicts', t => {
  const f = orgFixture(t);
  inProject(f, 'praxis');
  declareWorkspace(f, [{ name: 'praxis', path: 'praxis' }]);
  const first = f.open(), owner = first.bind('human', 'owner');
  const team = setup(first, owner);
  const legacy = task(first, owner, 'legacy'), next = task(first, owner, 'next');
  const claim = assign(first, owner, 'legacy-claim', legacy.id, team.id, 'lead1',
    [{ kind: 'path', scope: 'src/legacy.ts' }]);
  assert.equal(rootOf(first, claim.id), 'primary');
  const statePath = join(f.root, '.pi/manifold/state/manifold.sqlite');
  first.close();

  // Simulate a database written before the additive column existed.
  const raw = new DatabaseSync(statePath);
  raw.exec('DROP INDEX IF EXISTS claims_root_active');
  raw.exec('ALTER TABLE claims DROP COLUMN root_name');
  raw.close();

  const reopened = f.open(), ownerAgain = reopened.bind('human', 'owner');
  const columns = (reopened.database.all('PRAGMA table_info(claims)') as Array<{ name?: string }>)
    .map(column => String(column.name));
  assert.ok(columns.includes('root_name'), 'the additive migration restores the column');
  assert.equal(rootOf(reopened, claim.id), 'primary', 'existing rows default to the primary root');
  assert.throws(() => reopened.execute(ownerAgain, { op: 'assign', requestId: 'still-conflicts',
    task: next.id, team: team.id, assignee: 'worker1', goal: 'x', acceptance: 'y',
    claims: [{ kind: 'path', scope: 'src/legacy.ts' }] }), { code: 'CONFLICT' });
});

test('shared-resource claims stay project-global across roots', t => {
  const f = orgFixture(t);
  inProject(f, 'praxis');
  const vendor = secondaryRoot(t, 'vendor');
  declareWorkspace(f, [{ name: 'praxis', path: 'praxis' }, { name: 'vendor', path: vendor }]);
  const store = f.open(), owner = store.bind('human', 'owner');
  const team = setup(store, owner);
  const first = task(store, owner, 'first'), second = task(store, owner, 'second');
  const third = task(store, owner, 'third');
  assign(store, owner, 'schema', first.id, team.id, 'lead1', [{ kind: 'shared-resource', scope: 'db-schema' }]);
  assert.throws(() => store.execute(owner, { op: 'assign', requestId: 'schema-praxis',
    task: second.id, team: team.id, assignee: 'worker1', goal: 'x', acceptance: 'y',
    claims: [{ kind: 'shared-resource', scope: 'db-schema', root: 'praxis' }] }), { code: 'CONFLICT' });
  assert.throws(() => store.execute(owner, { op: 'assign', requestId: 'schema-vendor',
    task: third.id, team: team.id, assignee: 'worker2', goal: 'x', acceptance: 'y',
    claims: [{ kind: 'shared-resource', scope: 'db-schema', root: 'vendor' }] }), { code: 'CONFLICT' });
});

class FakePanes implements PaneProvider {
  calls: Array<{ cwd?: string }> = [];
  provide(_team: string, _label: string, options?: { newTab?: boolean; cwd?: string }) {
    this.calls.push({ cwd: options?.cwd });
    return { pane: 'w9:p' + (50 + this.calls.length), tab: 'w9:t50' };
  }
  renameTab() { /* no page relabel in this probe */ }
}
class FakeLaunch implements Launcher {
  calls: LaunchInput[] = [];
  launch(input: LaunchInput) {
    this.calls.push(input);
    return { name: input.name, pane: input.pane ?? '', status: 'idle' };
  }
}

test('a root-scoped launch profile launches and provisions inside the named root', t => {
  const f = orgFixture(t, { profiles: true });
  const praxis = inProject(f, 'praxis');
  declareWorkspace(f, [{ name: 'praxis', path: 'praxis' }]);
  const launcher = new FakeLaunch(), panes = new FakePanes();
  const store = f.open(launcher, panes), owner = store.bind('human', 'owner');
  const result = OrgMutationEnvelopeSchema.parse(store.execute(owner, { op: 'team.compose',
    requestId: 'create-scoped', template: 'pipeline', size: 3, reason: 'root scope', launch: true })).result;
  assert.equal(result.team!.state, 'active');
  assert.equal(launcher.calls.length, 3);
  assert.deepEqual([...new Set(launcher.calls.map(call => call.profile.cwd))], [praxis]);
  assert.deepEqual([...new Set(panes.calls.map(call => call.cwd))], [praxis]);
  assert.ok(launcher.calls.every(call => call.profile.root === 'praxis'));
});

test('launch cwd validation is per named root and rejects escapes', t => {
  const f = orgFixture(t);
  const praxis = inProject(f, 'praxis');
  const vendor = secondaryRoot(t, 'vendor');
  const workspace = { roots: [{ name: 'praxis', path: 'praxis' }, { name: 'vendor', path: vendor }] };
  declareWorkspace(f, workspace.roots);
  const roots = resolveWorkspaceRoots({ root: realpathSync(f.root), workspace });
  const blueprint = (profiles: Record<string, unknown>) => ({ launchProfiles: profiles }) as any;
  const profile = (cwd: string, root?: string) => ({
    kind: 'pi', executable: 'pi', model: 'test/model', cwd, arguments: [], newTab: false,
    timeoutMs: 30000, ...(root ? { root } : {}),
  });

  // An omitted root keeps today's rule: inside the canonical project only.
  assert.doesNotThrow(() => validateLaunchProfiles(f.root, blueprint({ p: profile(f.root) }), roots));
  assert.doesNotThrow(() => validateLaunchProfiles(f.root, blueprint({ p: profile(praxis) }), roots));
  assert.throws(() => validateLaunchProfiles(f.root, blueprint({ p: profile(vendor) }), roots),
    { code: 'INVALID_REQUEST', message: /outside the canonical project/ });

  // A named root accepts its own directory and the expansion placeholder, nothing else.
  assert.doesNotThrow(() => validateLaunchProfiles(f.root, blueprint({ p: profile(f.root, 'praxis') }), roots));
  assert.doesNotThrow(() => validateLaunchProfiles(f.root, blueprint({ p: profile(praxis, 'praxis') }), roots));
  assert.throws(() => validateLaunchProfiles(f.root, blueprint({ p: profile(vendor, 'praxis') }), roots),
    { code: 'DENIED' });
  assert.throws(() => validateLaunchProfiles(f.root, blueprint({ p: profile(f.root, 'ghost') }), roots),
    { code: 'INVALID_REQUEST', message: /undeclared workspace root/ });
  symlinkSync(vendor, join(praxis, 'link'));
  assert.throws(() => validateLaunchProfiles(f.root,
    blueprint({ p: profile(join(praxis, 'link'), 'praxis') }), roots), { code: 'DENIED' });
  assert.throws(() => validateLaunchProfiles(f.root, blueprint({ p: profile(join(praxis, 'missing'), 'praxis') }),
    roots), { code: 'INVALID_REQUEST', message: /not readable/ });

  // The portable schema pins a root-scoped cwd to ".", so no phantom primary-side
  // path can silently redirect a launch into the wrong directory.
  assert.equal(PortableLaunchProfileSchema.safeParse(profile('.', 'praxis')).success, true);
  assert.equal(PortableLaunchProfileSchema.safeParse(profile('src', 'praxis')).success, false);
  assert.equal(PortableLaunchProfileSchema.safeParse(profile('.')).success, true);
});
