import { existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { StatementSync, SQLInputValue } from 'node:sqlite';
import { ManifoldError, requireThat, safeError } from '../errors.ts';
import { CONTROL_SENDER, digest, projectRoot, safePath, validatePolicy } from '../policy.ts';
import {
  resolveTemplates, teamsBlueprintDigest, validateTeamsBlueprint, validateTeamsBlueprintPolicy,
} from '../teams-blueprint.ts';
import type { Manifest } from '../types/policy.ts';
import type { TeamsBlueprint } from '../types/org.ts';
import { LimitsSchema } from '../types/limits.ts';
import type { Limits } from '../types/limits.ts';
import { PolicyRebindRequestSchema, PolicyRebindResultSchema } from '../types/storage.ts';
import type { PolicyRebindResult } from '../types/storage.ts';
import { POLICY_FENCE_SCHEMA, POLICY_REVISION_EXISTS, SCHEMA, SCHEMA_VERSION } from './schema.ts';
import { classifyRebind } from './classify.ts';
import { readWorkspaceBlock } from './launch.ts';
import { loadActiveConfiguration } from '../loader/index.ts';

const POLICY_REBIND_SCHEMA = `
CREATE TABLE IF NOT EXISTS policy_rebinds (
  project TEXT NOT NULL, root TEXT NOT NULL,
  from_policy TEXT NOT NULL, to_policy TEXT NOT NULL,
  from_blueprint TEXT NOT NULL, to_blueprint TEXT NOT NULL,
  from_limits TEXT NOT NULL DEFAULT '', to_limits TEXT NOT NULL DEFAULT '',
  from_generation INTEGER NOT NULL DEFAULT 0, to_generation INTEGER NOT NULL DEFAULT 0,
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
  version?: number; project?: string; root?: string; policy?: string; blueprint?: string; limits?: string;
  human_role?: string; policy_generation?: number;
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
  constructor(root: string, project: string, policy: string, limits: string) {
    const path = safePath(root, '.pi/manifold/state/manifold.sqlite');
    for (const suffix of ['-wal', '-shm']) safePath(root, '.pi/manifold/state/manifold.sqlite' + suffix);
    const existed = existsSync(path);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path, { timeout: 5000 });
    try {
      if (existed) {
        const metadata = this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='metadata'").get();
        requireThat(metadata, 'STORAGE_UNAVAILABLE', 'Unknown database; refusing reset/migration.');
        this.checkMetadata(root, project, policy, limits);
      }
      const mode = this.db.prepare('PRAGMA journal_mode=WAL').get();
      requireThat(mode?.journal_mode === 'wal', 'STORAGE_UNAVAILABLE', 'SQLite WAL is required.');
      this.db.exec('PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;');
      if (!existed) this.transaction(() => {
        this.db.exec(SCHEMA);
        this.run('INSERT INTO metadata(singleton,version,project,root,policy,limits) VALUES(1,?,?,?,?,?)',
          SCHEMA_VERSION, project, root, policy, limits);
      });
      this.checkMetadata(root, project, policy, limits);
      this.seedRevision(root);
    } catch (error) { this.db.close(); throw safeError(error); }
  }
  /**
   * §2.8: capture the revision that is in force, so the next rebind can classify against the
   * documents it replaces. Best-effort by design — a missing revision is handled by the R0
   * fallback, so seeding must never block activation, and it only records what the metadata
   * already asserts (the loaded configuration IS the stored one).
   */
  private seedRevision(root: string): void {
    try {
      this.db.exec(POLICY_FENCE_SCHEMA);
      // SELECT *: `blueprint` and `policy_generation` are added by ensureOrgSchema after this
      // constructor, so a database that has not adopted its blueprint yet reads '' — which must
      // match a configuration that genuinely has no blueprint, and never a team blueprint.
      const row = this.db.prepare('SELECT * FROM metadata WHERE singleton=1').get() as Record<string, unknown> | undefined;
      if (!row) return;
      // INSERT OR IGNORE takes the write lock even when it changes nothing: without this read, every
      // open would wait behind a concurrent writer for the whole busy timeout.
      if (this.db.prepare(POLICY_REVISION_EXISTS).get(Number(row.policy_generation ?? 1))) return;
      const current = loadActiveConfiguration(root);
      const storedBlueprint = row.blueprint === undefined ? '' : String(row.blueprint);
      if (current.policyDigest !== String(row.policy ?? '') ||
          current.blueprintDigest !== storedBlueprint ||
          current.limitsDigest !== String(row.limits ?? '')) return;
      this.run('INSERT OR IGNORE INTO policy_revisions(generation,project,policy,blueprint,limits,document,reason,at)' +
        ' VALUES(?,?,?,?,?,?,?,?)', Number(row.policy_generation ?? 1), String(row.project ?? current.manifest.projectId),
        current.policyDigest, current.blueprintDigest, current.limitsDigest,
        JSON.stringify({ policy: current.manifest, teams: current.teams ?? null, limits: current.limits,
          workspace: readWorkspaceBlock(root) ?? null }),
        'Seeded at activation from the configuration in force.', Date.now());
    } catch { /* the R0 fallback covers a revision that was never seeded */ }
  }
  private checkMetadata(root: string, project: string, policy: string, limits: string): void {
    const row = this.db.prepare('SELECT * FROM metadata WHERE singleton=1').get();
    // Report observed-versus-expected so the operator can tell an old runtime from a foreign root.
    // Identity mismatches first: a foreign or older database is never reconciled by a
    // rebind, even when its limits digest is stale too.
    const identity = [
      row?.version === SCHEMA_VERSION ? '' : 'stored version ' + String(row?.version) + ' versus running ' + SCHEMA_VERSION,
      row?.project === project ? '' : 'stored project ' + String(row?.project) + ' versus running ' + project,
      row?.root === root ? '' : 'stored root ' + String(row?.root) + ' versus running ' + root,
    ].filter(Boolean);
    const limitsDiffer = String(row?.limits ?? '') !== limits;
    requireThat(identity.length === 0, 'STORAGE_UNAVAILABLE',
      'Incompatible database (' + identity.join('; ') +
      (limitsDiffer ? '; stored limits also differ' : '') + '); do not reset history.');
    // A stale limits digest is a policy-level mismatch: a rebind reconciles it.
    requireThat(!limitsDiffer, 'STALE_POLICY',
      'Stored limits differ; run /manifold rebind {"reason":"..."} at a release boundary, then activate.');
    requireThat(row!.policy === policy, 'STALE_POLICY',
      'Stored policy differs; run /manifold rebind {"reason":"..."} at zero work to reconcile, then activate.');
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

export interface RebindBlocker { code: string; message: string }
export interface PolicyRebindPlan {
  ok: boolean; projectId: string; changed: boolean;
  fromPolicy: string; toPolicy: string; fromBlueprint: string; toBlueprint: string;
  fromLimits: string; toLimits: string; fromGeneration: number; toGeneration: number;
  liveAttempts: number; activeAssignments: number; activeClaims: number;
  pendingLaunches: number; waitingExpectations: number; activeTeams: number;
  blockers: RebindBlocker[];
}
export interface RebindTarget {
  manifest: Manifest;
  teams: TeamsBlueprint | undefined;
  limits: Limits;
  policyDigest: string;
  blueprintDigest: string;
  limitsDigest: string;
}

/**
 * Storage-level rebind for an already-locked caller. /manifold rebind acquires the
 * operator lock with withOperatorLock and passes the loader-expanded target here.
 * This function never acquires the lock itself, so it cannot deadlock a caller that
 * already holds it.
 */
export function rebindPolicyTo(rootInput: string, target: RebindTarget,
  reason: string, options?: { dryRun?: boolean }): PolicyRebindResult {
  const dryRun = options?.dryRun === true;
  try {
    requireThat(target && typeof target === 'object', 'INVALID_REQUEST', 'Rebind target is required.');
    const root = projectRoot(rootInput);
    const request = PolicyRebindRequestSchema.parse({ root, reason });
    const manifest = validatePolicy(target.manifest);
    const toPolicy = digest(manifest);
    requireThat(target.policyDigest === toPolicy, 'INVALID_REQUEST',
      'Rebind target policy digest does not match its manifest.');
    const teams = target.teams ? validateTeamsBlueprint(target.teams) : undefined;
    if (teams) validateTeamsBlueprintPolicy(teams, manifest);
    const toBlueprint = teamsBlueprintDigest(teams);
    requireThat(target.blueprintDigest === toBlueprint, 'INVALID_REQUEST',
      'Rebind target blueprint digest does not match its blueprint.');
    const limits = LimitsSchema.parse(target.limits);
    const toLimits = digest(limits);
    requireThat(target.limitsDigest === toLimits, 'INVALID_REQUEST',
      'Rebind target limits digest does not match its limits.');
    const path = safePath(root, '.pi/manifold/state/manifold.sqlite');
    for (const suffix of ['-wal', '-shm']) safePath(root, '.pi/manifold/state/manifold.sqlite' + suffix);
    requireThat(existsSync(path), 'STORAGE_UNAVAILABLE', 'No existing database; activate once before rebinding.');
    const database = new DatabaseSync(path, { timeout: 5000 });
    try {
      database.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;');
      database.exec(dryRun ? 'BEGIN' : 'BEGIN IMMEDIATE');
      // The fence tables are ensured here too: a rebind may run before this runtime has
      // opened the database through ensureOrgSchema (a database last opened by an older build).
      if (!dryRun) database.exec(POLICY_REBIND_SCHEMA + POLICY_FENCE_SCHEMA);
      // Older v3 databases predate the stored owner role; add it before reading or
      // writing it, otherwise the rebind UPDATE fails on the live database.
      const columns = database.prepare('PRAGMA table_info(metadata)').all() as Array<{ name?: string }>;
      if (!dryRun && !columns.some(column => column.name === 'human_role'))
        database.exec("ALTER TABLE metadata ADD COLUMN human_role TEXT NOT NULL DEFAULT ''");
      const metadata = database.prepare('SELECT * FROM metadata WHERE singleton=1').get() as RebindMetadata | undefined;
      requireThat(metadata, 'STORAGE_UNAVAILABLE', 'Unknown database; refusing reset/migration.');
      requireThat(metadata.version === SCHEMA_VERSION, 'STORAGE_UNAVAILABLE',
        'Incompatible database version; migrate before rebinding.');
      requireThat(metadata.project === manifest.projectId, 'STORAGE_UNAVAILABLE',
        'Stored project differs; a policy rebind cannot change project identity.');
      requireThat(metadata.root === root, 'STORAGE_UNAVAILABLE',
        'Stored root differs; a policy rebind cannot change canonical root.');
      const fromPolicy = String(metadata.policy ?? '');
      const fromBlueprint = String(metadata.blueprint ?? '');
      const fromLimits = String(metadata.limits ?? '');
      const fromHumanRole = String(metadata.human_role ?? '');
      const fromGeneration = Number(metadata.policy_generation ?? 1);
      const toGeneration = fromGeneration + 1;
      // One owner channel: an unrecorded role is adopted on the first rebind (the migration
      // path out of v3 databases that predate the column), and that adoption is written into
      // the audit reason. Once recorded it can never be replaced.
      requireThat(fromHumanRole === '' || fromHumanRole === manifest.humanFacingRole, 'CONFLICT',
        'Policy rebind cannot change the human-facing role (' + fromHumanRole + ' to ' + manifest.humanFacingRole + ').')
      const adoptedRole = fromHumanRole === '' ? manifest.humanFacingRole : '';
      const auditReason = adoptedRole === '' ? request.reason
        : request.reason + ' [adopted human-facing role ' + adoptedRole + ']';
      requireThat(fromPolicy.length > 0, 'STORAGE_UNAVAILABLE', 'Stored policy digest is missing; preserve history.');
      const count = (sql: string, ...args: SQLInputValue[]) =>
        Number((database.prepare(sql).get(...args) as { n: number }).n);
      // The retained audit count is the history token: every genuinely new transition
      // gets a unique identity, even when A->B->A->B reuses one reason. A retry of the
      // already-current target is handled as a no-op below and never reaches the audit.
      const hasRebindTable = Boolean(database.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='policy_rebinds'").get());
      const history = hasRebindTable
        ? count('SELECT COUNT(*) AS n FROM policy_rebinds WHERE project=?', manifest.projectId) : 0;
      const requestId = 'rebind-' + digest({
        fromPolicy, toPolicy, fromBlueprint, toBlueprint, fromLimits, toLimits, reason: request.reason, history,
      }).slice(0, 24);
      const changed = fromPolicy !== toPolicy || fromBlueprint !== toBlueprint || fromLimits !== toLimits;
      if (!changed) {
        database.exec(dryRun ? 'ROLLBACK' : 'COMMIT');
        return PolicyRebindResultSchema.parse({
          ok: true, changed: false, projectId: manifest.projectId,
          fromPolicy, toPolicy, fromBlueprint, toBlueprint, requestId, at: Date.now(), replay: false,
        });
      }
      const prior = hasRebindTable ? database.prepare('SELECT * FROM policy_rebinds WHERE project=? AND request_id=?')
        .get(manifest.projectId, requestId) as RebindAuditRow | undefined : undefined;
      if (prior) {
        requireThat(prior.root === root && prior.from_policy === fromPolicy && prior.to_policy === toPolicy &&
          prior.from_blueprint === fromBlueprint && prior.to_blueprint === toBlueprint &&
          prior.reason === auditReason, 'CONFLICT', 'Request ID already has different canonical input.');
        throw new ManifoldError('STORAGE_UNAVAILABLE',
          'Rebind audit already exists for this transition; preserve history.');
      }
      const liveAttempts = count('SELECT COUNT(*) AS n FROM attempts WHERE ended_at IS NULL');
      // Idle live agents may survive a rebind under generation fencing, but the target
      // policy must still declare every one of them or the old binding is orphaned.
      const liveAgents = database.prepare(
        'SELECT DISTINCT agent FROM attempts WHERE ended_at IS NULL ORDER BY agent').all() as Array<{ agent: string }>;
      for (const live of liveAgents)
        requireThat(manifest.agents.some(candidate => candidate.id === live.agent), 'CONFLICT',
          'Policy rebind would remove live bound agent ' + live.agent + '; release it or keep it declared.');
      const activeAssignments = count("SELECT COUNT(*) AS n FROM assignments WHERE state IN ('assigned','reported','finalized','completion_sent')");
      requireThat(activeAssignments === 0, 'CONFLICT', 'Policy rebind requires zero active assignments.');
      const activeClaims = count('SELECT COUNT(*) AS n FROM claims WHERE released_at IS NULL');
      requireThat(activeClaims === 0, 'CONFLICT', 'Policy rebind requires zero unreleased claims.');
      const pendingLaunches = count("SELECT COUNT(*) AS n FROM launches WHERE state IN ('requested','launching','uncertain')");
      requireThat(pendingLaunches === 0, 'CONFLICT', 'Policy rebind requires zero pending or uncertain launches.');
      const waitingExpectations = count("SELECT COUNT(*) AS n FROM expectations WHERE state='waiting'");
      requireThat(waitingExpectations === 0, 'CONFLICT', 'Policy rebind requires zero waiting expectations.');
      const activeTeams = database.prepare("SELECT id,template,created_by,topology_json FROM teams WHERE state IN ('proposed','forming','active','draining') ORDER BY id").all() as Array<{ id: string; template: string; created_by: string; topology_json: string }>;
      const resolvedTemplates = teams ? resolveTemplates(teams) : undefined;
      // Retire authority is per team: full scope, or ownership of that team.
      const mayRetireFor = (createdBy: string) => manifest.agents.filter(agent => {
        const scope = teams?.permissions[agent.role]?.retireOwn ?? 'none';
        return scope === 'all' || (scope === 'own' && createdBy === agent.id);
      });
      for (const team of activeTeams) {
        const template = resolvedTemplates?.get(team.template);
        requireThat(template, 'CONFLICT',
          'Policy rebind would orphan team template ' + team.template + '.');
        // A composed team stores its own topology; the target template must still be
        // able to satisfy it (hub/mesh need a converger slot in the template).
        let stored: { mode?: unknown; convergerRole?: unknown } = {};
        try { stored = JSON.parse(team.topology_json) as typeof stored } catch { stored = {} }
        const mode = stored.mode;
        requireThat(mode === 'sequential' || mode === 'relay' ||
          (typeof stored.convergerRole === 'string' &&
            template.memberSlots.some(slot => slot.role === stored.convergerRole)),
          'CONFLICT', 'Policy rebind would leave team ' + team.id +
            ' with a stored topology the template cannot satisfy.');
        const members = database.prepare('SELECT agent,role,profile FROM team_members WHERE team=? AND left_at IS NULL').all(team.id) as Array<{ agent: string; role: string; profile: string | null }>;
        for (const member of members) {
          const agent = manifest.agents.find(candidate => candidate.id === member.agent);
          requireThat(agent && agent.role === member.role, 'CONFLICT',
            'Policy rebind would orphan active team member ' + member.agent + ' in team ' + team.id + '.');
          if (member.profile !== null) {
            requireThat(teams?.launchProfiles && Object.hasOwn(teams.launchProfiles, member.profile), 'CONFLICT',
              'Policy rebind would remove launch profile ' + member.profile + ' used by active member ' + member.agent + ' in team ' + team.id + '.');
          }
        }
        // The creator is the team's durable owner of record; a rebind that undeclares it
        // would leave retire authority unresolvable for that team.
        requireThat(manifest.agents.some(agent => agent.id === team.created_by), 'CONFLICT',
          'Policy rebind would leave team ' + team.id + ' with an undeclared creator ' +
          team.created_by + '; retire the team or keep the agent declared.')
        const mayRetire = mayRetireFor(team.created_by);
        const ownerMayRetire = mayRetire.some(agent => agent.role === manifest.humanFacingRole);
        requireThat(mayRetire.length > 0, 'CONFLICT',
          'Policy rebind would leave no target agent able to retire team ' + team.id + '.');
        if (template.retirePolicy.mode === 'owner') {
          requireThat(ownerMayRetire, 'CONFLICT',
            'Policy rebind would leave owner-mode team ' + team.id + ' without a human-facing agent able to retire it.');
        }
      }
      const retainedTasks = database.prepare("SELECT state,kind FROM tasks WHERE state IN ('pending','ready') ORDER BY id").all() as Array<{ state: string; kind: string }>;
      if (retainedTasks.length) {
        const permissionOf = (agent: { role: string }) => teams?.permissions[agent.role];
        const canDispatch = manifest.agents.some(agent => Boolean(permissionOf(agent)?.mayDispatch));
        requireThat(canDispatch, 'CONFLICT',
          'Policy rebind would leave no agent able to resolve retained task work.');
        if (retainedTasks.some(task => task.state === 'ready')) {
          const canAssign = manifest.agents.some(agent => Boolean(permissionOf(agent)?.mayDispatch && permissionOf(agent)?.mayAssign));
          requireThat(canAssign, 'CONFLICT',
            'Policy rebind would leave no agent able to dispatch retained ready task work.');
        }
        for (const task of retainedTasks) {
          const taskKind = teams?.taskKinds[task.kind];
          requireThat(taskKind, 'CONFLICT',
            'Policy rebind would remove retained task kind ' + task.kind + '.');
          const template = resolvedTemplates?.get(taskKind.template);
          requireThat(template, 'CONFLICT',
            'Policy rebind would remove the template for retained task kind ' + task.kind + '.');
          requireThat(template.acceptedTaskKinds.includes(task.kind), 'CONFLICT',
            'Policy rebind would leave retained task kind ' + task.kind + ' unaccepted by its template.');
        }
      }
      // System control notices are addressed to an assignee and are derivable from assignment
      // state, so the reserved non-agent sender is not a peer party that a rebind can strand.
      const endpoints = database.prepare(`SELECT DISTINCT agent FROM (
        SELECT sender AS agent FROM messages WHERE processed_at IS NULL AND sender<>?
        UNION SELECT recipient AS agent FROM messages WHERE processed_at IS NULL) ORDER BY agent`).all(CONTROL_SENDER) as Array<{ agent: string }>;
      for (const endpoint of endpoints)
        requireThat(manifest.agents.some(candidate => candidate.id === endpoint.agent), 'CONFLICT',
          'Policy rebind would strand unprocessed mail for removed agent ' + endpoint.agent + '.');
      const pendingMessages = count('SELECT COUNT(*) AS n FROM messages WHERE processed_at IS NULL');
      // A dry run validates every boundary but never writes metadata or audit history.
      if (dryRun) {
        database.exec('ROLLBACK');
        return PolicyRebindResultSchema.parse({
          ok: true, changed: true, projectId: manifest.projectId,
          fromPolicy, toPolicy, fromBlueprint, toBlueprint, requestId, at: Date.now(), replay: false,
        });
      }
      const updated = database.prepare('UPDATE metadata SET policy=?, blueprint=?, limits=?, human_role=?, policy_generation=? WHERE singleton=1 AND policy=? AND blueprint=? AND limits=? AND human_role=? AND policy_generation=?')
        .run(toPolicy, toBlueprint, toLimits, manifest.humanFacingRole, toGeneration,
          fromPolicy, fromBlueprint, fromLimits, fromHumanRole, fromGeneration);
      requireThat(Number(updated.changes) === 1, 'STALE_POLICY', 'Policy or blueprint changed concurrently; retry.');
      const at = Date.now();
      database.prepare(`INSERT INTO policy_rebinds(project,root,from_policy,to_policy,from_blueprint,to_blueprint,from_limits,to_limits,from_generation,to_generation,actor,request_id,reason,schema_version,live_attempts,active_assignments,active_claims,pending_launches,waiting_expectations,non_retired_teams,pending_messages,at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        manifest.projectId, root, fromPolicy, toPolicy, fromBlueprint, toBlueprint, fromLimits, toLimits,
        fromGeneration, toGeneration, 'operator', requestId, auditReason,
        SCHEMA_VERSION, liveAttempts, activeAssignments, activeClaims, pendingLaunches, waitingExpectations, activeTeams.length, pendingMessages, at);
      // Pillar 2 (§2.2, §2.4, §2.8): retain the revision that is now in force, then classify the
      // transition against the revision it replaces. The classifier may only over-fence: a
      // missing, unreadable or unknown previous revision, a workspace change, and every policy
      // or blueprint field it cannot attribute all fall back to R0 (fence every live attempt).
      const target = { policy: manifest, teams: teams ?? null, limits, workspace: readWorkspaceBlock(root) ?? null };
      const previousRow = database.prepare('SELECT document FROM policy_revisions WHERE generation=?')
        .get(fromGeneration) as { document?: string } | undefined;
      let previous: unknown;
      try { previous = previousRow?.document ? JSON.parse(String(previousRow.document)) : undefined }
      catch { previous = undefined }
      database.prepare('INSERT OR IGNORE INTO policy_revisions(generation,project,policy,blueprint,limits,document,reason,at)' +
        ' VALUES(?,?,?,?,?,?,?,?)').run(toGeneration, manifest.projectId, toPolicy, toBlueprint, toLimits,
        JSON.stringify(target), auditReason, at);
      const fences = classifyRebind({
        previous, target,
        liveAgents: liveAgents.map(candidate => String(candidate.agent)),
        teams: activeTeams.map(team => ({
          createdBy: String(team.created_by),
          members: (database.prepare('SELECT agent FROM team_members WHERE team=? AND left_at IS NULL')
            .all(team.id) as Array<{ agent?: string }>).map(member => String(member.agent)),
        })),
      });
      const fence = database.prepare('INSERT OR IGNORE INTO policy_fences' +
        '(generation,agent,scope,reason,classification,request_id,at) VALUES(?,?,?,?,?,?,?)');
      for (const [agent, decision] of fences)
        fence.run(toGeneration, agent, decision.scope,
          'Generation ' + fromGeneration + ' -> ' + toGeneration + ' (' + decision.reason + ')',
          decision.classification, requestId, at);
      database.exec('COMMIT');
      return PolicyRebindResultSchema.parse({
        ok: true, changed: true, projectId: manifest.projectId,
        fromPolicy, toPolicy, fromBlueprint, toBlueprint, requestId, at, replay: false,
      });
    } catch (error) {
      try { database.exec('ROLLBACK'); } catch { /* retain original diagnostic */ }
      throw error;
    } finally { database.close(); }
  } catch (error) { throw safeError(error); }
}

/**
 * Read-only rebind preflight. It reports capacity blockers first, then uses the
 * normal rebind validation in dry-run mode for topology, retained-work and target
 * compatibility. No metadata, audit row or attempt is written.
 */
export function planPolicyRebind(rootInput: string, target: RebindTarget): PolicyRebindPlan {
  try {
    const root = projectRoot(rootInput);
    const path = safePath(root, '.pi/manifold/state/manifold.sqlite');
    for (const suffix of ['-wal', '-shm']) safePath(root, '.pi/manifold/state/manifold.sqlite' + suffix);
    requireThat(existsSync(path), 'STORAGE_UNAVAILABLE', 'No existing database; activate once before planning a rebind.');
    const database = new DatabaseSync(path, { readOnly: true });
    try {
      const metadata = database.prepare('SELECT * FROM metadata WHERE singleton=1').get() as RebindMetadata | undefined;
      requireThat(metadata, 'STORAGE_UNAVAILABLE', 'Unknown database; refusing reset/migration.');
      requireThat(metadata.version === SCHEMA_VERSION, 'STORAGE_UNAVAILABLE',
        'Incompatible database version; migrate before planning a rebind.');
      const fromPolicy = String(metadata.policy ?? '');
      const fromBlueprint = String(metadata.blueprint ?? '');
      const fromLimits = String(metadata.limits ?? '');
      const toPolicy = String(target.policyDigest ?? '');
      const toBlueprint = String(target.blueprintDigest ?? '');
      const toLimits = String(target.limitsDigest ?? '');
      const changed = fromPolicy !== toPolicy || fromBlueprint !== toBlueprint || fromLimits !== toLimits;
      const fromGeneration = Number(metadata.policy_generation ?? 1);
      const count = (sql: string) => Number((database.prepare(sql).get() as { n: number }).n);
      const liveAttempts = count('SELECT COUNT(*) AS n FROM attempts WHERE ended_at IS NULL');
      const activeAssignments = count("SELECT COUNT(*) AS n FROM assignments WHERE state IN ('assigned','reported','finalized','completion_sent')");
      const activeClaims = count('SELECT COUNT(*) AS n FROM claims WHERE released_at IS NULL');
      const pendingLaunches = count("SELECT COUNT(*) AS n FROM launches WHERE state IN ('requested','launching','uncertain')");
      const waitingExpectations = count("SELECT COUNT(*) AS n FROM expectations WHERE state='waiting'");
      const activeTeams = count("SELECT COUNT(*) AS n FROM teams WHERE state IN ('proposed','forming','active','draining')");
      const blockers: RebindBlocker[] = [];
      if (changed) {
        if (activeAssignments > 0) blockers.push({ code: 'CONFLICT',
          message: 'Policy rebind requires zero active assignments (' + activeAssignments + ').' });
        if (activeClaims > 0) blockers.push({ code: 'CONFLICT',
          message: 'Policy rebind requires zero unreleased claims (' + activeClaims + ').' });
        if (pendingLaunches > 0) blockers.push({ code: 'CONFLICT',
          message: 'Policy rebind requires zero pending or uncertain launches (' + pendingLaunches + ').' });
        if (waitingExpectations > 0) blockers.push({ code: 'CONFLICT',
          message: 'Policy rebind requires zero waiting expectations (' + waitingExpectations + ').' });
      }
      // Even an unchanged target is validated: a no-op still must be the same
      // manifest, blueprint and limits that the caller supplied.
      if (!blockers.length) {
        try { rebindPolicyTo(root, target, 'plan', { dryRun: true }); }
        catch (error) {
          const safe = safeError(error);
          blockers.push({ code: safe.code, message: safe.message });
        }
      }
      return {
        ok: blockers.length === 0, projectId: String(metadata.project ?? ''), changed,
        fromPolicy, toPolicy, fromBlueprint, toBlueprint, fromLimits, toLimits,
        fromGeneration, toGeneration: changed ? fromGeneration + 1 : fromGeneration,
        liveAttempts, activeAssignments, activeClaims, pendingLaunches, waitingExpectations, activeTeams,
        blockers,
      };
    } finally { database.close(); }
  } catch (error) { throw safeError(error); }
}
