import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { Database } from '../database.ts'
import { ORG_SCHEMA, SCHEMA_VERSION, TEAMS_BLUEPRINT_COLUMN } from '../schema.ts'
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
function prepare(root: string, project: string, policy: string, teamsBlueprintDigest: string): void {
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
    requireThat(row.version === 1, 'STORAGE_UNAVAILABLE', 'Incompatible database (stored version ' +
        String(row.version) + ' versus running ' + SCHEMA_VERSION + '); do not reset history.')
    requireThat(row.project === project && row.root === root, 'STORAGE_UNAVAILABLE', 'Incompatible database (stored project/root ' +
        String(row.project) + ' ' + String(row.root) + ' versus running ' + project + ' ' + root + '); do not reset history.')
    requireThat(row.policy === policy, 'STALE_POLICY', 'Stored policy differs; reconcile before migration.')
    database.exec('BEGIN IMMEDIATE')
    const live = database.prepare('SELECT COUNT(*) AS n FROM attempts WHERE ended_at IS NULL').get() as { n: number }
    requireThat(Number(live.n) === 0, 'STALE_ATTEMPT', 'Schema v2 upgrade requires zero live attempts.')
    database.exec(ORG_SCHEMA)
    addTeamsBlueprintColumn(database)
    database.prepare('UPDATE metadata SET version=?, blueprint=? WHERE singleton=1').run(SCHEMA_VERSION, teamsBlueprintDigest)
    database.exec('COMMIT')} catch (error) {
    if (database) {
      try {
        database.exec('ROLLBACK')} catch {
        /* retain original diagnostic */}}
    throw safeError(error)} finally {
    database?.close()}}
export function prepareOrgSchema(root: string, project: string, policy: string, teamsBlueprintDigest: string): void {
  prepare(root, project, policy, teamsBlueprintDigest)}
export function ensureOrgSchema(database: Database, teamsBlueprintDigest: string): void {
  addTeamsBlueprintColumn(database)
  database.db.exec(ORG_SCHEMA)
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