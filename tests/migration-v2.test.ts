import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { BASE_SCHEMA } from '../src/storage/schema.ts';
import { loadPolicy, digest } from '../src/policy.ts';
import { teamsBlueprintDigest, loadTeamsBlueprint } from '../src/teams-blueprint.ts';
import { OrgStatusSchema } from '../src/types/protocol.ts';
import { fixture } from './helpers.ts';

function teamsBlueprint(): any {
  return {
    version: 1,
    templates: {
      pipeline: {
        memberSlots: [{ role: 'lead', count: 1 }, { role: 'worker', count: 2 }],
        topology: { mode: 'sequential' },
        bounds: { minMembers: 2, maxMembers: 3, maxConcurrentAssignments: 2 },
        acceptedTaskKinds: ['implement'], retirePolicy: { mode: 'owner' },
      },
    },
    taskKinds: { implement: { template: 'pipeline' } },
    caps: { maxTeams: 4, maxMembersPerTeam: 3, maxActiveAssignments: 4, maxClaimsPerAssignment: 2, meshMaxRounds: 2 },
    permissions: {
      owner: { mayAssign: true, mayDispatch: true, mayCreateTeam: ['pipeline'],
        mayScaleTeam: true, mayRetireTeam: true, mayProposeTemplate: true },
      lead: { mayAssign: true, mayDispatch: false, mayCreateTeam: [], mayScaleTeam: false,
        mayRetireTeam: false, mayProposeTemplate: false },
    },
  };
}
function migrationFixture(t: Parameters<typeof fixture>[0]) {
  const f = fixture(t);
  f.manifest.roles.lead = { sendTo: [] };
  f.manifest.agents.push(
    { id: 'lead1', role: 'lead', team: 'main' },
    { id: 'worker1', role: 'worker', team: 'main' },
  );
  f.manifest.teams = true; f.save();
writeFileSync(join(f.root, '.pi/manifold/teams.json'), JSON.stringify(teamsBlueprint()));
  return f;
}
function statePath(f: ReturnType<typeof migrationFixture>) {
  return join(f.root, '.pi/manifold/state/manifold.sqlite');
}
function createV1(f: ReturnType<typeof migrationFixture>, live = false) {
  mkdirSync(join(f.root, '.pi/manifold/state'), { recursive: true });
  const database = new DatabaseSync(statePath(f));
  database.exec(BASE_SCHEMA);
  database.prepare('INSERT INTO metadata VALUES(1,1,?,?,?)').run(
    f.manifest.projectId, realpathSync(f.root), digest(loadPolicy(f.root)));
  if (live) database.prepare('INSERT INTO attempts(id,agent,session,started_at) VALUES(?,?,?,?)')
    .run('attempt-1', 'human', 'session', Date.now());
  database.close();
}
const tables = (f: ReturnType<typeof migrationFixture>) => {
  const database = new DatabaseSync(statePath(f));
  try { return database.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => String(row.name)); }
  finally { database.close(); }
};

test('v1 upgrades additively with zero live attempts and records the teamsBlueprint digest', t => {
  const f = migrationFixture(t);
  createV1(f);
  const store = f.open();
  assert.equal(Number(store.database.get('SELECT version FROM metadata')!.version), 2);
  assert.equal(String(store.database.get('SELECT blueprint FROM metadata')!.blueprint), teamsBlueprintDigest(loadTeamsBlueprint(f.root, true)));
  for (const table of ['teams', 'team_members', 'teams_history', 'tasks', 'assignments',
    'assignment_phases', 'claims', 'creation_intents', 'org_operations']) assert.ok(tables(f).includes(table), table);
  const binding = store.bind('human', 'session');
  assert.equal(OrgStatusSchema.parse(store.execute(binding, { op: 'org.status' })).blueprintDigest,
    teamsBlueprintDigest(loadTeamsBlueprint(f.root, true)));
  const team = store.execute(binding, { op: 'team.create', requestId: 'team', template: 'pipeline',
    members: [{ agent: 'lead1', role: 'lead' }, { agent: 'worker1', role: 'worker' }], reason: 'migrated' });
  assert.equal(team.ok, true);
  assert.deepEqual(String(store.database.get('SELECT project FROM metadata')!.project), f.manifest.projectId);
});

test('a live attempt blocks v2 migration without changing the version or adding tables', t => {
  const f = migrationFixture(t);
  createV1(f, true);
  assert.throws(f.open, { code: 'STALE_ATTEMPT' });
  const database = new DatabaseSync(statePath(f));
  try {
    assert.equal(Number(database.prepare('SELECT version FROM metadata').get()!.version), 1);
    assert.equal(database.prepare('SELECT COUNT(*) AS n FROM attempts WHERE ended_at IS NULL').get()!.n, 1);
  } finally { database.close(); }
  assert.equal(tables(f).includes('teams'), false);
});

test('unknown and future databases are refused without reset or row loss', t => {
  const unknown = migrationFixture(t);
  mkdirSync(join(unknown.root, '.pi/manifold/state'), { recursive: true });
  const foreign = new DatabaseSync(statePath(unknown));
  foreign.exec("CREATE TABLE retained(value TEXT); INSERT INTO retained VALUES('keep')");
  foreign.close();
  assert.throws(unknown.open, { code: 'STORAGE_UNAVAILABLE' });
  const check = new DatabaseSync(statePath(unknown));
  try { assert.equal(check.prepare('SELECT value FROM retained').get()!.value, 'keep'); } finally { check.close(); }

  const future = migrationFixture(t);
  mkdirSync(join(future.root, '.pi/manifold/state'), { recursive: true });
  const database = new DatabaseSync(statePath(future));
  database.exec(BASE_SCHEMA);
  database.prepare('INSERT INTO metadata VALUES(1,3,?,?,?)').run(
    future.manifest.projectId, realpathSync(future.root), digest(loadPolicy(future.root)));
  database.close();
  assert.throws(future.open, { code: 'STORAGE_UNAVAILABLE' });
  const retained = new DatabaseSync(statePath(future));
  try { assert.equal(Number(retained.prepare('SELECT version FROM metadata').get()!.version), 3); } finally { retained.close(); }
});

test('an activated v2 database rejects a changed teamsBlueprint digest before effects', t => {
  const f = migrationFixture(t);
  createV1(f);
  const store = f.open();
  const original = String(store.database.get('SELECT blueprint FROM metadata')!.blueprint);
  store.close();
  const changed = teamsBlueprint();
  changed.taskKinds.implement = { template: 'pipeline', plannerHint: 'changed' };
  writeFileSync(join(f.root, '.pi/manifold/teams.json'), JSON.stringify(changed));
  assert.throws(f.open, { code: 'STALE_POLICY' });
  const database = new DatabaseSync(statePath(f));
  try {
    assert.equal(String(database.prepare('SELECT blueprint FROM metadata').get()!.blueprint), original);
    assert.equal(Number(database.prepare('SELECT version FROM metadata').get()!.version), 2);
  } finally { database.close(); }
});
