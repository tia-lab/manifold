import { existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { StatementSync, SQLInputValue } from 'node:sqlite';
import { ManifoldError, requireThat, safeError } from '../errors.ts';
import { digest, loadPolicy, projectRoot, safePath } from '../policy.ts';
import { loadTeamsBlueprint, teamsBlueprintDigest, validateTeamsBlueprintPolicy } from '../teams-blueprint.ts';
import { PolicyRebindRequestSchema, PolicyRebindResultSchema } from '../types/storage.ts';
import type { PolicyRebindResult } from '../types/storage.ts';
import { SCHEMA, SCHEMA_VERSION } from './schema.ts';

const POLICY_REBIND_SCHEMA = `
CREATE TABLE IF NOT EXISTS policy_rebinds (
  project TEXT NOT NULL, root TEXT NOT NULL,
  from_policy TEXT NOT NULL, to_policy TEXT NOT NULL,
  from_blueprint TEXT NOT NULL, to_blueprint TEXT NOT NULL,
  actor TEXT NOT NULL, request_id TEXT NOT NULL, reason TEXT NOT NULL,
  schema_version INTEGER NOT NULL,
  live_attempts INTEGER NOT NULL, active_assignments INTEGER NOT NULL,
  active_claims INTEGER NOT NULL, pending_launches INTEGER NOT NULL,
  waiting_expectations INTEGER NOT NULL, non_retired_teams INTEGER NOT NULL,
  pending_messages INTEGER NOT NULL, at INTEGER NOT NULL,
  PRIMARY KEY(project, request_id)
) STRICT;
CREATE TRIGGER IF NOT EXISTS immutable_policy_rebinds BEFORE UPDATE ON policy_rebinds
BEGIN SELECT RAISE(ABORT,'immutable policy rebind audit'); END;
CREATE TRIGGER IF NOT EXISTS retain_policy_rebinds BEFORE DELETE ON policy_rebinds
BEGIN SELECT RAISE(ABORT,'retained policy rebind audit'); END;
`;

interface RebindMetadata {
  version?: number; project?: string; root?: string; policy?: string; blueprint?: string;
}
function parseIntentMembers(value: string): Array<{ agent: string; role: string }> {
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch {
    throw new ManifoldError('STORAGE_UNAVAILABLE', 'Corrupt creation intent members; preserve history.');
  }
  requireThat(Array.isArray(parsed) && parsed.every(member => {
    if (!member || typeof member !== 'object') return false;
    const candidate = member as { agent?: unknown; role?: unknown };
    return typeof candidate.agent === 'string' && typeof candidate.role === 'string';
  }), 'STORAGE_UNAVAILABLE', 'Corrupt creation intent members; preserve history.');
  return parsed as Array<{ agent: string; role: string }>;
}

interface RebindAuditRow {
  project: string; root: string; from_policy: string; to_policy: string;
  from_blueprint: string; to_blueprint: string; actor: string; request_id: string;
  reason: string; schema_version: number; live_attempts: number; active_assignments: number;
  active_claims: number; pending_launches: number; waiting_expectations: number;
  non_retired_teams: number; pending_messages: number; at: number;
}

export class Database {
  readonly db: DatabaseSync;
  private statements = new Map<string, StatementSync>();
  private closed = false;
  constructor(root: string, project: string, policy: string) {
    const path = safePath(root, '.pi/manifold/state/manifold.sqlite');
    for (const suffix of ['-wal', '-shm']) safePath(root, '.pi/manifold/state/manifold.sqlite' + suffix);
    const existed = existsSync(path);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path, { timeout: 5000 });
    try {
      if (existed) {
        const metadata = this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='metadata'").get();
        requireThat(metadata, 'STORAGE_UNAVAILABLE', 'Unknown database; refusing reset/migration.');
        this.checkMetadata(root, project, policy);
      }
      const mode = this.db.prepare('PRAGMA journal_mode=WAL').get();
      requireThat(mode?.journal_mode === 'wal', 'STORAGE_UNAVAILABLE', 'SQLite WAL is required.');
      this.db.exec('PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;');
      if (!existed) this.transaction(() => {
        this.db.exec(SCHEMA);
        this.run('INSERT INTO metadata VALUES(1,?,?,?,?)', SCHEMA_VERSION, project, root, policy);
      });
      this.checkMetadata(root, project, policy);
    } catch (error) { this.db.close(); throw safeError(error); }
  }
  private checkMetadata(root: string, project: string, policy: string): void {
    const row = this.db.prepare('SELECT * FROM metadata WHERE singleton=1').get();
    // Report observed-versus-expected so the operator can tell an old runtime from a foreign root.
    const mismatches = [
      row?.version === SCHEMA_VERSION ? '' : 'stored version ' + String(row?.version) + ' versus running ' + SCHEMA_VERSION,
      row?.project === project ? '' : 'stored project ' + String(row?.project) + ' versus running ' + project,
      row?.root === root ? '' : 'stored root ' + String(row?.root) + ' versus running ' + root,
    ].filter(Boolean);
    requireThat(mismatches.length === 0, 'STORAGE_UNAVAILABLE',
      'Incompatible database (' + mismatches.join('; ') + '); do not reset history.');
    requireThat(row!.policy === policy, 'STALE_POLICY', 'Stored policy differs; reconcile all attempts before policy changes.');
  }
  statement(sql: string): StatementSync {
    requireThat(!this.closed, 'STORAGE_UNAVAILABLE', 'Database is closed.');
    if (!this.statements.has(sql)) this.statements.set(sql, this.db.prepare(sql));
    return this.statements.get(sql)!;
  }
  run(sql: string, ...args: SQLInputValue[]) { return this.statement(sql).run(...args); }
  get(sql: string, ...args: SQLInputValue[]) { return this.statement(sql).get(...args); }
  all(sql: string, ...args: SQLInputValue[]) { return this.statement(sql).all(...args); }
  transaction<T>(work: () => T): T {
    let began = false;
    try {
      this.db.exec('BEGIN IMMEDIATE'); began = true;
      const value = work();
      this.db.exec('COMMIT'); began = false;
      return value;
    } catch (error) {
      if (began) { try { this.db.exec('ROLLBACK'); } catch { /* retain original diagnostic */ } }
      throw safeError(error);
    }
  }
  close(): void {
    if (!this.closed) { this.db.close(); this.statements.clear(); this.closed = true; }
  }
}

export function rebindPolicy(rootInput: string, input: unknown): PolicyRebindResult {
  try {
    const request = PolicyRebindRequestSchema.parse(input);
    const root = projectRoot(rootInput);
    const policy = loadPolicy(root);
    const blueprint = loadTeamsBlueprint(root, policy.teams);
    if (blueprint) validateTeamsBlueprintPolicy(blueprint, policy);
    const toPolicy = digest(policy);
    const toBlueprint = teamsBlueprintDigest(blueprint);
    const path = safePath(root, '.pi/manifold/state/manifold.sqlite');
    for (const suffix of ['-wal', '-shm']) safePath(root, '.pi/manifold/state/manifold.sqlite' + suffix);
    requireThat(existsSync(path), 'STORAGE_UNAVAILABLE', 'No existing database; activate once before rebinding.');
    const database = new DatabaseSync(path, { timeout: 5000 });
    try {
      database.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;');
      database.exec('BEGIN IMMEDIATE');
      database.exec(POLICY_REBIND_SCHEMA);
      const metadata = database.prepare('SELECT * FROM metadata WHERE singleton=1').get() as RebindMetadata | undefined;
      requireThat(metadata, 'STORAGE_UNAVAILABLE', 'Unknown database; refusing reset/migration.');
      requireThat(metadata.version === SCHEMA_VERSION, 'STORAGE_UNAVAILABLE',
        'Incompatible database version; migrate before rebinding.');
      requireThat(metadata.project === policy.projectId, 'STORAGE_UNAVAILABLE',
        'Stored project differs; a policy rebind cannot change project identity.');
      requireThat(metadata.root === root, 'STORAGE_UNAVAILABLE',
        'Stored root differs; a policy rebind cannot change canonical root.');
      const fromPolicy = String(metadata.policy ?? '');
      const fromBlueprint = String(metadata.blueprint ?? '');
      requireThat(fromPolicy.length > 0, 'STORAGE_UNAVAILABLE', 'Stored policy digest is missing; preserve history.');
      const requestId = 'rebind-' + digest({ fromPolicy, toPolicy, reason: request.reason }).slice(0, 24);
      const prior = database.prepare('SELECT * FROM policy_rebinds WHERE project=? AND request_id=?')
        .get(policy.projectId, requestId) as RebindAuditRow | undefined;
      if (prior) {
        requireThat(prior.root === root && prior.from_policy === fromPolicy && prior.to_policy === toPolicy &&
          prior.reason === request.reason, 'CONFLICT', 'Request ID already has different canonical input.');
        requireThat(prior.to_policy === fromPolicy, 'STORAGE_UNAVAILABLE', 'Rebind audit is inconsistent; preserve history.');
        database.exec('COMMIT');
        return PolicyRebindResultSchema.parse({
          ok: true, changed: prior.from_policy !== prior.to_policy, projectId: prior.project,
          fromPolicy: prior.from_policy, toPolicy: prior.to_policy,
          fromBlueprint: prior.from_blueprint, toBlueprint: prior.to_blueprint,
          requestId: prior.request_id, at: prior.at, replay: true,
        });
      }
      if (fromPolicy === toPolicy) {
        requireThat(fromBlueprint === toBlueprint, 'STALE_POLICY',
          'Policy is current but the blueprint differs; reconcile the blueprint before rebinding.');
        database.exec('COMMIT');
        return PolicyRebindResultSchema.parse({
          ok: true, changed: false, projectId: policy.projectId,
          fromPolicy, toPolicy, fromBlueprint, toBlueprint, requestId, at: Date.now(), replay: false,
        });
      }
      requireThat(fromBlueprint === toBlueprint, 'STALE_POLICY',
        'Blueprint changed; reconcile the blueprint before rebinding policy.');
      const count = (sql: string, ...args: SQLInputValue[]) =>
        Number((database.prepare(sql).get(...args) as { n: number }).n);
      const liveAttempts = count('SELECT COUNT(*) AS n FROM attempts WHERE ended_at IS NULL');
      requireThat(liveAttempts === 0, 'STALE_ATTEMPT',
        'Policy rebind requires zero live attempts; release or stop all sessions first.');
      const activeAssignments = count("SELECT COUNT(*) AS n FROM assignments WHERE state IN ('assigned','reported','finalized','completion_sent')");
      requireThat(activeAssignments === 0, 'CONFLICT', 'Policy rebind requires zero active assignments.');
      const activeClaims = count('SELECT COUNT(*) AS n FROM claims WHERE released_at IS NULL');
      requireThat(activeClaims === 0, 'CONFLICT', 'Policy rebind requires zero unreleased claims.');
      const pendingLaunches = count("SELECT COUNT(*) AS n FROM launches WHERE state IN ('requested','launching','uncertain')");
      requireThat(pendingLaunches === 0, 'CONFLICT', 'Policy rebind requires zero pending or uncertain launches.');
      const waitingExpectations = count("SELECT COUNT(*) AS n FROM expectations WHERE state='waiting'");
      requireThat(waitingExpectations === 0, 'CONFLICT', 'Policy rebind requires zero waiting expectations.');
      const teams = database.prepare("SELECT id,template FROM teams WHERE state IN ('proposed','forming','active','draining') ORDER BY id").all() as Array<{ id: string; template: string }>;
      for (const team of teams) {
        const members = database.prepare('SELECT agent,role FROM team_members WHERE team=? AND left_at IS NULL').all(team.id) as Array<{ agent: string; role: string }>;
        for (const member of members) {
          const agent = policy.agents.find(candidate => candidate.id === member.agent);
          requireThat(agent && agent.role === member.role, 'CONFLICT',
            'Policy rebind would orphan active team member ' + member.agent + ' in team ' + team.id + '.');
        }
        requireThat(blueprint?.templates[team.template], 'CONFLICT',
          'Policy rebind would orphan team template ' + team.template + '.');
      }
      const intents = database.prepare("SELECT id,members_json FROM creation_intents WHERE state='proposed' ORDER BY id").all() as Array<{ id: string; members_json: string }>;
      for (const intent of intents) {
        for (const member of parseIntentMembers(intent.members_json)) {
          const agent = policy.agents.find(candidate => candidate.id === member.agent);
          requireThat(agent && agent.role === member.role, 'CONFLICT',
            'Policy rebind would orphan proposed creation intent member ' + member.agent + ' in intent ' + intent.id + '.');
        }
      }
      const retainedTasks = database.prepare("SELECT state FROM tasks WHERE state IN ('pending','ready') ORDER BY id").all() as Array<{ state: string }>;
      if (retainedTasks.length) {
        const permissionOf = (agent: { role: string }) => blueprint?.permissions[agent.role];
        const canDispatch = policy.agents.some(agent => Boolean(permissionOf(agent)?.mayDispatch));
        requireThat(canDispatch, 'CONFLICT',
          'Policy rebind would leave no agent able to resolve retained task work.');
        if (retainedTasks.some(task => task.state === 'ready')) {
          const canAssign = policy.agents.some(agent => Boolean(permissionOf(agent)?.mayDispatch && permissionOf(agent)?.mayAssign));
          requireThat(canAssign, 'CONFLICT',
            'Policy rebind would leave no agent able to dispatch retained ready task work.');
        }
      }
      const endpoints = database.prepare('SELECT DISTINCT agent FROM (SELECT sender AS agent FROM messages WHERE processed_at IS NULL UNION SELECT recipient AS agent FROM messages WHERE processed_at IS NULL) ORDER BY agent').all() as Array<{ agent: string }>;
      for (const endpoint of endpoints)
        requireThat(policy.agents.some(candidate => candidate.id === endpoint.agent), 'CONFLICT',
          'Policy rebind would strand unprocessed mail for removed agent ' + endpoint.agent + '.');
      const pendingMessages = count('SELECT COUNT(*) AS n FROM messages WHERE processed_at IS NULL');
      const changed = database.prepare('UPDATE metadata SET policy=? WHERE singleton=1 AND policy=?').run(toPolicy, fromPolicy);
      requireThat(Number(changed.changes) === 1, 'STALE_POLICY', 'Policy changed concurrently; retry.');
      const at = Date.now();
      database.prepare(`INSERT INTO policy_rebinds(project,root,from_policy,to_policy,from_blueprint,to_blueprint,actor,request_id,reason,schema_version,live_attempts,active_assignments,active_claims,pending_launches,waiting_expectations,non_retired_teams,pending_messages,at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        policy.projectId, root, fromPolicy, toPolicy, fromBlueprint, toBlueprint, 'operator', requestId, request.reason,
        SCHEMA_VERSION, liveAttempts, activeAssignments, activeClaims, pendingLaunches, waitingExpectations, teams.length, pendingMessages, at);
      database.exec('COMMIT');
      return PolicyRebindResultSchema.parse({
        ok: true, changed: true, projectId: policy.projectId,
        fromPolicy, toPolicy, fromBlueprint, toBlueprint, requestId, at, replay: false,
      });
    } catch (error) {
      try { database.exec('ROLLBACK'); } catch { /* retain original diagnostic */ }
      throw error;
    } finally { database.close(); }
  } catch (error) { throw safeError(error); }
}