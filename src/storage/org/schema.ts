import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { Database } from '../database.ts'
import { ATTEMPT_GENERATION_COLUMN, ATTEMPT_PID_COLUMN, ATTEMPT_PID_STARTED_COLUMN, CLAIM_ROOT_COLUMN, HUMAN_ROLE_COLUMN, ORG_SCHEMA, POLICY_GENERATION_COLUMN, ROOM_SCHEMA, SCHEMA_VERSION, TEAMS_BLUEPRINT_COLUMN } from '../schema.ts'
import { reconcileBoundary } from '../../coordination.ts'
import { ManifoldError, requireThat, safeError } from '../../errors.ts'
import { safePath } from '../../policy.ts'

const STATE = '.pi/manifold/state/manifold.sqlite'

function hasTeamsBlueprintColumn(database: DatabaseSync | Database): boolean {
  const columns = database instanceof Database
      ? database.all('PRAGMA table_info(metadata)') : database.prepare('PRAGMA table_info(metadata)').all()
  return columns.some((column: { name?: string }) => column.name === 'blueprint')}
function addTeamsBlueprintColumn(database: DatabaseSync | Database): void {
  if (hasTeamsBlueprintColumn(database)) return
  if (database instanceof Database) database.db.exec(TEAMS_BLUEPRINT_COLUMN)
  else database.exec(TEAMS_BLUEPRINT_COLUMN)}
function hasHumanRoleColumn(database: DatabaseSync | Database): boolean {
  const columns = database instanceof Database
      ? database.all('PRAGMA table_info(metadata)') : database.prepare('PRAGMA table_info(metadata)').all()
  return columns.some((column: { name?: string }) => column.name === 'human_role')}
// The stored human-facing role makes "one owner channel" a rebind-guarded fact.
function addHumanRoleColumn(database: DatabaseSync | Database): void {
  if (hasHumanRoleColumn(database)) return
  if (database instanceof Database) database.db.exec(HUMAN_ROLE_COLUMN)
  else database.exec(HUMAN_ROLE_COLUMN)}
function tableExists(database: DatabaseSync, table: string): boolean {
  return Boolean(database.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table))}
function hasColumn(database: DatabaseSync, table: string, column: string): boolean {
  return (database.prepare('PRAGMA table_info(' + table + ')').all() as Array<{ name?: string }>)
    .some((entry) => entry.name === column)}
export function ensureColumn(database: DatabaseSync, table: string, column: string, ddl: string): void {
  if (!tableExists(database, table) || hasColumn(database, table, column)) return
  try {
    database.exec(ddl)
  } catch (error) {
    // Two sessions opening an older database race on this check-then-ALTER; the loser sees
    // "duplicate column name" and must treat it as success, not fail activation. The
    // re-check itself can hit a busy database, so it is guarded too.
    let present = false
    try { present = hasColumn(database, table, column) } catch { present = false }
    if (present) return
    throw new ManifoldError('STORAGE_UNAVAILABLE',
      'Could not add column ' + table + '.' + column + ': ' + String((error as Error)?.message ?? error))
  }}
// v3 columns are additive: existing values and history are never rewritten.
function addV3Columns(database: DatabaseSync): void {
  ensureColumn(database, 'teams', 'created_by', "ALTER TABLE teams ADD COLUMN created_by TEXT NOT NULL DEFAULT ''")
  ensureColumn(database, 'metadata', 'limits', "ALTER TABLE metadata ADD COLUMN limits TEXT NOT NULL DEFAULT ''")
  ensureColumn(database, 'metadata', 'human_role', HUMAN_ROLE_COLUMN)
  ensureColumn(database, 'provisioned_panes', 'release_requested_at', 'ALTER TABLE provisioned_panes ADD COLUMN release_requested_at INTEGER')
  ensureColumn(database, 'provisioned_panes', 'release_actor', 'ALTER TABLE provisioned_panes ADD COLUMN release_actor TEXT')
  ensureColumn(database, 'provisioned_panes', 'release_request', 'ALTER TABLE provisioned_panes ADD COLUMN release_request TEXT')
  ensureColumn(database, 'provisioned_panes', 'release_state', "ALTER TABLE provisioned_panes ADD COLUMN release_state TEXT CHECK(release_state IS NULL OR release_state IN ('planned','closed'))")
  ensureColumn(database, 'provisioned_panes', 'release_lease_until', 'ALTER TABLE provisioned_panes ADD COLUMN release_lease_until INTEGER')
  // Durable planned attempt: a retry after a crash can still disclose (or end) the attempt
  // the lost request planned, instead of claiming no attempt ever existed.
  ensureColumn(database, 'provisioned_panes', 'release_attempt', 'ALTER TABLE provisioned_panes ADD COLUMN release_attempt TEXT')
  ensureColumn(database, 'policy_rebinds', 'from_limits', "ALTER TABLE policy_rebinds ADD COLUMN from_limits TEXT NOT NULL DEFAULT ''")
  ensureColumn(database, 'policy_rebinds', 'to_limits', "ALTER TABLE policy_rebinds ADD COLUMN to_limits TEXT NOT NULL DEFAULT ''")}
// v5: every binding pins the policy generation it started under. A rebind advances
// metadata; idle old-generation sessions stay live but lose authority mutations.
function addV5Columns(database: DatabaseSync): void {
  ensureColumn(database, 'metadata', 'policy_generation', POLICY_GENERATION_COLUMN)
  ensureColumn(database, 'attempts', 'policy_generation', ATTEMPT_GENERATION_COLUMN)
  ensureColumn(database, 'policy_rebinds', 'from_generation', 'ALTER TABLE policy_rebinds ADD COLUMN from_generation INTEGER NOT NULL DEFAULT 0')
  ensureColumn(database, 'policy_rebinds', 'to_generation', 'ALTER TABLE policy_rebinds ADD COLUMN to_generation INTEGER NOT NULL DEFAULT 0')
  ensureColumn(database, 'launches', 'failure_source', "ALTER TABLE launches ADD COLUMN failure_source TEXT")
  ensureColumn(database, 'launches', 'claimed_at', "ALTER TABLE launches ADD COLUMN claimed_at INTEGER")}
// v6: process identity lets a reload adopt its own attempt and lets a dead
// caller's attempt be reaped without an operator guessing.
function addV6Columns(database: DatabaseSync): void {
  ensureColumn(database, 'attempts', 'pid', ATTEMPT_PID_COLUMN)
  ensureColumn(database, 'attempts', 'pid_started_at', ATTEMPT_PID_STARTED_COLUMN)}
// Multi-root claims: the workspace root a path claim is relative to. Additive and
// default-equivalent — every existing claim row reads back as the primary root.
function addClaimRoot(database: DatabaseSync): void {
  ensureColumn(database, 'claims', 'root_name', CLAIM_ROOT_COLUMN)}
// The creator must be evidence, never a guess: backfill from the immutable create event and
// refuse the whole migration when a team has no attributable actor.
function backfillCreator(database: DatabaseSync): void {
  database.exec(`UPDATE teams SET created_by = COALESCE((
    SELECT h.actor FROM teams_history h WHERE h.team=teams.id AND h.event='created' ORDER BY h.seq LIMIT 1), '')
    WHERE created_by=''`)
  const orphans = database.prepare("SELECT id FROM teams WHERE created_by='' ORDER BY id").all() as Array<{ id: string }>
  requireThat(orphans.length === 0, 'STORAGE_UNAVAILABLE',
    'Schema v3 requires an attributable creator for every team; drain and retire these before migrating: ' +
    orphans.map((row) => String(row.id)).join(', '))}
// Message retention (v3): processed messages beyond the cap may be pruned with their
// receipts; unread mail and its receipts stay retained forever. Existing databases carry the
// older unconditional triggers, so re-create them only when the definition differs.
function rebuildRetentionTriggers(database: DatabaseSync): void {
  const sql = (name: string) => String((database.prepare(
    "SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?").get(name) as { sql?: string } | undefined)?.sql ?? '')
  if (sql('retain_messages').includes('OLD.processed_at IS NULL') &&
    sql('retain_receipts').includes('OLD.message_id')) return
  database.exec('DROP TRIGGER IF EXISTS retain_messages')
  database.exec('DROP TRIGGER IF EXISTS retain_receipts')
  database.exec("CREATE TRIGGER retain_messages BEFORE DELETE ON messages WHEN OLD.processed_at IS NULL " +
    "BEGIN SELECT RAISE(ABORT,'retained unread message'); END;")
  database.exec('CREATE TRIGGER retain_receipts BEFORE DELETE ON operations ' +
    'WHEN (SELECT processed_at FROM messages WHERE id=OLD.message_id) IS NULL ' +
    "BEGIN SELECT RAISE(ABORT,'retained operation receipt for unread mail'); END;")
}
function rebuildTeamTrigger(database: DatabaseSync): void {
  database.exec('DROP TRIGGER IF EXISTS immutable_team_content')
  database.exec("CREATE TRIGGER immutable_team_content BEFORE UPDATE OF id,template,name,topology_json,blueprint_digest,created_by,created_at ON teams BEGIN SELECT RAISE(ABORT,'immutable team content'); END;")}
function prepare(root: string, project: string, policy: string, teamsBlueprintDigest: string, limitsDigest: string): void {
  const path = safePath(root, STATE)
  for (const suffix of ['-wal', '-shm']) safePath(root, STATE + suffix)
  if (!existsSync(path)) return
  let database: DatabaseSync | undefined
  try {
    database = new DatabaseSync(path, { timeout: 5000 })
    database.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;')
    const metadata = database.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='metadata'").get()
    if (!metadata) return
    const row = database.prepare('SELECT * FROM metadata WHERE singleton=1')
      .get() as | { version?: number; project?: string; root?: string; policy?: string } | undefined
    if (!row || row.version === SCHEMA_VERSION) return
    requireThat(row.version === 1 || row.version === 2 || row.version === 3 || row.version === 4 || row.version === 5,
      'STORAGE_UNAVAILABLE', 'Incompatible database (stored version ' +
        String(row.version) + ' versus running ' + SCHEMA_VERSION + '); do not reset history.')
    requireThat(row.project === project && row.root === root, 'STORAGE_UNAVAILABLE', 'Incompatible database (stored project/root ' +
        String(row.project) + ' ' + String(row.root) + ' versus running ' + project + ' ' + root + '); do not reset history.')
    database.exec('BEGIN IMMEDIATE')
    const count = (sql: string) => Number((database!.prepare(sql).get() as { n: number }).n)
    requireThat(count('SELECT COUNT(*) AS n FROM attempts WHERE ended_at IS NULL') === 0, 'STALE_ATTEMPT',
      'Schema upgrade requires zero live attempts.')
    // A schema upgrade may legitimately coincide with a policy change (limits moved
    // into config.json). That is only safe at the full release boundary; the caller
    // must rebind immediately afterwards. Work in flight still refuses the upgrade.
    if (row.policy !== policy) {
      const pending = count("SELECT COUNT(*) AS n FROM assignments WHERE state IN ('assigned','reported','finalized','completion_sent')")
        + count('SELECT COUNT(*) AS n FROM claims WHERE released_at IS NULL')
        + count("SELECT COUNT(*) AS n FROM expectations WHERE state='waiting'")
        + count("SELECT COUNT(*) AS n FROM launches WHERE state IN ('requested','launching','uncertain')")
      requireThat(pending === 0, 'STALE_POLICY',
        'Stored policy differs and work is in flight; reconcile before migration.')
    }
    // Columns must exist before ORG_SCHEMA runs: its `teams_created_by` index targets one.
    addTeamsBlueprintColumn(database)
    addV3Columns(database)
    addV5Columns(database)
    addV6Columns(database)
    // The claim-root column must exist before ORG_SCHEMA creates claims_root_active.
    addClaimRoot(database)
    database.exec(ORG_SCHEMA)
    database.exec(ROOM_SCHEMA)
    backfillCreator(database)
    rebuildTeamTrigger(database)
    database.prepare('UPDATE metadata SET version=?, blueprint=?, limits=? WHERE singleton=1')
      .run(SCHEMA_VERSION, teamsBlueprintDigest, limitsDigest)
    database.exec('COMMIT')} catch (error) {
    if (database) {
      try {
        database.exec('ROLLBACK')} catch {
        /* retain original diagnostic */}}
    throw safeError(error)} finally {
    database?.close()}}
export function prepareOrgSchema(root: string, project: string, policy: string, teamsBlueprintDigest: string,
  limitsDigest: string): void {
  prepare(root, project, policy, teamsBlueprintDigest, limitsDigest)}
export function ensureOrgSchema(database: Database, teamsBlueprintDigest: string): void {
  addTeamsBlueprintColumn(database)
  addHumanRoleColumn(database)
  addV5Columns(database.db)
  addV6Columns(database.db)
  addClaimRoot(database.db)
  rebuildRetentionTriggers(database.db)
  // Existing databases predate the release columns; adding them before ORG_SCHEMA keeps the
  // durable release intent available to every open, not only to the migration path.
  if (tableExists(database.db, 'provisioned_panes'))
    ensureColumn(database.db, 'provisioned_panes', 'release_attempt',
      'ALTER TABLE provisioned_panes ADD COLUMN release_attempt TEXT')
  database.db.exec(ORG_SCHEMA)
  database.db.exec(ROOM_SCHEMA)
  const row = database.get('SELECT blueprint FROM metadata WHERE singleton=1') as { blueprint?: string } | undefined
  const stored = String(row?.blueprint ?? '')
  if (stored === teamsBlueprintDigest) return
  if (stored === '' && teamsBlueprintDigest !== '') {
    const boundary = reconcileBoundary(database)
    const assignments = Number((database.get('SELECT COUNT(*) AS n FROM assignments') as { n: number }).n)
    if (boundary.safe && boundary.teams === 0 && assignments === 0) {
      database.run('UPDATE metadata SET blueprint=? WHERE singleton=1', teamsBlueprintDigest)
      return}}
  throw new ManifoldError('STALE_POLICY', 'Blueprint differs from the stored digest; reconcile before activation.')}