import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { digest } from '../src/policy.ts';
import { loadActiveConfiguration } from '../src/loader/index.ts';
import { writeCachedProfile } from '../src/loader/cache.ts';
import { acquireOperatorLock, operatorLockPath, releaseOperatorLock } from '../src/loader/lock.ts';
import { rebindPolicy, rebindPolicyTo } from '../src/storage/database.ts';
import { SCHEMA_VERSION } from '../src/storage/schema.ts';
import { OrgMutationEnvelopeSchema } from '../src/types/protocol.ts';
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { TSchema } from 'typebox';
import manifold from '../src/extension.ts';
import { fixture } from './helpers.ts';

const SOURCE = { kind: 'url' as const, url: 'https://profiles.example.test' };

function teamsBlueprint() {
  return {
    version: 1,
    templates: {
      pipeline: {
        memberSlots: [{ role: 'lead', count: 1 }, { role: 'worker', count: 1 }],
        topology: { mode: 'sequential' },
        bounds: { minMembers: 2, maxMembers: 2, maxConcurrentAssignments: 2 },
        acceptedTaskKinds: ['implement'], retirePolicy: { mode: 'owner' },
      },
    },
    taskKinds: { implement: { template: 'pipeline' } },
    caps: { maxTeams: 4, maxMembersPerTeam: 2, maxActiveAssignments: 4, maxClaimsPerAssignment: 4, meshMaxRounds: 2 },
    permissions: {
      owner: { mayAssign: true, mayDispatch: true, mayCreateTeam: ['pipeline'],
        mayScaleTeam: true, mayRetireTeam: true, mayProposeTemplate: true },
      lead: { mayAssign: false, mayDispatch: false, mayCreateTeam: [], mayScaleTeam: false,
        mayRetireTeam: false, mayProposeTemplate: false },
    },
  };
}

function writeJson(root: string, path: string, value: unknown): void {
  const target = join(root, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, JSON.stringify(value));
}

function legacyRoot(t: TestContext): ReturnType<typeof fixture> {
  const f = fixture(t);
  f.manifest.teams = true;
  f.manifest.roles.lead = { sendTo: [{ role: 'owner', scope: 'project' }] };
  f.manifest.agents.push(
    { id: 'lead1', role: 'lead', team: 'main' },
    { id: 'worker1', role: 'worker', team: 'main' },
  );
  f.save();
  writeFileSync(join(f.root, '.pi/manifold/teams.json'), JSON.stringify(teamsBlueprint()));
  const store = f.open();
  store.close();
  return f;
}

function compactProfile(f: ReturnType<typeof fixture>, teams: any,
  overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const launchProfiles = teams?.launchProfiles
    ? Object.fromEntries(Object.entries(teams.launchProfiles).map(([id, profile]: [string, any]) => [
      id, { ...profile, cwd: profile.cwd.startsWith('/') ? relative(f.root, profile.cwd) || '.' : profile.cwd },
    ]))
    : undefined;
  return {
    format: 1,
    humanFacingRole: f.manifest.humanFacingRole,
    roles: f.manifest.roles,
    teamIds: f.manifest.teamIds,
    agents: f.manifest.agents,
    maxActiveAttempts: f.manifest.maxActiveAttempts,
    connection: f.manifest.connection,
    ...(teams ? { teams: {
      templates: teams.templates,
      taskKinds: teams.taskKinds,
      caps: teams.caps,
      permissions: teams.permissions,
      ...(launchProfiles ? { launchProfiles } : {}),
      ...(teams.deadlines ? { deadlines: teams.deadlines } : {}),
    } } : {}),
    ...overrides,
  };
}

function writeUseProfile(root: string, projectId: string, compact: unknown) {
  const bytes = Buffer.from(JSON.stringify(compact));
  const sha = writeCachedProfile(root, bytes);
  writeJson(root, '.pi/manifold/project.json', {
    format: 1, projectId, active: 'eng',
    profiles: { eng: { mode: 'use', source: SOURCE, version: 'v1' } },
  });
  writeJson(root, '.pi/manifold/lock.json', {
    format: 1,
    profiles: { eng: {
      source: SOURCE, version: 'v1',
      resolved: { commit: null, sha256: sha, bytes: bytes.length }, fetchedAt: 1,
    } },
  });
  return loadActiveConfiguration(root);
}

const statePath = (root: string) => join(root, '.pi/manifold/state/manifold.sqlite');
function readMeta(root: string): Record<string, any> {
  const database = new DatabaseSync(statePath(root), { readOnly: true });
  try { return database.prepare('SELECT * FROM metadata WHERE singleton=1').get() as Record<string, any>; }
  finally { database.close(); }
}
function auditRows(root: string): Array<Record<string, unknown>> {
  const database = new DatabaseSync(statePath(root), { readOnly: true });
  try {
    const exists = database.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='policy_rebinds'").get();
    return exists ? database.prepare('SELECT * FROM policy_rebinds').all() as Array<Record<string, unknown>> : [];
  } finally { database.close(); }
}
function mutate(root: string, sql: string, ...args: Array<string | number | bigint | null>): void {
  const database = new DatabaseSync(statePath(root));
  try { database.prepare(sql).run(...args); } finally { database.close(); }
}
function insertAudit(root: string, row: {
  requestId: string; reason: string; fromPolicy: string; toPolicy: string;
  fromBlueprint: string; toBlueprint: string; rootValue?: string;
}): void {
  mutate(root, `INSERT INTO policy_rebinds(project,root,from_policy,to_policy,from_blueprint,to_blueprint,actor,request_id,reason,schema_version,live_attempts,active_assignments,active_claims,pending_launches,waiting_expectations,non_retired_teams,pending_messages,at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    readMeta(root).project, row.rootValue ?? root, row.fromPolicy, row.toPolicy,
    row.fromBlueprint, row.toBlueprint, 'crafted', row.requestId, row.reason,
    SCHEMA_VERSION, 0, 0, 0, 0, 0, 0, 0, Date.now());
}

function instance() {
  const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => unknown }>();
  const api = {
    registerFlag: () => {}, getFlag: () => undefined,
    registerTool: (_definition: ToolDefinition<TSchema, unknown>) => {},
    registerCommand: (name: string, command: { handler: (args: string, ctx: ExtensionContext) => unknown }) => {
      commands.set(name, command);
    },
    on: () => () => {}, sendMessage: () => {}, sendUserMessage: () => {},
  };
  manifold(api as unknown as ExtensionAPI);
  return { command: async (name: string, args: string, ctx: ExtensionContext) => commands.get(name)!.handler(args, ctx) };
}
function context(root: string, notices: string[] = []): ExtensionContext {
  const fake = {
    cwd: root, mode: 'rpc', isIdle: () => true, isProjectTrusted: () => true,
    sessionManager: { getSessionId: () => 'rebind-test' },
    ui: { setStatus: () => {}, theme: { fg: (_color: string, text: string) => text },
      notify: (text: string) => { notices.push(text); }, onTerminalInput: () => () => {} },
  };
  return fake as unknown as ExtensionContext;
}

function withTeam(f: ReturnType<typeof fixture>, memberProfile?: string) {
  const store = f.open();
  const binding = store.bind('human', 'team-fixture');
  try {
    return OrgMutationEnvelopeSchema.parse(store.execute(binding, {
      op: 'team.create', requestId: 'team-' + (memberProfile ?? 'plain'), template: 'pipeline',
      members: [
        { agent: 'lead1', role: 'lead' },
        { agent: 'worker1', role: 'worker', ...(memberProfile ? { profile: memberProfile } : {}) },
      ], reason: 'guard fixture',
    })).result.team!;
  } finally { store.release(binding); store.close(); }
}

function withTask(f: ReturnType<typeof fixture>) {
  const store = f.open();
  const binding = store.bind('human', 'task-fixture');
  try {
    return OrgMutationEnvelopeSchema.parse(store.execute(binding, {
      op: 'task.create', requestId: 'task-guard', feature: 'guard', kind: 'implement', body: 'retained work',
    })).result.task!;
  } finally { store.release(binding); store.close(); }
}

function withIntent(f: ReturnType<typeof fixture>, memberProfile: string) {
  const store = f.open();
  const binding = store.bind('human', 'intent-fixture');
  try {
    OrgMutationEnvelopeSchema.parse(store.execute(binding, {
      op: 'team.propose', requestId: 'intent-guard', template: 'pipeline',
      members: [
        { agent: 'lead1', role: 'lead' },
        { agent: 'worker1', role: 'worker', profile: memberProfile },
      ], reason: 'intent guard fixture',
    }));
  } finally { store.release(binding); store.close(); }
}

test('profile policy-only rebind updates both columns and is then a no-op', t => {
  const f = legacyRoot(t);
  const target = writeUseProfile(f.root, f.manifest.projectId,
    compactProfile(f, teamsBlueprint(), { maxActiveAttempts: 6 }));
  const result = rebindPolicyTo(f.root, target, 'profile policy');
  assert.equal(result.changed, true);
  assert.equal(result.replay, false);
  assert.notEqual(result.fromPolicy, result.toPolicy);
  assert.equal(result.fromBlueprint, result.toBlueprint);
  const meta = readMeta(f.root);
  assert.equal(meta.policy, target.policyDigest);
  assert.equal(meta.blueprint, target.blueprintDigest);
  assert.equal(auditRows(f.root).length, 1);

  const again = rebindPolicyTo(f.root, target, 'profile policy');
  assert.equal(again.changed, false);
  assert.equal(again.replay, false);
  assert.equal(auditRows(f.root).length, 1);
  assert.throws(() => rebindPolicy(f.root, { root: f.root, reason: 'legacy in profile mode' }),
    { code: 'INVALID_REQUEST' });
});

test('blueprint-only rebind changes the blueprint while preserving policy', t => {
  const f = legacyRoot(t);
  const base = writeUseProfile(f.root, f.manifest.projectId,
    compactProfile(f, teamsBlueprint(), { maxActiveAttempts: 6 }));
  rebindPolicyTo(f.root, base, 'base profile');
  const changedTeams = teamsBlueprint();
  changedTeams.permissions.owner.mayProposeTemplate = false;
  const target = writeUseProfile(f.root, f.manifest.projectId,
    compactProfile(f, changedTeams, { maxActiveAttempts: 6 }));
  const result = rebindPolicyTo(f.root, target, 'blueprint only');
  assert.equal(result.changed, true);
  assert.equal(result.fromPolicy, result.toPolicy);
  assert.notEqual(result.fromBlueprint, result.toBlueprint);
  const meta = readMeta(f.root);
  assert.equal(meta.policy, base.policyDigest);
  assert.equal(meta.blueprint, target.blueprintDigest);
  assert.equal(auditRows(f.root).length, 2);
});

test('a mismatched target digest refuses before metadata or audit writes', t => {
  const f = legacyRoot(t);
  const target = writeUseProfile(f.root, f.manifest.projectId, compactProfile(f, teamsBlueprint()));
  const before = readMeta(f.root);
  assert.throws(() => rebindPolicyTo(f.root, { ...target, policyDigest: '0'.repeat(64) }, 'bad policy'),
    { code: 'INVALID_REQUEST' });
  assert.throws(() => rebindPolicyTo(f.root, { ...target, blueprintDigest: '0'.repeat(64) }, 'bad blueprint'),
    { code: 'INVALID_REQUEST' });
  assert.equal(readMeta(f.root).policy, before.policy);
  assert.equal(readMeta(f.root).blueprint, before.blueprint);
  assert.equal(auditRows(f.root).length, 0);
});

test('prior-row guard covers exact and mismatched collisions without metadata writes', t => {
  type AuditRow = Parameters<typeof insertAudit>[1];
  const cases: Array<{ label: string; overrides: Partial<AuditRow>; code: string }> = [
    { label: 'exact match', overrides: {}, code: 'STORAGE_UNAVAILABLE' },
    { label: 'root mismatch', overrides: { rootValue: '/tmp/foreign-root' }, code: 'CONFLICT' },
    { label: 'reason mismatch', overrides: { reason: 'other reason' }, code: 'CONFLICT' },
    { label: 'from policy mismatch', overrides: { fromPolicy: 'c'.repeat(64) }, code: 'CONFLICT' },
    { label: 'to policy mismatch', overrides: { toPolicy: 'd'.repeat(64) }, code: 'CONFLICT' },
    { label: 'from blueprint mismatch', overrides: { fromBlueprint: 'a'.repeat(64) }, code: 'CONFLICT' },
    { label: 'to blueprint mismatch', overrides: { toBlueprint: 'b'.repeat(64) }, code: 'CONFLICT' },
  ];
  for (const c of cases) {
    const f = legacyRoot(t);
    const base = writeUseProfile(f.root, f.manifest.projectId,
      compactProfile(f, teamsBlueprint(), { maxActiveAttempts: 6 }));
    rebindPolicyTo(f.root, base, 'base');
    const target = writeUseProfile(f.root, f.manifest.projectId,
      compactProfile(f, teamsBlueprint(), { maxActiveAttempts: 7 }));
    // The crafted row itself advances the retained-history token the call will read.
    const history = auditRows(f.root).length + 1;
    const requestId = 'rebind-' + digest({
      fromPolicy: base.policyDigest, toPolicy: target.policyDigest,
      fromBlueprint: base.blueprintDigest, toBlueprint: target.blueprintDigest,
      reason: 'collision', history,
    }).slice(0, 24);
    const row: AuditRow = {
      requestId, reason: 'collision',
      fromPolicy: base.policyDigest, toPolicy: target.policyDigest,
      fromBlueprint: base.blueprintDigest, toBlueprint: target.blueprintDigest,
    };
    insertAudit(f.root, { ...row, ...c.overrides });
    assert.throws(() => rebindPolicyTo(f.root, target, 'collision'), c.code === 'CONFLICT'
      ? { code: 'CONFLICT' } : { code: 'STORAGE_UNAVAILABLE' }, c.label);
    const meta = readMeta(f.root);
    assert.equal(meta.policy, base.policyDigest, c.label);
    assert.equal(meta.blueprint, base.blueprintDigest, c.label);
    assert.equal(auditRows(f.root).length, 2, c.label);
  }
});

test('real A->B->A->B same-reason transitions append unique audits and a retry is a no-op', t => {
  const f = legacyRoot(t);
  const targetA = writeUseProfile(f.root, f.manifest.projectId,
    compactProfile(f, teamsBlueprint(), { maxActiveAttempts: 6 }));
  const targetB = writeUseProfile(f.root, f.manifest.projectId,
    compactProfile(f, teamsBlueprint(), { maxActiveAttempts: 7 }));
  const ids: string[] = [];
  const a1 = rebindPolicyTo(f.root, targetA, 'cycle');
  ids.push(a1.requestId);
  assert.equal(a1.changed, true);
  assert.equal(a1.replay, false);
  assert.equal(auditRows(f.root).length, 1);
  const b1 = rebindPolicyTo(f.root, targetB, 'cycle');
  ids.push(b1.requestId);
  assert.equal(b1.changed, true);
  assert.equal(auditRows(f.root).length, 2);
  const a2 = rebindPolicyTo(f.root, targetA, 'cycle');
  ids.push(a2.requestId);
  assert.equal(a2.changed, true);
  assert.equal(auditRows(f.root).length, 3);
  const b2 = rebindPolicyTo(f.root, targetB, 'cycle');
  ids.push(b2.requestId);
  assert.equal(b2.changed, true);
  assert.equal(auditRows(f.root).length, 4);
  assert.equal(new Set(ids).size, 4);
  const retry = rebindPolicyTo(f.root, targetB, 'cycle');
  assert.equal(retry.changed, false);
  assert.equal(retry.replay, false);
  assert.equal(auditRows(f.root).length, 4);
  assert.equal(readMeta(f.root).policy, targetB.policyDigest);
});

test('real blueprint-only A->B->A->B same-reason transitions append unique audits', t => {
  const f = legacyRoot(t);
  const teamsA = teamsBlueprint();
  const teamsB = teamsBlueprint();
  teamsB.permissions.owner.mayProposeTemplate = false;
  const targetA = writeUseProfile(f.root, f.manifest.projectId,
    compactProfile(f, teamsA, { maxActiveAttempts: 6 }));
  const first = rebindPolicyTo(f.root, targetA, 'blueprint cycle');
  assert.equal(first.changed, true);
  assert.equal(auditRows(f.root).length, 1);
  const ids = [first.requestId];
  const targetB = writeUseProfile(f.root, f.manifest.projectId,
    compactProfile(f, teamsB, { maxActiveAttempts: 6 }));
  const b1 = rebindPolicyTo(f.root, targetB, 'blueprint cycle');
  ids.push(b1.requestId);
  assert.equal(b1.changed, true);
  assert.equal(b1.fromPolicy, b1.toPolicy);
  assert.notEqual(b1.fromBlueprint, b1.toBlueprint);
  assert.equal(auditRows(f.root).length, 2);
  const targetA2 = writeUseProfile(f.root, f.manifest.projectId,
    compactProfile(f, teamsA, { maxActiveAttempts: 6 }));
  const a2 = rebindPolicyTo(f.root, targetA2, 'blueprint cycle');
  ids.push(a2.requestId);
  assert.equal(a2.changed, true);
  assert.equal(a2.fromPolicy, a2.toPolicy);
  assert.notEqual(a2.fromBlueprint, a2.toBlueprint);
  assert.equal(auditRows(f.root).length, 3);
  const targetB2 = writeUseProfile(f.root, f.manifest.projectId,
    compactProfile(f, teamsB, { maxActiveAttempts: 6 }));
  const b2 = rebindPolicyTo(f.root, targetB2, 'blueprint cycle');
  ids.push(b2.requestId);
  assert.equal(b2.changed, true);
  assert.equal(b2.fromPolicy, b2.toPolicy);
  assert.notEqual(b2.fromBlueprint, b2.toBlueprint);
  assert.equal(auditRows(f.root).length, 4);
  assert.equal(new Set(ids).size, 4);
  const retry = rebindPolicyTo(f.root, targetB2, 'blueprint cycle');
  assert.equal(retry.changed, false);
  assert.equal(retry.replay, false);
  assert.equal(auditRows(f.root).length, 4);
});

test('retained task kind missing from the target blueprint refuses', t => {
  const f = legacyRoot(t);
  withTask(f);
  const teams = teamsBlueprint();
  delete (teams.taskKinds as Record<string, unknown>).implement;
  const target = writeUseProfile(f.root, f.manifest.projectId, compactProfile(f, teams));
  assert.throws(() => rebindPolicyTo(f.root, target, 'retained kind'), { code: 'CONFLICT' });
  assert.equal(auditRows(f.root).length, 0);
});

test('a non-retired team needs a target agent able to retire it', t => {
  const f = legacyRoot(t);
  withTeam(f);
  const teams = teamsBlueprint();
  teams.permissions.owner.mayRetireTeam = false;
  const target = writeUseProfile(f.root, f.manifest.projectId, compactProfile(f, teams));
  assert.throws(() => rebindPolicyTo(f.root, target, 'no retire authority'), { code: 'CONFLICT' });
  assert.equal(auditRows(f.root).length, 0);
});

test('an owner-mode team needs a human-facing agent able to retire it', t => {
  const f = legacyRoot(t);
  withTeam(f);
  const teams = teamsBlueprint();
  const target = writeUseProfile(f.root, f.manifest.projectId,
    compactProfile(f, teams, { humanFacingRole: 'lead' }));
  assert.throws(() => rebindPolicyTo(f.root, target, 'owner retire authority'), { code: 'CONFLICT' });
  assert.equal(auditRows(f.root).length, 0);
});

test('an active member launch profile must exist in the target blueprint', t => {
  const f = legacyRoot(t);
  withTeam(f, 'workerProfile');
  const target = writeUseProfile(f.root, f.manifest.projectId, compactProfile(f, teamsBlueprint()));
  assert.throws(() => rebindPolicyTo(f.root, target, 'member profile'), { code: 'CONFLICT' });
  assert.equal(auditRows(f.root).length, 0);
});

test('a proposed intent launch profile must exist in the target blueprint', t => {
  const f = legacyRoot(t);
  withIntent(f, 'intentProfile');
  const target = writeUseProfile(f.root, f.manifest.projectId, compactProfile(f, teamsBlueprint()));
  assert.throws(() => rebindPolicyTo(f.root, target, 'intent profile'), { code: 'CONFLICT' });
  assert.equal(auditRows(f.root).length, 0);
});

test('operator command rebinds the loaded profile under the shared operator lock', async t => {
  const f = legacyRoot(t);
  const target = writeUseProfile(f.root, f.manifest.projectId,
    compactProfile(f, teamsBlueprint(), { maxActiveAttempts: 5 }));
  const app = instance(), notices: string[] = [];
  const holder = acquireOperatorLock(f.root, 'test holder');
  await assert.rejects(app.command('manifold-rebind', JSON.stringify({ reason: 'locked probe' }), context(f.root, notices)),
    { code: 'CONFLICT' });
  releaseOperatorLock(holder);
  assert.equal(auditRows(f.root).length, 0);

  await app.command('manifold-rebind', JSON.stringify({ reason: 'profile command' }), context(f.root, notices));
  const meta = readMeta(f.root);
  assert.equal(meta.policy, target.policyDigest);
  assert.equal(meta.blueprint, target.blueprintDigest);
  assert.equal(auditRows(f.root).length, 1);
  assert.equal(existsSync(operatorLockPath(f.root)), false);
  assert.match(notices.at(-1)!, /policy rebound/);
});
