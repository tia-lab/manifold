import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { BASE_SCHEMA, ORG_SCHEMA } from '../src/storage/schema.ts';
import { loadActiveConfiguration } from '../src/loader/index.ts'
import { rebindPolicyTo } from '../src/storage/database.ts';
import { fixture } from './helpers.ts';

const statePath = (f: { root: string }) => join(f.root, '.pi/manifold/state/manifold.sqlite');
const V2_REBINDS = `CREATE TABLE policy_rebinds(project TEXT NOT NULL, root TEXT NOT NULL,
  from_policy TEXT NOT NULL, to_policy TEXT NOT NULL, from_blueprint TEXT NOT NULL, to_blueprint TEXT NOT NULL,
  actor TEXT NOT NULL, request_id TEXT NOT NULL, reason TEXT NOT NULL, schema_version INTEGER NOT NULL,
  live_attempts INTEGER NOT NULL, active_assignments INTEGER NOT NULL, active_claims INTEGER NOT NULL,
  pending_launches INTEGER NOT NULL, waiting_expectations INTEGER NOT NULL, non_retired_teams INTEGER NOT NULL,
  pending_messages INTEGER NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(project,request_id)) STRICT`;
const V2_TEAM_TRIGGER = "CREATE TRIGGER immutable_team_content BEFORE UPDATE OF id,template,name,topology_json,blueprint_digest,created_at ON teams BEGIN SELECT RAISE(ABORT,'immutable team content'); END";

// A faithful v2 database: the current DDL with every v3-only column and trigger removed
// after the rows exist, so the upgrade has to do real work.
function createV2(f: ReturnType<typeof fixture>, options: { live?: boolean; teams?: Array<{ id: string; actor?: string }> } = {}) {
  mkdirSync(join(f.root, '.pi/manifold/state'), { recursive: true });
  const database = new DatabaseSync(statePath(f));
  database.exec(BASE_SCHEMA);
  database.exec(ORG_SCHEMA);
  database.prepare('INSERT INTO metadata(singleton,version,project,root,policy) VALUES(1,2,?,?,?)')
    .run(f.manifest.projectId, realpathSync(f.root), loadActiveConfiguration(f.root).policyDigest);
  database.exec(V2_REBINDS);
  database.exec('DROP TRIGGER IF EXISTS require_team_creator');
  database.exec('DROP TRIGGER immutable_team_content');
  database.exec(V2_TEAM_TRIGGER);
  database.exec('DROP INDEX teams_created_by');
  database.exec('ALTER TABLE teams DROP COLUMN created_by');
  database.exec('ALTER TABLE metadata DROP COLUMN limits');
  database.exec('ALTER TABLE metadata DROP COLUMN policy_generation');
  database.exec('ALTER TABLE attempts DROP COLUMN policy_generation');
  for (const column of ['release_requested_at', 'release_actor', 'release_request', 'release_state', 'release_lease_until',
    'release_attempt'])
    database.exec('ALTER TABLE provisioned_panes DROP COLUMN ' + column);
  for (const team of options.teams ?? []) {
    database.prepare('INSERT INTO teams(id,template,name,topology_json,state,blueprint_digest,created_at) VALUES(?,?,?,?,?,?,?)')
      .run(team.id, 'pipeline', team.id, '{"mode":"sequential"}', 'retired', 'blueprint-digest', 1000);
    if (team.actor !== undefined) database.prepare(
      'INSERT INTO teams_history(team,seq,event,detail,actor,request_id,digest,at) VALUES(?,?,?,?,?,?,?,?)')
      .run(team.id, 1, 'created', 'v2 history', team.actor, 'req-' + team.id, 'digest', 1000);
  }
  if (options.live) database.prepare('INSERT INTO attempts(id,agent,session,started_at) VALUES(?,?,?,?)')
    .run('attempt-1', 'human', 'session', Date.now());
  database.close();
}
function columns(f: ReturnType<typeof fixture>, table: string): string[] {
  const database = new DatabaseSync(statePath(f), { readOnly: true });
  try { return database.prepare('PRAGMA table_info(' + table + ')').all().map(row => String(row.name)); }
  finally { database.close(); }
}
function scalar(f: ReturnType<typeof fixture>, sql: string): unknown {
  const database = new DatabaseSync(statePath(f), { readOnly: true });
  try { return database.prepare(sql).get()!; } finally { database.close(); }
}

test('v2 upgrades to v6, backfills the creator from history and retains every row', t => {
  const f = fixture(t);
  createV2(f, { teams: [{ id: 'team-a', actor: 'lead' }] });
  const store = f.open();
  assert.equal(Number(store.database.get('SELECT version FROM metadata')!.version), 6);
  assert.equal(columns(f, 'metadata').includes('policy_generation'), true);
  assert.equal(columns(f, 'attempts').includes('policy_generation'), true);
  assert.equal(columns(f, 'attempts').includes('pid'), true);
  assert.equal(columns(f, 'attempts').includes('pid_started_at'), true);
  assert.equal(columns(f, 'policy_rebinds').includes('from_generation'), true);
  assert.equal(Number((scalar(f, 'SELECT policy_generation FROM metadata') as { policy_generation: number }).policy_generation), 1);
  assert.equal(String(store.database.get('SELECT created_by FROM teams WHERE id=?', 'team-a')!.created_by), 'lead');
  assert.deepEqual(columns(f, 'teams').includes('created_by'), true);
  assert.deepEqual(columns(f, 'metadata').includes('limits'), true);
  assert.deepEqual(columns(f, 'policy_rebinds').includes('to_limits'), true);
  assert.deepEqual(columns(f, 'provisioned_panes').filter(name => name.startsWith('release_')).sort(),
    ['release_actor', 'release_attempt', 'release_lease_until', 'release_request', 'release_requested_at',
      'release_state']);
  assert.equal(String(store.database.get('SELECT state FROM teams WHERE id=?', 'team-a')!.state), 'retired');
  assert.equal(Number(store.database.get('SELECT COUNT(*) AS n FROM teams_history')!.n), 1);
  store.close();
  assert.throws(() => {
    const database = new DatabaseSync(statePath(f));
    try { database.prepare("UPDATE teams SET created_by='spoof' WHERE id='team-a'").run(); }
    finally { database.close(); }
  }, /immutable team content/);
});

test('an unattributable team blocks the v4 migration and preserves the database', t => {
  const f = fixture(t);
  createV2(f, { teams: [{ id: 'team-orphan' }] });
  assert.throws(f.open, { code: 'STORAGE_UNAVAILABLE' });
  assert.equal(Number((scalar(f, 'SELECT version FROM metadata') as { version: number }).version), 2);
  assert.equal(String((scalar(f, 'SELECT state FROM teams') as { state: string }).state), 'retired');
  assert.equal(columns(f, 'teams').includes('created_by'), false);
});

test('a live attempt blocks the v4 migration without changing the version', t => {
  const f = fixture(t);
  createV2(f, { live: true, teams: [{ id: 'team-a', actor: 'lead' }] });
  assert.throws(f.open, { code: 'STALE_ATTEMPT' });
  assert.equal(Number((scalar(f, 'SELECT version FROM metadata') as { version: number }).version), 2);
  assert.equal(Number((scalar(f, 'SELECT COUNT(*) AS n FROM attempts WHERE ended_at IS NULL') as { n: number }).n), 1);
  assert.equal(columns(f, 'teams').includes('created_by'), false);
});

test('a fresh database is created at v6 with limits, creator and generation columns', t => {
  const f = fixture(t);
  const store = f.open();
  assert.equal(Number(store.database.get('SELECT version FROM metadata')!.version), 6);
  assert.equal(String(store.database.get('SELECT limits FROM metadata')!.limits), loadActiveConfiguration(f.root).limitsDigest);
  assert.equal(columns(f, 'teams').includes('created_by'), true);
  assert.equal(columns(f, 'metadata').includes('policy_generation'), true);
  assert.equal(columns(f, 'attempts').includes('policy_generation'), true);
  assert.equal(columns(f, 'attempts').includes('pid'), true);
  assert.equal(columns(f, 'attempts').includes('pid_started_at'), true);
  store.close();
});

test('a policy change migrates at the zero-work boundary and then requires a rebind', t => {
  const f = fixture(t);
  createV2(f, { teams: [{ id: 'team-a', actor: 'lead' }] });
  const fake = 'f'.repeat(64);
  const database = new DatabaseSync(statePath(f));
  try { database.prepare('UPDATE metadata SET policy=? WHERE singleton=1').run(fake); }
  finally { database.close(); }
  // The upgrade is allowed because nothing is in flight, but the open then refuses:
  // the stored policy no longer matches the running configuration.
  assert.throws(f.open, { code: 'STALE_POLICY' });
  assert.equal(Number((scalar(f, 'SELECT version FROM metadata') as { version: number }).version), 6);
  assert.equal(String((scalar(f, 'SELECT policy FROM metadata') as { policy: string }).policy), fake);
  // Rebinding at the same boundary completes the cutover.
  rebindPolicyTo(f.root, loadActiveConfiguration(f.root), 'policy change at the release boundary');
  const store = f.open();
  assert.equal(String(store.database.get('SELECT policy FROM metadata')!.policy),
    loadActiveConfiguration(f.root).policyDigest);
  store.close();
});

test('a policy change with work in flight refuses the migration', t => {
  const f = fixture(t);
  createV2(f, { teams: [{ id: 'team-a', actor: 'lead' }] });
  const database = new DatabaseSync(statePath(f));
  try {
    database.prepare('UPDATE metadata SET policy=? WHERE singleton=1').run('f'.repeat(64));
    database.prepare('INSERT INTO tasks(id,feature,kind,deps_json,body,state,created_at) VALUES(?,?,?,?,?,?,?)')
      .run('task-a', 'feature', 'implement', '[]', 'work', 'assigned', Date.now());
    database.prepare('INSERT INTO assignments(id,parent,task,feature_revision,assigner,assignee,team,goal,exclusions,acceptance,state,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run('assign-a', null, 'task-a', 'rev', 'human', 'lead1', 'team-a', 'goal', '[]', 'acceptance', 'assigned', Date.now(), Date.now());
  } finally { database.close(); }
  assert.throws(f.open, { code: 'STALE_POLICY' });
  assert.equal(Number((scalar(f, 'SELECT version FROM metadata') as { version: number }).version), 2);
});
